'use strict';

/**
 * Composition (v4): downloads audio/layer assets, then drives FFmpeg:
 *   video input (piped segment concat | legacy frame glob) + audio
 *   (VO/BGM/SFX/autoSfx/page-audio/layer audio) + overlay layers
 *   (+ watermark, alpha from removeBg) -> MP4 / WebM / GIF / MOV.
 *
 * v4 additions:
 *   - concat input: per-worker H.264 segments from the piped capture
 *   - output.motionBlur: tmix shutter blur (4 | 8 …)
 *   - output.supersample: 2x capture -> Lanczos downscale
 *   - output.lut: .cube URL (lut3d) or named film looks
 *   - audio: loudnorm -14 LUFS / -1.5 dBTP mastering, sfx pan + pitch,
 *     procedural page-audio (renderkitAudio hook) auto-mixed
 *   - output.seamlessLoop: tail crossfaded into the head for perfect loops
 *   - output.stems: .srt / .vtt sidecars + audio-mix.wav export
 *   - output.transparent: VP9 yuva420p (.webm) / ProRes 4444 (.mov) alpha
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { probe, downloadAsset } = require('./assets');
const { clamp, autoSfxTriggers, fmtDuration } = require('./util');
const { buildWatermarkLayer } = require('./media');

/* named film looks (curated filter chains — honest approximations, applied
 * in milliseconds; a real .cube URL via output.lut uses full lut3d) */
const LUT_LOOKS = {
  'kodak-2383': 'eq=contrast=1.06:saturation=1.14:gamma=0.985,colorbalance=rs=0.04:gs=0.015:bs=-0.05',
  'teal-orange': 'eq=saturation=1.18:contrast=1.05,colorbalance=rs=0.05:rm=0.02:bs=-0.07',
  'noir': 'eq=saturation=0:contrast=1.28:gamma=1.02,curves=all=0/0.04 0.5/0.5 1/0.97',
  'bleach-bypass': 'eq=saturation=0.42:contrast=1.32',
  'warm-vintage': 'eq=saturation=0.9:gamma=1.05,colorbalance=rs=0.06:gs=0.02:bs=-0.03',
  'cyberpunk': 'eq=saturation=1.35:contrast=1.1,colorbalance=rm=0.05:bm=0.06:bs=-0.02'
};

function srtTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ',' +
    ss.toFixed(3).padStart(6, '0');
}
function vttTime(sec) { return srtTime(sec).replace(',', '.'); }

function writeStems({ job, outDir, id, dur }) {
  const caps = Array.isArray(job.captions) ? job.captions : [];
  const files = [];
  if (caps.length) {
    const srt = caps.map((c, i) =>
      (i + 1) + '\n' + srtTime(c.start) + ' --> ' + srtTime(c.end) + '\n' + String(c.text || '').trim() + '\n'
    ).join('\n');
    const srtFile = path.join(outDir, id + '.srt');
    fs.writeFileSync(srtFile, srt);
    files.push(srtFile);
    const vtt = 'WEBVTT\n\n' + caps.map((c, i) =>
      (i + 1) + '\n' + vttTime(c.start) + ' --> ' + vttTime(c.end) + '\n' + String(c.text || '').trim() + '\n'
    ).join('\n');
    const vttFile = path.join(outDir, id + '.vtt');
    fs.writeFileSync(vttFile, vtt);
    files.push(vttFile);
  }
  return files;
}

/** constant-power stereo pan factor pair for p in [-1, 1]. */
function panFactors(p) {
  const th = ((clamp(p, -1, 1, 0) + 1) * Math.PI) / 4;
  return { l: Math.cos(th), r: Math.sin(th) };
}

