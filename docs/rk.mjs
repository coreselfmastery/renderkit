#!/usr/bin/env node
import { createRequire } from 'node:module';

/* RenderKit v13 CLI — zero npm dependencies, plain node (>=16).
 *   node rk.mjs validate job.json     # REAL JSON-Schema validation + craft checks, <1s
 *   node rk.mjs lint job.json --craft  # craft gate (blocking) + taste notes
 *   node rk.mjs review job.json        # scored verdict via engine/src/score.js
 *   node rk.mjs create "<brief>"       # 8 candidates x mutations x 3 generations, ranked
 *   node rk.mjs recipe --list|--show <id>|--apply <id>
 *   node rk.mjs critique <job|done>.json  # plain-text critique from the scorecard/report
 *   node rk.mjs variants job.json --n 4 # four candidates: content kept, form re-scored
 *   node rk.mjs preview job.json       # ~1-3s inline (warm host) / ~90s Pages fallback
 *   node rk.mjs submit job.json        # POST /submit via the relay (no token)
 *   node rk.mjs watch <id>             # poll /v1/jobs/<id>: stage, %, ETA
 *   node rk.mjs get <id>               # the download URL the moment it's done
 *   node rk.mjs doctor                 # relay + quota + farm + preview auth check
 * Every command accepts --json for machine-readable output.
 * Exit codes: 0 ok - 2 invalid job - 3 render failed - 4 rate limited - 5 timeout - 6 usage.
 *
 * v13 (B1): `validate` now enforces schema/renderkit-job.schema.json with a
 * built-in draft-07 subset validator (repo checkout) or the live schema from
 * the relay (/v1/schema) — the kenburns:{from:1.0,to:1.08} job that returned
 * ok:true and failed CI can no longer happen. Friendly durations ("8s",
 * "1:30", "2m 30s") parse exactly like the engine's parseDuration.
 */
import fs from 'node:fs';
import path from 'node:path';

const req = createRequire(import.meta.url);
const RELAY = process.env.RK_RELAY || process.env.RK_RELAY_URL || 'https://renderkit-relay.coreselfmastery.workers.dev';
const PAGES = 'https://coreselfmastery.github.io/renderkit';
const REPO = process.env.RK_REPO || 'coreselfmastery/renderkit';
const args = process.argv.slice(2);
const cmd = args[0];
const jsonOut = args.includes('--json');
const flagValue = (name) => {
  const i = args.indexOf(name);
  if (i >= 0 && args[i + 1] && !args[i + 1].startsWith('-')) return args[i + 1];
  const p = args.find((x) => x.startsWith(name + '='));
  return p ? p.slice(name.length + 1) : undefined;
};
const positional = (n) => args.slice(1).filter((a) => !a.startsWith('-'))[n];
const say = (o) => jsonOut ? console.log(JSON.stringify(o)) : (typeof o === 'string' ? console.log(o) : console.log(JSON.stringify(o, null, 2)));

function die(code, msg) { say({ error: msg, code }); process.exit(code); }

/* ---------------------------------------------------------------------------
 * engine module loading (repo checkout; a standalone curl install degrades
 * gracefully — every feature below checks for null before using these)
 * ------------------------------------------------------------------------- */
let SFX_NAMES = null;
let SFX_MOD = null;
let LOOKS = null;
let TIMELINE = null;
let SCORE = null;
let DIRECT = null;
for (const rel of ['./engine/src/sfx.js', '../engine/src/sfx.js']) {
  try { SFX_MOD = req(rel); break; } catch (e) {}
}
if (SFX_MOD) SFX_NAMES = new Set(Object.keys(SFX_MOD.SFX_ONE_SHOTS));
for (const rel of ['./engine/src/looks.js', '../engine/src/looks.js']) {
  try { LOOKS = req(rel); break; } catch (e) {}
}
for (const rel of ['./engine/src/timeline.js', '../engine/src/timeline.js']) {
  try { TIMELINE = req(rel); break; } catch (e) {}
}
for (const rel of ['./engine/src/score.js', '../engine/src/score.js']) {
  try { SCORE = req(rel); break; } catch (e) {}
}
for (const rel of ['./engine/src/direct.js', '../engine/src/direct.js']) {
  try { DIRECT = req(rel); break; } catch (e) {}
}

function didYouMean(wrong, known) {
  const w = String(wrong).toLowerCase();
  let best = null, bestD = Infinity;
  for (const k of known) {
    const d = editDistance(w, String(k).toLowerCase());
    if (d < bestD) { bestD = d; best = k; }
  }
  if (best != null && bestD <= Math.max(2, Math.floor(String(wrong).length / 3))) return ' — did you mean "' + best + '"?';
  return ' — valid: ' + known.join(', ');
}
function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = new Array(n + 1), cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    const t = prev; prev = cur; cur = t;
  }
  return prev[n];
}

/* ---------------------------------------------------------------------------
 * v13 (B1): the REAL schema. Local file first (repo checkout — this is what
 * CI enforces), then the relay's /v1/schema (standalone installs), then null
 * (structural checks only, with a loud warning).
 * ------------------------------------------------------------------------- */
let SCHEMA = null;
let SCHEMA_SOURCE = null;
function loadSchema() {
  if (SCHEMA !== null) return SCHEMA;
  for (const rel of ['./schema/renderkit-job.schema.json', '../schema/renderkit-job.schema.json']) {
    try { SCHEMA = JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8')); SCHEMA_SOURCE = rel.replace('../', ''); return SCHEMA; } catch (e) {}
  }
  return null; // async fallback handled in validateJob
}
async function loadSchemaAsync() {
  if (loadSchema()) return SCHEMA;
  const cache = path.join(fs.realpathSync(os_tmpdir ? os_tmpdir() : '/tmp'), '.rk-schema.json');
  try {
    let txt = null;
    try { txt = fs.readFileSync(cache, 'utf8'); } catch (e) {}
    const r = await fetch(RELAY.replace(/\/$/, '') + '/v1/schema', { signal: AbortSignal.timeout(8000) }).catch(() => null);
    if (r && r.ok) txt = await r.text();
    if (txt) {
      SCHEMA = JSON.parse(txt);
      SCHEMA_SOURCE = 'relay /v1/schema';
      try { fs.writeFileSync(cache, txt); } catch (e) {}
      return SCHEMA;
    }
  } catch (e) {}
  return null;
}
function os_tmpdir() { try { return req('node:os').tmpdir(); } catch (e) { return '/tmp'; } }

/** Minimal draft-07 subset validator — exactly the keywords this schema uses:
 * $ref(#/definitions), type (string|array), enum, pattern, anyOf, properties,
 * required, items, additionalProperties, minimum/maximum/exclusiveMinimum,
 * minItems/maxItems, minLength/maxLength, format (uri only). Returns [] or
 * ajv-style {instancePath, message} strings. */
function miniValidate(schema, inst, where, defs, errors, depth) {
  defs = defs || schema;
  errors = errors || [];
  depth = depth || 0;
  if (depth > 24 || !schema) return errors;
  const p = (msg) => errors.push((where || '') + ': ' + msg);
  if (typeof schema.$ref === 'string') {
    const m = /^#\/definitions\/(.+)$/.exec(schema.$ref);
    if (m && defs.definitions && defs.definitions[m[1]]) {
      return miniValidate(defs.definitions[m[1]], inst, where, defs, errors, depth + 1);
    }
    return errors; // unresolvable ref: skip (don't hard-fail on forward refs)
  }
  if (Array.isArray(schema.anyOf)) {
    const sub = [];
    let ok = false;
    for (const s of schema.anyOf) {
      const errs = miniValidate(s, inst, where, defs, [], depth + 1);
      if (!errs.length) { ok = true; break; }
      sub.push(errs);
    }
    if (!ok) {
      const flat = sub.flat().slice(0, 3);
      p('must satisfy one of the allowed shapes — ' + (flat[0] || 'no variant matched').replace(where + ': ', ''));
    }
    return errors;
  }
  const t = schema.type;
  if (t != null) {
    const types = Array.isArray(t) ? t : [t];
    const jtype = (inst === null) ? 'null' : Array.isArray(inst) ? 'array' : typeof inst === 'number' ? (Number.isInteger(inst) ? 'integer' : 'number') : typeof inst === 'object' ? 'object' : typeof inst;
    const match = types.some((x) => x === jtype || (x === 'number' && jtype === 'integer') || (x === 'string' && typeof inst === 'string'));
    if (!match) { p('must be ' + types.join(' | ') + (inst === undefined ? ' (missing)' : ' (got ' + jtype + ')')); return errors; }
  }
  if (schema.enum && !schema.enum.some((v) => JSON.stringify(v) === JSON.stringify(inst))) {
    p('must be one of: ' + schema.enum.map((v) => JSON.stringify(v)).join(', '));
  }
  if (typeof inst === 'string') {
    if (schema.pattern && !(tryRe(schema.pattern).test(inst))) p('must match ' + schema.pattern);
    if (schema.format === 'uri' && !/^[a-z][a-z0-9+.-]*:/.test(inst)) p('must be a URI');
    if (schema.minLength != null && inst.length < schema.minLength) p('shorter than minLength ' + schema.minLength);
    if (schema.maxLength != null && inst.length > schema.maxLength) p('longer than maxLength ' + schema.maxLength);
  }
  if (typeof inst === 'number') {
    if (schema.minimum != null && inst < schema.minimum) p('must be >= ' + schema.minimum);
    if (schema.maximum != null && inst > schema.maximum) p('must be <= ' + schema.maximum);
    if (schema.exclusiveMinimum != null && inst <= schema.exclusiveMinimum) p('must be > ' + schema.exclusiveMinimum);
  }
  if (Array.isArray(inst)) {
    if (schema.minItems != null && inst.length < schema.minItems) p('needs >= ' + schema.minItems + ' item(s)');
    if (schema.maxItems != null && inst.length > schema.maxItems) p('allows <= ' + schema.maxItems + ' item(s)');
    if (schema.items && typeof schema.items === 'object') {
      inst.forEach((v, i) => miniValidate(schema.items, v, (where || '') + '[' + i + ']', defs, errors, depth + 1));
    } else if (schema.items === false && inst.length) {
      p('must be empty');
    }
  }
  if (inst && typeof inst === 'object' && !Array.isArray(inst)) {
    if (Array.isArray(schema.required)) {
      for (const k of schema.required) {
        if (inst[k] === undefined) p((where || '') + ' misses required property "' + k + '"');
      }
    }
    const props = schema.properties || {};
    for (const [k, v] of Object.entries(inst)) {
      if (props[k] !== undefined) miniValidate(props[k], v, (where || '') + '.' + k, defs, errors, depth + 1);
      else if (schema.additionalProperties === false) p((where || '') + '.' + k + ' is not a known property — remove it or fix the typo' + (Object.keys(props).length ? didYouMean(k, Object.keys(props)) : ''));
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') miniValidate(schema.additionalProperties, v, (where || '') + '.' + k, defs, errors, depth + 1);
    }
  }
  return errors;
}
function tryRe(pat) { try { return new RegExp(pat); } catch (e) { return /$^/; } }

/** Friendly durations, engine-identical ("8s", "1:30", "2m 30s", "1.5m", "auto"). */
function parseDuration(v) {
  if (typeof v === 'number') return isFinite(v) && v > 0 ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase().replace(/\s+/g, ' ');
  if (s === 'auto') return -1;
  const clock = /^(\d{1,3}):(\d{1,2})(?::(\d{1,2}))?(?:\.(\d{1,3}))?$/.exec(s);
  if (clock) {
    const a = +clock[1], b = +clock[2], c = clock[3] != null ? +clock[3] : null, fr = clock[4] ? Number('0.' + clock[4]) : 0;
    return c != null ? a * 3600 + b * 60 + c + fr : a * 60 + b + fr;
  }
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s) > 0 ? Number(s) : null;
  const unitRe = /(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)(?![a-z])/g;
  let total = 0, matched = 0, m;
  while ((m = unitRe.exec(s)) !== null) {
    const u = m[2];
    total += Number(m[1]) * (u === 'ms' ? 0.001 : u[0] === 's' ? 1 : u[0] === 'm' ? 60 : 3600);
    matched++;
  }
  return matched && total > 0 ? total : null;
}

