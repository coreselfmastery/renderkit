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
  // v11 (C2): word spans now live inside the inline .rk-line wrapper (the old
  // column-flex direct-children layout was the 'vertical word tower' bug)
  const lineEl = (textEl.children || []).find((c) => c && typeof c.className === 'string' && c.className.indexOf('rk-line') >= 0); // mock DOM: className, no classList
  const wordSpans = (lineEl ? lineEl.children : textEl.children).filter((c) => c && c.style);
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


async function testV9SpeechAndBugfixes() {
  const speech = require('./src/speech');
  const { MAX_DURATION } = require('./src/util');
  const { ASPECTS, outputSpec } = require('./src/render');
  const { RK_HELPERS } = require('./src/runtime');

  // 1) Duration & Aspects unlocked
  assert.strictEqual(MAX_DURATION, 14400, 'Expected MAX_DURATION to be 14400 (4h)');
  ['16:9', '9:16', '1:1', '4:5', '3:4', '21:9', '2:1', 'custom'].forEach((a) => {
    assert(ASPECTS.includes(a), 'ASPECTS missing ' + a);
  });
  const spec34 = outputSpec({ output: { aspect: '3:4', resolution: '1080p', fps: 30 } });
  assert.strictEqual(spec34.width, 1080);
  assert.strictEqual(spec34.height, 1440);

  // 2) Kokoro catalog & parser
  assert(Array.isArray(speech.KOKORO_VOICES) && speech.KOKORO_VOICES.length >= 50, 'Expected 50+ Kokoro voices');
  assert.strictEqual(speech.isKokoroSrc('kokoro:af_heart:Hello world'), true);
  assert.strictEqual(speech.isKokoroSrc('tts:Hello world'), false);

  const p1 = speech.parseKokoroSrc('kokoro:af_heart:0.65+am_michael:0.35@1.15:Hello world!');
  assert.strictEqual(p1.voice, 'af_heart:0.65+am_michael:0.35');
  assert(Math.abs(p1.speed - 1.15) < 0.001, 'Speed should parse 1.15');
  assert.strictEqual(p1.text, 'Hello world!');

  const pMulti = speech.parseKokoroSrc('kokoro:multi:[af_heart]Hi! [am_michael]Hello!');
  assert.strictEqual(pMulti.voice, 'multi');
  assert.strictEqual(pMulti.text, '[af_heart]Hi! [am_michael]Hello!');

  // 3) Silero VAD / FFmpeg fallback + VAD jumpcut + WhisperX knownText alignment fallback
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-v9-speech-'));
  try {
    const wavPath = path.join(tmp, 'speech_gap.wav');
    // Build a 3.6s wav: 1.0s tone -> 1.6s silence -> 1.0s tone
    runFfmpeg([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.0',
      '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono:d=1.6',
      '-f', 'lavfi', '-i', 'sine=frequency=520:duration=1.0',
      '-filter_complex', '[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]',
      '-map', '[out]', '-ar', '24000', '-ac', '1', wavPath
    ]);
    const vad = speech.runVad(wavPath, { minSilenceMs: 400 }, () => {});
    assert(vad && Array.isArray(vad.speechSegments) && vad.speechSegments.length >= 1, 'Expected speechSegments from VAD');
    assert(Array.isArray(vad.silences) && vad.silences.length >= 1, 'Expected silence gap detected in VAD');

    const aligned = speech.transcribeAndAlign(wavPath, {
      knownText: 'Stop installing local tools today',
      language: 'en',
      vad: true
    }, () => {});
    assert(aligned && aligned.words.length === 5, 'Expected 5 aligned words, got ' + (aligned && aligned.words.length));
    for (let i = 1; i < aligned.words.length; i++) {
      assert(aligned.words[i].start >= aligned.words[i - 1].start, 'Words must be monotonic');
    }

    const cutOut = path.join(tmp, 'cut.wav');
    const cutRes = speech.applyVadJumpCut(wavPath, vad, { minSilenceMs: 400, padMs: 50 }, cutOut, () => {});
    assert(cutRes && fs.existsSync(cutOut) && cutRes.removedSec > 0.5, 'Expected VAD jumpcut to trim middle silence');
    assert(typeof cutRes.remapTime === 'function' && cutRes.remapTime(3.0) < 3.0, 'Expected remapTime to compress post-cut times');

    const caps = speech.groupWordsToCaptions(aligned.words, 2);
    assert(caps.length === 3, 'Expected 5 words grouped by 2 into 3 captions');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 4) Runtime v9 speech helpers (rk.isSpeaking, rk.speechSegmentAt, rk.words, rk.wordsAt)
  let rTime = 0.7;
  const rSb = {
    Math, Number, String, Array, Object, Boolean, JSON, Promise, console, document: { querySelectorAll: () => [] },
    renderkit: {
      job: {
        words: [
          { word: 'Zero', start: 0.2, end: 0.6, emphasis: true },
          { word: 'setup', start: 0.6, end: 1.0, emphasis: false }
        ],
        captions: [{ start: 0.2, end: 1.0, text: 'Zero setup' }]
      },
      duration: 5,
      fps: 30,
      time: () => rTime,
      speech: {
        engine: 'whisperx',
        language: 'en',
        speechSegments: [{ start: 0.2, end: 1.1 }],
        silences: [{ start: 1.1, end: 2.5 }]
      },
      audio: {
        energy: () => 0.5, bass: () => 0.4, mid: () => 0.3, high: () => 0.2,
        beat: () => 0, beatPulse: () => 0, spectrum: () => 0.3,
        beats: [], silences: [{ start: 1.1, end: 2.5 }],
        speechSegments: [{ start: 0.2, end: 1.1 }], bpm: 120
      }
    }
  };
  rSb.window = rSb;
  vm.runInNewContext(RK_HELPERS, rSb);
  assert(Number.parseFloat(rSb.rk.version) >= 9, 'Expected rk.version >= 9, got ' + rSb.rk.version);
  assert.strictEqual(rSb.rk.isSpeaking(0.7), true, 'Expected rk.isSpeaking(0.7) === true');
  assert.strictEqual(rSb.rk.isSpeaking(1.8), false, 'Expected rk.isSpeaking(1.8) === false');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(rSb.rk.speechSegmentAt(0.7))), { start: 0.2, end: 1.1, index: 0 });
  assert.strictEqual(rSb.rk.words().length, 2);
  assert.strictEqual(rSb.rk.wordsAt(0.55, 0.95).length, 2);

  // 5) Fixed static bugs verification (compose.js squeezeh trim & kenBurns li.end, audio-dsp vo clamp, relay Buffer guard)
  const composeSrc = fs.readFileSync(path.join(__dirname, 'src/compose.js'), 'utf8');
  assert(!composeSrc.includes("' squeezeh'"), 'compose.js still contains leading-space squeezeh typo');
  assert(composeSrc.includes('li.end - start'), 'compose.js kenBurns should use li.end - start (not out-of-scope end)');
  const dspSrc = fs.readFileSync(path.join(__dirname, 'src/audio-dsp.js'), 'utf8');
  assert(!dspSrc.includes('t.start + 1e9'), 'audio-dsp.js still has inverted vo end clamp');
  const relaySrc = fs.readFileSync(path.join(__dirname, '../worker/relay.js'), 'utf8');
  assert(!/[^a-zA-Z0-9_]Buffer.from/.test(relaySrc) || relaySrc.includes("typeof Buffer !== 'undefined'"), 'relay.js needs CF Worker Buffer guard');

  // 6) Verify preview-runtime.js synced & v9 example + schema valid
  const pr = fs.readFileSync(path.join(__dirname, '../docs/preview-runtime.js'), 'utf8');
  assert(pr.includes('isSpeaking'), 'docs/preview-runtime.js missing v9 isSpeaking — regenerate via scripts/gen-preview-runtime.js');
  const v9Ex = JSON.parse(fs.readFileSync(path.join(__dirname, '../examples/v9-kokoro-whisperx-vad.json'), 'utf8'));
  assert(v9Ex.speech && v9Ex.audio && v9Ex.audio.vo[0].src.startsWith('kokoro:'), 'v9 example incomplete');
  JSON.parse(fs.readFileSync(path.join(__dirname, '../schema/renderkit-job.schema.json'), 'utf8'));

  console.log('PASS [7/7] v9 Kokoro/WhisperX/faster-whisper/Silero VAD, runtime v9 helpers & bugfix regressions');
}


