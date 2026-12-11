'use strict';

/**
 * speech.js — RenderKit v10 neural speech, alignment & silence-intelligence bridge.
 *
 * Unifies:
 *   - Kokoro TTS      (kokoro-onnx: 54+ neural voices across 8 languages, voice
 *                      blending like af_heart:0.6+am_michael:0.4, speed @1.15)
 *   - Silero VAD      (neural speech/silence intervals + auto-jumpcut trim)
 *   - faster-whisper  (CPU int8 transcription on any audio/video track)
 *   - WhisperX        (wav2vec2 phoneme forced alignment -> exact job.words[])
 *
 * Runs against /opt/rk-ai/bin/python in the v9 runner container with safe,
 * deterministic FFmpeg/RMS/proportional fallbacks when run outside Docker.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { downloadAsset, probe } = require('./assets');
const { clamp } = require('./util');
const { trackIntersectsWindow } = require('./chunk-speech');

const WORKER_PY = path.join(__dirname, '..', 'py', 'speech_worker.py');

const KOKORO_VOICES = [
  // American English Female (af_)
  { id: 'af_heart', name: 'Heart (US F)', lang: 'en-us', gender: 'F', tone: 'warm, expressive, viral narrator' },
  { id: 'af_bella', name: 'Bella (US F)', lang: 'en-us', gender: 'F', tone: 'clear, energetic storytelling' },
  { id: 'af_nicole', name: 'Nicole (US F)', lang: 'en-us', gender: 'F', tone: 'intimate, ASMR/documentary whisper' },
  { id: 'af_sarah', name: 'Sarah (US F)', lang: 'en-us', gender: 'F', tone: 'crisp news & explainer' },
  { id: 'af_sky', name: 'Sky (US F)', lang: 'en-us', gender: 'F', tone: 'bright, conversational' },
  { id: 'af_alloy', name: 'Alloy (US F)', lang: 'en-us', gender: 'F', tone: 'balanced modern host' },
  { id: 'af_aoede', name: 'Aoede (US F)', lang: 'en-us', gender: 'F', tone: 'melodic, calm cinematic' },
  { id: 'af_jessica', name: 'Jessica (US F)', lang: 'en-us', gender: 'F', tone: 'confident commercial' },
  { id: 'af_kore', name: 'Kore (US F)', lang: 'en-us', gender: 'F', tone: 'articulate product demo' },
  { id: 'af_nova', name: 'Nova (US F)', lang: 'en-us', gender: 'F', tone: 'bold social hook' },
  { id: 'af_river', name: 'River (US F)', lang: 'en-us', gender: 'F', tone: 'smooth relaxed flow' },

  // American English Male (am_)
  { id: 'am_michael', name: 'Michael (US M)', lang: 'en-us', gender: 'M', tone: 'authoritative documentary' },
  { id: 'am_adam', name: 'Adam (US M)', lang: 'en-us', gender: 'M', tone: 'punchy viral short / deep lead' },
  { id: 'am_fenrir', name: 'Fenrir (US M)', lang: 'en-us', gender: 'M', tone: 'dramatic trailer / dark finance' },
  { id: 'am_echo', name: 'Echo (US M)', lang: 'en-us', gender: 'M', tone: 'clean tech explainer' },
  { id: 'am_eric', name: 'Eric (US M)', lang: 'en-us', gender: 'M', tone: 'conversational podcast' },
  { id: 'am_liam', name: 'Liam (US M)', lang: 'en-us', gender: 'M', tone: 'youthful fast-paced creator' },
  { id: 'am_onyx', name: 'Onyx (US M)', lang: 'en-us', gender: 'M', tone: 'rich bass gravity' },
  { id: 'am_puck', name: 'Puck (US M)', lang: 'en-us', gender: 'M', tone: 'lively upbeat commentary' },
  { id: 'am_santa', name: 'Santa (US M)', lang: 'en-us', gender: 'M', tone: 'theatrical character voice' },

  // British English (bf_ / bm_)
  { id: 'bf_emma', name: 'Emma (UK F)', lang: 'en-gb', gender: 'F', tone: 'polished British narrator' },
  { id: 'bf_isabella', name: 'Isabella (UK F)', lang: 'en-gb', gender: 'F', tone: 'refined documentary' },
  { id: 'bf_alice', name: 'Alice (UK F)', lang: 'en-gb', gender: 'F', tone: 'editorial & luxury' },
  { id: 'bf_lily', name: 'Lily (UK F)', lang: 'en-gb', gender: 'F', tone: 'light clear tutorial' },
  { id: 'bm_george', name: 'George (UK M)', lang: 'en-gb', gender: 'M', tone: 'classic BBC gravitas' },
  { id: 'bm_daniel', name: 'Daniel (UK M)', lang: 'en-gb', gender: 'M', tone: 'modern investigative' },
  { id: 'bm_fable', name: 'Fable (UK M)', lang: 'en-gb', gender: 'M', tone: 'expressive storytime' },
  { id: 'bm_lewis', name: 'Lewis (UK M)', lang: 'en-gb', gender: 'M', tone: 'crisp factual breakdown' },

  // Japanese (jf_ / jm_)
  { id: 'jf_alpha', name: 'Alpha (JP F)', lang: 'ja', gender: 'F', tone: 'clear standard Japanese' },
  { id: 'jf_gongitsune', name: 'Gongitsune (JP F)', lang: 'ja', gender: 'F', tone: 'narrative anime/essay' },
  { id: 'jf_nezumi', name: 'Nezumi (JP F)', lang: 'ja', gender: 'F', tone: 'bright youthful' },
  { id: 'jf_tebukuro', name: 'Tebukuro (JP F)', lang: 'ja', gender: 'F', tone: 'gentle storytelling' },
  { id: 'jm_kumo', name: 'Kumo (JP M)', lang: 'ja', gender: 'M', tone: 'calm Japanese narrator' },

  // Mandarin Chinese (zf_ / zm_)
  { id: 'zf_xiaobei', name: 'Xiaobei (ZH F)', lang: 'cmn', gender: 'F', tone: 'bright Mandarin' },
  { id: 'zf_xiaoni', name: 'Xiaoni (ZH F)', lang: 'cmn', gender: 'F', tone: 'warm explainer' },
  { id: 'zf_xiaoxiao', name: 'Xiaoxiao (ZH F)', lang: 'cmn', gender: 'F', tone: 'crisp conversational' },
  { id: 'zf_xiaoyi', name: 'Xiaoyi (ZH F)', lang: 'cmn', gender: 'F', tone: 'editorial Mandarin' },
  { id: 'zm_yunjian', name: 'Yunjian (ZH M)', lang: 'cmn', gender: 'M', tone: 'strong broadcast male' },
  { id: 'zm_yunxi', name: 'Yunxi (ZH M)', lang: 'cmn', gender: 'M', tone: 'clear modern narrator' },
  { id: 'zm_yunxia', name: 'Yunxia (ZH M)', lang: 'cmn', gender: 'M', tone: 'dynamic short-form' },
  { id: 'zm_yunyang', name: 'Yunyang (ZH M)', lang: 'cmn', gender: 'M', tone: 'news anchor Mandarin' },

  // Spanish (ef_ / em_)
  { id: 'ef_dora', name: 'Dora (ES F)', lang: 'es', gender: 'F', tone: 'warm Spanish narrator' },
  { id: 'em_alex', name: 'Alex (ES M)', lang: 'es', gender: 'M', tone: 'clear Spanish host' },
  { id: 'em_santa', name: 'Santa ES (ES M)', lang: 'es', gender: 'M', tone: 'character baritone' },

  // French (ff_)
  { id: 'ff_siwis', name: 'Siwis (FR F)', lang: 'fr-fr', gender: 'F', tone: 'natural Parisian French' },

  // Hindi (hf_ / hm_)
  { id: 'hf_alpha', name: 'Alpha (HI F)', lang: 'hi', gender: 'F', tone: 'clean Hindi narrator' },
  { id: 'hf_beta', name: 'Beta (HI F)', lang: 'hi', gender: 'F', tone: 'expressive Hindi' },
  { id: 'hm_omega', name: 'Omega (HI M)', lang: 'hi', gender: 'M', tone: 'deep Hindi documentary' },
  { id: 'hm_psi', name: 'Psi (HI M)', lang: 'hi', gender: 'M', tone: 'crisp Hindi explainer' },

  // Italian (if_ / im_)
  { id: 'if_sara', name: 'Sara (IT F)', lang: 'it', gender: 'F', tone: 'melodic Italian' },
  { id: 'im_nicola', name: 'Nicola (IT M)', lang: 'it', gender: 'M', tone: 'articulate Italian male' },

  // Portuguese (pf_ / pm_)
  { id: 'pf_dora', name: 'Dora (PT F)', lang: 'pt-br', gender: 'F', tone: 'Brazilian Portuguese F' },
  { id: 'pm_alex', name: 'Alex (PT M)', lang: 'pt-br', gender: 'M', tone: 'Brazilian Portuguese M' },
  { id: 'pm_santa', name: 'Santa PT (PT M)', lang: 'pt-br', gender: 'M', tone: 'deep Portuguese' }
];

const VOICE_LANG_PREFIX = {
  a: 'en', b: 'en', j: 'ja', z: 'zh', e: 'es', f: 'fr', h: 'hi', i: 'it', p: 'pt'
};

function findPython() {
  const candidates = [
    process.env.RK_PYTHON,
    '/opt/rk-ai/bin/python',
    '/opt/rk-ai/bin/python3',
    'python3'
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 3000 });
      if (r.status === 0) return bin;
    } catch (e) {}
  }
  return null;
}

function callSpeechWorker(subcmd, args, timeoutMs) {
  const py = findPython();
  if (!py || !fs.existsSync(WORKER_PY)) {
    return { ok: false, error: 'python worker unavailable' };
  }
  const r = spawnSync(py, [WORKER_PY, subcmd].concat(args), {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: timeoutMs || 240000
  });
  const stdout = String(r.stdout || '').trim();
  const lines = stdout ? stdout.split(/\r?\n/) : [];
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch (e) {}
  }
  return {
    ok: false,
    error: String(r.stderr || r.error || ('exit ' + r.status)).trim().slice(0, 300)
  };
}

/** Match kokoro:<text> | kokoro:<voice>:<text> | kokoro:<voiceA:0.6+voiceB:0.4>@1.1:<text> */
function isKokoroSrc(src) {
  return typeof src === 'string' && /^kokoro(?::[a-z0-9_+.:-]+(?:@\d+(?:\.\d+)?)?)?:/i.test(src.trim());
}

