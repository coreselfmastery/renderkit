'use strict';

/**
 * test-portability.js — v13 T6 (+B4): a job must be PORTABLE.
 *
 * The rk-v127-tour-v2 death: a queue job carried absolute paths baked on the
 * runner that rendered v1 — /__w/renderkit/renderkit/out/rk-v127-tour/.media/
 * sfx-bgm-dark.wav — and the re-render burned ~11 capture minutes before
 * "asset not found". This test pins the full loop:
 *
 *   1. author symbolic job (bgm:dark + sfx:impact + kokoro-style markers)
 *   2. render-time expansion bakes paths into out/<id>/.media/  (expandJobSynth)
 *   3. done/<id>.json persistence RESTORES the symbolic srcs            (slimDone)
 *   4. re-submit under a NEW id in a NEW directory re-synthesizes fine  (re-expand)
 *   5. and even a hand-edited job with a DEAD baked path + markers re-synths
 *
 *   node engine/test-portability.js     (needs ffmpeg; no network, no browser)
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { expandJobSynth } = require('./src/sfx');
const { symbolicizeAudio, slimDone } = require('./src/publish');

try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); }
catch (e) { console.error('SKIP: ffmpeg not on PATH'); process.exit(0); }

const log = () => {};
const mkd = (pfx) => fs.mkdtempSync(path.join(os.tmpdir(), pfx));

// 1. the authored job — symbolic srcs only
const job = {
  id: 'portability-test',
  duration: 6,
  output: { aspect: '16:9' },
  audio: {
    bgm: [{ src: 'bgm:dark', start: 0, volume: 0.2, loop: true }],
    sfx: [{ src: 'sfx:impact', at: 1.2, volume: 0.6 }, { src: 'sfx:ding', at: 3.0, volume: 0.5 }],
    vo: [{ src: 'kokoro:af_heart:Portability keeps renders alive.', start: 0.3, volume: 1 }]
  },
  timeline: { tracks: [{ type: 'bgm', src: 'bgm:lofi', start: 0, volume: 0.15, loop: true }] }
};

(async () => {
  // 2. render-time expansion in runner A's .media
  const mediaA = mkd('rk-port-a');
  await expandJobSynth(job, mediaA, log, {});
  assert.ok(fs.existsSync(job.audio.bgm[0].src), 'bgm:dark must synthesize to a real file');
  assert.ok(job.audio.bgm[0].src.startsWith(mediaA), 'render bakes the runner-A abs path');
  assert.strictEqual(job.audio.bgm[0].__synth, 'dark');
  console.log('PASS T6.1: expandJobSynth baked runner-A paths (render-time behavior unchanged)');

  // 3. done/<id>.json persistence must restore symbolic srcs (B4 core)
  const done = slimDone(job, { status: 'rendered', renderSec: 42 });
  assert.strictEqual(done.audio.bgm[0].src, 'bgm:dark', 'done file restores bgm:dark');
  assert.strictEqual(done.audio.sfx[0].src, 'sfx:impact', 'done file restores sfx:impact');
  assert.strictEqual(done.audio.sfx[1].src, 'sfx:ding', 'done file restores sfx:ding');
  assert.strictEqual(done.audio.vo[0].src, 'kokoro:af_heart:Portability keeps renders alive.', 'done file restores the kokoro VO');
  assert.strictEqual(done.timeline.tracks[0].src, 'bgm:lofi', 'done file restores the timeline bgm track');
  for (const t of done.audio.bgm.concat(done.audio.sfx, done.audio.vo, done.timeline.tracks)) {
    assert.ok(!('__synth' in t) && !('__kokoro' in t) && !('__tts' in t) && !('__origStart' in t), 'markers stripped: ' + JSON.stringify(t));
  }
  assert.ok(!JSON.stringify(done).includes(mediaA), 'no runner-A path may leak into done/');
  console.log('PASS T6.2: slimDone restores symbolic srcs + strips every __ marker (B4)');

  // 4. re-submit under a new id in a different directory re-synthesizes cleanly
  const resubmitted = JSON.parse(JSON.stringify(done));
  resubmitted.id = 'portability-test-v2';
  const mediaB = mkd('rk-port-b');
  await expandJobSynth(resubmitted, mediaB, log, {});
  assert.ok(resubmitted.audio.bgm[0].src.startsWith(mediaB), 're-render synthesizes in runner-B .media');
  assert.ok(fs.existsSync(resubmitted.audio.bgm[0].src));
  assert.ok(fs.existsSync(resubmitted.audio.sfx[0].src));
  assert.ok(fs.existsSync(resubmitted.audio.vo[0].src) || resubmitted.audio.vo[0].__kokoro, 'kokoro re-synthesizes (network TTS fallback acceptable)');
  console.log('PASS T6.3: done-file resubmit re-renders from scratch in a new directory (the T6 gate)');

  // 5. the rk-v127-tour-v2 scenario: DEAD baked path from ANOTHER job + markers
  const zombified = {
    id: 'portability-test-v2b',
    duration: 6,
    output: { aspect: '16:9' },
    audio: {
      bgm: [{ src: '/__w/renderkit/renderkit/out/rk-v127-tour/.media/sfx-bgm-dark.wav', start: 0, volume: 0.2, loop: true, __synth: 'dark' }],
      sfx: [{ src: '/__w/renderkit/renderkit/out/rk-v127-tour/.media/sfx-impact.wav', at: 1, volume: 0.6, __synth: 'impact' }]
    }
  };
  const mediaC = mkd('rk-port-c');
  await expandJobSynth(zombified, mediaC, log, {});
  assert.ok(zombified.audio.bgm[0].src.startsWith(mediaC), 'dead baked path re-synthesized locally');
  assert.ok(fs.existsSync(zombified.audio.bgm[0].src));
  assert.ok(fs.existsSync(zombified.audio.sfx[0].src));
  console.log('PASS T6.4: dead baked paths + __synth markers re-synthesize instead of dying (rk-v127-tour-v2 scenario closed)');

  // 6. symbolicizeAudio is a no-op on already-symbolic jobs (idempotent)
  const clean = { id: 'x', duration: 5, audio: { sfx: [{ src: 'sfx:ding', at: 1 }] } };
  assert.deepStrictEqual(symbolicizeAudio(JSON.parse(JSON.stringify(clean))), clean);
  console.log('PASS T6.5: symbolicizeAudio idempotent on clean jobs');

  console.log('ALL PORTABILITY TESTS PASS (5/5)');
})().catch((e) => { console.error('PORTABILITY TEST FAILED: ' + (e && e.message)); process.exit(1); });