async function testV10PolishAndAudioFirst() {
  const speech = require('./src/speech');
  const { resolveTimelineAnchors } = require('./src/timeline-prep');
  const { compileTimeline } = require('./src/timeline');
  const { validate } = require('./run-job');
  const { stripPollinationsWatermark, probe } = require('./src/assets');
  const { RK_HELPERS } = require('./src/runtime');

  // 1) render.js caption layout & styleMode normalization checks
  const renderSrc = fs.readFileSync(path.join(__dirname, 'src/render.js'), 'utf8');
  assert(renderSrc.includes('width:fit-content;max-width:88%;margin:0 auto'), 'render.js must use full-span fit-content caption centering');
  assert(!renderSrc.includes("left:50%;transform:translateX(-50%);' + pos + ';max-width:86%"), 'render.js still has legacy 50%-wrap bug');
  assert(renderSrc.includes('--rk-safe-bottom') && renderSrc.includes('__RK_SAFE__'), 'render.js must expose safe-zone CSS vars');
  assert(renderSrc.includes('el.__cap = null;'), 'render.js must reset el.__cap when caption disappears');

  // 2) preview.js caption layout check
  const prevSrc = fs.readFileSync(path.join(__dirname, '../docs/preview.js'), 'utf8');
  assert(prevSrc.includes('width:fit-content;max-width:88%;margin:0 auto'), 'docs/preview.js must match full-span fit-content centering');

  // 3) Sentence & pause caption grouping (no multi-sentence collisions in one chunk)
  const sentWords = [
    { word: 'Mars.', start: 0.1, end: 0.45 },
    { word: 'Venus.', start: 0.6, end: 0.95 },
    { word: 'Every', start: 1.1, end: 1.4 },
    { word: 'planet', start: 1.4, end: 1.75 },
    { word: 'rotates.', start: 1.75, end: 2.1 }
  ];
  const sCaps = speech.groupWordsToCaptions(sentWords, 4);
  assert.strictEqual(sCaps.length, 3, 'Expected sentence punctuation to split into 3 captions, got ' + sCaps.length);
  assert.strictEqual(sCaps[0].text, 'Mars.');
  assert.strictEqual(sCaps[1].text, 'Venus.');
  assert.strictEqual(sCaps[2].text, 'Every planet rotates.');

  // 4) duration: "auto" validation
  validate({
    id: 'rk-auto-ok',
    duration: 'auto',
    output: { aspect: '9:16', resolution: '1080p', fps: 30, format: 'mp4' },
    audio: { vo: [{ src: 'kokoro:af_heart:Hello world' }] },
    html: '<h1>Hello</h1>'
  });
  let badAutoThrew = false;
  try {
    validate({
      id: 'rk-auto-bad',
      duration: 'auto',
      output: { aspect: '9:16', resolution: '1080p', fps: 30, format: 'mp4' },
      html: '<h1>Silent</h1>'
    });
  } catch (e) { badAutoThrew = true; }
  assert(badAutoThrew, 'duration: "auto" without VO/speech/video should fail validation');

  // 5) Audio-first resolveTimelineAnchors (atWord, untilWord, atSentence, end, after, trailing bg extension)
  const anchorJob = {
    duration: 14,
    words: [
      { word: 'Look', start: 0.2, end: 0.5 },
      { word: 'closer.', start: 0.5, end: 0.9 },
      { word: 'Take', start: 5.0, end: 5.3 },
      { word: 'care', start: 5.3, end: 5.7 },
      { word: 'now.', start: 5.7, end: 6.1 }
    ],
    timeline: {
      camera: { keyframes: [{ t: 0, zoom: 1 }, { t: 10, zoom: 1.1 }] },
      transitions: [{ atSentence: 1, type: 'whip', dur: 0.4 }],
      tracks: [
        { id: 'bg', type: 'image', src: 'x.jpg', start: 0, end: 10, w: 1 },
        { id: 'c1', type: 'text', text: 'TAKE CARE', atWord: 'Take', end: 'end' },
        { id: 'c2', type: 'sticker', preset: 'callout', start: 'auto', after: 'bg', end: 'end' }
      ]
    }
  };
  resolveTimelineAnchors(anchorJob, 14, () => {}, { origDur: 10 });
  assert.strictEqual(anchorJob.timeline.tracks[0].end, 14, 'Trailing background track should auto-extend to 14s');
  assert(Math.abs(anchorJob.timeline.tracks[1].start - 4.95) < 0.05, 'atWord should resolve start near 5.0s');
  assert.strictEqual(anchorJob.timeline.tracks[1].end, 14, 'end: "end" should resolve to 14s');
  assert.strictEqual(anchorJob.timeline.transitions[0].at, 5.0, 'atSentence: 1 transition should land on sentence 2 start');
  assert.strictEqual(anchorJob.timeline.camera.keyframes[1].t, 14, 'Camera end keyframe should extend to 14s');

  // 6) timeline.js safe-zone auto-lift + WhisperX word-sync
  const tlJob = {
    id: 'rk-tl-sync',
    duration: 5,
    output: { aspect: '9:16', resolution: '1080p', fps: 30, format: 'mp4' },
    captionsStyle: { position: 'bottom', style: 'hormozi-pop' },
    captions: [{ start: 0.2, end: 3.0, text: 'WAIT FOR IT' }],
    words: [
      { word: 'WAIT', start: 0.2, end: 0.4 },
      { word: 'FOR', start: 1.5, end: 1.9 },
      { word: 'IT', start: 2.2, end: 2.8 }
    ],
    timeline: {
      tracks: [
        { type: 'text', text: 'WAIT FOR IT', start: 0, end: 4, kinetic: 'hormozi', style: { y: 0.80, size: 8 } }
      ]
    }
  };
  const tlHtml = compileTimeline(tlJob, { media: {} });
  assert(tlHtml.includes('top:60%;'), 'Text track colliding with bottom captions at y=0.80 should auto-lift to 60%, got: ' + tlHtml.slice(0, 600));
  const tlScripts = [];
  const sre = /<script>([\s\S]*?)<\/script>/g;
  let sm;
  while ((sm = sre.exec(tlHtml))) tlScripts.push(sm[1]);
  const mkNode = (id) => ({
    id, style: {}, children: [], _attrs: {},
    setAttribute(k, v) { this._attrs[k] = String(v); },
    querySelector() { return null; },
    appendChild(c) { if (c && c._isFrag) this.children.push(...c.children); else this.children.push(c); return c; }
  });
  const sEl = mkNode('rk-stage'), tEl = mkNode('rk-t0');
  let curT = 1.6, onF = null;
  const sbTl = {
    innerWidth: 1080, innerHeight: 1920,
    performance: { now: () => 0 },
    document: {
      getElementById: (id) => (id === 'rk-stage' ? sEl : id === 'rk-t0' ? tEl : null),
      querySelectorAll: (sel) => (sel === '[id^="rk-"]' ? [tEl] : []),
      createElement: (tag) => mkNode(tag),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t) }),
      createDocumentFragment: () => { const f = mkNode('#frag'); f._isFrag = true; return f; }
    },
    renderkit: { time: () => curT },
    requestAnimationFrame: (cb) => { onF = cb; },
    Math, Number, String, Array, Object, Boolean, JSON, console, parseFloat, parseInt, isFinite
  };
  sbTl.window = sbTl;
  vm.runInNewContext(tlScripts[0] + '\n' + tlScripts[1], sbTl);
  onF(1.6);
  // v11 (C2): spans live inside the .rk-line wrapper now
  const hLine = (tEl.children || []).find((c) => c && typeof c.className === 'string' && c.className.indexOf('rk-line') >= 0);
  const hSpans = (hLine ? hLine.children : tEl.children).filter((c) => c && c.style);
  assert.strictEqual(hSpans.length, 3);
  assert.strictEqual(Number(hSpans[1].style.opacity), 1, 'FOR span should be visible at t=1.6s');
  assert.strictEqual(Number(hSpans[2].style.opacity), 0, 'IT span should remain hidden until spoken at t=2.2s');

  // 7) QA content-zone freeze detection + Pollinations edge watermark crop + runtime v10 helpers
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-v10-qa-'));
  try {
    const capOnlyMp4 = path.join(tmp, 'caption-only-motion.mp4');
    runFfmpeg([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=#0b1020:s=640x360:r=30:d=13',
      '-f', 'lavfi', '-i', 'color=c=#ffffff:s=80x28:r=30:d=13',
      '-filter_complex', "[0:v][1:v]overlay=x='100+mod(t*220,400)':y=318:shortest=1",
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', capOnlyMp4
    ]);
    const qaCapOnly = runQa({ video: capOnlyMp4, dur: 13, fps: 30, log: () => {} });
    assert.strictEqual(qaCapOnly.ok, false, 'Dead upper scene with moving bottom captions MUST fail QA: ' + JSON.stringify(qaCapOnly));
    assert(qaCapOnly.checks.sceneStaticPct > 94, 'Expected sceneStaticPct > 94, got ' + qaCapOnly.checks.sceneStaticPct);

    const pollImg = path.join(tmp, 'poll.jpg');
    runFfmpeg([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=#336699:s=400x400',
      '-frames:v', '1', pollImg
    ]);
    stripPollinationsWatermark(pollImg);
    const infoImg = probe(pollImg);
    assert(infoImg.w === 392 && infoImg.h === 372, 'Expected Pollinations crop 392x372, got ' + infoImg.w + 'x' + infoImg.h);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 8) Runtime rk.safeZone('captions') & rk.beat helper
  const sbRt = {
    Math, Number, String, Array, Object, Boolean, JSON, Promise, console, document: { querySelectorAll: () => [] },
    renderkit: { job: { captions: [{ start: 0, end: 2, text: 'Hi' }], captionsStyle: { position: 'bottom' } }, duration: 12, fps: 30, time: () => 6.5 }
  };
  sbRt.window = sbRt;
  vm.runInNewContext(RK_HELPERS, sbRt);
  const sz = sbRt.rk.safeZone('captions');
  assert(sz.bottom >= 0.25 && sz.contentHeight < 0.7, 'safeZone("captions") must reserve bottom caption space');
  assert.strictEqual(sbRt.rk.sceneBeat(6.5, 4, 12).index, 2, 'rk.sceneBeat(6.5, 4, 12) should be index 2');

  console.log('PASS [8/8] v10 caption centering, sentence grouping, auto duration, word-sync, content QA, watermark crop & safe zones');
}