/* v11 (C11): parse the multi-speaker script format
 *   "[af_heart]Line one. [am_michael]Line two."
 * into per-voice segments. Text before the first marker is an error (the
 * whole point is speaker-tagged lines). */
function parseMultiSegments(text) {
  const out = [];
  const re = /\[([a-z]{2}_[a-z0-9_+]+)\]/gi;
  const marks = [];
  let m;
  while ((m = re.exec(String(text || ''))) !== null) marks.push({ voice: m[1].toLowerCase(), idx: m.index, end: re.lastIndex });
  if (!marks.length) return out;
  for (let i = 0; i < marks.length; i++) {
    const segText = String(text || '').slice(marks[i].end, i + 1 < marks.length ? marks[i + 1].idx : String(text || '').length).trim();
    if (segText) out.push({ voice: marks[i].voice, text: segText });
  }
  return out;
}

function parseKokoroSrc(src) {
  const s = String(src || '').trim();
  if (!isKokoroSrc(s)) return null;
  // Format 1: kokoro:<voiceSpec[@speed]>:<text>
  const multiM = /^kokoro:multi(?:@(\d+(?:\.\d+)?))?:([\s\S]+)$/i.exec(s);
  if (multiM) {
    return { voice: 'multi', speed: clamp(multiM[1] != null ? Number(multiM[1]) : 1.0, 0.5, 2.0, 1.0), lang: 'en', text: multiM[2].trim() };
  }
  const withVoice = /^kokoro:([a-z]{1,2}_[a-z0-9_+-]+(?::\d+(?:\.\d+)?)?(?:\+[a-z]{1,2}_[a-z0-9_]+(?::\d+(?:\.\d+)?)?)*)(?:@(\d+(?:\.\d+)?))?:([\s\S]+)$/i.exec(s);
  if (withVoice) {
    const voice = withVoice[1].toLowerCase();
    const speed = clamp(withVoice[2] != null ? Number(withVoice[2]) : 1.0, 0.5, 2.0, 1.0);
    const text = withVoice[3].trim();
    const prefix = voice[0] || 'a';
    return {
      voice,
      speed,
      lang: VOICE_LANG_PREFIX[prefix] || 'en',
      text
    };
  }
  // Format 2: kokoro:<text> (default voice af_heart)
  const bare = /^kokoro:([\s\S]+)$/i.exec(s);
  if (bare) {
    return { voice: 'af_heart', speed: 1.0, lang: 'en', text: bare[1].trim() };
  }
  return null;
}

