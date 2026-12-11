#!/usr/bin/env node
'use strict';

/**
 * preflight-job.js — RenderKit v10 fast offline job & creative-code validator.
 *
 *   node engine/preflight-job.js <job.json> [--strict] [--browser] [--json]
 *
 * Catches in <0.2s (before pushing to GitHub Actions):
 *   1. Schema & job spec errors (using run-job validate(), supports duration:"auto")
 *   2. Inline HTML <script> JS syntax errors (vm.Script with line/col + snippet)
 *   3. Common Canvas2D / WebGL API typos (e.g. ctx.lineWidth(3) -> property, not fn)
 *   4. Invalid sfx:<name>, bgm:<name>, sfx://<name>, kokoro:, clone:, gen: refs + fuzzy hints
 *   5. Audio-first pacing warnings (VO cutoff vs numeric duration, word-tick spam, static hints)
 *   6. Optional --browser: real 3-frame Playwright smoke render check
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const os = require('os');
const { validate, loadJob } = require(path.join(__dirname, 'run-job'));
const { parseDuration, isAutoDuration } = require('./src/util');
const { listNames } = require('./src/sfx');
const { parseKokoroSrc } = require('./src/speech');
const { prepareTimeline } = require('./src/timeline-prep');
const { preflight: browserPreflight, outputSpec } = require('./src/render');
const { computeAudioDSP } = require('./src/audio-dsp');

function editDist(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
  }
  return dp[m][n];
}

function closest(target, candidates) {
  let best = null, bestD = 99;
  const t = String(target || '').toLowerCase();
  for (const c of candidates) {
    const d = editDist(t, c.toLowerCase());
    if (d < bestD) { bestD = d; best = c; }
  }
  return bestD <= 4 ? best : null;
}

function extractInlineScripts(html) {
  const scripts = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  let idx = 0;
  while ((m = re.exec(html)) !== null) {
    idx++;
    const attrs = m[1] || '';
    const body = m[2] || '';
    if (!body.trim()) continue;
    const typeM = /type\s*=\s*['"]?([^\s'">]+)/i.exec(attrs);
    const type = typeM ? typeM[1].toLowerCase() : 'text/javascript';
    if (type.includes('json') || type === 'importmap') continue;
    const isModule = type === 'module';
    const prefix = html.slice(0, m.index).split(/\r?\n/).length;
    scripts.push({ idx, isModule, lineOffset: prefix, body });
  }
  return scripts;
}

const CANVAS_PROP_FOOTGUNS = [
  'lineWidth', 'fillStyle', 'strokeStyle', 'font', 'globalAlpha',
  'globalCompositeOperation', 'textAlign', 'textBaseline',
  'shadowBlur', 'shadowColor', 'shadowOffsetX', 'shadowOffsetY',
  'lineCap', 'lineJoin', 'miterLimit'
];

function checkHtmlScripts(html, errors, warnings) {
  const scripts = extractInlineScripts(html);
  for (const sc of scripts) {
    let code = sc.body;
    if (sc.isModule) {
      code = code
        .replace(/^\s*import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?/gm, '')
        .replace(/^\s*import\s+['"][^'"]+['"];?/gm, '')
        .replace(/^\s*export\s+default\s+/gm, '')
        .replace(/^\s*export\s+(?=(async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, '');
    }
    try {
      new vm.Script(code, { filename: 'html-script-' + sc.idx + '.js' });
    } catch (e) {
      const m = /:(\d+)/.exec(String(e.stack || ''));
      const relLine = m ? Number(m[1]) : 1;
      const lines = sc.body.split(/\r?\n/);
      const snippet = (lines[relLine - 1] || '').trim().slice(0, 120);
      errors.push('html <script #' + sc.idx + '> syntax error at script line ' + relLine + ' (HTML line ~' + (sc.lineOffset + relLine - 1) + '): ' + e.message + (snippet ? ' — near: `' + snippet + '`' : ''));
    }
    for (const prop of CANVAS_PROP_FOOTGUNS) {
      const rx = new RegExp('\\.' + prop + '\\s*\\(', 'g');
      if (rx.test(sc.body)) {
        errors.push('html <script #' + sc.idx + '>: Canvas2D `.' + prop + '(...)` called as function — `' + prop + '` is a property setter (`ctx.' + prop + ' = ...`), this throws TypeError at render time');
      }
    }
  }
  const lower = html.toLowerCase();
  if (scripts.length && !/renderkit|window\.rk|\brk\.|@keyframes|gsap|anime|svg|video/i.test(lower)) {
    warnings.push('html has scripts without referencing window.renderkit / rk.* / @keyframes / GSAP — verify animation is driven by virtual time (rk.time) so frames are not static');
  }
}

function listPackSfx() {
  for (const dir of ['/opt/rk-sfx', path.resolve(__dirname, '../sfx-pack')]) {
    if (fs.existsSync(dir)) {
      return fs.readdirSync(dir).filter((f) => /\.(wav|mp3|ogg)$/i.test(f)).map((f) => f.replace(/\.[^.]+$/, ''));
    }
  }
  return null;
}

function estimateVoEnd(job) {
  let maxEnd = 0;
  const check = (arr) => {
    for (const t of arr || []) {
      if (!t || typeof t.src !== 'string') continue;
      const st = Number(t.start) || 0;
      let text = null, speed = 1;
      if (/^kokoro:/i.test(t.src)) {
        const k = parseKokoroSrc(t.src);
        if (k) { text = k.text; speed = k.speed || 1; }
      } else if (/^tts:/i.test(t.src)) {
        text = t.src.slice(4);
      } else if (/^clone:/i.test(t.src)) {
        const idx = t.src.lastIndexOf('@');
        text = idx > 6 ? t.src.slice(6, idx) : t.src.slice(6);
      }
      if (text) {
        const sec = Math.max(0.6, (text.trim().length / 13.5) / Math.max(0.5, speed));
        if (st + sec > maxEnd) maxEnd = st + sec;
      }
    }
  };
  check(job.audio && job.audio.vo);
  check(((job.timeline || {}).tracks || []).filter((t) => t && t.type === 'vo'));
  return maxEnd;
}

function collectSrcRefs(job) {
  const refs = [];
  const A = job.audio || {};
  (A.vo || []).forEach((t, i) => t && t.src && refs.push({ where: 'audio.vo[' + i + ']', kind: 'vo', src: t.src }));
  (A.bgm || []).forEach((t, i) => t && t.src && refs.push({ where: 'audio.bgm[' + i + ']', kind: 'bgm', src: t.src }));
  (A.sfx || []).forEach((t, i) => t && t.src && refs.push({ where: 'audio.sfx[' + i + ']', kind: 'sfx', src: t.src }));
  if (A.autoSfx && A.autoSfx.src) refs.push({ where: 'audio.autoSfx', kind: 'sfx', src: A.autoSfx.src });
  (job.assets || []).forEach((a, i) => a && a.url && refs.push({ where: 'assets[' + i + ']', kind: 'asset', src: a.url }));
  (job.layers || []).forEach((l, i) => l && l.src && refs.push({ where: 'layers[' + i + ']', kind: 'layer', src: l.src }));
  ((job.timeline || {}).tracks || []).forEach((tr, i) => {
    if (!tr || !tr.src) return;
    refs.push({ where: 'timeline.tracks[' + i + '] (' + tr.type + ')', kind: tr.type, src: tr.src });
  });
  return refs;
}

async function preflightJob({ job, jobDir, strict = false, browser = false }) {
  const errors = [];
  const warnings = [];
  const assetIds = new Set((job && Array.isArray(job.assets) ? job.assets : []).map((a) => a && a.id).filter(Boolean));

  // 1. Core schema validation
  try {
    validate(job);
  } catch (e) {
    String(e.message || e).replace(/^invalid job:\s*/i, '').split(/\n\s*-\s*/).filter(Boolean).forEach((msg) => errors.push(msg.trim()));
  }

  // 2. HTML syntax + Canvas API footgun scan
  if (typeof job.html === 'string' && job.html.trim()) {
    checkHtmlScripts(job.html, errors, warnings);
  }

  // 3. Sound / Kokoro / Gen / Local file catalog validation
  const synth = listNames();
  const packSfx = listPackSfx();
  for (const r of collectSrcRefs(job)) {
    const s = String(r.src).trim();
    if (/^(sfx|synth):/i.test(s) && !/^sfx:\/\//i.test(s)) {
      const name = s.split(':').slice(1).join(':').trim().toLowerCase();
      if (!synth.sfx.includes(name)) {
        const hint = closest(name, synth.sfx);
        errors.push(r.where + ': unknown synth SFX "' + s + '"' + (hint ? ' (did you mean "sfx:' + hint + '"?)' : '') + ' — valid: ' + synth.sfx.join(', '));
      }
    } else if (/^bgm:/i.test(s)) {
      const name = s.slice(4).trim().toLowerCase();
      if (!synth.bgm.includes(name)) {
        const hint = closest(name, synth.bgm);
        errors.push(r.where + ': unknown synth BGM "' + s + '"' + (hint ? ' (did you mean "bgm:' + hint + '"?)' : '') + ' — valid: ' + synth.bgm.join(', '));
      }
    } else if (/^sfx:\/\//i.test(s)) {
      const name = s.slice(6).trim().toLowerCase();
      if (packSfx && packSfx.length && !packSfx.some((x) => x.toLowerCase() === name || x.toLowerCase().startsWith(name))) {
        const hint = closest(name, packSfx);
        errors.push(r.where + ': unknown baked pack SFX "' + s + '"' + (hint ? ' (closest: "sfx://' + hint + '")' : ''));
      }
    } else if (/^clone:/i.test(s)) {
      warnings.push(r.where + ': voice cloning (clone:) is disabled (premade voices only) — RenderKit auto-converts this to fast CPU kokoro:af_heart:');
    } else if (/^kokoro:/i.test(s)) {
      if (!parseKokoroSrc(s)) {
        errors.push(r.where + ': invalid kokoro:<voice>[@speed]:<text> spec — missing text');
      }
    } else if (!/^(https?:|data:|tts:|ai:|gen:|farm:|\/opt\/)/i.test(s) && !assetIds.has(s)) {
      const cand = path.isAbsolute(s) ? s : path.resolve(jobDir || '.', s);
      if (!fs.existsSync(cand)) {
        warnings.push(r.where + ': local file not found at ' + s + ' (ok if generated on container/repo root)');
      }
    }
  }

  // 4. Audio-first & UX advisories
  const isGraphic = job.output && job.output.kind === 'graphic';
  const autoDur = isAutoDuration(job.duration);
  const numDur = (!autoDur && job.duration != null) ? (() => { try { return parseDuration(job.duration); } catch (e) { return null; } })() : null;
  if (!isGraphic) {
    const estVo = estimateVoEnd(job);
    const fit = !!(job.autoDuration || (job.speech && job.speech.fitDuration));
    if (estVo > 0 && numDur != null && !fit && estVo + 0.35 > numDur) {
      warnings.push('estimated VO narration (~' + estVo.toFixed(1) + 's) likely exceeds numeric duration (' + numDur + 's) — use "duration": "auto" or "speech.fitDuration": true so trailing words never cut off');
    }
    const as = job.audio && job.audio.autoSfx;
    if (as && as.per === 'word' && ((numDur && numDur > 15) || estVo > 15)) {
      warnings.push('audio.autoSfx per="word" on >15s video can feel repetitive — prefer per="caption" (volume 0.14..0.2) or beat-synced atWord/atSentence SFX cues');
    }
  }


  // 4b. Visual-to-script coherence, layout overlap & motion density checks
  if (!isGraphic && job.timeline && Array.isArray(job.timeline.tracks)) {
    const trs = job.timeline.tracks;
    const seenPrompts = new Map();
    const fgBoxes = [];
    trs.forEach((tr, idx) => {
      if (!tr || typeof tr !== "object") return;
      const pr = (tr.gen && (tr.gen.prompt || tr.gen.text)) || (tr.search && tr.search.query) || "";
      if (pr) {
        const clean = String(pr).toLowerCase().trim();
        if (/^(?:.*\bcinematic b-roll\b|.*\bultra detailed\b)/i.test(clean) && clean.split(/\s+/).length <= 8) {
          warnings.push("timeline.tracks[" + idx + "] visual query/prompt is generic (\"" + String(pr).slice(0, 50) + "\") — describe concrete physical subjects & camera framing matched to the spoken narration");
        }
        seenPrompts.set(clean, (seenPrompts.get(clean) || 0) + 1);
      }
      if (tr.type === "image" && tr.kenburns === false && (!Array.isArray(tr.keyframes) || tr.keyframes.length < 2)) {
        const st = Number(tr.start) || 0, en = Number(tr.end);
        if (Number.isFinite(en) && en - st > 7) {
          warnings.push("timeline.tracks[" + idx + "] holds a static image for " + (en - st).toFixed(1) + "s with kenburns=false — enable kenburns or shorten beat to <=6s to avoid QA freeze penalty");
        }
      }
      if ((tr.type === "text" || tr.type === "counter") && !tr.allowOverlap) {
        const s = tr.style || {};
        const x = Number(s.x != null ? s.x : 0.5);
        const y = Number(s.y != null ? s.y : 0.5);
        const st = Number(tr.start) || 0;
        const en = typeof tr.end === "number" ? tr.end : (numDur || 60);
        fgBoxes.push({ idx, type: tr.type, x, y, st, en });
      }
    });
    for (const [pr, count] of seenPrompts.entries()) {
      if (count >= 3) warnings.push("same visual prompt/query repeated " + count + " times (\"" + pr.slice(0, 40) + "\") — give each beat a distinct concrete visual");
    }
    for (let i = 0; i < fgBoxes.length; i++) {
      for (let j = i + 1; j < fgBoxes.length; j++) {
        const a = fgBoxes[i], b = fgBoxes[j];
        const tOv = Math.min(a.en, b.en) - Math.max(a.st, b.st);
        if (tOv > 0.25 && Math.abs(a.x - b.x) < 0.32 && Math.abs(a.y - b.y) < 0.14) {
          warnings.push("timeline.tracks[" + a.idx + "] (" + a.type + ") & tracks[" + b.idx + "] (" + b.type + ") share y=" + a.y.toFixed(2) + " — auto-stacked at compile time, consider spacing vertically");
        }
      }
    }
  }
  (job.assets || []).forEach((a, i) => {
    if (a && typeof a.url === "string" && /^ai:/i.test(a.url)) {
      const p = a.url.slice(3).trim();
      if (p.split(/\s+/).length < 4) warnings.push("assets[" + i + "] ai: prompt is very short (\"" + p + "\") — add specific subject, lighting, framing & setting");
    }
  });

  // 5. Optional Playwright 3-frame smoke test
  if (browser && !errors.length && !isGraphic) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-preflight-'));
    try {
      const workJob = JSON.parse(JSON.stringify(job));
      if (isAutoDuration(workJob.duration)) workJob.duration = Math.max(4, estimateVoEnd(workJob) + 0.5);
      const spec = outputSpec(workJob);
      const dur = parseDuration(workJob.duration) || 6;
      const html = workJob.html || (workJob.timeline ? (await prepareTimeline({ job: workJob, tmpDir, jobDir: jobDir || '.', log: () => {} })).html : '');
      const dsp = await computeAudioDSP({ job: workJob, dur, fps: spec.fps, jobDir: jobDir || '.', log: () => {} });
      await browserPreflight({
        job: workJob, spec, html, duration: dur, fps: spec.fps,
        extra: { audio: dsp, viewport: spec.viewport, sfxNames: [] },
        log: (m) => console.log('[browser] ' + m)
      });
    } catch (e) {
      errors.push('browser preflight failed: ' + (e && e.message ? e.message : String(e)));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  return { ok: errors.length === 0 && (!strict || warnings.length === 0), errors, warnings };
}

