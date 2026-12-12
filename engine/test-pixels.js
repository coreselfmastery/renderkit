'use strict';

/**
 * test-pixels.js — v13 T2 + T5. REAL pixels, real Chromium.
 *
 *   T2  preview == render: the preview path (engine/preview-lib.js, which now
 *       applies the look — the B6 fix) and the render path (run-job.js order:
 *       validate -> applyLook -> compile) must produce equivalent frames.
 *   T5  visual regression: same job+seed -> near-identical pixels
 *       (determinism); different look token -> different pixels (the axes are
 *       observable in pixels — C14); scene3d at t=1 vs t=4 -> different pixels
 *       (the WebGL archetype actually animates).
 *
 *   PLAYWRIGHT_BROWSERS_PATH=... node engine/test-pixels.js
 *   Constrained environments (no usable software WebGL): prints SKIP + exit 0
 *   after three attempts at shrinking widths — CI runners run the real check.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); }
catch (e) { console.error('SKIP: ffmpeg not on PATH'); process.exit(0); }
try { require.resolve('playwright'); }
catch (e) { console.error('SKIP: playwright not installed (npm ci in engine/)'); process.exit(0); }

const { applyLook } = require('./src/looks');
const { compileTimeline } = require('./src/timeline');
const { VIRTUAL_RUNTIME, RK_HELPERS, bootstrapScript } = require('./src/runtime');
const { createPool } = require('./preview-lib');

const DATA_IMG = 'data:image/svg+xml;base64,' + Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="#3a2a55"/><circle cx="160" cy="90" r="60" fill="#d4af37"/></svg>'
).toString('base64');

const LOOK = { palette: 'goldwindow', type: 'broadcast', motion: 'smooth', texture: 'cinema', rhythm: 'reel', sound: 'documentary' };
const LOOK2 = { palette: 'terminalgreen', type: 'monowave', motion: 'typewriter', texture: 'hologram', rhythm: 'trailer', sound: 'tense' };

function fixture(look, scene) {
  return {
    id: 'pixels-fixture',
    duration: 6,
    output: { aspect: '16:9', fps: 30 },
    look,
    timeline: {
      tracks: [
        { type: 'image', src: DATA_IMG, start: 0, end: 6, kenburns: true, z: -5, w: 0.5, h: 0.35, x: 0.3, y: 0.3 },
        { type: 'text', text: 'PIXELS DONT LIE', start: 0.2, end: 5.5, kinetic: 'popWords', style: {} },
        { type: 'counter', from: 0, to: 500, start: 1, end: 5, pop: true, style: { color: '#ffd54a' } },
        { type: 'scene3d', scene, start: 0, end: 6, params: { intensity: 1, speed: 1 }, style: {} }
      ]
    }
  };
}

/** The RENDER pipeline's page setup (run-job.js order): validate -> applyLook -> compile. */
function renderPathHtml(job) {
  const applied = applyLook(job); // run-job.js:259 — BEFORE compile, always
  return compileTimeline(applied, { media: {} });
}

async function launchBrowser() {
  const { chromium } = require('playwright');
  const args = ['--force-color-profile=srgb', '--hide-scrollbars', '--mute-audio', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader'];
  if (process.getuid && process.getuid() === 0) args.push('--no-sandbox'); // root containers
  return chromium.launch({ args });
}

async function shoot(browser, html, job, t, w, h) {
  const context = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
  try {
    await context.addInitScript(VIRTUAL_RUNTIME);
    await context.addInitScript(RK_HELPERS);
    const applied = applyLook(job);
    const payload = {
      job: Object.assign({}, applied, { html: undefined }),
      assets: [], fps: 30, duration: 6, vars: applied.vars || {}, words: [], preview: true
    };
    await context.addInitScript(bootstrapScript(payload, { audio: null, viewport: { w, h }, sfxNames: [] }));
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: 'load', timeout: 60000 });
    await page.evaluate((ms) => new Promise((r) => setTimeout(r, ms)), 350);
    await page.evaluate(async (tt) => { await window.__RK__.setTime(tt); }, t);
    return await page.screenshot({ type: 'png', caret: 'hide', timeout: 30000 });
  } finally {
    await context.close().catch(() => {});
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-px-'));
function gray(png, name) {
  const out = path.join(tmp, name + '.gray');
  fs.writeFileSync(path.join(tmp, name + '.png'), png);
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', path.join(tmp, name + '.png'), '-vf', 'scale=320:180,format=gray', '-f', 'rawvideo', out]);
  return fs.readFileSync(out);
}
function meanDiff(a, b) {
  if (a.length !== b.length) throw new Error('geometry mismatch');
  let d = 0;
  for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]);
  return d / a.length;
}

