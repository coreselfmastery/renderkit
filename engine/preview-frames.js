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
  console.log('preview done: ' + frames.length + ' frame(s) in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's' +
    (errors.length ? ' — ' + errors.length + ' page error(s) (first: ' + String(errors[0]).slice(0, 120) + ')' : ''));
}

main().catch((e) => {
  console.error('[rk-preview] failed: ' + ((e && e.message) || e));
  process.exit(1);
});
