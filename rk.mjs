#!/usr/bin/env node
import { createRequire } from 'node:module';

// sfx names are checked against the synth registry: an unknown name aborts the
// render ("not a synthable name"), so catch it at lint time instead.
let SFX_NAMES = null;
for (const rel of ['./engine/src/sfx.js', '../engine/src/sfx.js']) {
  try { SFX_NAMES = new Set(Object.keys(createRequire(import.meta.url)(rel).SFX_ONE_SHOTS)); break; } catch (e) {}
}
/* RenderKit v12 CLI — zero dependencies, plain node (>=16).
 *   node rk.mjs validate job.json     # <1s: schema sanity + JS syntax + asset URLs
 *   node rk.mjs preview job.json      # 3 frames @ t=3,12,27s to Pages (~90s, needs a PAT)
 *   node rk.mjs submit job.json       # POST /submit via the relay (no token)
 *   node rk.mjs watch <id>            # poll /v1/jobs/<id>: stage, %, ETA
 *   node rk.mjs get <id>              # the download URL the moment it's done
 *   node rk.mjs doctor               # network + limits check
 * Every command accepts --json for machine-readable output.
 * Exit codes: 0 ok · 2 invalid job · 3 render failed · 4 rate limited · 5 timeout.
 *
 * PREVIEW (v12.4): works with NO relay — repository_dispatch [renderkit-preview]
 * straight to the repo's Actions (needs a PAT in RK_GH_TOKEN / GITHUB_TOKEN /
 * GH_TOKEN with repo access), then polls the Pages JPEGs. --at 3,12,27 picks
 * timestamps (max 12). Output: https://<owner>.github.io/renderkit/previews/<id>/
 */
import fs from 'node:fs';
import path from 'node:path';

const RELAY = process.env.RK_RELAY || 'https://renderkit-relay.coreselfmastery.workers.dev';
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

function validateJob(job) {
  const errs = [];
  if (!job || typeof job !== 'object') return ['job is not an object'];
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(job.id || ''))) errs.push('id must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}');
  if (job.duration !== 'auto' && !(Number(job.duration) > 0)) errs.push('duration must be > 0 or "auto"');
  if (!(job.html || job.htmlUrl || job.timeline)) errs.push('needs html, htmlUrl or timeline');
  if (String(job.html || '').length > 600000) errs.push('html > 600KB');
  if (job.timeline) {
    const dur = Number(job.duration) || 0;
    for (const t of job.timeline.tracks || []) {
      if (t.end != null && Number(t.end) > dur && job.duration !== 'auto')
        errs.push(`track "${t.type}" ends at ${t.end}s > duration ${dur}s`);
      if (/\.(mp4|webm|mov)(\?|$)/i.test(String(t.src || '')) && !/^https?:/i.test(String(t.src || '')))
        errs.push(`relative video src "${t.src}" — use https URLs`);
      if (/^(farm|gen):/i.test(String(t.src || '')) && process.env.RK_RELAY_KEY == null && !process.env.RK_HAS_KEY)
        errs.push('farm:/gen: assets require the keyed tier (RK_RELAY_KEY)');
    }
  }
  if (job.html && /<script[^>]*>/.test(job.html)) {
    try { new Function(job.html.replace(/^[\s\S]*?<script[^>]*>/i, '').replace(/<\/script>[\s\S]*$/i, '')); }
    catch (e) { errs.push('inline JS syntax error: ' + e.message); }
  }
  return errs;
}

/* ---------------------------------------------------------------------------
 * rk lint — v12.4 craft gate + taste advisor. Rules live in skills/rules.json
 * (extracted from skills.html); the engine implements the statically
 * checkable subset. --craft is BLOCKING (exit 2 on violations), --taste adds
 * the advisory set (off by default).
 * ------------------------------------------------------------------------- */