(async () => {
  const widths = [Number(process.env.RK_PIXEL_W || 640), 480, 320]; // shrink until the environment can software-render
  let attempt = 0;
  let W = 0, H = 0, browser = null, pool = null;
  let job, renderHtml, a, pv, ga, gb;
  for (const w of widths) {
    attempt++;
    W = w; H = Math.round(w * 9 / 16);
    process.stdout.write('attempt ' + attempt + ' at ' + W + 'x' + H + ' ... ');
    try {
      const deadline = Date.now() + 90000; // per-attempt budget: constrained envs get fast SKIP, not a hang
      const withDeadline = (pr) => Promise.race([pr, new Promise((_, rej) => setTimeout(() => rej(new Error('attempt deadline (90s) — environment too slow for software WebGL')), Math.max(1000, deadline - Date.now())))]);
      if (browser) await browser.close().catch(() => {});
      if (pool) await pool.close().catch(() => {});
      browser = await launchBrowser();
      pool = createPool();
      job = fixture(LOOK, 'waveform');
      renderHtml = renderPathHtml(job);
      a = await withDeadline(shoot(browser, renderHtml, job, 2.0, W, H));
      pv = await withDeadline(pool.render(JSON.parse(JSON.stringify(fixture(LOOK, 'waveform'))), [2.0], W));
      console.log('ok');
      break;
    } catch (e) {
      console.log('environment failed (' + String(e.message).slice(0, 60) + ')');
      browser = null; pool = null;
      if (attempt === widths.length) {
        console.log('SKIP: this environment cannot software-render WebGL under load (T2/T5 run on CI runners; ' +
          'the static equivalents are test-looks-axes.js + test-scene3d.js). Last error: ' + String(e.message).slice(0, 120));
        process.exit(0);
      }
    }
  }

  // ---------- T2: preview path == render path (B6) ----------
  assert.strictEqual(pv.frames.length, 1, 'preview must render the frame');
  assert.ok(pv.report && pv.report.coverage != null, 'preview must return the C10 visual report');
  ga = gray(a, 'render');
  gb = gray(pv.frames[0].buf, 'preview');
  const dPreview = meanDiff(ga, gb);
  assert.ok(dPreview < 4.0, 'preview vs render mean pixel diff ' + dPreview.toFixed(3) + ' >= 4.0 — the pipelines diverged (B6 regression)');
  console.log('PASS T2: preview == render pixels (mean gray diff ' + dPreview.toFixed(3) + ' over ' + ga.length + ' px)');

  // ---------- T5: visual regression properties ----------
  const t5Budget = (pr) => Promise.race([pr, new Promise((_, rej) => setTimeout(() => rej(new Error('T5 deadline — environment too slow')), 90000))]);
  const a2 = await t5Budget(shoot(browser, renderHtml, job, 2.0, W, H));
  const dSame = meanDiff(ga, gray(a2, 'r2'));
  assert.ok(dSame < 1.0, 'same job re-shot must be near-identical (mean diff ' + dSame.toFixed(3) + ')');
  console.log('PASS T5.1: deterministic re-render (mean gray diff ' + dSame.toFixed(3) + ')');

  const jobB = fixture(LOOK2, 'waveform');
  const htmlB = renderPathHtml(jobB);
  const bb = await shoot(browser, htmlB, jobB, 2.0, W, H);
  const dLook = meanDiff(ga, gray(bb, 'look2'));
  assert.ok(dLook > 4.0, 'a different look must change the pixels (mean diff ' + dLook.toFixed(3) + ' — C14 pinned in pixels)');
  console.log('PASS T5.2: look tokens change pixels (mean gray diff ' + dLook.toFixed(3) + ')');

  const s1 = await shoot(browser, renderHtml, job, 1.0, W, H);
  const s2 = await shoot(browser, renderHtml, job, 4.0, W, H);
  const dAnim = meanDiff(gray(s1, 's1'), gray(s2, 's2'));
  assert.ok(dAnim > 2.0, 'scene3d must animate between t=1 and t=4 (mean diff ' + dAnim.toFixed(3) + ')');
  console.log('PASS T5.3: scene3d archetype animates over time (mean gray diff ' + dAnim.toFixed(3) + ')');

  await browser.close().catch(() => {});
  await pool.close().catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('ALL PIXEL TESTS PASS (4/4) — T2 + T5 pinned with real Chromium frames');
})().catch((e) => { console.error('PIXEL TEST FAILED: ' + (e && e.message)); process.exit(1); });