async function testV10EngineHardening() {
  const { audioStats } = require('./src/qa');
  const { keyframeExpr } = require('./src/compose');
  const { extractTimelineAudioTracks } = require('./src/timeline-prep');
  const { hydrateChunkAudio } = require('./stitch');
  const { preflightJob } = require('./preflight-job');
  const { RK_HELPERS } = require('./src/runtime');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-v10-hard-'));
  try {
    // 1) audioStats() actually detects peak dBFS instead of returning null (-loglevel info fix)
    const toneMp4 = path.join(tmp, 'tone.mp4');
    runFfmpeg([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=#112233:s=320x180:r=24:d=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2,volume=0.5',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', toneMp4
    ]);
    const st = audioStats(toneMp4);
    assert(st.peakDb != null && st.peakDb > -35 && st.peakDb < 0, 'Expected valid peakDb around -6 dB, got ' + JSON.stringify(st));

    // 2) keyframeExpr() produces valid multi-stop FFmpeg overlay expression (verified by ffmpeg!)
    const expr = keyframeExpr([{ t: 0, v: 0 }, { t: 1, v: 80 }, { t: 2, v: 200 }], 0);
    assert(!/\d\(/.test(expr), 'keyframeExpr must have + before parenthesized delta: ' + expr);
    assert(expr.includes('1.000') && expr.includes('2.000'), 'keyframeExpr must retain all stops: ' + expr);
    const kfMp4 = path.join(tmp, 'kf.mp4');
    runFfmpeg([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=#000000:s=320x180:r=24:d=2.2',
      '-f', 'lavfi', '-i', 'color=c=#ff3366:s=40x40:r=24:d=2.2',
      '-filter_complex', "[0:v][1:v]overlay=x='" + expr + "':y=40:shortest=1",
      '-c:v', 'libx264', '-preset', 'ultrafast', kfMp4
    ]);
    assert(fs.existsSync(kfMp4) && fs.statSync(kfMp4).size > 1000, 'keyframeExpr overlay rendered cleanly');

    // 3) timeline-prep extractTimelineAudioTracks preserves sfx track + mixing options + BGM end/crossfade + VO chain
    const tlJob = {
      timeline: {
        tracks: [
          { type: 'sfx', src: 'sfx:impact', atWord: 'boom', volume: 0.9, pan: -0.5, pitch: 1.1 },
          { type: 'bgm', src: 'bgm:dark', start: 0, end: 8, crossfade: 1.2, volume: 0.25 },
          { type: 'vo', src: 'kokoro:af_heart:Test', start: 0.2, chain: 'highpass=f=80' }
        ]
      }
    };
    extractTimelineAudioTracks(tlJob);
    assert.strictEqual(tlJob.audio.sfx.length, 1, 'type:sfx track must extract');
    assert.strictEqual(tlJob.audio.sfx[0].pan, -0.5, 'sfx pan preserved');
    assert.strictEqual(tlJob.audio.sfx[0].atWord, 'boom', 'sfx atWord preserved');
    assert.strictEqual(tlJob.audio.bgm[0].end, 8, 'bgm end preserved');
    assert.strictEqual(tlJob.audio.bgm[0].crossfade, 1.2, 'bgm crossfade preserved');
    assert.strictEqual(tlJob.audio.vo[0].chain, 'highpass=f=80', 'vo chain preserved');

    // 4) stitch hydrateChunkAudio restores chunk audio paths
    const c0Dir = path.join(tmp, 'chunk-0');
    fs.mkdirSync(path.join(c0Dir, 'audio'), { recursive: true });
    const fakeWav = path.join(c0Dir, 'audio', 'vo-0.wav');
    fs.writeFileSync(fakeWav, Buffer.from('RIFF0000'));
    fs.writeFileSync(path.join(c0Dir, 'chunk-audio.json'), JSON.stringify({
      duration: 42.5,
      audio: { vo: [{ src: 'audio/vo-0.wav', start: 0 }] },
      words: [{ word: 'Hi', start: 0.1, end: 0.4 }]
    }));
    const stJob = { id: 'st1', duration: 'auto' };
    const okHyd = hydrateChunkAudio(stJob, [{ dir: c0Dir, meta: { chunk: 0 } }], tmp, () => {});
    assert.strictEqual(okHyd, true, 'hydrateChunkAudio returned true');
    assert.strictEqual(stJob.duration, 42.5, 'hydrated duration');
    assert.strictEqual(stJob.audio.vo[0].src, fakeWav, 'hydrated audio relative path -> absolute');

    // 5) schema accepts duration: "auto"
    const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'schema', 'renderkit-job.schema.json'), 'utf8'));
    const pat = new RegExp(schema.properties.duration.anyOf[1].pattern);
    assert(pat.test('auto'), 'schema duration pattern must accept "auto"');

    // 6) preflight-job catches syntax error + Canvas2D typo + bad SFX + passes clean job
    const badPref = await preflightJob({
      job: {
        id: 'bad1', duration: 5,
        output: { aspect: '16:9', resolution: '1080p', fps: 30, format: 'mp4' },
        audio: { sfx: [{ src: 'sfx:whooshh', at: 1 }] },
        html: '<html><body><script>ctx.lineWidth(3); const x = (1 + 2;</script></body></html>'
      }
    });
    assert.strictEqual(badPref.ok, false, 'bad job must fail preflight');
    assert(badPref.errors.some((e) => e.includes('syntax error')), 'should report script syntax error');
    assert(badPref.errors.some((e) => e.includes('lineWidth')), 'should report Canvas2D lineWidth call');
    assert(badPref.errors.some((e) => e.includes('sfx:whoosh')), 'should suggest sfx:whoosh');

    const goodPref = await preflightJob({
      job: {
        id: 'good1', duration: 'auto',
        output: { aspect: '16:9', resolution: '1080p', fps: 30, format: 'mp4' },
        audio: { vo: [{ src: 'kokoro:af_heart:First sentence here. Second sentence now.', start: 0 }], sfx: [{ src: 'sfx:impact', at: 0.5 }] },
        html: '<html><body><script>const t = rk.time; const s = rk.seg(t, 0, 2);</script></body></html>'
      }
    });
    assert.strictEqual(goodPref.ok, true, 'good job must pass preflight: ' + JSON.stringify(goodPref));

    // 7) RK_HELPERS storyboard & canvas primitives
    const calls = [];
    const mockCtx = {
      save() {}, restore() {}, beginPath() {}, closePath() {},
      moveTo() {}, lineTo() {}, quadraticCurveTo() {},
      measureText: (txt) => ({ width: String(txt).length * 10 }),
      fillText: (txt, x, y) => calls.push({ txt, x, y }),
      strokeText: () => {}
    };
    const sb = {
      Math, Number, String, Array, Object, Boolean, JSON, Promise, console,
      document: { querySelectorAll: () => [] },
      renderkit: {
        job: {
          words: [
            { word: 'Hello', start: 0.2, end: 0.6 },
            { word: 'world.', start: 0.6, end: 1.2 },
            { word: 'Next', start: 2.0, end: 2.5 },
            { word: 'act.', start: 2.5, end: 3.1 }
          ]
        },
        duration: 6, fps: 30, time: () => 2.3
      }
    };
    sb.window = sb;
    vm.runInNewContext(RK_HELPERS, sb);
    assert.strictEqual(sb.rk.clamp(15, 0, 10), 10);
    assert.strictEqual(sb.rk.lerp(10, 20, 0.25), 12.5);
    assert.strictEqual(sb.rk.seg(1.5, 1, 3), 0.25);
    const sents = sb.rk.sentences();
    assert.strictEqual(sents.length, 2, 'sentences() grouped by punctuation/gap');
    const curS = sb.rk.sentenceAt(2.3);
    assert.strictEqual(curS && curS.index, 1, 'sentenceAt(2.3) -> sentence 1');
    const sc = sb.rk.scene([{ id: 'hook', atSentence: 0 }, { id: 'main', atSentence: 1, end: 6 }], 2.3);
    assert.strictEqual(sc.id, 'main', 'rk.scene resolves atSentence');
    sb.rk.roundRect(mockCtx, 0, 0, 100, 50, 12);
    const dt = sb.rk.drawText(mockCtx, 'This should wrap nicely', 10, 20, 120, { size: 20 });
    assert(dt.lines.length >= 2 && calls.length >= 2, 'drawText wraps multi-line text cleanly');

    // 8) v10.1 Code-to-Motion toolkit in RK_HELPERS
    assert.strictEqual(sb.rk.version, '11', 'rk.version must be 11 (v11)');
    const portStage = sb.rk.layoutStage(1080, 1920);
    assert.strictEqual(portStage.portrait, true, '1080x1920 is portrait');
    const portSplit = portStage.split(0.55);
    assert(portSplit.secondary.y > portSplit.primary.y, 'portrait split stacks vertically');
    assert.strictEqual(portStage.cards(3).length, 3, 'portrait cards(3) returns 3 rects');
    const landStage = sb.rk.layoutStage(1920, 1080);
    assert.strictEqual(landStage.portrait, false, '1920x1080 is landscape');
    const landSplit = landStage.split(0.55);
    assert(landSplit.secondary.x > landSplit.primary.x, 'landscape split places columns horizontally');

    let rectsFilled = 0, arcsDrawn = 0;
    const drawCtx = {
      canvas: { width: 1080, height: 1920 },
      save() {}, restore() {}, beginPath() {}, closePath() {},
      moveTo() {}, lineTo() {}, quadraticCurveTo() {}, stroke() {},
      rect() {}, clip() {}, arc() { arcsDrawn++; },
      fillRect() { rectsFilled++; },
      fill() { rectsFilled++; },
      createLinearGradient: () => ({ addColorStop() {} }),
      drawImage() {},
      measureText: (txt) => ({ width: String(txt).length * 10 }),
      fillText: (txt, x, y) => calls.push({ txt, x, y }),
      strokeText: () => {}
    };
    sb.setTimeout = (fn) => { fn(); return 0; };
    sb.Image = function MockImage() { this.onload = null; this.onerror = null; this.naturalWidth = 1280; this.naturalHeight = 720; };
    sb.renderkit.assets = { hero: 'data:image/png;base64,iVBORw0KGgo=' };
    const pre = sb.rk.preloadAssets();
    assert(pre.hero && typeof sb.renderkitReady === 'function', 'preloadAssets registers asset & window.renderkitReady');
    sb.rk.drawCard(drawCtx, landSplit.primary, { accent: '#22d3a7' });
    sb.rk.drawChart(drawCtx, landSplit.secondary, [{ label: 'Q1', value: 25 }, { label: 'Q2', value: 80 }], { type: 'bars', progress: 1 });
    sb.rk.drawChart(drawCtx, { x: 20, y: 20, w: 200, h: 120 }, [10, 40, 90], { type: 'line', progress: 0.8 });
    sb.rk.drawChart(drawCtx, { x: 20, y: 20, w: 180, h: 180 }, [76], { type: 'ring', progress: 1 });
    sb.rk.drawMediaCover(drawCtx, { el: {}, ready: true, w: 1280, h: 720 }, landStage.stage, { kenBurns: 0.08, progress: 0.5, scrim: 'bottom', radius: 18 });
    sb.rk.drawProgressTrack(drawCtx, { x: 40, y: 40, w: 500, h: 10 }, 0.6);
    const pillBox = sb.rk.drawPill(drawCtx, 100, 100, 'SIGNAL LIVE', { align: 'center' });
    assert(pillBox.w > 80 && arcsDrawn >= 2 && rectsFilled >= 4, 'drawCard / drawChart / drawMediaCover / drawPill execute cleanly');
    const sbBeat = sb.rk.sceneBeat(3.5, 4, 6);
    assert.strictEqual(sbBeat.index, 2, 'sceneBeat maps timestamp to beat index');

    // 9) v10.1 timeline overlap solver + preflight advisories
    const { compileTimeline } = require('./src/timeline');
    const overlapTl = {
      duration: 6,
      captions: [{ start: 0, end: 5, text: 'Captions active at bottom' }],
      timeline: {
        tracks: [
          { type: 'text', text: 'FIRST LINE', start: 0, end: 4, style: { y: 0.55, size: 7 } },
          { type: 'counter', from: 0, to: 99, start: 0, end: 4, style: { y: 0.55, size: 8 } }
        ]
      }
    };
    const compOut = compileTimeline(overlapTl);
    const m0 = /\.rkt-t0\{[^}]*top:([0-9.]+)%/.exec(compOut);
    const m1 = /\.rkc-t1\{[^}]*top:([0-9.]+)%/.exec(compOut);
    assert(m0 && m1, 'compiled timeline CSS exposes resolved top% for text & counter');
    const y0 = parseFloat(m0[1]) / 100, y1 = parseFloat(m1[1]) / 100;
    assert(Math.abs(y0 - y1) >= 0.08 && y0 <= 0.68 && y1 <= 0.68,
      'resolveConcurrentOverlaps separated overlapping tracks cleanly & kept above caption safe zone: y0=' + y0 + ' y1=' + y1);

    const warnPref = await preflightJob({
      job: {
        id: 'warn1', duration: 10,
        output: { aspect: '9:16', resolution: '1080p', fps: 30, format: 'mp4' },
        audio: { vo: [{ src: 'clone:Legacy clone text@https://example.com/a.wav', start: 0 }] },
        timeline: {
          tracks: [
            { type: 'image', search: { query: 'cinematic b-roll' }, start: 0, end: 9, kenburns: false },
            { type: 'text', text: 'TOP TITLE', start: 0, end: 4, style: { y: 0.35 } },
            { type: 'text', text: 'COLLIDING TITLE', start: 0.5, end: 4, style: { y: 0.37 } }
          ]
        }
      }
    });
    assert(warnPref.warnings.some((w) => w.includes('premade voices only')), 'preflight warns on deprecated clone:');
    assert(warnPref.warnings.some((w) => w.includes('generic')), 'preflight warns on generic query');
    assert(warnPref.warnings.some((w) => w.includes('static')), 'preflight warns on >7s static image');
    assert(warnPref.warnings.some((w) => w.includes('share y=')), 'preflight warns on colliding concurrent text bands');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('PASS [9/9] v10 hardening: audioStats, multi-stop keyframeExpr, timeline sfx/bgm/vo, stitch hydration, schema auto, preflight CLI & rk primitives');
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
  await testV9SpeechAndBugfixes();
  await testV10PolishAndAudioFirst();
  await testV10EngineHardening();
  console.log('ALL EXPORT STABILITY & QA TESTS PASSED.');
})().catch((e) => {
  console.error('TEST FAILED:', e);
  process.exit(1);
});