async function main() {
  const argv = process.argv.slice(2);
  let target = null, strict = false, browser = false, asJson = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--job') target = argv[++i];
    else if (a === '--strict') strict = true;
    else if (a === '--browser') browser = true;
    else if (a === '--json') asJson = true;
    else if (a === '--help' || a === '-h') {
      console.log('usage: node engine/preflight-job.js <job.json> [--strict] [--browser] [--json]');
      return;
    } else if (!a.startsWith('-') && !target) target = a;
  }
  if (!target) {
    console.error('usage: node engine/preflight-job.js <job.json> [--strict] [--browser] [--json]');
    process.exit(1);
  }
  const { job, file } = await loadJob(target);
  const res = await preflightJob({ job, jobDir: file ? path.dirname(file) : process.cwd(), strict, browser });
  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log('[preflight] ' + (job.id || target) + ' — ' + (res.ok ? 'PASS' : 'FAIL') + ' (' + res.errors.length + ' error(s), ' + res.warnings.length + ' warning(s))');
    res.errors.forEach((e) => console.log('  ERROR: ' + e));
    res.warnings.forEach((w) => console.log('  WARN:  ' + w));
  }
  process.exit(res.ok ? 0 : 1);
}

if (require.main === module) {
  main().catch((e) => {
    console.error('[preflight] fatal: ' + (e && e.message || e));
    process.exit(1);
  });
}

module.exports = { preflightJob, checkHtmlScripts, extractInlineScripts };
