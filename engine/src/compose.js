'use strict';

/**
 * Composition (v2): downloads audio/layer assets, then drives FFmpeg to
 *   frames/*.jpg + audio (VO/BGM/SFX/autoSFX/layer audio) + overlay layers
 *   (+ watermark, alpha from removeBg) -> MP4 / WebM / GIF.
 *
 * v2 additions:
 *   - autoSfx: SFX auto-fired on every word/caption (from captions timing)
 *   - VO ducking: BGM sidechain-compressed under voiceover
 *   - watermark: text/image layer with corner positioning
 *   - output.format: mp4 | webm | gif
 *   - output.crf / quality control, explicit full-hardware thread flags
 *   - layers/assets preprocessed by media.js (removeBg alpha, ImageMagick edits)
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { probe, downloadAsset } = require('./assets');
const { clamp, autoSfxTriggers, fmtDuration } = require('./util');
const { buildWatermarkLayer } = require('./media');

function audioChain(idx, p, dur) {
  const parts = [];
  const vol = clamp(p.volume, 0, 10, 1);
  if (vol !== 1) parts.push('volume=' + vol.toFixed(3));
  if (p.fadeIn > 0) parts.push('afade=t=in:st=0:d=' + Math.min(p.fadeIn, dur));
  const foSt = dur - p.start - p.fadeOut;
  if (p.fadeOut > 0 && foSt > 0) parts.push('afade=t=out:st=' + foSt.toFixed(3) + ':d=' + Math.min(p.fadeOut, dur));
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
    .map((t) => ({ src: as.src, at: Math.max(0, Math.min(t, dur - 0.05)), volume: clamp(as.volume, 0, 10, 0.5) }));
  return { tracks, triggers: triggers.length, per: as.per || 'word' };
}

async function compose({ job, framesDir, outPath, W, H, dur, fps, log, workers }) {
  const tmpDir = path.join(path.dirname(outPath), '.assets');
  fs.mkdirSync(tmpDir, { recursive: true });
  const jobDir = path.dirname(job.__file || '.');

  // ---- watermark -> extra layer --------------------------------------
  if (job.watermark) {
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
    for (const t of auto.tracks) audioTracks.push({ src: t.src, start: t.at, volume: t.volume, fadeIn: 0, fadeOut: 0, kind: 'sfx' });
  }
  for (const t of a.sfx || []) {
    audioTracks.push({ src: t.src, start: clamp(t.at, 0, dur, 0), volume: clamp(t.volume, 0, 10, 0.8), fadeIn: 0, fadeOut: 0, kind: 'sfx' });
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
    const file = await downloadAsset(t.src, tmpDir, jobDir, job);
    const info = probe(file);
    if (!info.hasAudio) throw new Error('audio track has no audio stream: ' + String(t.src).slice(0, 120));
    t.file = file;
  }
  log('assets ready: ' + layersIn.length + ' layer(s), ' + audioTracks.length + ' audio track(s)' +
      (auto ? ' (incl. ' + auto.tracks.length + ' autoSfx)' : ''));

  // layer audio (video layers that carry sound)
  const layerAudio = layersIn.filter((x) => x.L.type === 'video' && x.info.hasAudio && x.L.muted !== true);

  // ---- build input list ----------------------------------------------
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin'];
  args.push('-framerate', String(fps), '-i', path.join(framesDir, 'f%06d.jpg')); // input 0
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
  if (layerIdx.length) {
    // base: JPEG frames are full-range -> normalize to limited-range yuv420p
    graph.push('[0:v]scale=out_range=tv,format=yuv420p[b0]');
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
    graph.push('[vraw]format=yuv420p[vout]');
  } else {
    graph.push('[0:v]scale=out_range=tv,format=yuv420p[vout]');
  }

  // ---- audio graph with VO ducking ------------------------------------
  const format = (job.output && job.output.format) || 'mp4';
  const hasAudioOut = format !== 'gif' && (audioIdx.length + layerAudio.length) > 0;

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
      // the VO mix feeds BOTH the sidechain and the final mix -> asplit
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

    if (finalParts.length === 1) {
      graph.push(finalParts[0] + 'apad,atrim=0:' + dur.toFixed(3) + ',asetpts=N/SR/TB[aout]');
      aLabel = '[aout]';
    } else if (finalParts.length > 1) {
      graph.push(finalParts.join('') + 'amix=inputs=' + finalParts.length + ':normalize=0:dropout_transition=0,apad,atrim=0:' + dur.toFixed(3) + ',asetpts=N/SR/TB[aout]');
      aLabel = '[aout]';
    }
  } else if (format === 'gif' && (job.audio || {}).vo) {
    log('note: GIF has no audio — audio mix skipped');
  }

  // ---- encode -----------------------------------------------------------
  const outFmt = format;
  if (outFmt === 'gif') {
    // two-stage palette in one graph: build it BEFORE -filter_complex is set
    graph.push('[vout]split[g0][g1];[g0]palettegen=stats_mode=diff[pg];[g1][pg]paletteuse=dither=bayer:bayer_scale=5[vgif]');
    vLabel = '[vgif]';
  }
  if (graph.length) args.push('-filter_complex', graph.join(';'));
  args.push('-map', vLabel || '0:v');
  if (aLabel) args.push('-map', aLabel);

  const pxPerSec = W * H * fps;
  if (outFmt === 'webm') {
    const crf = Math.round(clamp(job.output.crf, 4, 63, 32));
    args.push(
      '-c:v', 'libvpx-vp9', '-crf', String(crf), '-b:v', '0', '-row-mt', '1',
      '-deadline', 'good', '-cpu-used', '4', '-pix_fmt', 'yuv420p',
      '-threads', '0', '-r', String(fps)
    );
    if (aLabel) args.push('-c:a', 'libopus', '-b:a', '160k');
    log('encode: VP9 (crf ' + crf + ', row-mt, all threads)');
  } else if (outFmt === 'gif') {
    args.push('-f', 'gif', '-loop', '0', '-r', String(fps), '-threads', '0');
    log('encode: GIF (animated palette, loop forever, no audio)');
  } else {
    const preset = pxPerSec > 130e6 ? 'veryfast' : 'medium';
    const crf = Math.round(clamp(job.output.crf, 0, 51, 18));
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
  const t0 = Date.now();
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    throw new Error('ffmpeg failed (' + (r.error ? r.error.code + ' — is ffmpeg installed and on PATH?' : r.status) + '): ' +
      String(r.stderr || r.stdout || '').slice(-2000));
  }
  log('encode done in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's -> ' + outPath);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  return { outPath };
}

module.exports = { compose, probe, downloadAsset };
