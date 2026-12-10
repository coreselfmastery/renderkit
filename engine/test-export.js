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
    console.log('PASS [1/4] runtime setMediaTime multi-video closure & seek isolation (' + elapsed.toFixed(1) + 'ms)');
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
    console.log('PASS [2/4] good export passes full QA gate + contact sheet (' + JSON.stringify({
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
    console.log('PASS [3/4] subtle slow-motion scene passes without false-positive freeze (identical=' +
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
    console.log('PASS [4/4] frozen render blocked by QA gate (' + qaFrozen.reasons.join('; ') + ')');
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

(async function main() {
  const target = process.argv[2];
  if (target) {
    auditSingleFile(target);
    return;
  }
  await testRuntimeMultiVideoSync();
  testExportsWithFfmpeg();
  console.log('ALL EXPORT STABILITY & QA TESTS PASSED.');
})().catch((e) => {
  console.error('TEST FAILED:', e);
  process.exit(1);
});
