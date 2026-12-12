#!/usr/bin/env node
'use strict';

/**
 * preview-frames.js — v12.4 fast preview renderer (the ~90s Pages preview).
 *
 *   node engine/preview-frames.js --job <path|url> --out DIR [--at 3,12,27] [--max 1280]
 *
 * ONE Chromium instance loads the job's HTML once, then steps virtual time to
 * each requested timestamp and screenshots a JPEG — 3 frames typically land
 * in 6-12s on a runner. Output:
 *   DIR/f-<t>s.jpg    one JPEG per timestamp
 *   DIR/index.json    { id, times, frames: [{t, file, bytes}], generatedAt }
 *
 * This is the preview layer behind `rk preview` and the preview.yml workflow:
 * commit to docs/previews/<id>/ -> Pages deploy -> CDN JPEGs, zero infra
 * beyond the repo itself. The full render farm stays untouched.
 */

const fs = require('fs');
const path = require('path');
const { VIRTUAL_RUNTIME, RK_HELPERS, bootstrapScript } = require('./src/runtime');
const { outputSpec } = require('./src/render');
const { safeFetch } = require('./src/util');

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--job') out.job = argv[++i];
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--at') out.at = argv[++i];
    else if (a === '--max') out.max = argv[++i];
    else if (a === '--settle') out.settle = argv[++i];
    else throw new Error('unknown arg: ' + a);
  }
  if (!out.job) throw new Error('--job is required');
  if (!out.out) throw new Error('--out is required');
  return out;
}

async function loadJob(src) {
  if (/^https?:\/\//i.test(src)) {
    const res = await safeFetch(src, { timeoutMs: 20000, maxBytes: 4 * 1024 * 1024 });
    if (!res.ok) throw new Error('job URL fetch failed: HTTP ' + res.status);
    return JSON.parse(await res.text());
  }
  return JSON.parse(fs.readFileSync(path.resolve(src), 'utf8'));
}