function validateJob(job) {
  const errs = [];
  if (!job || typeof job !== 'object') return ['job is not an object'];
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(job.id || ''))) errs.push('id must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}');
  const dur = parseDuration(job.duration);
  if (dur === null) errs.push('duration must be a number > 0, a friendly string ("1:30", "8s", "2m 30s"), or "auto"');
  if (!(job.html || job.htmlUrl || job.timeline)) errs.push('needs html, htmlUrl or timeline');
  if (String(job.html || '').length > 600000) errs.push('html > 600KB');
  if (job.timeline) {
    const durS = dur === -1 ? null : dur;
    for (const t of job.timeline.tracks || []) {
      if (t.end != null && durS != null && Number(t.end) > durS + 0.05)
        errs.push(`track "${t.type}" ends at ${t.end}s > duration ${durS}s`);
      if (/\.(mp4|webm|mov)(\?|$)/i.test(String(t.src || '')) && !/^https?:/i.test(String(t.src || '')))
        errs.push(`relative video src "${t.src}" — use https URLs`);
      if (/^(farm|gen):/i.test(String(t.src || '')) && process.env.RK_RELAY_KEY == null && !process.env.RK_HAS_KEY)
        errs.push('farm:/gen: assets require the keyed tier (RK_RELAY_KEY)');
    }
    // v13 (B3): strict timeline validation — same rules the compiler enforces
    if (TIMELINE) {
      for (const e of TIMELINE.validateTimeline(job)) errs.push(e);
    } else {
      // standalone CLI: at least the track-type enum from the schema
      for (let i = 0; i < (job.timeline.tracks || []).length; i++) {
        const ty = String((job.timeline.tracks || [])[i] && ((job.timeline.tracks || [])[i]).type || '');
        const KNOWN = TIMELINE ? TIMELINE.KNOWN_TYPES : ['image', 'video', 'text', 'shape', 'counter', 'sticker', 'graphic', 'scene3d', 'audio', 'bgm', 'vo'];
        if (ty && !KNOWN.includes(ty)) errs.push(`timeline.tracks[${i}].type "${ty}" is not a renderable track type${didYouMean(ty, KNOWN)}`);
      }
    }
  }
  if (job.html && /<script[^>]*>/.test(job.html)) {
    try { new Function(job.html.replace(/^[\s\S]*?<script[^>]*>/i, '').replace(/<\/script>[\s\S]*$/i, '')); }
    catch (e) { errs.push('inline JS syntax error: ' + e.message); }
  }
  return errs;
}

/** v13 (B1): full JSON-Schema validation against the REAL schema. */
const ENGINE_META_KEYS = new Set(['status','renderedAt','runId','release','downloads','download','releaseUrl','mirrors','qa','stage','percent','note','updatedAt','etaSec','renderSec','realtimeX','phaseSec','claimedAt','attempts','lastTriedAt','framesDone','framesTotal','minutesRendered','artifact','durationSec','durationSeconds','title','fps','workers','htmlOmitted','htmlBytes','_readme']);
function authorizeJob(job) {
  // resubmits of done/<id>.json carry engine metadata — validate + submit the
  // AUTHORED fields only (same strip the relay applies before queueing)
  const out = {};
  for (const [k, v] of Object.entries(job || {})) {
    if (k.startsWith('__') || ENGINE_META_KEYS.has(k)) continue;
    out[k] = v;
  }
  const clean = (arr) => {
    for (const t of arr || []) {
      if (!t || typeof t !== 'object') continue;
      for (const k of Object.keys(t)) if (k.startsWith('__')) delete t[k];
    }
  };
  if (out.audio) ['vo', 'bgm', 'sfx'].forEach((k) => clean(out.audio[k]));
  if (out.timeline && Array.isArray(out.timeline.tracks)) clean(out.timeline.tracks);
  return out;
}
async function schemaErrors(jobRaw) {
  const job = authorizeJob(jobRaw);
  const schema = await loadSchemaAsync();
  if (!schema) return { errors: null, source: null };
  return { errors: miniValidate(schema, job, 'job', schema, [], 0).slice(0, 20), source: SCHEMA_SOURCE };
}

/* ---------------------------------------------------------------------------
 * rk lint — v13 craft gate + taste advisor. Rules live in skills/rules.json;
 * the engine implements the statically checkable subset. --craft is BLOCKING
 * (exit 2), --taste adds the advisory set. v13 (B2) adds the two rules the
 * 26-text-track job sailed through: visual-coverage and text-ratio.
 * ------------------------------------------------------------------------- */
