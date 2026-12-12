'use strict';

/**
 * test-stitch-e2e.js — v13 T3: submit -> mp4, the integration path nothing had.
 *
 * The relay accepted invalid jobs (B7) and the gallery index raced (C13) —
 * "no submit->mp4 integration test" is how both shipped. This runs the REAL
 * stitch pipeline (engine/stitch.js) end to end on disk: two ffmpeg-made
 * chunk segments -> concat + compose + QA gate -> stitched MP4 + manifest.
 * No network, no browser, no publish (RK_PUBLISH_REPO unset).
 *
 *   node engine/test-stitch-e2e.js     (needs ffmpeg; ~15-25s)
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); }
catch (e) { console.error('SKIP: ffmpeg not on PATH'); process.exit(0); }

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-stitch-'));
const jobDir = path.join(root, 'job');
const chunksDir = path.join(root, 'chunks');
fs.mkdirSync(jobDir, { recursive: true });
fs.mkdirSync(chunksDir, { recursive: true });

const job = {
  id: 'stitch-e2e-test',
  duration: 2,
  output: { aspect: '16:9', fps: 24, format: 'mp4', qa: true },
  audio: { bgm: [{ src: 'bgm:dark', start: 0, volume: 0.2, loop: true }] },
  timeline: { tracks: [] }
};
fs.writeFileSync(path.join(jobDir, job.id + '.json'), JSON.stringify(job, null, 2));

// ---- fabricate two real chunk dirs the stitcher understands ----------------
for (const [i, color] of [[0], [1]]) { // hue shift keeps chunks visually distinct
  const dir = path.join(chunksDir, 'chunk-' + i);
  fs.mkdirSync(dir, { recursive: true });
  const seg = path.join(dir, 'seg-0.mp4');
  execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=1',
    '-f', 'lavfi', '-i', 'sine=frequency=' + (220 + i * 110) + ':duration=1',
    '-vf', 'hue=h=' + i * 90,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-shortest', seg]);
  fs.writeFileSync(path.join(dir, 'chunk.json'), JSON.stringify({
    id: job.id, chunk: i, chunks: 2, seg: 'seg-0.mp4',
    fps: 24, duration: 1, total: 48, width: 320, height: 180,
    spec: { captureWidth: 320, captureHeight: 180 }
  }));
  // v12.4 slice-aware chunk-audio: bgm/sfx sets come from chunk 0 — as the real
  // chunk workers write them (copyTrackSrc: RESOLVED, run-relative paths)
  if (i === 0) {
    const audioDir = path.join(dir, 'audio');
    fs.mkdirSync(audioDir, { recursive: true });
    execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=110:duration=2', '-c:a', 'pcm_s16le', path.join(audioDir, 'bgm-0-0.wav')]);
    fs.writeFileSync(path.join(dir, 'chunk-audio.json'), JSON.stringify({
      id: job.id, chunk: 0, chunks: 2, window: { t0: 0, t1: 2 }, duration: 2,
      audio: { vo: [], bgm: [{ src: 'audio/bgm-0-0.wav', start: 0, volume: 0.2, loop: true }], sfx: [] }, words: [], captions: [],
      __speech: { engine: 'test', wordCount: 0, speechSegments: [], silences: [] }
    }));
  }
}

// ---- run the REAL stitcher -------------------------------------------------
const outDir = path.join(root, 'out-' + job.id);
const child = spawn(process.execPath, [path.join(__dirname, 'stitch.js'),
  '--job', path.join(jobDir, job.id + '.json'),
  '--chunks', chunksDir,
  '--out', outDir], {
  env: Object.assign({}, process.env, { RK_PROGRESS: '0' }), // no repo progress writes
  stdio: ['ignore', 'pipe', 'pipe']
});
let out = '';
child.stdout.on('data', (d) => { out += d; });
child.stderr.on('data', (d) => { out += d; });

child.on('close', (code) => {
  try {
    assert.strictEqual(code, 0, 'stitch exited ' + code + '\n' + out.slice(-1200));
    const mp4 = path.join(outDir, job.id + '.mp4');
    assert.ok(fs.existsSync(mp4), 'stitched MP4 must exist');
    const size = fs.statSync(mp4).size;
    assert.ok(size > 5000, 'mp4 suspiciously small: ' + size + ' bytes');
    assert.ok(/DONE/i.test(out), 'stitch DONE line missing');

    // B5 pinned: the manifest must label phase seconds honestly
    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, job.id + '.manifest.json'), 'utf8'));
    assert.ok(manifest.render.stitchSec > 0, 'manifest.render.stitchSec must be labeled (B5)');
    assert.ok(manifest.render.seconds === manifest.render.stitchSec, 'render.seconds is the deprecated stitch alias (B5)');
    assert.strictEqual(manifest.render.chunks, 2);
    assert.ok(manifest.render.renderSec == null || manifest.render.renderSec > 0, 'renderSec only present when the claim line is visible (local run: null is correct)');

    // duration: ffprobe the result — two 1s chunks ~= 2s
    const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', mp4], { encoding: 'utf8' });
    const dur = Number(probe.trim());
    assert.ok(Math.abs(dur - 2) < 0.6, 'stitched duration should be ~2s, got ' + dur + 's');

    console.log('PASS T3: queue job -> stitch pipeline -> stitched MP4 (' + Math.round(size / 1024) + ' KB, ' + dur.toFixed(2) + 's, stitch phase ' + manifest.render.stitchSec + 's)');
    console.log('PASS T3.2: manifest labels stitchSec honestly (B5 pinned at the integration level)');
    fs.rmSync(root, { recursive: true, force: true });
    console.log('ALL STITCH E2E TESTS PASS (2/2)');
  } catch (e) {
    console.error('STITCH E2E FAILED: ' + (e && e.message) + '\n--- stitch output tail ---\n' + out.slice(-1500));
    process.exit(1);
  }
});