async function main() {
  const args = parseArgs(process.argv);
  const job = await loadJob(args.job);
  if (!job || typeof job !== 'object' || !(job.html || job.htmlUrl || job.timeline)) {
    throw new Error('job needs html, htmlUrl or timeline');
  }
  // v13 (B6): preview must SEE the look — applyLook (palette/type/motion/texture
  // axes) ran only in run-job.js, so previewed jobs rendered without their
  // tokens and the agent iterated against frames that lied about the render.
  if (job.look) {
    const { applyLook } = require('./src/looks');
    job = applyLook(job);
  }
  if (job.timeline && !job.html) {
    // timeline jobs: compile exactly like the render does
    const { compileTimeline } = require('./src/timeline');
    const { extractTimelineAudioTracks } = require('./src/timeline-prep');
    try { extractTimelineAudioTracks(job); } catch (e) {}
    job.html = compileTimeline(job, { media: {} });
  }
  if (!job.html && job.htmlUrl) {
    const res = await safeFetch(job.htmlUrl, { timeoutMs: 20000, maxBytes: 8 * 1024 * 1024 });
    if (!res.ok) throw new Error('htmlUrl fetch failed: HTTP ' + res.status);
    job.html = await res.text();
  }
  let html = job.html;
  if (job.baseUrl) {
    const base = '<base href="' + String(job.baseUrl).replace(/"/g, '&quot;') + '">';
    if (/<head[^>]*>/i.test(html)) html = html.replace(/<head([^>]*)>/i, '<head$1>' + base);
    else html = base + html;
  }

  const spec = outputSpec(job);
  const dur = Number(job.duration);
  const duration = Number.isFinite(dur) && dur > 0 ? dur : 6;
  // scale the viewport down for a fast preview (keep the aspect ratio exact)
  const maxW = Math.max(320, Math.min(Number(args.max) || 1280, 1920));
  const k = Math.min(1, maxW / spec.viewport.w);
  const vw = Math.round(spec.viewport.w * k);
  const vh = Math.round(spec.viewport.h * k);

  let times = String(args.at || '3,12,27')
    .split(',')
    .map((s) => Number(String(s).trim().replace(/s$/, '')))
    .filter((t) => Number.isFinite(t) && t >= 0)
    .slice(0, 12);
  if (!times.length) times = [3, 12, 27];
  times = times.map((t) => Math.min(t, Math.max(0, duration - 0.05))).sort((a, b) => a - b);
  times = [...new Set(times.map((t) => Math.round(t * 100) / 100))];

  const outDir = path.resolve(args.out);
  fs.mkdirSync(outDir, { recursive: true });

  const { chromium } = require('playwright');
  const browser = await chromium.launch({
    args: [
      '--force-color-profile=srgb', '--hide-scrollbars', '--mute-audio',
      '--disable-dev-shm-usage', '--enable-unsafe-swiftshader'
    ]
  });
  const t0 = Date.now();
  const frames = [];
  const errors = [];
  try {
    const context = await browser.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: 1 });
    await context.addInitScript(VIRTUAL_RUNTIME);
    await context.addInitScript(RK_HELPERS);
    const previewPayload = {
      job: Object.assign({}, job, { html: undefined }),
      // bootstrapScript maps assets[] itself — pass the RAW array through
      assets: Array.isArray(job.assets) ? job.assets : [],
      fps: spec.fps, duration, vars: job.vars || {}, words: job.words || [],
      preview: true
    };
    await context.addInitScript(bootstrapScript(previewPayload, { audio: null, viewport: { w: vw, h: vh }, sfxNames: [] }));
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    await page.setContent(html, { waitUntil: 'load', timeout: 60000 });
    const settle = Math.max(150, Math.min(Number(args.settle || 500), 5000));
    await page.evaluate((ms) => new Promise((r) => (window.__RK__ && window.__RK__.realTimeout ? window.__RK__.realTimeout : setTimeout)(r, ms)), settle);

    for (const t of times) {
      await page.evaluate(async (t2) => { await window.__RK__.setTime(t2); }, t);
      const file = 'f-' + String(t).replace('.', '_') + 's.jpg';
      const buf = await page.screenshot({ type: 'jpeg', quality: 88, animations: 'allow', caret: 'hide', timeout: 30000 });
      fs.writeFileSync(path.join(outDir, file), buf);
      frames.push({ t, file, bytes: buf.length });
      console.log('frame t=' + t + 's -> ' + file + ' (' + Math.round(buf.length / 1024) + ' KB)');
    }
  } finally {
    await browser.close().catch(() => {});
  }

  const index = {
    id: job.id || path.basename(outDir),
    generatedAt: new Date().toISOString(),
    durationSeconds: duration,
    aspect: spec.aspect,
    viewport: { w: vw, h: vh },
    times,
    frames,
    errors: errors.slice(0, 5)
  };
  fs.writeFileSync(path.join(outDir, 'index.json'), JSON.stringify(index, null, 2) + '\n');

  // ---- v13 (C10): visual-report.json — the compact report agents act on ----
  const report = visualReport(job, { duration, times, frames, errors, vw, vh });
  fs.writeFileSync(path.join(outDir, 'visual-report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log('visual report -> visual-report.json (coverage ' + (report.coverage * 100).toFixed(0) +
    '%, text-ratio ' + (report.textRatio * 100).toFixed(0) + '%, ' + report.zPlanes + ' z-planes)');
  console.log('preview done: ' + frames.length + ' frame(s) in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's' +
    (errors.length ? ' — ' + errors.length + ' page error(s) (first: ' + String(errors[0]).slice(0, 120) + ')' : ''));
}

/**
 * v13 (C10) — the preview's verdict, same numbers the craft gate uses:
 * coverage, text-ratio, z-planes, look tokens, device mix, audio summary.
 * Written next to the frames so `rk critique` can judge without a re-render.
 */
function visualReport(job, info) {
  const tracks = ((job.timeline || {}).tracks || []).filter(Boolean);
  const VIS = ['image', 'video', 'text', 'shape', 'counter', 'sticker', 'graphic', 'scene3d'];
  const IMG = ['image', 'video', 'graphic', 'scene3d'];
  const visuals = tracks.filter((t) => VIS.includes(t.type));
  const imagery = visuals.filter((t) => IMG.includes(t.type));
  const dur = info.duration || 0;
  // imagery union across [0, dur] — classic interval merge, not naive overlap math
  const spans = imagery
    .map((t) => [Math.max(0, Number(t.start) || 0), Math.min(dur, t.end != null ? Number(t.end) : dur)])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  let covered = 0;
  let curS = null, curE = null;
  for (const [s, e] of spans) {
    if (curS == null) { curS = s; curE = e; }
    else if (s <= curE) { curE = Math.max(curE, e); }
    else { covered += curE - curS; curS = s; curE = e; }
  }
  if (curS != null) covered += curE - curS;
  const coverage = dur > 0 ? Math.max(0, Math.min(1, covered / dur)) : 0;
  const textish = visuals.filter((t) => ['text', 'counter', 'sticker'].includes(t.type)).length;
  const textRatio = visuals.length ? Number((textish / visuals.length).toFixed(3)) : 0;
  const sfx = ((job.audio && job.audio.sfx) || []).concat(tracks.filter((t) => t.type === 'audio'));
  const vo = ((job.audio && job.audio.vo) || []).concat(tracks.filter((t) => t.type === 'vo'));
  const deviceMix = visuals.reduce((acc, t) => { acc[t.type] = (acc[t.type] || 0) + 1; return acc; }, {});
  return {
    id: job.id || null,
    generatedAt: new Date().toISOString(),
    viewport: { w: info.vw || null, h: info.vh || null, durationSeconds: dur },
    look: (job.__look && job.__look.tokens) || job.look || null,
    lookNames: (job.__look && job.__look.names) || null,
    recipe: job.recipe || null,
    durationSeconds: dur,
    sampledTimes: info.times,
    frames: (info.frames || []).map((f) => ({ t: f.t, bytes: f.bytes })),
    coverage, // imagery-covered share of duration (B2 rule: >= 0.30 for >=15s jobs)
    textRatio, // text/counter/sticker share of visuals (B2 rule: <= 0.70)
    zPlanes: new Set(visuals.map((t) => Number(t.z) || 0)).size,
    deviceMix,
    imageryTracks: imagery.length,
    visualTracks: visuals.length,
    audio: {
      bgm: !!(((job.audio || {}).bgm || []).length || tracks.some((t) => t.type === 'bgm')),
      sfxCount: sfx.length,
      distinctSfx: new Set(sfx.map((t) => String(t.src || '').replace(/^[a-z]+:/i, ''))).size,
      firstSfxAt: sfx.length ? Math.min(...sfx.map((t) => Number(t.at != null ? t.at : t.start) || 0)) : null,
      voWords: vo.map((t) => String(t.src || t.script || '')).join(' ').split(/\s+/).filter(Boolean).length,
      note: 'loudness LUFS / silences / onsets / centroid are analyzed at RENDER time (engine/src/audio-dsp.js) and land in done/<id>.json qa.checks + audio fields'
    },
    errors: (info.errors || []).slice(0, 5),
    gates: [
      ...(dur >= 15 && visuals.length >= 4 && coverage < 0.3 ? ['visual-coverage: ' + (coverage * 100).toFixed(0) + '% < 30% (image/video/scene3d/graphic must cover at least a third of a >=15s job)'] : []),
      ...(visuals.length >= 4 && textRatio > 0.7 ? ['text-ratio: ' + (textRatio * 100).toFixed(0) + '% of visuals are text/counter/sticker (max 70%)'] : []),
      ...(imagery.length === 0 && dur >= 15 ? ['imagery: zero image/video/scene3d/graphic tracks — add b-roll or a WebGL archetype'] : [])
    ]
  };
}

main().catch((e) => {
  console.error('[rk-preview] failed: ' + ((e && e.message) || e));
  process.exit(1);
});