function voText(job) {
  const srcs = (job.audio && job.audio.vo) || [];
  const tl = ((job.timeline || {}).tracks || []).filter((t) => t && t.type === 'vo');
  return srcs.concat(tl).map((t) => String(t.src || t.script || '')).join(' ')
    .replace(/^(kokoro(?:[:@0-9a-z_.+]*)?:|tts(-[a-z-]+)?:|clone:)/ig, ' ');
}
function imageryCoverage(tracks, dur) {
  const IMG = ['image', 'video', 'graphic', 'scene3d'];
  const spans = tracks.filter((t) => IMG.includes(t.type))
    .map((t) => [Math.max(0, Number(t.start) || 0), Math.min(dur, t.end != null ? Number(t.end) : dur)])
    .filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
  let covered = 0, curS = null, curE = null;
  for (const [s, e] of spans) {
    if (curS == null) { curS = s; curE = e; }
    else if (s <= curE) { curE = Math.max(curE, e); }
    else { covered += curE - curS; curS = s; curE = e; }
  }
  if (curS != null) covered += curE - curS;
  return dur > 0 ? Math.max(0, Math.min(1, covered / dur)) : 0;
}
function lintJob(job, withTaste) {
  const E = [], W = [], stats = { tracks: 0, visual: 0, imagery: 0, words: 0, sfx: 0, sfxDistinct: 0, cuts: 0, z: 0, coverage: 0, textRatio: 0 };
  const tracks = ((job.timeline || {}).tracks || []).filter(Boolean);
  const durRaw = parseDuration(job.duration);
  const dur = (durRaw === -1 || durRaw == null) ? null : durRaw;
  const vo = voText(job).trim();
  stats.words = vo ? vo.split(/\s+/).length : 0;
  const sfx = ((job.audio && job.audio.sfx) || []).concat(tracks.filter((t) => t.type === 'audio'));
  stats.sfx = sfx.length;
  stats.sfxDistinct = new Set(sfx.map((t) => String(t.src || '').replace(/^[a-z]+:/i, ''))).size;
  const bgm = ((job.audio && job.audio.bgm) || []).concat(tracks.filter((t) => t.type === 'bgm'));
  stats.tracks = tracks.length;

  const err = (id, msg) => E.push({ id, msg });
  const warn = (id, msg) => W.push({ id, msg });

  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(job.id || ''))) err('id-hygiene', 'id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ (and never reuse a finished id)');
  const srcs = [job.html && 'html', job.htmlUrl && 'htmlUrl', job.timeline && 'timeline'].filter(Boolean);
  if (!srcs.length) err('one-source', 'needs exactly one of timeline | html | htmlUrl');
  if (dur != null && (dur < 0.5 || dur > 14400)) err('duration-bounds', 'duration must be 0.5..14400s');
  for (const t of tracks) {
    if (t.end != null && t.start != null && Number(t.end) <= Number(t.start)) err('duration-bounds', `track "${t.type}" at ${t.start}s ends (${t.end}s) before it starts`);
    else if (t.end != null && dur && Number(t.end) > dur + 0.05) err('duration-bounds', `track "${t.type}" ends at ${t.end}s > duration ${dur}s`);
  }

  // look tokens must exist (structure/recipes pair with engine/src/looks.js)
  if (job.look) {
    for (const [axis, val] of Object.entries(job.look)) {
      if (LOOKS) {
        if (!LOOKS.AXES[axis]) err('look-tokens', 'look axis "' + axis + '" unknown — palette/type/motion/texture/rhythm/sound (engine/src/looks.js)');
        else if (!LOOKS.AXES[axis][val]) err('look-tokens', 'look.' + axis + ' "' + val + '" unknown' + didYouMean(val, Object.keys(LOOKS.AXES[axis])));
      } else {
        const LOOK_TABLE = { palette: ['goldwindow', 'bloodsimple', 'terminalgreen', 'papercut', 'ultraviolet', 'morningshow', 'moneymoon', 'brutalist', 'botanical', 'sandstorm', 'coldsteel', 'risograph'], type: ['broadcast', 'editorial', 'monowave', 'hormozi', 'documentary', 'stencil', 'handcut', 'ticker'], motion: ['punchy', 'smooth', 'kinetic', 'cinematic', 'typewriter', 'glitchcut'], texture: ['cinema', 'clean', 'analog', 'broadcast', 'print', 'hologram'], rhythm: ['reel', 'documentary', 'explainer', 'trailer', 'lecture'], sound: ['documentary', 'hype', 'tense', 'playful', 'minimal'] };
        if (!LOOK_TABLE[axis]) err('look-tokens', 'look axis "' + axis + '" unknown — palette/type/motion/texture/rhythm/sound');
        else if (!LOOK_TABLE[axis].includes(val)) err('look-tokens', 'look.' + axis + ' "' + val + '" unknown — valid: ' + LOOK_TABLE[axis].join(', '));
      }
    }
  }
  // v13 (C5): recipe ids are validated (recipes/index.json)
  if (job.recipe) {
    const recipeIds = ['three-hook-reel', 'chapter-doc', 'data-escalation', 'explainer-step', 'versus-split', 'countdown-banger', 'story-arc', 'myth-buster', 'kinetic-monologue', 'product-drop', 'tutorial-loop', 'quote-card', 'trend-teardown', 'calm-asmr-loop'];
    if (!recipeIds.includes(job.recipe)) err('recipe', 'recipe "' + job.recipe + '" is not in recipes/index.json' + didYouMean(job.recipe, recipeIds));
  }
  // C4 hook: a visual at ~0 and a sound before 3s
  const visuals = tracks.filter((t) => ['image', 'video', 'text', 'shape', 'counter', 'sticker', 'graphic', 'scene3d'].includes(t.type));
  stats.visual = visuals.length;
  const imagery = visuals.filter((t) => ['image', 'video', 'graphic', 'scene3d'].includes(t.type));
  stats.imagery = imagery.length;
  if (tracks.length) {
    if (!visuals.some((t) => (Number(t.start) || 0) <= 0.5)) err('hook-three-seconds', 'no visual track starts in the first 0.5s — the hook law needs your strongest visual at the top');
    if (!sfx.some((t) => Number(t.at != null ? t.at : t.start) <= 3) && !(job.audio && job.audio.autoSfx)) err('hook-three-seconds', 'no sfx lands in the first 3s — pair the hook with a hit (sfx:impact/riser)');
  }
  // v13 (B2): the two rules every text-only job sailed through before.
  // visual-coverage: >=15s timeline jobs with >=4 visual tracks need imagery
  // covering >=30% of the duration; text-ratio: text/counter/sticker <= 70%.
  stats.coverage = dur ? imageryCoverage(visuals, dur) : 0;
  stats.textRatio = visuals.length ? Number((visuals.filter((t) => ['text', 'counter', 'sticker'].includes(t.type)).length / visuals.length).toFixed(3)) : 0;
  if (dur != null && dur >= 15 && visuals.length >= 4 && stats.coverage < 0.3) {
    err('visual-coverage', `imagery covers ${(stats.coverage * 100).toFixed(0)}% of ${dur}s — need >=30% (add image/video/scene3d b-roll; text alone renders as slides)`);
  }
  if (visuals.length >= 4 && stats.textRatio > 0.7) {
    err('text-ratio', `${(stats.textRatio * 100).toFixed(0)}% of visual tracks are text/counter/sticker (max 70%) — swap some for imagery`);
  }
  if (dur != null && dur >= 15 && visuals.length >= 3 && imagery.length === 0) {
    err('visual-coverage', 'zero image/video/scene3d/graphic tracks — a >=15s job of pure text reads as a slideshow (skills: pair every claim with a visual)');
  }
  // C6 static holds (v13: counters with pop:true count as animated)
  for (const t of visuals) {
    const st = Number(t.start) || 0, en = Number(t.end) || dur || st;
    const animated = !!(t.kenburns || t.camera || t.keyframes || (t.kinetic && t.kinetic !== 'none') || (t.style && t.style.kinetic) ||
      (t.type === 'counter' && t.pop !== false) || t.type === 'scene3d');
    if (en - st > 6 && !animated) {
      err('static-holds', `track "${t.type}" (${st}s-${en}s) holds static for ${Math.round(en - st)}s > 6s — add kenburns / camera / kinetic text / pop`);
    }
  }
  // C7 captions
  if (vo && dur && dur >= 10 && !(job.captions || []).length && !((job.words || []).length) && !(job.speech && job.speech.align !== false)) {
    err('captions-present', 'VO without captions and speech.align is off — captions drive autoSfx + preview marks (skills section 1)');
  }
  const caps = job.captions || [];
  for (const c of caps) {
    if (dur && Number(c.end) > dur + 0.05) err('caption-window', `caption "${String(c.text || '').slice(0, 28)}" ends at ${c.end}s > duration ${dur}s`);
    const n = String(c.text || '').trim().split(/\s+/).length;
    if (n > 7) warn('captions-present', `caption "${String(c.text || '').slice(0, 24)}..." chunks ${n} words — 2-5 reads at speed`);
  }
  // C9 vo fit (2.6 w/s + tail)
  if (stats.words && dur) {
    const need = stats.words / 2.6 + 0.6;
    if (need > dur * 1.1) err('vo-fit', `VO needs ~${need.toFixed(0)}s (${stats.words} words @2.6w/s) but duration is ${dur}s — use "auto" or extend`);
  }
  // C10 audio floor
  if (tracks.length && !job.html) {
    if (!bgm.length) err('audio-floor', 'no bgm — the preflight checklist wants bgm + 2-3 sfx minimum');
    if (sfx.length < 2 && !(job.audio && job.audio.autoSfx)) err('audio-floor', `only ${sfx.length} sfx — the checklist wants at least 2 (whoosh/riser/impact)`);
  }
  if (SFX_NAMES) {
    for (const t of sfx) {
      const src = String(t.src || '');
      if (/^sfx:/.test(src) && !SFX_NAMES.has(src.slice(4))) {
        err('sfx-unknown', `sfx "${src}" is not synthable${didYouMean(src.slice(4), [...SFX_NAMES])}`);
      }
    }
  }
  // C11/12 transitions
  for (const tr of ((job.timeline || {}).transitions) || []) {
    if (tr.at == null || !tr.type) err('transitions-well-formed', 'transition needs at + type');
    else if (dur && tr.at > dur) err('transitions-well-formed', `transition at ${tr.at}s > duration`);
    else if (tr.dur != null && (tr.dur < 0.3 || tr.dur > 0.45)) warn('transition-length', `transition at ${tr.at}s is ${tr.dur}s — 0.3-0.45s reads best (skills section 13)`);
  }
  // C13 text legibility (timeline rem sizes; ~2.5rem floor at 1080p)
  for (const t of tracks.filter((x) => x.type === 'text' || x.type === 'counter')) {
    const size = Number((t.style && t.style.size) || t.size) || 0;
    if (size && size < 2.5) err('text-legibility', `text track at ${(Number(t.start) || 0)}s size ${size}rem < 2.5rem floor (28px @1080p)`);
  }
  // C14 relative video src (covered by validate, kept for lint parity)
  for (const t of tracks) {
    if (t.type === 'video' && t.src && !/^(https?:|data:)/i.test(String(t.src)) && !/^(sfx|bgm|gen|farm|ai):/i.test(String(t.src || ''))) {
      err('relative-video-src', `video track src "${String(t.src).slice(0, 40)}" is not an https URL`);
    }
    if (t.type === 'image' && !(t.src || t.search || t.gen)) err('track-completeness', `image track at ${(Number(t.start) || 0)}s has no src/search/gen`);
    if (t.type === 'text' && !String(t.text || '').trim()) err('track-completeness', `text track at ${(Number(t.start) || 0)}s is empty`);
    if (t.type === 'counter' && t.to == null) err('track-completeness', `counter at ${(Number(t.start) || 0)}s needs "to"`);
  }
  // v13 (D8): a job emitted by `rk create` must have actually diverged from
  // the alternatives it recorded — identical fingerprints mean the agent
  // shipped candidate #1 without exploring.
  if (Array.isArray(job.__alternatives) && job.__alternatives.length === 3 && SCORE) {
    const fp = SCORE.fingerprintJob(job);
    const same = job.__alternatives.filter((a) => a === fp).length;
    if (same >= 2) err('divergence', `job fingerprint matches ${same} of its 3 recorded rejected alternatives — the create loop explores, pick a genuinely different candidate`);
  }
  // cut stats
  const starts = visuals.map((t) => Number(t.start) || 0).sort((a, b) => a - b);
  stats.cuts = starts.filter((s, i) => i === 0 || s - starts[i - 1] > 0.25).length;
  stats.z = new Set(visuals.map((t) => Number(t.z) || 0)).size;

  if (withTaste) {
    if (visuals.length >= 3 && stats.z < 2) warn('z-depth', 'all visuals share one z plane — 2-3 depth layers separate slideshow from cinema (skills section 8)');
    if (tracks.length && !(job.vars || (job.timeline && job.timeline.style) || job.captionsStyle || job.look)) warn('look-authored', 'no authored look (palette/type/kinetic style) — token recipes in recipes/ + looks');
    for (const t of tracks.filter((x) => x.type === 'image' && x.search)) {
      const q = String(t.search.query || '');
      if (q && q.split(/\s+/).length < 4) warn('b-roll-literal', `image query "${q}" is too thin — literal subject + setting + lighting (skills section 14)`);
    }
    if (stats.sfxDistinct < 3) warn('sfx-variety', `only ${stats.sfxDistinct} distinct sfx — 3+ keeps the sound design from repeating`);
    if (stats.cuts >= 3 && dur) {
      const mean = dur / stats.cuts;
      if (mean > 3.5) warn('cut-rhythm', `mean shot length ${mean.toFixed(1)}s — cuts want 1.5-3.5s (skills section 2)`);
    }
    if ((job.output || {}).format === 'gif' && dur && dur > 10) warn('export-fit', 'gif > 10s explodes in size — use webm');
  }
  return { errors: E, warnings: W, stats };
}