function convertWavStereo44k(inWav, outWav) {
  const r = spawnSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-i', inWav, '-ac', '2', '-ar', '44100', '-c:a', 'pcm_s16le', outWav
  ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 60000 });
  if (r.error || r.status !== 0 || !fs.existsSync(outWav)) {
    throw new Error('kokoro stereo resample failed: ' + String(r.stderr || r.error || '').slice(0, 200));
  }
}

async function kokoroTo(destFile, src, log, ttsFallbackFn) {
  const parsed = parseKokoroSrc(src);
  if (!parsed || !parsed.text) throw new Error('kokoro: empty script');
  const tmpRaw = destFile.replace(/\.wav$/i, '') + '.kokoro-raw.wav';
  const txtFile = destFile.replace(/\.wav$/i, '') + '.kokoro.txt';
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.writeFileSync(txtFile, parsed.text, 'utf8');

  // v11 (C11): kokoro:multi: is implemented as per-voice segment synthesis +
  // concat. v10 passed voice='multi' straight into Kokoro (which threw), the
  // worker died without JSON, and the Google-TTS fallback read the [voice]
  // markers out loud — every multi-speaker job sounded broken.
  if (parsed.voice === 'multi') {
    const segments = parseMultiSegments(parsed.text);
    if (!segments.length) {
      throw new Error('kokoro:multi: requires [voice] markers — e.g. "[af_heart]Line one. [am_michael]Line two."');
    }
    for (const seg of segments) {
      if (!KOKORO_VOICES.some((v) => v.id === seg.voice)) {
        throw new Error('kokoro:multi: unknown voice "' + seg.voice + '" — see the voice table in docs/llms.txt');
      }
    }
    const partFiles = [];
    try {
      for (let si = 0; si < segments.length; si++) {
        const seg = segments[si];
        const partRaw = destFile.replace(/\.wav$/i, '') + '.part' + si + '.raw.wav';
        const partTxt = partRaw.replace(/\.raw\.wav$/i, '.txt');
        fs.writeFileSync(partTxt, seg.text, 'utf8');
        const res = callSpeechWorker('kokoro', [
          '--text-file', partTxt,
          '--voice', seg.voice,
          '--speed', String(parsed.speed),
          '--out', partRaw
        ], 180000);
        if (!res || !res.ok || !fs.existsSync(partRaw)) {
          throw new Error('kokoro:multi segment ' + (si + 1) + ' (voice ' + seg.voice + ') failed: ' + (res && res.error ? res.error : 'no output'));
        }
        const part = partRaw.replace(/\.raw\.wav$/i, '.wav');
        convertWavStereo44k(partRaw, part);
        try { fs.rmSync(partRaw, { force: true }); fs.rmSync(partTxt, { force: true }); } catch (e) {}
        partFiles.push(part);
      }
      // concat segments (all pcm_s16le 44.1k stereo -> sample-accurate join)
      const listFile = destFile.replace(/\.wav$/i, '') + '.parts.txt';
      fs.writeFileSync(listFile, partFiles.map((f) => "file '" + f.replace(/'/g, "'\\''") + "'").join('\n') + '\n', 'utf8');
      const rc = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-f', 'concat', '-safe', '0', '-i', listFile, '-c:a', 'pcm_s16le', destFile],
        { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 60000 });
      if (rc.error || rc.status !== 0 || !fs.existsSync(destFile)) {
        throw new Error('kokoro:multi concat failed: ' + String(rc.stderr || rc.error || '').slice(0, 200));
      }
      try { fs.rmSync(listFile, { force: true }); partFiles.forEach((f) => { try { fs.rmSync(f, { force: true }); } catch (e) {} }); } catch (e) {}
      const info = probe(destFile);
      return {
        file: destFile,
        engine: 'kokoro-multi',
        voice: 'multi',
        speakers: segments.map((s) => s.voice),
        speed: parsed.speed,
        lang: parsed.lang,
        duration: info.duration || 0,
        text: parsed.text
      };
    } catch (eMulti) {
      // never let the fallback TTS speak bracket markers aloud (v10 did)
      try { partFiles.forEach((f) => { try { fs.rmSync(f, { force: true }); } catch (e2) {} }); } catch (e2) {}
      if (typeof ttsFallbackFn === 'function') {
        if (log) log('kokoro:multi failed (' + eMulti.message.slice(0, 160) + ') — falling back to single-voice tts (markers stripped)');
        const plainText = parsed.text.replace(/\[[a-z]{2}_[a-z0-9_+]+\]\s*/gi, '').trim() || parsed.text;
        const fb = await ttsFallbackFn(destFile, 'tts-' + parsed.lang + ':' + plainText, log);
        const info = probe(destFile);
        return Object.assign({}, fb, {
          engine: 'tts-fallback',
          voice: 'multi-fallback',
          speed: parsed.speed,
          duration: info.duration || 0,
          text: plainText
        });
      }
      throw eMulti;
    }
  }

  const res = callSpeechWorker('kokoro', [
    '--text-file', txtFile,
    '--voice', parsed.voice,
    '--speed', String(parsed.speed),
    '--out', tmpRaw
  ], 180000);

  if (res && res.ok && fs.existsSync(tmpRaw)) {
    convertWavStereo44k(tmpRaw, destFile);
    try { fs.rmSync(tmpRaw, { force: true }); fs.rmSync(txtFile, { force: true }); } catch (e) {}
    const info = probe(destFile);
    return {
      file: destFile,
      engine: 'kokoro-onnx',
      voice: parsed.voice,
      speed: parsed.speed,
      lang: parsed.lang,
      duration: res.duration || info.duration || 0,
      text: parsed.text
    };
  }

  try { fs.rmSync(txtFile, { force: true }); } catch (e) {}
  if (typeof ttsFallbackFn === 'function') {
    if (log) log('kokoro: model/python unavailable (' + (res.error || 'missing') + ') — falling back to tts-' + parsed.lang + ':');
    const fb = await ttsFallbackFn(destFile, 'tts-' + parsed.lang + ':' + parsed.text, log);
    const info = probe(destFile);
    return Object.assign({}, fb, {
      engine: 'tts-fallback',
      voice: parsed.voice,
      speed: parsed.speed,
      duration: info.duration || 0,
      text: parsed.text
    });
  }
  throw new Error('kokoro synthesis failed: ' + (res && res.error ? res.error : 'unknown error'));
}

/** Deterministic FFmpeg silencedetect fallback when Silero VAD isn't available */
function ffmpegSilenceFallback(audioFile, opts) {
  opts = opts || {};
  const info = probe(audioFile);
  const dur = Number(info.duration) || 0;
  const minSilSec = clamp((opts.minSilenceMs != null ? opts.minSilenceMs : 350) / 1000, 0.08, 10, 0.35);
  const noiseDb = opts.noiseDb != null ? Number(opts.noiseDb) : -32;
  const r = spawnSync('ffmpeg', [
    '-hide_banner', '-nostdin', '-i', audioFile,
    '-af', 'silencedetect=noise=' + noiseDb + 'dB:d=' + minSilSec.toFixed(2),
    '-f', 'null', '-'
  ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 60000 });
  const stderr = String(r.stderr || '');
  const silences = [];
  let curStart = null;
  for (const line of stderr.split(/\r?\n/)) {
    const ms = /silence_start:\s*([\d.]+)/.exec(line);
    if (ms) curStart = Number(ms[1]);
    const me = /silence_end:\s*([\d.]+)/.exec(line);
    if (me && curStart != null) {
      silences.push({ start: Number(curStart.toFixed(3)), end: Number(Number(me[1]).toFixed(3)) });
      curStart = null;
    }
  }
  if (curStart != null && dur > curStart + minSilSec) {
    silences.push({ start: Number(curStart.toFixed(3)), end: Number(dur.toFixed(3)) });
  }
  const speechSegments = [];
  let cursor = 0;
  for (const s of silences) {
    if (s.start > cursor + 0.04) {
      speechSegments.push({ start: Number(cursor.toFixed(3)), end: Number(s.start.toFixed(3)) });
    }
    cursor = Math.max(cursor, s.end);
  }
  if (dur > cursor + 0.04) {
    speechSegments.push({ start: Number(cursor.toFixed(3)), end: Number(dur.toFixed(3)) });
  }
  if (!speechSegments.length && dur > 0) {
    speechSegments.push({ start: 0, end: Number(dur.toFixed(3)) });
  }
  const voiced = speechSegments.reduce((a, b) => a + (b.end - b.start), 0);
  return {
    ok: true,
    engine: 'ffmpeg-silencedetect-fallback',
    duration: Number(dur.toFixed(3)),
    speechSegments,
    silences,
    speechRatio: Number((voiced / Math.max(0.001, dur)).toFixed(3))
  };
}

function runVad(audioFile, opts, log) {
  opts = opts || {};
  const args = ['--audio', audioFile];
  if (opts.threshold != null) args.push('--threshold', String(opts.threshold));
  if (opts.minSilenceMs != null) args.push('--min-silence-ms', String(Math.round(opts.minSilenceMs)));
  if (opts.minSpeechMs != null) args.push('--min-speech-ms', String(Math.round(opts.minSpeechMs)));
  if (opts.padMs != null) args.push('--pad-ms', String(Math.round(opts.padMs)));

  const res = callSpeechWorker('vad', args, 120000);
  if (res && res.ok) return res;
  if (log) log('vad: Silero unavailable (' + (res.error || 'missing') + ') — using FFmpeg RMS silence fallback');
  return ffmpegSilenceFallback(audioFile, opts);
}

/** Proportional fallback aligned against Silero/RMS speechSegments so captions NEVER fail offline */
function proportionalWordTimings(text, speechSegments, duration) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const segs = Array.isArray(speechSegments) && speechSegments.length
    ? speechSegments
    : [{ start: 0, end: Math.max(0.5, Number(duration) || 3) }];
  const totalSpeech = segs.reduce((a, s) => a + Math.max(0.05, s.end - s.start), 0) || 1;
  const totalWeight = words.reduce((a, w) => a + Math.max(2, w.replace(/[^a-z0-9]/gi, '').length), 0) || 1;

  const out = [];
  let segIdx = 0;
  let cursor = segs[0].start;
  for (const raw of words) {
    const wWeight = Math.max(2, raw.replace(/[^a-z0-9]/gi, '').length);
    const durNeed = Math.max(0.08, totalSpeech * (wWeight / totalWeight));
    while (segIdx < segs.length - 1 && cursor >= segs[segIdx].end - 0.02) {
      segIdx++;
      cursor = Math.max(cursor, segs[segIdx].start);
    }
    const endCap = segs[segIdx].end;
    const end = Math.min(endCap, cursor + durNeed);
    out.push({
      word: raw,
      start: Number(cursor.toFixed(3)),
      end: Number(Math.max(cursor + 0.05, end).toFixed(3)),
      score: 0.9
    });
    cursor = end;
  }
  return out;
}

function transcribeAndAlign(audioFile, opts, log) {
  opts = opts || {};
  const knownText = String(opts.knownText || '').trim();
  if (knownText) {
    const txtFile = audioFile + '.align.txt';
    fs.writeFileSync(txtFile, knownText, 'utf8');
    const res = callSpeechWorker('align', [
      '--audio', audioFile,
      '--text-file', txtFile,
      '--language', String(opts.language || 'en'),
      '--vad', opts.vad === false ? '0' : '1'
    ], 180000);
    try { fs.rmSync(txtFile, { force: true }); } catch (e) {}
    if (res && res.ok && Array.isArray(res.words) && res.words.length) {
      return res;
    }
    if (log && res && res.error) {
      log('whisperx align fallback (' + res.error.slice(0, 120) + ') — VAD-guided word timing');
    }
    const vad = runVad(audioFile, opts.vadOpts || {}, log);
    return {
      ok: true,
      engine: vad.engine + '+proportional',
      language: opts.language || 'en',
      duration: vad.duration,
      text: knownText,
      words: proportionalWordTimings(knownText, vad.speechSegments, vad.duration),
      speechSegments: vad.speechSegments,
      silences: vad.silences
    };
  }

  const res = callSpeechWorker('transcribe', [
    '--audio', audioFile,
    '--model', String(opts.model || 'base'),
    '--language', String(opts.language || 'auto'),
    '--align', opts.align === false ? '0' : '1',
    '--vad', opts.vad === false ? '0' : '1'
  ], 240000);
  if (res && res.ok) return res;
  if (log) log('speech transcribe unavailable (' + (res.error || 'missing') + ')');
  const vad = runVad(audioFile, opts.vadOpts || {}, log);
  return Object.assign({ text: '', words: [], segments: [] }, vad);
}

/** Build FFmpeg trimmed WAV cutting silent gaps >= minSilenceSec, leaving natural breath pad */
function applyVadJumpCut(audioFile, vadResult, opts, outWav, log) {
  opts = opts || {};
  const speechSegs = (vadResult && vadResult.speechSegments) || [];
  if (!speechSegs.length) return null;
  const origDur = Number((vadResult && vadResult.duration) || probe(audioFile).duration || 0);
  const padSec = clamp(opts.padSec, 0.02, 0.5, 0.08);
  const minGap = clamp(opts.minSilenceSec, 0.15, 5, 0.35);

  const kept = [];
  for (const s of speechSegs) {
    const st = Math.max(0, Number(s.start) - padSec);
    const en = Math.min(origDur || (Number(s.end) + padSec), Number(s.end) + padSec);
    if (kept.length && st - kept[kept.length - 1].end < minGap) {
      kept[kept.length - 1].end = Math.max(kept[kept.length - 1].end, en);
    } else {
      kept.push({ start: Number(st.toFixed(3)), end: Number(en.toFixed(3)) });
    }
  }
  if (!kept.length) return null;

  const trimmedDur = kept.reduce((a, b) => a + (b.end - b.start), 0);
  const removedSec = Math.max(0, origDur - trimmedDur);
  if (removedSec < 0.25) return null; // already tight

  const parts = [];
  const labels = [];
  kept.forEach((seg, idx) => {
    parts.push('[0:a]atrim=start=' + seg.start.toFixed(3) + ':end=' + seg.end.toFixed(3) + ',asetpts=PTS-STARTPTS[kc' + idx + ']');
    labels.push('[kc' + idx + ']');
  });
  parts.push(labels.join('') + 'concat=n=' + kept.length + ':v=0:a=1,aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[kout]');
  const r = spawnSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-i', audioFile,
    '-filter_complex', parts.join(';'),
    '-map', '[kout]',
    '-c:a', 'pcm_s16le', outWav
  ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120000 });
  if (r.error || r.status !== 0 || !fs.existsSync(outWav)) {
    if (log) log('vadCut WARNING: ffmpeg trim failed — keeping untrimmed audio');
    return null;
  }

  // Offset table so original timestamps map onto tight-cut timeline
  let outCursor = 0;
  const mapSegments = kept.map((seg) => {
    const m = { origStart: seg.start, origEnd: seg.end, newStart: outCursor, dur: seg.end - seg.start };
    outCursor += m.dur;
    return m;
  });

  const remapTime = (t) => {
    for (let i = 0; i < mapSegments.length; i++) {
      const m = mapSegments[i];
      if (t <= m.origEnd) {
        return Number(Math.max(m.newStart, m.newStart + Math.max(0, t - m.origStart)).toFixed(3));
      }
    }
    return Number(outCursor.toFixed(3));
  };

  return {
    file: outWav,
    originalDuration: Number(origDur.toFixed(3)),
    trimmedDuration: Number(trimmedDur.toFixed(3)),
    removedSec: Number(removedSec.toFixed(3)),
    kept,
    remapTime
  };
}

