'use strict';
/**
 * test-export.js — RenderKit v8 rendering-stability & export verification suite.
 *
 * Usage:
 *   node test-export.js                  # runs full automated unit + ffmpeg export QA suite
 *   node test-export.js path/to/out.mp4  # audits an exported MP4 second-by-second
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { spawnSync } = require('child_process');
const { runQa, auditStream } = require('./src/qa');

function testRuntimeMultiVideoSync() {
  const rtSrc = fs.readFileSync(path.join(__dirname, 'src/runtime.js'), 'utf8');
  const m = /const VIRTUAL_RUNTIME = String\.raw`([\s\S]*?)`;/.exec(rtSrc);
  if (!m) throw new Error('Could not extract VIRTUAL_RUNTIME from engine/src/runtime.js');

  function makeMockVideo(id, delayMs) {
    const listeners = {};
    let _ct = 0;
    return {
      id,
      src: 'https://example.com/' + id + '.mp4',
      duration: 10,
      loop: false,
      paused: false,
      readyState: 4,
      pause() { this.paused = true; },
      get currentTime() { return _ct; },
      set currentTime(v) {
        _ct = v;
        setTimeout(() => {
          (listeners.seeked || []).slice().forEach((fn) => fn());
        }, delayMs);
      },
      addEventListener(ev, fn) {
        listeners[ev] = listeners[ev] || [];
        listeners[ev].push(fn);
      },
      removeEventListener(ev, fn) {
        listeners[ev] = (listeners[ev] || []).filter((x) => x !== fn);
      },
      listenerCount(ev) { return (listeners[ev] || []).length; }
    };
  }

  const v1 = makeMockVideo('v1', 15);
  const v2 = makeMockVideo('v2', 35);
  const sb = {
    window: {},
    document: {
      querySelectorAll: (sel) => (sel === 'video' ? [v1, v2] : []),
      getAnimations: () => []
    },
    performance: { now: () => 0 },
    HTMLMediaElement: { prototype: { play: () => Promise.resolve() } },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math, Number, String, Array, Object, Boolean, JSON, Map, Promise, console
  };
  sb.window = sb;
  vm.runInNewContext(m[1], sb);

  const t0 = process.hrtime.bigint();
  return sb.__RK__.setTime(2.5).then(() => {
    const elapsed = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.strictEqual(v1.paused, true, 'v1 should be paused during deterministic scrub');
    assert.strictEqual(v2.paused, true, 'v2 should be paused during deterministic scrub');
    assert(Math.abs(v1.currentTime - 2.5) < 0.001, 'v1 time mismatch');
    assert(Math.abs(v2.currentTime - 2.5) < 0.001, 'v2 time mismatch');
    assert.strictEqual(v1.listenerCount('seeked'), 0, 'v1 leaked seeked listener!');
    assert.strictEqual(v2.listenerCount('seeked'), 0, 'v2 leaked seeked listener!');
    assert(elapsed < 250, 'Expected fast resolve (<250ms), took ' + elapsed + 'ms (hit 500ms timeout fallback?)');
    console.log('PASS [1/6] runtime setMediaTime multi-video closure & seek isolation (' + elapsed.toFixed(1) + 'ms)');
  });
}

function runFfmpeg(args) {
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8', timeout: 120000 });
  if (r.status !== 0) throw new Error('ffmpeg failed: ' + (r.stderr || '').slice(-400));
}

function testExportsWithFfmpeg() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-qa-test-'));
  try {
    // Test 2: Valid moving 5s 30fps MP4 with sine tone audio
    const goodMp4 = path.join(tmp, 'good.mp4');
    runFfmpeg([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k', goodMp4
    ]);
    const qaGood = runQa({ video: goodMp4, dur: 5, fps: 30, outDir: tmp, log: () => {} });
    assert.strictEqual(qaGood.ok, true, 'Expected good MP4 to pass QA: ' + JSON.stringify(qaGood));
    assert.strictEqual(qaGood.checks.decodeErrors, 0, 'decodeErrors should be 0');
    assert.strictEqual(qaGood.checks.ptsGaps, 0, 'ptsGaps should be 0');
    assert(qaGood.checks.avSyncDrift < 0.15, 'avSyncDrift too large: ' + qaGood.checks.avSyncDrift);
    assert(qaGood.checks.identicalFramesPct < 5, 'identicalFramesPct too high: ' + qaGood.checks.identicalFramesPct);
    const sheetPath = path.join(tmp, 'contact-sheet.jpg');
    assert(fs.existsSync(sheetPath) && fs.statSync(sheetPath).size > 3000, 'contact sheet missing or too small');
    console.log('PASS [3/6] good export passes full QA gate + contact sheet (' + JSON.stringify({
      frames: qaGood.checks.videoFrames,
      ptsGaps: qaGood.checks.ptsGaps,
      avDrift: qaGood.checks.avSyncDrift,
      identicalPct: qaGood.checks.identicalFramesPct
    }) + ')');

    // Test 3: Subtle moving animation (smooth slow box drift over dark bg) should NOT false-positive fail QA
    const subtleMp4 = path.join(tmp, 'subtle.mp4');
    runFfmpeg([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=#0b1020:s=640x360:r=30:d=5',
      '-f', 'lavfi', '-i', 'color=c=#22d3a7:s=48x48:r=30:d=5',
      '-filter_complex', "[0:v][1:v]overlay=x='80+t*36':y=150:shortest=1",
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', subtleMp4
    ]);
    const qaSubtle = runQa({ video: subtleMp4, dur: 5, fps: 30, log: () => {} });
    assert.strictEqual(qaSubtle.ok, true, 'Subtle motion should pass QA without false positive: ' + JSON.stringify(qaSubtle));
    console.log('PASS [4/6] subtle slow-motion scene passes without false-positive freeze (identical=' +
      qaSubtle.checks.identicalFramesPct + '%, maxHold=' + qaSubtle.checks.maxStaticRunSec + 's)');

    // Test 4: Completely frozen 5s video MUST FAIL QA and block publish
    const frozenMp4 = path.join(tmp, 'frozen.mp4');
    runFfmpeg([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=#1b2436:s=640x360:r=30:d=5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', frozenMp4
    ]);
    const qaFrozen = runQa({ video: frozenMp4, dur: 5, fps: 30, log: () => {} });
    assert.strictEqual(qaFrozen.ok, false, 'Frozen static render MUST fail QA!');
    assert(qaFrozen.reasons && qaFrozen.reasons.length > 0, 'Expected failure reasons');
    console.log('PASS [5/6] frozen render blocked by QA gate (' + qaFrozen.reasons.join('; ') + ')');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function auditSingleFile(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) throw new Error('File not found: ' + abs);
  const logs = [];
  const infoProbe = spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', abs], { encoding: 'utf8' });
  const info = JSON.parse(infoProbe.stdout || '{}');
  const dur = Number(info.format && info.format.duration) || 0;
  const vs = (info.streams || []).find((s) => s.codec_type === 'video') || {};
  let fps = 30;
  if (vs.r_frame_rate && vs.r_frame_rate.includes('/')) {
    const [a, b] = vs.r_frame_rate.split('/').map(Number);
    if (b) fps = a / b;
  }
  const qa = runQa({ video: abs, dur, fps, log: (m) => logs.push(m) });
  console.log(JSON.stringify({ file: abs, ok: qa.ok, reasons: qa.reasons, checks: qa.checks, logs }, null, 2));
  if (!qa.ok) process.exit(1);
}


function testTimelineAndEngineFixes() {
  const { compileTimeline } = require('./src/timeline');
  const { resolveSfxUrl } = require('./src/assets');
  const { outputSpec } = require('./src/render');

  // 1) Timeline compilation & CSS glowT emission + camera x + focus kinetic + transitions
  const job = {
    id: 'rk-v8-unit',
    duration: 6,
    output: { aspect: '16:9', width: 1280, height: 720, fps: 30, format: 'mp4' },
    timeline: {
      background: '#05060a',
      camera: { keyframes: [{ t: 0, x: 0, y: 0, zoom: 1 }, { t: 2, x: 0.4, y: -0.2, zoom: 1.2, ease: 'easeOut' }] },
      transitions: [
        { at: 1.0, type: 'whip', dur: 0.4 },
        { at: 2.0, type: 'zoom', dur: 0.4 }
      ],
      tracks: [
        {
          type: 'text',
          text: 'ONE TWO THREE FOUR',
          kinetic: 'focus',
          stagger: 0.1,
          hold: 0.2,
          start: 0,
          end: 4,
          style: { glow: '#22d3a7', glowSize: 2, x: 0.5, y: 0.5 }
        },
        {
          type: 'sticker',
          preset: 'pill-tag',
          text: 'V8',
          start: 0,
          end: 4,
          style: { x: 0.5, y: 0.2, w: 0.2 },
          keyframes: [
            { t: 0, x: 0.2, y: 0.2, scale: 1 },
            { t: 1, x: 0.8, y: 0.5, scale: 1.5, ease: 'easeIn' }
          ]
        }
      ]
    }
  };
  const html = compileTimeline(job, { media: {} });
  assert(html.includes('filter:drop-shadow(0 0 2rem #22d3a7)'), 'Expected glowT CSS rule in compiled HTML');

  // Verify runtime behavior in VM
  const scripts = [];
  const re = /<script>([\s\S]*?)<\/script>/g;
  let mm;
  while ((mm = re.exec(html))) scripts.push(mm[1]);
  assert(scripts.length >= 2, 'Expected compiled data + player script blocks');

  function makeEl(id, cls) {
    const el = {
      id,
      className: cls || '',
      style: {},
      children: [],
      _attrs: {},
      setAttribute(k, v) { this._attrs[k] = String(v); },
      getAttribute(k) { return this._attrs[k] || ''; },
      querySelector() { return null; },
      appendChild(c) { if (c && c._isFrag) { this.children.push(...c.children); } else { this.children.push(c); } return c; },
      set innerHTML(v) { this._html = String(v); },
      get innerHTML() { return this._html || ''; }
    };
    return el;
  }

  const stageEl = makeEl('stage');
  const textEl = makeEl('rk-t0', 'rkt');
  const stickerEl = makeEl('rk-t1', 'rk-stk');
  const tr0El = makeEl('rktr-0', 'rk-tr');
  const tr1El = makeEl('rktr-1', 'rk-tr');
  const elMap = {
    'rk-stage': stageEl,
    'rk-t0': textEl,
    'rk-t1': stickerEl,
    'rktr-0': tr0El,
    'rktr-1': tr1El
  };

  let curT = 0;
  let onFrameCb = null;
  const sb = {
    innerWidth: 1280,
    innerHeight: 720,
    performance: { now: () => 0 },
    document: {
      getElementById: (id) => elMap[id] || null,
      querySelectorAll: (sel) => (sel === '[id^="rk-"]' ? [textEl, stickerEl] : sel === '.rk-tr' ? [tr0El, tr1El] : []),
      createElement: (tag) => makeEl(tag),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
      createDocumentFragment: () => { const f = makeEl('#frag'); f._isFrag = true; return f; }
    },
    renderkit: {
      time: () => curT
    },
    requestAnimationFrame: (cb) => { onFrameCb = cb; },
    Math, Number, String, Array, Object, Boolean, JSON, console, parseFloat, parseInt, isFinite
  };
  sb.window = sb;
  vm.runInNewContext(scripts[0] + '\n' + scripts[1], sb);
  assert(typeof onFrameCb === 'function', 'Expected timeline runtime to register renderkit.onFrame');

  // Check camera x interpolation at t=1.0s (halfway to t=2 with easeOut -> x > 0.2) and whip transition composes with stageT
  curT = 0.9;
  onFrameCb(0.9);
  assert(!stageEl.style.transform.startsWith('translate(0px'), 'Camera x should interpolate non-zero at t=1.0s: ' + stageEl.style.transform);
  assert(stageEl.style.transform.includes('translateX('), 'Whip transition should compose translateX onto camera transform');
  assert(stageEl.style.filter.includes('blur('), 'Whip transition should apply blur at midpoint');

  // Check zoom transition at t=2.0s clears blur from finished whip and sets zoom
  curT = 2.0;
  onFrameCb(2.0);
  assert.strictEqual(stageEl.style.filter, '', 'Filter should clear after whip transition ends');
  assert(Number(stageEl.style.zoom) > 1, 'Zoom transition should set stage.style.zoom');

  // Check focus kinetic shows word index 2 & 3 at t=1.2s (not clamped to 0..1)
  curT = 1.2;
  onFrameCb(1.2);
  assert.strictEqual(stageEl.style.zoom, '', 'Zoom should clear cleanly after zoom transition ends');
  const wordSpans = textEl.children.filter((c) => c && c.style);
  assert(wordSpans.length >= 4, 'Expected 4 word spans');
  assert.strictEqual(Number(wordSpans[3].style.opacity), 1, 'Focus kinetic should advance past index 1 to index 3');

  // Check easeIn keyframe at t=0.5s (p=0.5, easeIn=0.25 -> x = 0.2 + 0.6*0.25 = 0.35)
  curT = 0.5;
  onFrameCb(0.5);
  assert(Math.abs(parseFloat(stickerEl.style.left) - 35) < 0.5, 'Expected easeIn keyframe interpolation at 35%, got ' + stickerEl.style.left);

  // 2) Fuzzy sfx:// lookup
  const sfxFile = resolveSfxUrl('sfx://whoosh');
  assert(sfxFile && fs.existsSync(sfxFile), 'Expected resolveSfxUrl(sfx://whoosh) to resolve in sfx-pack');

  // 3) outputSpec custom width/height
  const spec = outputSpec({ output: { width: 1081, height: 1921, format: 'mp4' } });
  assert.strictEqual(spec.aspect, 'custom');
  assert.strictEqual(spec.width, 1082);
  assert.strictEqual(spec.height, 1922);

  console.log('PASS [2/6] v8 timeline compiler, camera x lerp, easeIn/easeOut, glowT, transition composition, focus kinetic, sfx:// & outputSpec');
}


function testFrontendModules() {
  // Verify docs/design.js supports custom dimensions end-to-end
  const dzSrc = fs.readFileSync(path.join(__dirname, '../docs/design.js'), 'utf8');
  const sb = {
    document: { readyState: 'loading', addEventListener: () => {}, querySelector: () => null },
    Math, Number, String, Array, Object, Boolean, JSON, Date, console, parseInt, parseFloat, encodeURIComponent
  };
  sb.window = sb;
  vm.runInNewContext(dzSrc, sb);
  assert(sb.RKDesign && typeof sb.RKDesign.buildJob === 'function', 'RKDesign.buildJob missing');
  const customHtml = sb.RKDesign.buildGraphicHtml({ type: 'custom', w: 1234, h: 567, title: 'CUSTOM GRAPHIC' });
  const customJob = sb.RKDesign.buildJob(customHtml, { type: 'custom', w: 1234, h: 567, title: 'CUSTOM GRAPHIC', fmt: 'jpg' });
  assert.strictEqual(customJob.output.width, 1234, 'Custom design job width mismatch');
  assert.strictEqual(customJob.output.height, 567, 'Custom design job height mismatch');
  assert.strictEqual(customJob.output.kind, 'graphic');
  assert(sb.RKDesign.aiSystemPrompt({ type: 'custom', w: 1234, h: 567, title: 'TEST' }).includes('1234x567'), 'aiSystemPrompt should use custom 1234x567 size');

  // Verify docs/timeline.js and engine/src/timeline.js are byte-identical
  const a = fs.readFileSync(path.join(__dirname, 'src/timeline.js'), 'utf8');
  const b = fs.readFileSync(path.join(__dirname, '../docs/timeline.js'), 'utf8');
  assert.strictEqual(a, b, 'docs/timeline.js and engine/src/timeline.js must stay identical');
  console.log('PASS [6/6] frontend design.js custom dimensions & timeline parity check');
}

(async function main() {
  const target = process.argv[2];
  if (target) {
    auditSingleFile(target);
    return;
  }
  await testRuntimeMultiVideoSync();
  testTimelineAndEngineFixes();
  testExportsWithFfmpeg();
  testFrontendModules();
  console.log('ALL EXPORT STABILITY & QA TESTS PASSED.');
})().catch((e) => {
  console.error('TEST FAILED:', e);
  process.exit(1);
});