function ghToken() {
  return process.env.RK_GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
}

/* ---------------------------------------------------------------------------
 * v13 (E4): compact scorecard — everything an agent needs in <= 40 lines.
 * ------------------------------------------------------------------------- */
function compactScorecard(sc) {
  const L = [];
  L.push('scorecard ' + sc.id + ' — verdict: ' + sc.verdict.toUpperCase() + (sc.total != null ? ' (' + (sc.total * 100).toFixed(0) + '/100)' : ''));
  if (sc.ambition) L.push('ambition: ' + sc.ambition);
  if (sc.scores) {
    const bar = (v) => String(Math.round(v * 10));
    L.push('novelty ' + bar(sc.scores.novelty) + '/10  entropy ' + bar(sc.scores.entropy) + '/10  coherence ' + bar(sc.scores.coherence) + '/10');
    L.push('density ' + bar(sc.scores.density) + '/10  legibility ' + bar(sc.scores.legibility) + '/10  continuity ' + bar(sc.scores.continuity) + '/10');
  }
  if (sc.stats) L.push('tracks ' + sc.stats.tracks + ' · visuals ' + sc.stats.visuals + ' · imagery ' + sc.stats.imagery + ' · cuts ' + sc.stats.cuts + (sc.stats.meanShot ? ' · mean shot ' + sc.stats.meanShot + 's' : '') + (sc.stats.voWords ? ' · VO ' + sc.stats.voWords + 'w' : ''));
  if (sc.coverage != null) L.push('coverage ' + (sc.coverage * 100).toFixed(0) + '% · text-ratio ' + ((sc.textRatio || 0) * 100).toFixed(0) + '%' + (sc.zPlanes != null ? ' · z-planes ' + sc.zPlanes : ''));
  for (const g of (sc.gates || []).slice(0, 6)) L.push('BLOCK ' + String(g).slice(0, 160));
  for (const n of (sc.notes || []).slice(0, 4)) L.push('note  ' + String(n).slice(0, 160));
  return L;
}