function tagWordEmphasis(wordStr) {
  const clean = String(wordStr || '').replace(/[^A-Za-z0-9$%€£¥+-]/g, '');
  if (!clean) return false;
  if (/[\d$%€£¥]/.test(clean)) return true;
  if (clean.length >= 3 && clean === clean.toUpperCase() && /[A-Z]/.test(clean)) return true;
  return /^(NEVER|ALWAYS|STOP|SECRET|BILLION|MILLION|HUNDRED|FREE|FAST|ZERO|PROOF|REAL|VIRAL|SHOCKING|WARNING|TRUTH|BEST|ONLY|WHY|NOW)$/i.test(clean);
}

function groupWordsToCaptions(words, wordsPerCaption, opts) {
  const n = clamp(wordsPerCaption, 1, 10, 3);
  const maxPause = clamp(opts && opts.maxPauseSec, 0.12, 2.0, 0.36);
  const out = [];
  let chunk = [];
  const flush = () => {
    if (!chunk.length) return;
    out.push({
      start: Number(chunk[0].start),
      end: Number(Math.max(chunk[chunk.length - 1].end, chunk[0].start + 0.15)),
      text: chunk.map((w) => w.word).join(' '),
      words: chunk.map((w) => Object.assign({}, w))
    });
    chunk = [];
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (!w || !w.word) continue;
    if (chunk.length) {
      const prevEnd = Number(chunk[chunk.length - 1].end) || 0;
      const curStart = Number(w.start) || 0;
      if (curStart - prevEnd > maxPause) flush();
    }
    chunk.push(w);
    const txt = String(w.word || '').trim();
    const isSentenceEnd = /[.!?…—;:]$/.test(txt);
    const isClauseComma = /,$/.test(txt) && chunk.length >= Math.max(2, Math.min(n, 3));
    if (chunk.length >= n || (chunk.length >= 1 && isSentenceEnd) || isClauseComma) {
      flush();
    }
  }
  flush();
  return out;
}