function audioChain(idx, p, dur) {
  const parts = [];
  const vol = clamp(p.volume, 0, 10, 1);
  if (vol !== 1) parts.push('volume=' + vol.toFixed(3));
  if (p.fadeIn > 0) parts.push('afade=t=in:st=' + p.start.toFixed(3) + ':d=' + Math.min(p.fadeIn, dur));
  const foSt = dur - p.start - p.fadeOut;
  if (p.fadeOut > 0 && foSt > 0) parts.push('afade=t=out:st=' + foSt.toFixed(3) + ':d=' + Math.min(p.fadeOut, dur));
  if (p.pitch && p.pitch > 0 && p.pitch !== 1) {
    parts.push('asetrate=44100*' + clamp(p.pitch, 0.25, 4, 1).toFixed(4) + ',aresample=44100');
  }
  if (p.pan != null && p.pan !== 0) {
    // NOTE: the pan filter's channel-expression grammar does NOT accept
    // parentheses — distribute the mix gain over each input channel.
    const { l, r } = panFactors(p.pan);
    const L = (0.5 * l).toFixed(4), R = (0.5 * r).toFixed(4);
    parts.push('pan=stereo|c0=' + L + '*c0+' + L + '*c1|c1=' + R + '*c0+' + R + '*c1');
  }
  if (p.start > 0) parts.push('adelay=' + Math.round(p.start * 1000) + ':all=1');
  parts.push('aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo');
  return '[' + idx + ':a]' + parts.join(',') + '[a' + idx + ']';
}

/** Expand audio.autoSfx into concrete sfx entries (word/caption triggers). */
function expandAutoSfx(job, dur) {
  const a = job.audio || {};
  const as = a.autoSfx;
  if (!as || !as.src || !Array.isArray(job.captions) || !job.captions.length) return null;
  const triggers = autoSfxTriggers(job.captions, as);
  const tracks = triggers
    .filter((t) => t <= dur + 0.05)
    .map((t) => ({
      src: as.src, at: Math.max(0, Math.min(t, dur - 0.05)),
      volume: clamp(as.volume, 0, 10, 0.5),
      pan: clamp(as.pan, -1, 1, 0),
      pitch: as.pitch
    }));
  return { tracks, triggers: triggers.length, per: as.per || 'word' };
}

function ffmpeg(args, log, timeoutMin) {
  const t0 = Date.now();
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024, timeout: (timeoutMin || 10) * 60000 });
  if (r.error || r.status !== 0) {
    throw new Error('ffmpeg failed (' + (r.error ? r.error.code + ' — is ffmpeg installed and on PATH?' : r.status) + '): ' +
      String(r.stderr || r.stdout || '').slice(-2000));
  }
  return ((Date.now() - t0) / 1000).toFixed(1);
}