async function main() {
  if (!cmd || cmd === 'help') { say(fs.readFileSync(new URL('./docs/llms.txt', import.meta.url), 'utf8')); return; }

  if (cmd === 'validate') {
    const file = positional(0);
    if (!file || file.startsWith('-')) die(2, 'usage: rk validate job.json');
    let job;
    try { job = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); }
    catch (e) { die(2, 'bad json: ' + e.message); }
    const errs = validateJob(job);
    const sch = await schemaErrors(job);
    if (sch.errors && sch.errors.length) errs.push(...sch.errors.map((e) => '[schema] ' + e));
    if (sch.errors === null) errs.push('[schema] UNAVAILABLE — structural checks only (no local schema and the relay did not answer)');
    if (errs.length) die(2, 'INVALID (' + errs.length + '):\n - ' + errs.join('\n - '));
    say({ ok: true, id: job.id, duration: job.duration, tracks: job.timeline?.tracks?.length || 0, schema: sch.source || 'unavailable', look: job.look || null, recipe: job.recipe || null });
    return;
  }

  if (cmd === 'lint') {
    const file = positional(0);
    const withTaste = args.includes('--taste');
    const craftOnly = args.includes('--craft');
    if (!file) die(2, 'usage: rk lint job.json [--craft|--taste]');
    let job;
    try { job = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); }
    catch (e) { die(2, 'bad json: ' + e.message); }
    if (jsonOut) {
      const r = lintJob(job, withTaste);
      say({ id: job.id, ok: r.errors.length === 0, errors: r.errors, warnings: r.warnings, stats: r.stats });
      process.exit(r.errors.length ? 2 : 0);
    }
    const r = lintJob(job, withTaste);
    const lines = [];
    lines.push('rk lint ' + (withTaste ? '(craft + taste)' : '(craft — blocking)') + ' · ' + job.id);
    lines.push('  stats: ' + r.stats.tracks + ' tracks · ' + r.stats.visual + ' visual · ' + r.stats.imagery + ' imagery · ' + r.stats.cuts + ' cuts · ' +
      r.stats.words + ' VO words · ' + r.stats.sfx + ' sfx (' + r.stats.sfxDistinct + ' distinct) · ' + r.stats.z + ' z-planes' +
      ' · coverage ' + (r.stats.coverage * 100).toFixed(0) + '% · text-ratio ' + (r.stats.textRatio * 100).toFixed(0) + '%');
    for (const e of r.errors) lines.push('  x [craft] ' + e.id + ': ' + e.msg);
    for (const w of r.warnings) lines.push('  ! [taste] ' + w.id + ': ' + w.msg);
    lines.push(r.errors.length ? '  FAIL — ' + r.errors.length + ' craft violation(s)' : '  PASS — craft clean' + (r.warnings.length ? ' (' + r.warnings.length + ' taste note(s))' : ''));
    say(lines.join('\n'));
    process.exit(r.errors.length ? 2 : 0);
  }

  if (cmd === 'review') {
    const file = positional(0);
    if (!file) die(2, 'usage: rk review job.json [--taste]');
    let job;
    try { job = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); }
    catch (e) { die(2, 'bad json: ' + e.message); }
    const r = lintJob(job, true);
    const dur = parseDuration(job.duration);
    const s = r.stats;
    let score = 100;
    score -= r.errors.length * 15;
    score -= Math.min(20, r.warnings.length * 5);
    if (dur && s.cuts) {
      const mean = dur / s.cuts;
      if (mean >= 1.5 && mean <= 3.5) score += 4; else score -= 4;
    }
    if (s.sfxDistinct >= 3) score += 3;
    if (s.z >= 2) score += 3;
    if (s.words && dur && (s.words / 2.6 + 0.6) <= dur) score += 2;
    score = Math.max(0, Math.min(100, score));
    const sc = SCORE ? SCORE.scoreJob(job, {}) : null;
    const verdict = r.errors.length ? 'fix the craft gate first' : score >= 85 ? 'strong' : score >= 70 ? 'solid — tighten taste notes' : 'thin — more cuts, sound, depth';
    if (sc) {
      const L = compactScorecard(Object.assign({ id: job.id, coverage: s.coverage, textRatio: s.textRatio, zPlanes: s.z }, sc));
      L.push('lint: ' + r.errors.length + ' craft violation(s), ' + r.warnings.length + ' taste note(s)');
      say(L.join('\n'));
      process.exit(sc.gates.length || r.errors.length ? 2 : 0);
    }
    say({
      id: job.id, score, verdict, ok: r.errors.length === 0,
      craft: r.errors, taste: r.warnings,
      pacing: { durationSeconds: dur, cuts: s.cuts, meanShotSeconds: s.cuts && dur ? +(dur / s.cuts).toFixed(2) : null, voWords: s.words },
      sound: { sfx: s.sfx, distinct: s.sfxDistinct, bgm: !!(((job.audio || {}).bgm) || []).length || (((job.timeline || {}).tracks) || []).some((t) => t.type === 'bgm') },
      depth: { zPlanes: s.z },
      note: 'scores gate at 70 for publish; taste notes are advisory (rk review never auto-picks)'
    });
    process.exit(r.errors.length ? 2 : 0);
  }

  if (cmd === 'recipe') {
    // v13 (C5): recipes were data with no consumer — 14 files, 0 usage. Now
    // the CLI lists, shows and APPLIES them (slots -> timeline skeleton).
    const sub = positional(0);
    const recipesPath = path.resolve(path.dirname(path.resolve(flagValue('--from') || '.')), 'recipes/index.json');
    let recipes = null;
    for (const rel of ['./recipes/index.json', '../recipes/index.json']) {
      try { recipes = JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8')); break; } catch (e) {}
    }
    if (!recipes) die(6, 'recipes/index.json not found (run from the repo, or curl the raw file: .../renderkit/main/recipes/index.json)');
    const list = Array.isArray(recipes) ? recipes : (recipes.recipes || recipes.entries || []);
    if (!sub || sub === '--list') {
      say({ ok: true, count: list.length, recipes: list.map((r) => ({ id: r.id, format: r.format, looks: r.looks, slots: (r.slots || []).length })) });
      return;
    }
    if (sub === '--show') {
      const id = positional(1);
      const r = list.find((x) => x.id === id);
      if (!r) die(2, 'unknown recipe "' + id + '"' + didYouMean(id, list.map((x) => x.id)));
      say(r);
      return;
    }
    if (sub === '--apply') {
      const id = positional(1);
      const out = flagValue('--out') || positional(2);
      const r = list.find((x) => x.id === id);
      if (!r) die(2, 'unknown recipe "' + id + '"' + didYouMean(id, list.map((x) => x.id)));
      const base = {
        id: (out ? path.basename(out).replace(/\.json$/, '') : 'rk-' + id + '-' + Date.now().toString(36)),
        duration: r.craft && r.craft.meanShot ? Math.round(r.slots.length * r.craft.meanShot) : 30,
        output: { aspect: '9:16' },
        recipe: r.id,
        timeline: { tracks: (r.slots || []).map((slot, i) => ({
          type: slot.type || 'text',
          start: slot.window ? slot.window[0] : i * ((r.craft && r.craft.meanShot) || 2),
          end: slot.window ? slot.window[1] : (i + 1) * ((r.craft && r.craft.meanShot) || 2),
          z: slot.z || (i % 3),
          role: undefined
        })) },
        notes: 'recipe ' + r.id + ' skeleton — fill slots, add a look, rk lint before submit'
      };
      for (const tr of base.timeline.tracks) delete tr.role;
      const dest = out ? path.resolve(out) : path.resolve(base.id + '.json');
      fs.writeFileSync(dest, JSON.stringify(base, null, 2) + '\n');
      say({ ok: true, recipe: r.id, file: dest, note: 'skeleton written — fills: ' + (r.slots || []).map((s2) => s2.role).join(', ') + ' — then rk lint / rk review' });
      return;
    }
    die(6, 'usage: rk recipe [--list | --show <id> | --apply <id> --out file.json]');
  }

  if (cmd === 'create') {
    /* v13 (D6): 8 candidates x 6 mutations x 3 generations, scored and ranked.
     * brief -> direct.js (thesis + 6 look axes) -> candidates -> score.js
     * (novelty vs creative/history.json gates the anti-sameness) -> top n
     * written with scorecards. D7: --ambition high raises the novelty bar.
     * D8: the 3 REJECTED runners-up are recorded in <id>.rejected.json. */
    const brief = positional(0);
    if (!brief) die(6, 'usage: rk create "<brief>" [--n 4] [--ambition safe|high] [--duration 30] [--id my-id]');
    if (!DIRECT || !SCORE || !LOOKS) die(6, 'rk create needs the repo checkout (engine/src/direct.js + score.js + looks.js) — standalone CLI cannot generate; run from the repo root');
    const n = Math.max(1, Math.min(8, Number(flagValue('--n')) || 4));
    const ambition = (flagValue('--ambition') === 'high') ? 'high' : 'safe';
    const durWanted = Number(flagValue('--duration')) || 30;
    const baseId = (flagValue('--id') || 'rk-' + String(brief).toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40)).replace(/^-+/, '');
    const thesisOut = DIRECT.directBrief(brief, { seed: 7 }).thesis;
    const pal = Object.keys(LOOKS.PALETTES), typ = Object.keys(LOOKS.TYPES), mot = Object.keys(LOOKS.MOTIONS);
    const tex = Object.keys(LOOKS.TEXTURES), rh = Object.keys(LOOKS.RHYTHMS), snd = Object.keys(LOOKS.SOUNDS);
    // 6 axis perturbations per parent — the mutation operator
    const mutate = (job, i) => {
      const m = JSON.parse(JSON.stringify(job));
      m.look.palette = pal[(i * 5 + 3) % pal.length];
      m.look.type = typ[(i * 3 + 1) % typ.length];
      m.look.motion = mot[(i * 2 + 1) % mot.length];
      m.look.texture = tex[(i + 2) % tex.length];
      m.look.rhythm = rh[(i * 3 + 2) % rh.length];
      m.look.sound = snd[(i + 4) % snd.length];
      m.seed = ((Number(m.seed) || 0) + 977 * (i + 1)) >>> 0;
      return m;
    };
    // generation 0: 8 independently seeded derivations of the brief
    let gen = [];
    for (let i = 0; i < 8; i++) gen.push(DIRECT.suggestJob(brief, { seed: 7 + i * 131, duration: durWanted, id: baseId }));
    const rungs = [];
    for (let g = 0; g < 3; g++) {
      const scored = gen.map((job) => {
        job.ambition = ambition;
        const sc = SCORE.scoreJob(job, {});
        return { job, sc };
      });
      scored.sort((a, b) => (a.sc.gates.length - b.sc.gates.length) || (b.sc.total - a.sc.total));
      rungs.push(...scored);
      const parents = scored.slice(0, 4).map((s) => s.job);
      gen = [];
      for (let p = 0; p < parents.length; p++) for (let m = 0; m < 6; m++) gen.push(mutate(parents[p], p * 6 + m));
      gen = gen.slice(0, 8);
    }
    // final ranking across all rungs (fingerprint-deduped)
    const uniq = new Map();
    for (const r of rungs) {
      const fp = SCORE.fingerprintJob(r.job);
      if (!uniq.has(fp)) uniq.set(fp, r);
    }
    const ranked = [...uniq.values()].sort((a, b) => (a.sc.gates.length - b.sc.gates.length) || (b.sc.total - a.sc.total));
    const top = ranked.slice(0, n);
    const outDir = path.resolve('.');
    const written = [];
    for (let i = 0; i < top.length; i++) {
      const cand = top[i].job;
      cand.id = baseId + '-c' + (i + 1);
      // D8: record 3 REJECTED alternatives (the nearest runners-up)
      const pool = ranked.slice(n);
      const rejectedFps = [];
      for (const r2 of (pool.length >= 3 ? pool : ranked.filter((x) => x !== top[i]))) {
        rejectedFps.push(SCORE.fingerprintJob(r2.job));
        if (rejectedFps.length === 3) break;
      }
      cand.__alternatives = rejectedFps;
      const f = path.join(outDir, cand.id + '.json');
      fs.writeFileSync(f, JSON.stringify(cand, null, 2) + '\n');
      written.push({ file: f, id: cand.id, verdict: top[i].sc.verdict, total: top[i].sc.total, gates: top[i].sc.gates.length, look: cand.look });
    }
    if (ranked.length > n) {
      fs.writeFileSync(path.join(outDir, baseId + '.rejected.json'), JSON.stringify({
        note: 'candidates rejected by rk create (D8 anti-sameness: your winner diverged from all of these)',
        rejected: ranked.slice(n, n + 8).map((r2) => ({ total: r2.sc.total, gates: r2.sc.gates, look: r2.job.look, fingerprint: SCORE.fingerprintJob(r2.job) }))
      }, null, 2) + '\n');
    }
    const winner = top[0];
    const sc = winner.sc;
    if (jsonOut) {
      say({ ok: true, ambition, thesis: thesisOut, candidates: written, rejected: baseId + '.rejected.json',
        winner: { id: winner.job.id, total: sc.total, scores: sc.scores, gates: sc.gates } });
    } else {
      const L = [];
      L.push('rk create — "' + String(brief).slice(0, 70) + '" (ambition ' + ambition + ')');
      L.push('thesis: ' + thesisOut);
      L.push('explored ' + rungs.length + ' candidates over 3 generations (8 seeds x 6 mutations); ' + uniq.size + ' distinct');
      L.push('top ' + top.length + ' written:');
      for (const w of written) L.push('  ' + path.basename(w.file) + ' — ' + w.verdict + ' (' + (w.total * 100).toFixed(0) + '/100, ' + w.gates + ' gate(s)) look ' + Object.values(w.look || {}).join('/'));
      L.push('winner: ' + winner.job.id + ' — novelty ' + (sc.scores.novelty * 10).toFixed(1) + '/10 entropy ' + (sc.scores.entropy * 10).toFixed(1) + '/10 coherence ' + (sc.scores.coherence * 10).toFixed(1) + '/10');
      for (const g of (sc.gates || []).slice(0, 5)) L.push('  BLOCK ' + String(g).slice(0, 150));
      L.push('next: rk lint ' + path.basename(written[0].file) + ' && rk preview ' + path.basename(written[0].file) + ' — then submit the one that survives');
      L.push('rejected: ' + baseId + '.rejected.json');
      say(L.join('\n'));
    }
    process.exit(sc.gates.length ? 2 : 0);
  }

  if (cmd === 'style-transfer') {
    /* v13 (D9): reference image/URL -> a look suggestion. Extracts the dominant
     * palette (ffmpeg rawvideo downscale + frequency bucketing, zero deps),
     * measures noise/contrast, maps to the nearest palette token and suggests
     * texture/type/grain. Print-only by default; --out writes look.json. */
    const src = positional(0);
    if (!src) die(6, 'usage: rk style-transfer <image|url> [--out look.json]');
    const { execFileSync } = req('node:child_process');
    let local = path.resolve(src);
    let cleaned = false;
    if (/^https?:\/\//i.test(src)) {
      const r = await fetch(src, { signal: AbortSignal.timeout(20000) }).catch(() => null);
      if (!r || !r.ok) die(5, 'reference image fetch failed: HTTP ' + (r ? r.status : 'unreachable'));
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 100 || buf.length > 30 * 1024 * 1024) die(2, 'reference image must be 100B..30MB');
      local = path.join(os_tmpdir(), 'rk-style-ref-' + Date.now() + '.img');
      fs.writeFileSync(local, buf);
      cleaned = true;
    }
    if (!fs.existsSync(local)) die(2, 'reference image not found: ' + local);
    // decode 16x16 RGB via ffmpeg, then bucket by quantized color frequency
    const raw = execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', local, '-vf', 'scale=16:16', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { maxBuffer: 8 * 1024 * 1024 });
    if (!raw || raw.length !== 16 * 16 * 3) die(5, 'could not decode the reference image (ffmpeg rawvideo)');
    const px = [];
    let sum = 0, sumSq = 0;
    for (let i = 0; i < raw.length; i += 3) {
      const r8 = raw[i], g8 = raw[i + 1], b8 = raw[i + 2];
      const lum = 0.2126 * r8 + 0.7152 * g8 + 0.0722 * b8;
      sum += lum; sumSq += lum * lum;
      px.push([r8, g8, b8]);
    }
    const meanLum = sum / px.length;
    const variance = Math.max(0, sumSq / px.length - meanLum * meanLum);
    const buckets = new Map();
    for (const [r8, g8, b8] of px) {
      const k = ((r8 >> 5) << 6) | ((g8 >> 5) << 3) | (b8 >> 5); // 8-level quantization
      const cur = buckets.get(k) || { n: 0, r: 0, g: 0, b: 0 };
      cur.n++; cur.r += r8; cur.g += g8; cur.b += b8;
      buckets.set(k, cur);
    }
    const ranked = [...buckets.values()].sort((a, b) => b.n - a.n).slice(0, 5)
      .map((c) => ({ hex: rgbHex(c.r / c.n, c.g / c.n, c.b / c.n), share: c.n / px.length }));
    function rgbHex(r8, g8, b8) { return '#' + [r8, g8, b8].map((v) => Math.round(v).toString(16).padStart(2, '0')).join(''); }
    // map to the nearest PALETTES token by average channel distance on bg+ink+accent
    let bestPal = null, bestD = Infinity;
    for (const [id, pal] of Object.entries(LOOKS ? LOOKS.PALETTES : {})) {
      const palPx = [pal.bg, pal.ink, pal.accent].map(hexToRgb);
      const refPx = [ranked[ranked.length - 1] || ranked[0], ranked[0], ranked[Math.min(1, ranked.length - 1)]].map((c) => hexToRgb(c.hex));
      let d = 0;
      for (let i = 0; i < 3; i++) for (let ch = 0; ch < 3; ch++) d += Math.abs(palPx[i][ch] - refPx[i][ch]);
      if (d < bestD) { bestD = d; bestPal = id; }
    }
    function hexToRgb(h) { const x = String(h || '#000').replace('#', ''); return [parseInt(x.slice(0, 2), 16) || 0, parseInt(x.slice(2, 4), 16) || 0, parseInt(x.slice(4, 6), 16) || 0]; }
    const dark = meanLum < 96;
    const grain = variance > 2600 ? 'analog' : variance > 900 ? 'cinema' : 'clean';
    const highContrast = variance > 2000 && meanLum < 128;
    const suggestion = {
      look: {
        palette: bestPal || (dark ? 'brutalist' : 'papercut'),
        type: highContrast ? 'hormozi' : (dark ? 'ticker' : 'editorial'),
        motion: variance > 1800 ? 'kinetic' : 'smooth',
        texture: grain,
        rhythm: variance > 2000 ? 'trailer' : 'explainer',
        sound: dark ? 'hype' : 'playful'
      },
      referencePalette: ranked,
      measurements: { meanLuminance: Math.round(meanLum), contrastVariance: Math.round(variance), dominantHex: ranked[0].hex },
      vars: { accent: ranked[0].hex, accent2: (ranked[1] || ranked[0]).hex, ink: ranked[ranked.length - 1] ? ranked[ranked.length - 1].hex : ranked[0].hex, bg: dark ? '#0a0c12' : '#f5f0e6' },
      note: 'derived from the reference: palette token = nearest of 12; type/motion/texture from noise (variance ' + Math.round(variance) + '); override anything freely — these are suggestions, not a chain'
    };
    const out = flagValue('--out');
    if (out) {
      fs.writeFileSync(path.resolve(out), JSON.stringify(suggestion, null, 2) + '\n');
    }
    say(out ? { ok: true, written: path.resolve(out), suggestion } : suggestion);
    if (cleaned) try { fs.unlinkSync(local); } catch (e) {}
    return;
  }

  if (cmd === 'critique') {
    /* v13 (E3): a text critique from the report — lets a blind agent judge.
     * Reads a job JSON (pre-submit) or a done/<id>.json (+ visual-report.json
     * sibling if present) and prints <= 40 lines of plain criticism. */
    const file = positional(0);
    if (!file) die(6, 'usage: rk critique <job|done>.json');
    let job;
    try { job = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); }
    catch (e) { die(2, 'bad json: ' + e.message); }
    let report = null;
    for (const cand of ['visual-report.json', path.join(path.dirname(path.resolve(file)), 'visual-report.json')]) {
      try { report = JSON.parse(fs.readFileSync(path.resolve(cand), 'utf8')); break; } catch (e) {}
    }
    if (!SCORE) die(6, 'rk critique needs the repo checkout (engine/src/score.js)');
    const sc = SCORE.scoreJob(job, {});
    const r = lintJob(job, true);
    const L = compactScorecard(Object.assign({
      id: job.id,
      coverage: r.stats.coverage,
      textRatio: r.stats.textRatio,
      zPlanes: r.stats.z
    }, sc));
    if (report) {
      L.push('preview report: coverage ' + ((report.coverage || 0) * 100).toFixed(0) + '% · text-ratio ' + ((report.textRatio || 0) * 100).toFixed(0) + '% · ' + (report.imageryTracks || 0) + ' imagery track(s)');
      for (const g of (report.gates || []).slice(0, 4)) L.push('preview BLOCK ' + String(g).slice(0, 140));
      if ((report.errors || []).length) L.push('page errors: ' + report.errors.slice(0, 3).join(' | ').slice(0, 200));
    } else {
      L.push('no visual-report.json next to the file — run `rk preview` first for frame-level critique');
    }
    for (const e of r.errors.slice(0, 6)) L.push('lint  x ' + e.id + ': ' + String(e.msg).slice(0, 140));
    for (const w of r.warnings.slice(0, 4)) L.push('lint  ! ' + w.id + ': ' + String(w.msg).slice(0, 140));
    if (job.__look) L.push('look: ' + Object.entries(job.__look.tokens || {}).map(([k, v]) => k + '=' + v).join(' · ') + ' (' + Object.values(job.__look.names || {}).join(' / ') + ')');
    if (job.qa && job.qa.checks) L.push('qa: ' + JSON.stringify(job.qa.checks).slice(0, 200));
    if (job.__audioSummary) L.push('audio: ' + JSON.stringify(job.__audioSummary).slice(0, 200));
    L.push(sc.verdict === 'blocked' ? 'fix the BLOCK lines, then rk preview to see it' : sc.verdict === 'strong' ? 'ship it — rk submit' : 'tighten the note lines, re-preview, then submit');
    say(L.slice(0, 40).join('\n'));
    process.exit(sc.gates.length || r.errors.length ? 2 : 0);
  }

  if (cmd === 'variants') {
    const file = positional(0);
    const n = Math.max(2, Math.min(6, Number(flagValue('--n')) || 4));
    if (!file) die(2, 'usage: rk variants job.json [--n 4]');
    let job;
    try { job = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); }
    catch (e) { die(2, 'bad json: ' + e.message); }
    const errs = validateJob(job);
    if (errs.length) die(2, 'INVALID:\n - ' + errs.join('\n - '));
    const LOOKS_TABLE = LOOKS ? {
      palette: Object.keys(LOOKS.PALETTES), type: Object.keys(LOOKS.TYPES), motion: Object.keys(LOOKS.MOTIONS),
      texture: Object.keys(LOOKS.TEXTURES), rhythm: Object.keys(LOOKS.RHYTHMS), sound: Object.keys(LOOKS.SOUNDS)
    } : {
      palette: ['goldwindow', 'ultraviolet', 'brutalist', 'terminalgreen', 'risograph', 'bloodsimple', 'moneymoon', 'sandstorm'],
      type: ['hormozi', 'broadcast', 'monowave', 'editorial', 'stencil'],
      motion: ['punchy', 'kinetic', 'cinematic', 'glitchcut'],
      texture: ['cinema', 'clean', 'analog', 'hologram'],
      rhythm: ['reel', 'explainer', 'trailer', 'documentary'],
      sound: ['documentary', 'hype', 'tense', 'playful']
    };
    const axes = Object.keys(LOOKS_TABLE);
    const pick = (arr, i) => arr[i % arr.length];
    const outFiles = [];
    const dir = path.dirname(path.resolve(file));
    for (let v = 0; v < n; v++) {
      const variant = JSON.parse(JSON.stringify(job));
      variant.id = String(job.id).slice(0, 56).replace(/-v\d+$/, '') + '-v' + (v + 1);
      variant.look = variant.look || {};
      for (const axis of axes) variant.look[axis] = variant.look[axis] || pick(LOOKS_TABLE[axis], v);
      variant.look.palette = LOOKS_TABLE.palette[(v * 3 + 1) % LOOKS_TABLE.palette.length];
      variant.look.sound = LOOKS_TABLE.sound[(v + 1) % LOOKS_TABLE.sound.length];
      variant.look.motion = LOOKS_TABLE.motion[(v + 2) % LOOKS_TABLE.motion.length];
      if (variant.seed != null) variant.seed = (Number(variant.seed) + 977 * (v + 1)) >>> 0;
      const vf = path.join(dir, variant.id + '.json');
      fs.writeFileSync(vf, JSON.stringify(variant, null, 2) + '\n');
      outFiles.push(vf);
    }
    say({ ok: true, from: job.id, n, files: outFiles, note: 'content preserved; look/rhythm/sound/seed re-scored per variant — rk lint each, submit the ones that survive review' });
    return;
  }

  if (cmd === 'preview') {
    const file = positional(0);
    const at = flagValue('--at') || '3,12,27';
    if (!file) die(2, 'usage: rk preview job.json [--at 3,12,27] [--open]');
    let job;
    try { job = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); }
    catch (e) { die(2, 'bad json: ' + e.message); }
    const errs = validateJob(job);
    if (errs.length) die(2, 'INVALID:\n - ' + errs.join('\n - '));
    const token = ghToken();
    const secret = process.env.RK_PREVIEW_SECRET || '';
    const warm = process.env.RK_PREVIEW_URL || '';
    if (warm) {
      const r = await fetch(warm.replace(/\/$/, '') + '/preview', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, secret ? { 'x-rk-preview-secret': secret } : {}),
        body: JSON.stringify({ job, at: at.split(',').map(Number).filter(Number.isFinite) }),
        signal: AbortSignal.timeout(30000)
      });
      const out = await r.json().catch(() => ({}));
      if (r.ok && out.ok) {
        const dir = path.resolve('previews-' + job.id);
        fs.mkdirSync(dir, { recursive: true });
        const files = (out.frames || []).map((f) => {
          const file = path.join(dir, 'f-' + String(f.t).replace('.', '_') + 's.jpg');
          fs.writeFileSync(file, Buffer.from(f.jpgB64, 'base64'));
          return file;
        });
        if (out.report) fs.writeFileSync(path.join(dir, 'visual-report.json'), JSON.stringify(out.report, null, 2) + '\n');
        say({ ok: true, id: job.id, warm: true, frames: files, report: out.report || null, errors: out.errors || [] });
        return;
      }
      if (!jsonOut) console.log('warm host failed (HTTP ' + r.status + (out && out.error ? ' ' + out.error : '') + ') — falling back to the repo workflow');
    }
    if (!token) {
      const relay = RELAY.replace(/\/$/, '');
      const times = at.split(',').map(Number).filter(Number.isFinite);
      const r = await fetch(relay + '/v1/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job, at: times })
      });
      const q = await r.json().catch(() => ({}));
      if (!r.ok) die(5, 'relay preview failed: HTTP ' + r.status + ' ' + (q.error || ''));
      if (q.state === 'ready' && Array.isArray(q.frames) && q.frames.length) {
        const dir = path.resolve('previews-' + job.id);
        fs.mkdirSync(dir, { recursive: true });
        const files = [];
        for (const f of q.frames) {
          let buf = null;
          if (f.jpgB64) buf = Buffer.from(f.jpgB64, 'base64');
          else if (f.url) { const fr = await fetch(f.url); if (fr.ok) buf = Buffer.from(await fr.arrayBuffer()); }
          if (!buf) continue;
          const file = path.join(dir, 'f-' + String(f.t).replace('.', '_') + 's.jpg');
          fs.writeFileSync(file, buf);
          files.push(file);
        }
        if (q.report) fs.writeFileSync(path.join(dir, 'visual-report.json'), JSON.stringify(q.report, null, 2) + '\n');
        say({ ok: true, id: job.id, relay: true, warm: true, renderedInMs: q.renderedInMs, frames: files, report: q.report || null, errors: [] });
        return;
      }
      if (!jsonOut) console.log('preview queued via relay (no PAT needed) — rendering 3-12 frames, ~90s');
      const deadline = Date.now() + 5 * 60 * 1000;
      let out = null;
      while (Date.now() < deadline) {
        await new Promise((res) => setTimeout(res, 4000));
        const sr = await fetch(relay + '/v1/preview/' + encodeURIComponent(job.id));
        const j = await sr.json().catch(() => ({}));
        if (j.state === 'ready') { out = j; break; }
        if (!jsonOut && process.stderr.isTTY) process.stderr.write('.');
      }
      if (!jsonOut && process.stderr.isTTY) process.stderr.write('\n');
      if (!out) die(6, 'preview timed out (~90s expected) — poll ' + (q.index || '/v1/preview/' + job.id));
      const dir = path.resolve('previews-' + job.id);
      fs.mkdirSync(dir, { recursive: true });
      const files = [];
      for (const f of (out.frames || [])) {
        let buf = null;
        if (f.jpgB64) buf = Buffer.from(f.jpgB64, 'base64');
        else if (f.url) { const fr = await fetch(f.url); if (fr.ok) buf = Buffer.from(await fr.arrayBuffer()); }
        if (!buf) continue;
        const file = path.join(dir, 'f-' + String(f.t).replace('.', '_') + 's.jpg');
        fs.writeFileSync(file, buf);
        files.push(file);
      }
      say({ ok: true, id: job.id, relay: true, frames: files, index: out.index, errors: [] });
      return;
    }
    if (JSON.stringify(job).length > 60000) {
      say('NOTE: job payload > 60KB — repository_dispatch may reject it; consider htmlUrl or rk submit');
    }
    const res = await fetch(`https://api.github.com/repos/${REPO}/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ event_type: 'renderkit-preview', client_payload: { job, at } })
    });
    if (res.status === 422) die(2, 'dispatch rejected (422) — job too large for a payload? use htmlUrl');
    if (!res.ok && res.status !== 204) die(5, 'dispatch failed: HTTP ' + res.status + ' ' + (await res.text().catch(() => '')).slice(0, 200));
    const base = `${PAGES}/previews/${encodeURIComponent(job.id)}`;
    if (!jsonOut) process.stdout.write(`preview dispatched — polling ${base}/ `);
    const t0 = Date.now();
    for (;;) {
      if (Date.now() - t0 > 300e3) die(5, 'preview timeout after 5 min — check https://github.com/' + REPO + '/actions (Preview workflow)');
      await new Promise((r) => setTimeout(r, 6000));
      if (!jsonOut) process.stdout.write('.');
      let idx = null;
      try { idx = await (await fetch(`${base}/index.json?t=${Date.now()}`, { cache: 'no-store' })).json(); } catch (e) {}
      if (idx && Array.isArray(idx.frames) && idx.frames.length) {
        const urls = idx.frames.map((f) => `${base}/${f.file}`);
        if (jsonOut) { say({ ok: true, id: job.id, preview: base + '/', frames: urls, errors: idx.errors || [] }); }
        else {
          console.log('\npreviews ready in ' + Math.round((Date.now() - t0) / 1000) + 's:');
          urls.forEach((u) => console.log('  ' + u));
        }
        return;
      }
    }
  }

  if (cmd === 'submit') {
    const file = positional(0);
    if (!file) die(2, 'usage: rk submit job.json');
    let job;
    try { job = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); }
    catch (e) { die(2, 'bad json: ' + e.message); }
    const errs = validateJob(job);
    const sch = await schemaErrors(job);
    if (sch.errors && sch.errors.length) errs.push(...sch.errors.map((e) => '[schema] ' + e));
    if (errs.length) die(2, 'INVALID:\n - ' + errs.join('\n - '));
    const res = await fetch(RELAY + '/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(process.env.RK_RELAY_KEY ? { 'x-relay-key': process.env.RK_RELAY_KEY } : {}) },
      body: JSON.stringify({ job, ...(process.env.RK_RELAY_KEY ? { key: process.env.RK_RELAY_KEY } : {}) })
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 429) die(4, body.error || 'rate limited');
    if (!res.ok) die(2, body.error || 'submit failed: HTTP ' + res.status);
    say(body);
    return;
  }

  if (cmd === 'watch' || cmd === 'get') {
    const id = positional(0);
    if (!id) die(2, 'usage: rk ' + cmd + ' <id>');
    const t0 = Date.now();
    for (;;) {
      if (Date.now() - t0 > 3600e3) die(5, 'timeout after 60 min watching ' + id + ' — poll again later or check the Actions run');
      let d = null;
      try { d = await (await fetch(RELAY + '/v1/jobs/' + id)).json(); } catch (e) {}
      if (!d) { if (cmd === 'get') die(5, 'unreachable'); say({ state: 'unknown', id }); if (jsonOut) process.exit(5); process.exit(0); }
      if (cmd === 'get') {
        if (d.state === 'done') { say({ ok: true, id, download: d.download }); return; }
        if (d.state === 'failed') die(3, 'render failed: ' + (d.note || 'see progress'));
        if (Date.now() - t0 > 3600e3) die(5, 'timeout after 60 min');
      } else if (jsonOut) { say(d); if (d.state === 'done' || d.state === 'failed') process.exit(d.state === 'done' ? 0 : 3); }
      else process.stdout.write(`\r${id}: ${d.stage || '?'} ${Math.round(d.percent || 0)}%${d.etaSec ? ' ~' + d.etaSec + 's' : ''}   `);
      if ((d.state === 'done' || d.state === 'failed') && cmd === 'watch') { if (!jsonOut) process.stdout.write('\n'); process.exit(d.state === 'done' ? 0 : 3); }
      await new Promise((r) => setTimeout(r, 5000));
    }
  }

  if (cmd === 'doctor') {
    /* v13 (E6): no more silent degradation — the doctor now reports the
     * remaining per-IP quota (from the relay's rate-limit headers), whether
     * the farm is armed, and the preview host's auth mode. */
    const out = { node: process.version, relay: null, limits: null, pages: null, indexes: null, token: null, preview: null, farm: null, quota: null };
    try {
      const r = await fetch(RELAY + '/health'); out.relay = r.ok ? 'ok' : 'HTTP ' + r.status;
      const h = r.headers;
      if (h.get('x-ratelimit-remaining-hour')) out.quota = { jobsRemainingThisHour: Number(h.get('x-ratelimit-remaining-hour')) };
      if (r.ok) {
        const j = await r.json().catch(() => ({}));
        out.preview = j.previewHost || null;
        out.rateLimitBackend = j.rateLimit || null;
      }
    } catch (e) { out.relay = 'unreachable'; }
    try { const r = await fetch(RELAY + '/v1/limits'); out.limits = r.ok ? 'ok' : 'HTTP ' + r.status; } catch (e) { out.limits = 'unreachable'; }
    try { const r = await fetch(PAGES + '/done-index.json'); out.indexes = r.ok ? 'ok' : 'HTTP ' + r.status; } catch (e) { out.indexes = 'unreachable'; }
    try { const r = await fetch(PAGES + '/gallery.html'); out.pages = r.ok ? 'ok' : 'HTTP ' + r.status; } catch (e) { out.pages = 'unreachable'; }
    out.token = ghToken() ? 'set (rk preview available)' : 'unset (relay-only: submit/watch/get)';
    out.farm = (process.env.KAGGLE_API_TOKEN || process.env.KAGGLE_USERNAME) ? 'armed (kaggle creds in env)'
      : (fs.existsSync('farm/kaggle.json') ? 'armed (farm/kaggle.json)' : 'not armed (keyless fallbacks only)');
    out.anonFarm = 'cache-first budget: 2 farm jobs/day/IP (cache hits unlimited)';
    out.previewAuth = (process.env.RK_PREVIEW_SECRET || process.env.RK_RELAY_PREVIEW_SECRET) ? 'shared-secret configured' : 'open — set RK_PREVIEW_SECRET on the warm host';
    say(out);
    if (out.relay !== 'ok' || out.indexes !== 'ok') process.exit(1);
    return;
  }

  die(2, 'unknown command: ' + cmd + ' (validate|lint|review|create|recipe|style-transfer|critique|variants|preview|submit|watch|get|doctor)');
}
main().catch((e) => die(5, e.message));