function voText(job) {
  const srcs = (job.audio && job.audio.vo) || [];
  const tl = ((job.timeline || {}).tracks || []).filter((t) => t && t.type === 'vo');
  return srcs.concat(tl).map((t) => String(t.src || t.script || '')).join(' ')
    .replace(/^(kokoro(?:[:@0-9a-z_.+]*)?:|tts(-[a-z-]+)?:|clone:)/ig, ' ');
}
function lintJob(job, withTaste) {
  const E = [], W = [], stats = { tracks: 0, visual: 0, words: 0, sfx: 0, sfxDistinct: 0, cuts: 0, z: 0 };
  const tracks = ((job.timeline || {}).tracks || []).filter(Boolean);
  const dur = job.duration === 'auto' ? null : Number(job.duration) || 0;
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
    const LOOKS = { palette: ['goldwindow','bloodsimple','terminalgreen','papercut','ultraviolet','morningshow','moneymoon','brutalist','botanical','sandstorm','coldsteel','risograph'], type: ['broadcast','editorial','monowave','hormozi','documentary','stencil','handcut','ticker'], motion: ['punchy','smooth','kinetic','cinematic','typewriter','glitchcut'], texture: ['cinema','clean','analog','broadcast','print','hologram'], rhythm: ['reel','documentary','explainer','trailer','lecture'], sound: ['documentary','hype','tense','playful','minimal'] };
    for (const [axis, val] of Object.entries(job.look)) {
      if (!LOOKS[axis]) err('look-tokens', 'look axis "' + axis + '" unknown — palette/type/motion/texture/rhythm/sound (engine/src/looks.js)');
      else if (!LOOKS[axis].includes(val)) err('look-tokens', 'look.' + axis + ' "' + val + '" unknown — valid: ' + LOOKS[axis].join(', '));
    }
  }
  // C4 hook: a visual at ~0 and a sound before 3s
  const visuals = tracks.filter((t) => ['image', 'video', 'text', 'shape', 'counter', 'sticker', 'graphic'].includes(t.type));
  stats.visual = visuals.length;
  if (tracks.length) {
    if (!visuals.some((t) => (Number(t.start) || 0) <= 0.5)) err('hook-three-seconds', 'no visual track starts in the first 0.5s — the hook law needs your strongest visual at the top');
    if (!sfx.some((t) => Number(t.at != null ? t.at : t.start) <= 3) && !(job.audio && job.audio.autoSfx)) err('hook-three-seconds', 'no sfx lands in the first 3s — pair the hook with a hit (sfx:impact/riser)');
  }
  // C6 static holds
  for (const t of visuals) {
    const st = Number(t.start) || 0, en = Number(t.end) || dur || st;
    if (en - st > 6 && !t.kenburns && !t.camera && !t.keyframes && !(t.kinetic && t.kinetic !== 'none') && !(t.style && t.style.kinetic)) {
      err('static-holds', `track "${t.type}" (${st}s-${en}s) holds static for ${Math.round(en - st)}s > 6s — add kenburns / camera / kinetic text`);
    }
  }
  // C7 captions
  if (vo && dur && dur >= 10 && !(job.captions || []).length && !((job.words || []).length) && !(job.speech && job.speech.align !== false)) {
    err('captions-present', 'VO without captions and speech.align is off — captions drive autoSfx + preview marks (skills §1)');
  }
  const caps = job.captions || [];
  for (const c of caps) {
    if (dur && Number(c.end) > dur + 0.05) err('caption-window', `caption "${String(c.text || '').slice(0, 28)}" ends at ${c.end}s > duration ${dur}s`);
    const n = String(c.text || '').trim().split(/\s+/).length;
    if (n > 7) warn('captions-present', `caption "${String(c.text || '').slice(0, 24)}…" chunks ${n} words — 2-5 reads at speed`);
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
    for (const t of tracks) {
      const src = String(t.src || '');
      if (/^sfx:/.test(src) && !SFX_NAMES.has(src.slice(4))) {
        err('sfx-unknown', `sfx "${src}" is not synthable — use one of: ${[...SFX_NAMES].join(', ')}`);
      }
    }
  }
  // C11/12 transitions
  for (const tr of ((job.timeline || {}).transitions) || []) {
    if (tr.at == null || !tr.type) err('transitions-well-formed', 'transition needs at + type');
    else if (dur && tr.at > dur) err('transitions-well-formed', `transition at ${tr.at}s > duration`);
    else if (tr.dur != null && (tr.dur < 0.3 || tr.dur > 0.45)) warn('transition-length', `transition at ${tr.at}s is ${tr.dur}s — 0.3-0.45s reads best (skills §13)`);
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
  // cut stats
  const starts = visuals.map((t) => Number(t.start) || 0).sort((a, b) => a - b);
  stats.cuts = starts.filter((s, i) => i === 0 || s - starts[i - 1] > 0.25).length;
  stats.z = new Set(visuals.map((t) => Number(t.z) || 0)).size;

  if (withTaste) {
    if (visuals.length >= 3 && stats.z < 2) warn('z-depth', 'all visuals share one z plane — 2-3 depth layers separate slideshow from cinema (skills §8)');
    if (tracks.length && !(job.vars || (job.timeline && job.timeline.style) || job.captionsStyle)) warn('look-authored', 'no authored look (palette/type/kinetic style) — token recipes in recipes/ + looks');
    for (const t of tracks.filter((x) => x.type === 'image' && x.search)) {
      const q = String(t.search.query || '');
      if (q && q.split(/\s+/).length < 4) warn('b-roll-literal', `image query "${q}" is too thin — literal subject + setting + lighting (skills §14)`);
    }
    if (stats.sfxDistinct < 3) warn('sfx-variety', `only ${stats.sfxDistinct} distinct sfx — 3+ keeps the sound design from repeating`);
    if (stats.cuts >= 3 && dur) {
      const mean = dur / stats.cuts;
      if (mean > 3.5) warn('cut-rhythm', `mean shot length ${mean.toFixed(1)}s — cuts want 1.5-3.5s (skills §2)`);
    }
    if ((job.output || {}).format === 'gif' && dur && dur > 10) warn('export-fit', 'gif > 10s explodes in size — use webm');
  }
  return { errors: E, warnings: W, stats };
}