async function fetchLut(lut, tmpDir, log) {
  // returns a filter chain fragment string, or null
  const name = String(lut || '').trim();
  if (!name) return null;
  if (LUT_LOOKS[name.toLowerCase()]) {
    log('color: film look "' + name + '" (' + LUT_LOOKS[name.toLowerCase()] + ')');
    return LUT_LOOKS[name.toLowerCase()];
  }
  if (/^https?:\/\//i.test(name)) {
    const res = await fetch(name, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error('lut download failed: HTTP ' + res.status);
    const cube = path.join(tmpDir, 'lut.cube');
    fs.writeFileSync(cube, Buffer.from(await res.arrayBuffer()));
    log('color: lut3d from ' + name.slice(0, 100));
    return 'lut3d=file="' + cube + '"';
  }
  if (fs.existsSync(name)) return 'lut3d=file="' + path.resolve(name) + '"';
  log('WARNING unknown lut "' + name + '" — known looks: ' + Object.keys(LUT_LOOKS).join(', ') + ', or a .cube URL/path');
  return null;
}

async function compose({ job, framesDir, outPath, W, H, dur, fps, log, workers, capture }) {
  const tmpDir = path.join(path.dirname(outPath), '.assets');
  fs.mkdirSync(tmpDir, { recursive: true });
  const jobDir = path.dirname(job.__file || '.');
  const out = job.output || {};
  const transparent = capture && capture.spec && capture.spec.transparent;

  // ---- watermark -> extra layer --------------------------------------
  if (job.watermark && !transparent) {
    try {
      const wmLayer = await buildWatermarkLayer(job.watermark, W, H, dur, tmpDir, jobDir, job, log);
      job = Object.assign({}, job, {
        layers: (job.layers || []).concat([wmLayer])
      });
      log('watermark layer appended');
    } catch (e) {
      log('WARNING watermark skipped: ' + e.message);
    }
  }

  // ---- collect audio tracks ------------------------------------------
  const audioTracks = [];
  const audioInputs = []; // {file, args}
  const a = (job.audio || {});
  for (const t of a.vo || []) {
    audioTracks.push({ src: t.src, start: clamp(t.start, 0, dur, 0), volume: clamp(t.volume, 0, 10, 1), fadeIn: clamp(t.fadeIn, 0, 10, 0), fadeOut: clamp(t.fadeOut, 0, 10, 0), kind: 'vo' });
  }
  for (const t of a.bgm || []) {
    const tr = { src: t.src, start: clamp(t.start, 0, dur, 0), volume: clamp(t.volume, 0, 10, 0.25), fadeIn: clamp(t.fadeIn, 0, 10, 0.3), fadeOut: clamp(t.fadeOut, 0, 10, 1.5), loop: t.loop !== false, kind: 'bgm' };
    tr.inputArgs = tr.loop ? ['-stream_loop', '-1', '-t', String(dur + 1)] : [];
    audioTracks.push(tr);
  }
  const auto = expandAutoSfx(job, dur);
  if (auto && auto.tracks.length) {
    log('autoSfx: ' + auto.tracks.length + ' trigger(s) (' + auto.per + '-paced) from captions');
    for (const t of auto.tracks) audioTracks.push({ src: t.src, start: t.at, volume: t.volume, fadeIn: 0, fadeOut: 0, pan: t.pan, pitch: t.pitch, kind: 'sfx' });
  }
  for (const t of a.sfx || []) {
    audioTracks.push({ src: t.src, start: clamp(t.at, 0, dur, 0), volume: clamp(t.volume, 0, 10, 0.8), fadeIn: 0, fadeOut: 0, pan: t.pan, pitch: t.pitch, kind: 'sfx' });
  }
  // v4: page-generated procedural audio (window.renderkitAudio hook)
  if (job.__pageAudio && fs.existsSync(job.__pageAudio)) {
    audioTracks.push({ src: job.__pageAudio, start: 0, volume: clamp((job.audio && job.audio.pageVolume) || 1, 0, 10, 1), fadeIn: 0, fadeOut: 0, kind: 'page' });
    log('audio: page WebAudio track mixed in (' + (fs.statSync(job.__pageAudio).size / 1048576).toFixed(1) + ' MB)');
  }

  // ---- resolve + probe everything ------------------------------------
  const layersIn = [];
  for (const L of job.layers || []) {
    const file = L.__file || await downloadAsset(L.src, tmpDir, jobDir, job);
    const info = probe(file);
    if (!info.w || !info.h) throw new Error('layer has no video stream: ' + String(L.src).slice(0, 120));
    layersIn.push({ L, file, info });
  }
  for (const t of audioTracks) {
    if (t.src && fs.existsSync(t.src) && path.isAbsolute(t.src)) { t.file = t.src; continue; }
    const file = await downloadAsset(t.src, tmpDir, jobDir, job);
    const info = probe(file);
    if (!info.hasAudio) throw new Error('audio track has no audio stream: ' + String(t.src).slice(0, 120));
    t.file = file;
  }
  log('assets ready: ' + layersIn.length + ' layer(s), ' + audioTracks.length + ' audio track(s)' +
      (auto ? ' (incl. ' + auto.tracks.length + ' autoSfx)' : ''));

  // layer audio (video layers that carry sound)
  const layerAudio = layersIn.filter((x) => x.L.type === 'video' && x.info.hasAudio && x.L.muted !== true);

  // ---- input 0: piped segment concat (v4) or legacy frame glob ----------
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin'];
  const isConcat = !!(capture && Array.isArray(capture.segments) && capture.segments.length);
  let listFile = null;
  if (isConcat) {
    listFile = path.join(tmpDir, 'concat.txt');
    fs.writeFileSync(listFile, capture.segments.map((f) => "file '" + path.resolve(f).replace(/'/g, "'\\''") + "'").join('\n') + '\n');
    args.push('-f', 'concat', '-safe', '0', '-i', listFile);
  } else {
    const ext = transparent ? '.png' : '.jpg';
    args.push('-framerate', String(fps), '-i', path.join(framesDir, 'f%06d' + ext));
  }
  let nextInput = 1;
  const audioIdx = [];
  for (const t of audioTracks) {
    args.push(...(t.inputArgs || []), '-i', t.file);
    audioIdx.push({ idx: nextInput, track: t });
    nextInput++;
  }
  const layerIdx = [];
  for (const x of layersIn) {
    const L = x.L;
    const end = Math.min(clamp(L.end, 0, dur, dur), dur);
    if (L.type === 'image') args.push('-loop', '1', '-t', String(dur), '-i', x.file);
    else args.push('-ss', String(clamp(L.ss, 0, 1e9, 0)), '-i', x.file);
    layerIdx.push({ idx: nextInput, x, end });
    nextInput++;
  }

  // ---- filter graph ----------------------------------------------------
  const graph = [];
  let vLabel = '[vout]';

  // base: frames arrive at capture resolution -> downscale (supersample,
  // Lanczos) to the output W x H and normalize range
  const capW = (capture && capture.spec && capture.spec.captureWidth) || W;
  const capH = (capture && capture.spec && capture.spec.captureHeight) || H;
  const isSs = capW !== W || capH !== H;
  const baseParts = [];
  if (isSs) baseParts.push('scale=' + W + ':' + H + ':flags=lanczos');
  if (!transparent) baseParts.push('scale=out_range=tv');
  baseParts.push(transparent ? 'format=rgba' : 'format=yuv420p');
  const baseChain = (label) => '[0:v]' + (baseParts.length ? baseParts.join(',') + label : label);
  const pixOut = transparent ? 'rgba' : 'yuv420p';
  if (layerIdx.length) {
    graph.push(baseChain('[b0]'));
    layerIdx.forEach((li, n) => {
      const L = li.x.L;
      const start = clamp(L.start, 0, dur, 0);
      const opacity = clamp(L.opacity, 0, 1, 1);
      let tw = Math.max(2, Math.round(clamp(L.w, 0.01, 1, 1) * W));
      let th;
      const fit = L.fit === 'cover' ? 'cover' : 'contain';
      if (fit === 'cover') {
        th = Math.max(2, Math.round(clamp(L.h, 0.01, 1, 1) * H));
        graph.push('[' + li.idx + ':v]scale=' + tw + ':' + th + ':force_original_aspect_ratio=increase,crop=' + tw + ':' + th + '[s' + n + ']');
      } else {
        const ar = li.x.info.w / li.x.info.h;
        th = Math.round(tw / ar);
        if (th > H) { th = H; tw = Math.max(2, Math.round(H * ar)); }
        graph.push('[' + li.idx + ':v]scale=' + tw + ':' + th + '[s' + n + ']');
      }
      let lbl = '[s' + n + ']';
      if (opacity < 1) {
        graph.push('[s' + n + ']format=rgba,colorchannelmixer=aa=' + opacity.toFixed(3) + '[o' + n + ']');
        lbl = '[o' + n + ']';
      }
      const x = Math.min(Math.max(0, Math.round(clamp(L.x, -0.5, 1.5, 0.5) * W - tw / 2)), Math.max(0, W - tw));
      const y = Math.min(Math.max(0, Math.round(clamp(L.y, -0.5, 1.5, 0.5) * H - th / 2)), Math.max(0, H - th));
      const next = n + 1 < layerIdx.length ? '[b' + (n + 1) + ']' : '[vraw]';
      graph.push((n === 0 ? '[b0]' : '[b' + n + ']') + lbl + 'overlay=x=' + x + ':y=' + y +
        ':enable=between(t\\,' + start.toFixed(3) + '\\,' + li.end.toFixed(3) + ')' + next);
    });
    graph.push('[vraw]format=' + pixOut + '[vpre]');
    vLabel = '[vpre]';
  } else {
    graph.push(baseChain('[vpre]'));
    vLabel = '[vpre]';
  }

  // ---- v4 finishing: motion blur + LUT --------------------------------
  const motionBlur = Math.round(clamp(out.motionBlur, 1, 16, 0));
  if (motionBlur >= 2) {
    graph.push(vLabel + 'tmix=frames=' + motionBlur + '[vblur]');
    vLabel = '[vblur]';
    log('motion blur: tmix x' + motionBlur);
  }
  if (!transparent) {
    const lutChain = await fetchLut(out.lut, tmpDir, log);
    if (lutChain) {
      graph.push(vLabel + lutChain + '[vlut]');
      vLabel = '[vlut]';
    }
  }

  // ---- audio graph with VO ducking + loudnorm ------------------------
  const format = out.format || 'mp4';
  const hasAudioOut = format !== 'gif' && (audioIdx.length + layerAudio.length) > 0;
  const wantLoudnorm = hasAudioOut && out.loudnorm !== false;

  let aLabel = null;
  if (hasAudioOut) {
    const voLabels = [], bgmLabels = [], otherLabels = [];
    for (const { idx, track } of audioIdx) {
      graph.push(audioChain(idx, track, dur));
      const lbl = '[a' + idx + ']';
      if (track.kind === 'vo') voLabels.push(lbl);
      else if (track.kind === 'bgm') bgmLabels.push(lbl);
      else otherLabels.push(lbl);
    }
    for (const li of layerAudio) {
      const L = li.x.L;
      const vol = clamp(L.volume, 0, 10, 1);
      const parts = [];
      if (vol !== 1) parts.push('volume=' + vol.toFixed(3));
      const st = clamp(L.start, 0, dur, 0);
      if (st > 0) parts.push('adelay=' + Math.round(st * 1000) + ':all=1');
      parts.push('aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo');
      graph.push('[' + li.idx + ':a]' + parts.join(',') + '[la' + li.idx + ']');
      otherLabels.push('[la' + li.idx + ']');
    }

    // VO ducking: bgm sidechain-compressed under the VO mix
    const duckCfg = (job.audio && job.audio.duck) || {};
    const duckOn = duckCfg.enabled === false ? false : (duckCfg.enabled === true || undefined);
    const wantDuck = duckCfg.enabled === undefined ? (voLabels.length > 0 && bgmLabels.length > 0) : duckOn;
    let finalParts;
    if (wantDuck && voLabels.length && bgmLabels.length) {
      const th = clamp(duckCfg.threshold, 0.001, 1, 0.02);
      const ratio = clamp(duckCfg.ratio, 1, 30, 8);
      const attack = clamp(duckCfg.attack, 0.1, 2000, 8);    // ms
      const release = clamp(duckCfg.release, 1, 5000, 350);  // ms
      const mixLabel = (labels, name) => {
        if (labels.length === 1) return labels[0];
        graph.push(labels.join('') + 'amix=inputs=' + labels.length + ':normalize=0:dropout_transition=0[' + name + ']');
        return '[' + name + ']';
      };
      const bgmMix = mixLabel(bgmLabels, 'bgmmix');
      let voMix, voSc;
      if (voLabels.length === 1) {
        graph.push(voLabels[0] + 'asplit=2[vosc][vomix]');
        voSc = '[vosc]'; voMix = '[vomix]';
      } else {
        graph.push(voLabels.join('') + 'amix=inputs=' + voLabels.length + ':normalize=0:dropout_transition=0,asplit=2[vosc][vomix]');
        voSc = '[vosc]'; voMix = '[vomix]';
      }
      graph.push(bgmMix + voSc + 'sidechaincompress=threshold=' + th + ':ratio=' + ratio +
        ':attack=' + attack + ':release=' + release + '[bgmduck]');
      log('audio: VO ducking ON (sidechaincompress threshold ' + th + ' ratio ' + ratio + ')');
      finalParts = ['[bgmduck]', voMix].concat(otherLabels);
    } else {
      finalParts = voLabels.concat(bgmLabels, otherLabels);
    }

    const master = wantLoudnorm ? ',loudnorm=I=-14:TP=-1.5:LRA=11,aresample=44100' : '';
    log('audio: ' + (wantLoudnorm ? 'EBU R128 loudnorm to -14 LUFS / -1.5 dBTP' : 'loudnorm off'));
    if (finalParts.length === 1) {
      graph.push(finalParts[0] + 'apad,atrim=0:' + dur.toFixed(3) + ',asetpts=N/SR/TB' + master + '[aout]');
      aLabel = '[aout]';
    } else if (finalParts.length > 1) {
      graph.push(finalParts.join('') + 'amix=inputs=' + finalParts.length + ':normalize=0:dropout_transition=0,apad,atrim=0:' + dur.toFixed(3) + ',asetpts=N/SR/TB' + master + '[aout]');
      aLabel = '[aout]';
    }
  } else if (format === 'gif' && (job.audio || {}).vo) {
    log('note: GIF has no audio — audio mix skipped');
  }

  // ---- encode -----------------------------------------------------------
  const outFmt = format;
  if (outFmt === 'gif') {
    graph.push(vLabel + 'split[g0][g1];[g0]palettegen=stats_mode=diff[pg];[g1][pg]paletteuse=dither=bayer:bayer_scale=5[vgif]');
    vLabel = '[vgif]';
  }
  if (graph.length) args.push('-filter_complex', graph.join(';'));
  args.push('-map', vLabel);
  if (aLabel) args.push('-map', aLabel);

  const pxPerSec = W * H * fps;
  if (outFmt === 'webm' || (transparent && outFmt !== 'mov')) {
    const crf = Math.round(clamp(out.crf, 4, 63, 32));
    if (transparent) {
      args.push(
        '-c:v', 'libvpx-vp9', '-crf', String(crf), '-b:v', '0', '-row-mt', '1',
        '-deadline', 'good', '-cpu-used', '4', '-pix_fmt', 'yuva420p',
        '-threads', '0', '-r', String(fps)
      );
      log('encode: VP9 with ALPHA (yuva420p, crf ' + crf + ', row-mt)');
    } else {
      args.push(
        '-c:v', 'libvpx-vp9', '-crf', String(crf), '-b:v', '0', '-row-mt', '1',
        '-deadline', 'good', '-cpu-used', '4', '-pix_fmt', 'yuv420p',
        '-threads', '0', '-r', String(fps)
      );
      log('encode: VP9 (crf ' + crf + ', row-mt, all threads)');
    }
    if (aLabel) args.push('-c:a', 'libopus', '-b:a', '160k');
  } else if (outFmt === 'mov' && transparent) {
    args.push(
      '-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le',
      '-vendor', 'ap10', '-r', String(fps)
    );
    if (aLabel) args.push('-c:a', 'pcm_s16le');
    log('encode: ProRes 4444 with ALPHA (yuva444p10le)');
  } else if (outFmt === 'gif') {
    args.push('-f', 'gif', '-loop', '0', '-r', String(fps), '-threads', '0');
    log('encode: GIF (animated palette, loop forever, no audio)');
  } else {
    const preset = pxPerSec > 130e6 ? 'veryfast' : 'medium';
    const crf = Math.round(clamp(out.crf, 0, 51, 18));
    args.push(
      '-c:v', 'libx264', '-preset', preset, '-crf', String(crf), '-pix_fmt', 'yuv420p',
      '-profile:v', 'high', '-r', String(fps),
      '-threads', '0', '-filter_complex_threads', '0'
    );
    if (aLabel) args.push('-c:a', 'aac', '-b:a', '192k');
    args.push('-movflags', '+faststart');
    log('encode: H.264 (crf ' + crf + ', preset ' + preset + ', all cores)');
  }
  args.push(outPath);

  log('ffmpeg graph: ' + graph.join(';\n').slice(0, 1800) + '\n(-> ' + path.basename(outPath) + ')');
  const encSecs = ffmpeg(args, log, 15);
  log('encode done in ' + encSecs + 's -> ' + outPath);

  // ---- v4: seamless loop crossfade (tail into head) --------------------
  const loopX = clamp(out.seamlessLoop, 0, Math.min(3, dur / 3), 0);
  if (loopX >= 0.1 && (outFmt === 'mp4' || outFmt === 'webm')) {
    const D = dur;
    const x = loopX;
    if (D >= 2 * x + 0.2) {
      const la = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', outPath];
      const fg = [
        '[0:v]split=2[v1][v2]',
        '[v1]trim=0:' + (D - x).toFixed(3) + ',setpts=PTS-STARTPTS[VA]',
        '[v2]trim=start=' + (D - x).toFixed(3) + ',setpts=PTS-STARTPTS[VB]',
        '[VA][VB]xfade=transition=fade:duration=' + x.toFixed(3) + ':offset=' + (D - 2 * x).toFixed(3) + '[VL]'
      ];
      const laArgs = ['-map', '[VL]'];
      if (aLabel) {
        fg.push('[0:a]asplit=2[a1][a2]',
          '[a1]atrim=0:' + (D - x).toFixed(3) + ',asetpts=PTS-STARTPTS[AA]',
          '[a2]atrim=start=' + (D - x).toFixed(3) + ',asetpts=PTS-STARTPTS[AB]',
          '[AA][AB]acrossfade=d=' + x.toFixed(3) + '[AL]');
        laArgs.push('-map', '[AL]');
      }
      la.push('-filter_complex', fg.join(';'), ...laArgs);
      if (outFmt === 'webm') {
        la.push('-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4', '-pix_fmt', transparent ? 'yuva420p' : 'yuv420p');
        if (aLabel) la.push('-c:a', 'libopus', '-b:a', '160k');
      } else {
        la.push('-c:v', 'libx264', '-preset', 'medium', '-crf', String(Math.round(clamp(out.crf, 0, 51, 18))), '-pix_fmt', 'yuv420p', '-movflags', '+faststart');
        if (aLabel) la.push('-c:a', 'aac', '-b:a', '192k');
      }
      const looped = outPath.replace(/(\.\w+)$/, '-loop$1');
      la.push(looped);
      try {
        const secs = ffmpeg(la, log, 10);
        log('seamless loop: crossfaded tail x' + x.toFixed(2) + 's -> ' + path.basename(looped) + ' (' + secs + 's)');
      } catch (e) {
        log('WARNING seamless loop failed: ' + e.message.slice(0, 200));
      }
    } else {
      log('seamlessLoop skipped: duration too short for crossfade');
    }
  }

  // ---- v4: stems (srt / vtt / audio-mix.wav) ---------------------------
  const stemFiles = [];
  if (out.stems === true) {
    const outDir = path.dirname(outPath);
    const id = path.basename(outPath).replace(/\.\w+$/, '');
    stemFiles.push(...writeStems({ job, outDir, id, dur }));
    if (aLabel) {
      const wav = path.join(path.dirname(outPath), id + '-audio-mix.wav');
      try {
        ffmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', outPath, '-vn', '-c:a', 'pcm_s16le', wav], log, 5);
        stemFiles.push(wav);
        log('stems: exported ' + path.basename(wav));
      } catch (e) { log('WARNING wav stem failed: ' + e.message.slice(0, 120)); }
    }
    if (stemFiles.length) log('stems: ' + stemFiles.map((f) => path.basename(f)).join(', '));
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
  return { outPath, stems: stemFiles };
}

module.exports = { compose, probe, downloadAsset, LUT_LOOKS };