/**
 * runSpeechPipeline — v9 pre-render neural speech intelligence:
 *   1) Runs after synth/kokoro/tts expansion & before timeline/DSP.
 *   2) Performs Silero VAD + faster-whisper + WhisperX alignment on VO tracks
 *      or timeline audio/video tracks when requested by job.speech or VO scripts.
 *   3) Populates job.words[], job.captions[] (if absent / autoCaptions), and
 *      job.__speech { speechSegments, silences, engine, words }.
 */
async function runSpeechPipeline({ job, tmpDir, jobDir, log, window }) {
  const sp = (job && job.speech) || {};
  const enabled = sp.enabled !== false;
  if (!enabled) return null;

  const voTracks = [];
  if (job.audio && Array.isArray(job.audio.vo)) {
    job.audio.vo.forEach((t) => { if (t && t.src && !t.__chunkSkip) voTracks.push(t); });
  }
  if (job.timeline && Array.isArray(job.timeline.tracks)) {
    job.timeline.tracks.forEach((tr) => {
      if (tr && tr.type === 'vo' && tr.src && !tr.__chunkSkip) voTracks.push(tr);
    });
  }
  // v12.4 slice-aware: in a chunk worker, plain audio-file VO tracks that live
  // entirely outside this runner's [t0,t1) window are not downloaded, not
  // VAD'd, not aligned — the chunk owning them does that work (expandJobSynth
  // already skipped out-of-window synth sources, so TTS is exactly 1× fleet-wide).
  if (window) {
    for (let i = voTracks.length - 1; i >= 0; i--) {
      const tr = voTracks[i];
      if (!trackIntersectsWindow(tr, window, tr.__duration)) {
        log('slice-aware speech: VO track at ' + (Number(tr.start) || 0).toFixed(1) + 's outside window [' +
          Number(window.t0).toFixed(1) + ',' + Number(window.t1).toFixed(1) + ') — skipping alignment');
        voTracks.splice(i, 1);
      }
    }
  }

  const wantsTranscribe = !!sp.transcribe || (typeof sp.src === 'string' && !!sp.src.trim());
  const wantsAlign = sp.align !== false && voTracks.some((t) => !!t.__script);
  const wantsVad = sp.vad !== false && (voTracks.length > 0 || wantsTranscribe || !!sp.vadCut);

  if (!wantsTranscribe && !wantsAlign && !wantsVad) return null;

  fs.mkdirSync(tmpDir, { recursive: true });
  const allWords = [];
  const allSpeechSegs = [];
  const allSilences = [];
  const transcriptChunks = [];
  let primaryEngine = null;
  let detectedLang = sp.language && sp.language !== 'auto' ? sp.language : null;

  // Case A: Explicit transcribe source in job.speech.src or audio-only VO tracks without script
  // v11 (H16): remember which file Case A already word-collected — Case B must not
  // collect the SAME audio's words again (the double-push produced 'the the market
  // market' captions on the common transcribe+kokoro combo).
  let caseAWordFile = null;
  if (wantsTranscribe) {
    let targetSrc = sp.src;
    if (!targetSrc && voTracks.length) targetSrc = voTracks[0].src;
    if (targetSrc) {
      try {
        const audioFile = fs.existsSync(targetSrc) && path.isAbsolute(targetSrc)
          ? targetSrc
          : await downloadAsset(targetSrc, tmpDir, jobDir, job);
        const res = transcribeAndAlign(audioFile, {
          model: sp.model || 'base',
          language: sp.language || 'auto',
          align: sp.align !== false,
          vad: sp.vad !== false
        }, log);
        primaryEngine = res.engine || 'faster-whisper';
        detectedLang = detectedLang || res.language || 'en';
        if (res.text) transcriptChunks.push(res.text);

        let cutInfo = null;
        if (sp.vadCut) {
          const cutPath = path.join(tmpDir, 'speech-vadcut.wav');
          const cutOpts = typeof sp.vadCut === 'object' ? sp.vadCut : {};
          cutInfo = applyVadJumpCut(audioFile, res, cutOpts, cutPath, log);
          if (cutInfo) {
            if (voTracks[0] && voTracks[0].src === targetSrc) voTracks[0].src = cutInfo.file;
            log('silero-vad jumpcut: trimmed ' + cutInfo.removedSec + 's dead air (' +
              cutInfo.originalDuration + 's -> ' + cutInfo.trimmedDuration + 's)');
          }
        }

        for (const w of res.words || []) {
          const st = cutInfo ? cutInfo.remapTime(w.start) : w.start;
          const en = cutInfo ? Math.max(st + 0.05, cutInfo.remapTime(w.end)) : w.end;
          allWords.push({
            word: w.word,
            start: Number(st.toFixed(3)),
            end: Number(en.toFixed(3)),
            score: w.score,
            emphasis: sp.emphasisAuto !== false ? tagWordEmphasis(w.word) : false
          });
        }
        caseAWordFile = path.resolve(audioFile);
        (res.speechSegments || []).forEach((s) => allSpeechSegs.push(s));
        (res.silences || []).forEach((s) => allSilences.push(s));
        log('speech AI (' + primaryEngine + '): ' + allWords.length + ' aligned words, ' +
          allSpeechSegs.length + ' speech segments');
      } catch (e) {
        log('speech AI WARNING (transcribe skipped): ' + e.message.slice(0, 160));
      }
    }
  }

  // Case B: VO tracks (Kokoro / TTS / Audio) — align known scripts or run Silero VAD
  const seenFiles = new Set();
  for (let i = 0; i < voTracks.length; i++) {
    const tr = voTracks[i];
    if (!tr.src) continue;
    let filePath = tr.src;
    if (!(fs.existsSync(filePath) && path.isAbsolute(filePath))) {
      try {
        filePath = await downloadAsset(tr.src, tmpDir, jobDir, job);
      } catch (e) {
        continue;
      }
    }
    if (seenFiles.has(filePath + '@' + (tr.start || 0))) continue;
    seenFiles.add(filePath + '@' + (tr.start || 0));

    let offset = clamp(tr.start, 0, 1e6, 0);
    let cutInfo = null;
    let trackRes = null;

    if (tr.__script && (sp.align !== false || sp.vadCut)) {
      trackRes = transcribeAndAlign(filePath, {
        knownText: tr.__script,
        language: tr.__speechLang || sp.language || 'en',
        vad: sp.vad !== false
      }, log);
      primaryEngine = primaryEngine || trackRes.engine;
      detectedLang = detectedLang || trackRes.language || tr.__speechLang || 'en';
    } else if (wantsVad || (sp.transcribe !== false && !allWords.length)) {
      if (!allWords.length && sp.transcribe === true) {
        trackRes = transcribeAndAlign(filePath, {
          model: sp.model || 'base',
          language: sp.language || 'auto',
          align: sp.align !== false,
          vad: sp.vad !== false
        }, log);
      } else {
        trackRes = runVad(filePath, sp.vadOpts || {}, log);
      }
      primaryEngine = primaryEngine || trackRes.engine;
    }

    if (!trackRes) continue;

    if (sp.vadCut) {
      const cutPath = path.join(tmpDir, 'vo-' + i + '-vadcut.wav');
      const cutOpts = typeof sp.vadCut === 'object' ? sp.vadCut : {};
      cutInfo = applyVadJumpCut(filePath, trackRes, cutOpts, cutPath, log);
      if (cutInfo) {
        tr.src = cutInfo.file;
        tr.__duration = cutInfo.trimmedDuration;
        log('silero-vad jumpcut (VO #' + (i + 1) + '): trimmed ' + cutInfo.removedSec + 's silence');
      }
    }

    if ((!wantsTranscribe || tr.__script) && !(caseAWordFile && path.resolve(filePath) === caseAWordFile)) {
      for (const w of trackRes.words || []) {
        const ws = cutInfo ? cutInfo.remapTime(w.start) : w.start;
        const we = cutInfo ? Math.max(ws + 0.05, cutInfo.remapTime(w.end)) : w.end;
        allWords.push({
          word: w.word,
          start: Number((offset + ws).toFixed(3)),
          end: Number((offset + we).toFixed(3)),
          score: w.score,
          emphasis: sp.emphasisAuto !== false ? tagWordEmphasis(w.word) : false
        });
      }
    }

    for (const s of trackRes.speechSegments || []) {
      const ss = cutInfo ? cutInfo.remapTime(s.start) : s.start;
      const se = cutInfo ? Math.max(ss + 0.02, cutInfo.remapTime(s.end)) : s.end;
      allSpeechSegs.push({ start: Number((offset + ss).toFixed(3)), end: Number((offset + se).toFixed(3)) });
    }
    for (const sl of trackRes.silences || []) {
      if (!cutInfo) {
        allSilences.push({ start: Number((offset + sl.start).toFixed(3)), end: Number((offset + sl.end).toFixed(3)) });
      }
    }
  }

  allWords.sort((a, b) => a.start - b.start);
  allSpeechSegs.sort((a, b) => a.start - b.start);
  allSilences.sort((a, b) => a.start - b.start);

  let voEnd = 0;
  for (const tr of voTracks) {
    const st = Number(tr.start) || 0;
    let d = Number(tr.__duration) || 0;
    if (!d && tr.src && fs.existsSync(tr.src)) {
      try { d = Number(probe(tr.src).duration) || 0; tr.__duration = d; } catch (e) {}
    }
    if (tr.end != null && Number.isFinite(Number(tr.end))) {
      d = Math.min(d || (Number(tr.end) - st), Math.max(0, Number(tr.end) - st));
    }
    if (st + d > voEnd) voEnd = st + d;
  }
  if (allWords.length) {
    voEnd = Math.max(voEnd, Number(allWords[allWords.length - 1].end) || 0);
  }
  if (allSpeechSegs.length) {
    voEnd = Math.max(voEnd, Number(allSpeechSegs[allSpeechSegs.length - 1].end) || 0);
  }

  // Write word timestamps & captions onto job when requested / missing
  const outSpec = (job && job.output) || {};
  const isPortrait = ['9:16', '4:5', '3:4'].includes(String(outSpec.aspect || '')) ||
    (Number(outSpec.height) > 0 && Number(outSpec.width) > 0 && Number(outSpec.height) > Number(outSpec.width));
  const defaultWpc = isPortrait ? 3 : 4;

  if (allWords.length) {
    if (!Array.isArray(job.words) || !job.words.length || sp.overwriteWords) {
      job.words = allWords;
    }
    const existingCaps = Array.isArray(job.captions) ? job.captions : [];
    const wordSpan = Math.max(0, (allWords[allWords.length - 1].end || 0) - (allWords[0].start || 0));
    const looksLikeStalePlaceholder = existingCaps.length === 1 && allWords.length >= 4 &&
      ((Number(existingCaps[0].end) - Number(existingCaps[0].start)) < wordSpan * 0.45);
    if (sp.autoCaptions === true || !existingCaps.length || (sp.autoCaptions !== false && looksLikeStalePlaceholder)) {
      if (sp.autoCaptions !== false) {
        job.captions = groupWordsToCaptions(allWords, sp.wordsPerCaption || defaultWpc);
        if (looksLikeStalePlaceholder && log) {
          log('speech AI: replaced partial placeholder caption with ' + job.captions.length + ' aligned captions');
        }
      }
    }
    if (sp.captionStyle) {
      job.captionsStyle = Object.assign({ style: sp.captionStyle, styleMode: sp.captionStyle }, job.captionsStyle || {});
      job.captionsStyle.style = sp.captionStyle;
      job.captionsStyle.styleMode = sp.captionStyle;
    } else if (job.captionsStyle && job.captionsStyle.style && !job.captionsStyle.styleMode) {
      job.captionsStyle.styleMode = job.captionsStyle.style;
    }
    if (transcriptChunks.length && !job.script) {
      job.script = transcriptChunks.join(' ').trim();
    }
  }

  const summary = {
    engine: primaryEngine || 'silero-vad',
    language: detectedLang || 'en',
    wordCount: allWords.length,
    captionCount: (job.captions || []).length,
    voEnd: Number(voEnd.toFixed(3)),
    speechSegments: allSpeechSegs,
    silences: allSilences
  };
  job.__speech = summary;
  return summary;
}

module.exports = {
  KOKORO_VOICES,
  findPython,
  isKokoroSrc,
  parseKokoroSrc,
  kokoroTo,
  runVad,
  transcribeAndAlign,
  applyVadJumpCut,
  groupWordsToCaptions,
  runSpeechPipeline
};