function ghToken() {
  return process.env.RK_GH_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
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
    if (errs.length) die(2, 'INVALID:\n - ' + errs.join('\n - '));
    say({ ok: true, id: job.id, duration: job.duration, tracks: job.timeline?.tracks?.length || 0 });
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
    lines.push('  stats: ' + r.stats.tracks + ' tracks · ' + r.stats.visual + ' visual · ' + r.stats.cuts + ' cuts · ' +
      r.stats.words + ' VO words · ' + r.stats.sfx + ' sfx (' + r.stats.sfxDistinct + ' distinct) · ' + r.stats.z + ' z-planes');
    for (const e of r.errors) lines.push('  ✗ [craft] ' + e.id + ': ' + e.msg);
    for (const w of r.warnings) lines.push('  ⚠ [taste] ' + w.id + ': ' + w.msg);
    lines.push(r.errors.length ? '  FAIL — ' + r.errors.length + ' craft violation(s)' : '  PASS — craft clean' + (r.warnings.length ? ' (' + r.warnings.length + ' taste note(s))' : ''));
    say(lines.join('\n'));
    process.exit(r.errors.length ? 2 : 0);
  }

  if (cmd === 'review') {
    // structural review: craft + taste + pacing + a scored verdict, no render.
    // add --preview for 9 frames through the preview loop (PAT required).
    const file = positional(0);
    if (!file) die(2, 'usage: rk review job.json [--taste]');
    let job;
    try { job = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); }
    catch (e) { die(2, 'bad json: ' + e.message); }
    const r = lintJob(job, true);
    const dur = job.duration === 'auto' ? null : Number(job.duration) || 0;
    const s = r.stats;
    // score: craft gate dominates; pacing + sound + coverage fill the rest.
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
    const verdict = r.errors.length ? 'fix the craft gate first' : score >= 85 ? 'strong' : score >= 70 ? 'solid — tighten taste notes' : 'thin — more cuts, sound, depth';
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

  if (cmd === 'variants') {
    /* v12.4: --variants N — four REAL candidates from one brief. The base job's
     * CONTENT (script, b-roll, data) is preserved; each variant re-scores the
     * FORM: distinct look tokens, seed, hook beat jitter, and ( where a look
     * exists} swapped. Variants are written next to the source file as
     * <id>-v1..-v4.json — submit the ones you like. */
    const file = positional(0);
    const n = Math.max(2, Math.min(6, Number(flagValue('--n')) || 4));
    if (!file) die(2, 'usage: rk variants job.json [--n 4]');
    let job;
    try { job = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')); }
    catch (e) { die(2, 'bad json: ' + e.message); }
    const errs = validateJob(job);
    if (errs.length) die(2, 'INVALID:\n - ' + errs.join('\n - '));
    const LOOKS = {
      palette: ['goldwindow', 'ultraviolet', 'brutalist', 'terminalgreen', 'risograph', 'bloodsimple', 'moneymoon', 'sandstorm'],
      type: ['hormozi', 'broadcast', 'monowave', 'editorial', 'stencil'],
      motion: ['punchy', 'kinetic', 'cinematic', 'glitchcut'],
      texture: ['cinema', 'clean', 'analog', 'hologram'],
      rhythm: ['reel', 'explainer', 'trailer', 'documentary'],
      sound: ['documentary', 'hype', 'tense', 'playful']
    };
    const axes = Object.keys(LOOKS);
    const pick = (arr, i) => arr[i % arr.length];
    const outFiles = [];
    const dir = path.dirname(path.resolve(file));
    for (let v = 0; v < n; v++) {
      const variant = JSON.parse(JSON.stringify(job));
      variant.id = String(job.id).slice(0, 56).replace(/-v\d+$/, '') + '-v' + (v + 1);
      variant.look = variant.look || {};
      for (const axis of axes) variant.look[axis] = variant.look[axis] || pick(LOOKS[axis], v);
      variant.look.palette = LOOKS.palette[(v * 3 + 1) % LOOKS.palette.length];
      variant.look.sound = LOOKS.sound[(v + 1) % LOOKS.sound.length];
      variant.look.motion = LOOKS.motion[(v + 2) % LOOKS.motion.length];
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
    const warm = process.env.RK_PREVIEW_URL || '';
    if (warm) {
      // warm host (engine/preview-server.js on Fly) — ~1-3s frames
      const r = await fetch(warm.replace(/\/$/, '') + '/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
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
        say({ ok: true, id: job.id, warm: true, frames: files, errors: out.errors || [] });
        return;
      }
      if (!jsonOut) console.log('warm host failed (HTTP ' + r.status + ') — falling back to the repo workflow');
    }
    if (!token) {
      // v12.5: tokenless preview through the relay. The relay writes
      // previews/<id>.json with its own token; preview.yml renders the frames.
      const relay = (process.env.RK_RELAY_URL || 'https://renderkit-relay.coreselfmastery.workers.dev').replace(/\/$/, '');
      const times = at.split(',').map(Number).filter(Number.isFinite);
      const r = await fetch(relay + '/v1/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job, at: times })
      });
      const q = await r.json().catch(() => ({}));
      if (!r.ok) die(5, 'relay preview failed: HTTP ' + r.status + ' ' + (q.error || ''));
      // warm host fast path: frames may arrive INLINE in this very response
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
        say({ ok: true, id: job.id, relay: true, warm: true, renderedInMs: q.renderedInMs, frames: files, errors: [] });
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
        // two frame shapes: {t, url} (Pages) or {t, jpgB64} (warm host, KV-cached)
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
    // 1) fire the preview workflow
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
    // 2) poll the Pages JPEGs (index.json lands with the frames)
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
    const out = { node: process.version, relay: null, pages: null, indexes: null, token: null, preview: null };
    try { const r = await fetch(RELAY + '/health'); out.relay = r.ok ? 'ok' : 'HTTP ' + r.status; } catch (e) { out.relay = 'unreachable'; }
    try { const r = await fetch(RELAY + '/v1/limits'); out.limits = r.ok ? 'ok' : 'HTTP ' + r.status; } catch (e) { out.limits = 'unreachable'; }
    try { const r = await fetch(PAGES + '/done-index.json'); out.indexes = r.ok ? 'ok' : 'HTTP ' + r.status; } catch (e) { out.indexes = 'unreachable'; }
    try { const r = await fetch(PAGES + '/gallery.html'); out.pages = r.ok ? 'ok' : 'HTTP ' + r.status; } catch (e) { out.pages = 'unreachable'; }
    out.token = ghToken() ? 'set (rk preview available)' : 'unset (relay-only: submit/watch/get)';
    out.preview = ghToken() ? 'rk preview -> ' + REPO + ' Actions' : 'needs RK_GH_TOKEN';
    say(out);
    if (out.relay !== 'ok' || out.indexes !== 'ok') process.exit(1);
    return;
  }

  die(2, 'unknown command: ' + cmd + ' (validate|preview|submit|watch|get|doctor)');
}
main().catch((e) => die(5, e.message));
