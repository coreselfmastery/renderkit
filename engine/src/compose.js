'use strict';

/**
 * Composition: downloads audio/layer assets, then drives FFmpeg to
 *   frames/*.jpg  +  audio (VO/BGM/SFX/layer audio)  +  overlay layers
 *     -> single H.264/AAC MP4 (yuv420p, faststart).
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const MAX_ASSET_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB

function probe(file) {
  const r = spawnSync('ffprobe', [
    '-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file
  ], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    throw new Error('ffprobe failed for ' + file + ': ' +
      (r.error ? r.error.code + ' (is ffprobe installed and on PATH?)' : (r.stderr || '').slice(0, 400)));
  }
  const data = JSON.parse(r.stdout);
  const v = (data.streams || []).find((s) => s.codec_type === 'video');
  const a = (data.streams || []).find((s) => s.codec_type === 'audio');
  return {
    w: v ? parseInt(v.width, 10) : 0,
    h: v ? parseInt(v.height, 10) : 0,
    hasAudio: !!a,
    duration: parseFloat((data.format || {}).duration || '0') || 0
  };
}

function resolveSrc(src, job) {
  if (typeof src !== 'string' || !src.trim()) throw new Error('empty src');
  const asset = (job.assets || []).find((a) => a.id === src);
  return asset ? asset.url : src;
}

async function downloadAsset(src, tmpDir, jobDir, job) {
  const url = resolveSrc(src, job);
  if (url.startsWith('data:')) {
    const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
    if (!m) throw new Error('bad data: URL');
    const ext = '.' + ((m[1] || 'application/octet-stream').split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '');
    const file = path.join(tmpDir, 'asset-' + Math.random().toString(36).slice(2, 10) + ext);
    fs.writeFileSync(file, m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3])));
    return file;
  }
  if (/^https?:\/\//i.test(url)) {
    const res = await fetch(url, { signal: AbortSignal.timeout(600000), redirect: 'follow' });
    if (!res.ok) throw new Error('asset download failed HTTP ' + res.status + ': ' + url.slice(0, 200));
    const len = parseInt(res.headers.get('content-length') || '0', 10);
    if (len > MAX_ASSET_BYTES) throw new Error('asset too large: ' + url.slice(0, 200));
    let ext = path.extname(new URL(url).pathname).slice(0, 8) || '.bin';
    const file = path.join(tmpDir, 'asset-' + Math.random().toString(36).slice(2, 10) + ext);
    const { Readable } = require('stream');
    const { pipeline } = require('stream/promises');
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(file));
    const st = fs.statSync(file);
    if (st.size > MAX_ASSET_BYTES) throw new Error('asset too large (>2GB): ' + url.slice(0, 200));
    return file;
  }
  // local path: repo-relative or job-relative — walk up from the job file
  const pAbs = path.isAbsolute(url) ? url : path.resolve(jobDir, url);
  const candidates = [pAbs];
  if (!path.isAbsolute(url)) {
    let dir = path.resolve(jobDir);
    for (let i = 0; i < 5; i++) {
      dir = path.dirname(dir);
      candidates.push(path.resolve(dir, url));
    }
    candidates.push(path.resolve(process.cwd(), url));
  }
  const hit = candidates.find((c) => fs.existsSync(c));
  if (!hit) throw new Error('asset not found (tried ' + candidates.length + ' locations): ' + url);
  return hit;
}

function clamp(n, lo, hi, dflt) {
  n = Number(n);
  if (!isFinite(n)) n = dflt;
  return Math.min(hi, Math.max(lo, n));
}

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

async function compose({ job, framesDir, outPath, W, H, dur, fps, log }) {
  const tmpDir = path.join(path.dirname(outPath), '.assets');
  fs.mkdirSync(tmpDir, { recursive: true });
  const jobDir = path.dirname(job.__file || '.');

  // ---- collect audio tracks ----------------------------------------
  const audioTracks = [];
  const audioInputs = []; // {file, args}
  const a = (job.audio || {});
  for (const t of a.vo || []) {
    audioTracks.push({ src: t.src, start: clamp(t.start, 0, dur, 0), volume: clamp(t.volume, 0, 10, 1), fadeIn: clamp(t.fadeIn, 0, 10, 0), fadeOut: clamp(t.fadeOut, 0, 10, 0) });
  }
  for (const t of a.bgm || []) {
    const tr = { src: t.src, start: clamp(t.start, 0, dur, 0), volume: clamp(t.volume, 0, 10, 0.25), fadeIn: clamp(t.fadeIn, 0, 10, 0.3), fadeOut: clamp(t.fadeOut, 0, 10, 1.5), loop: t.loop !== false };
    tr.inputArgs = tr.loop ? ['-stream_loop', '-1', '-t', String(dur + 1)] : [];
    audioTracks.push(tr);
  }
  for (const t of a.sfx || []) {
    audioTracks.push({ src: t.src, start: clamp(t.at, 0, dur, 0), volume: clamp(t.volume, 0, 10, 0.8), fadeIn: 0, fadeOut: 0 });
  }

  // ---- resolve + probe everything -----------------------------------
  const layersIn = [];
  for (const L of job.layers || []) {
    const file = await downloadAsset(L.src, tmpDir, jobDir, job);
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
  log('assets ready: ' + layersIn.length + ' layer(s), ' + audioTracks.length + ' audio track(s)');

  // layer audio (video layers that carry sound)
  const layerAudio = layersIn.filter((x) => x.L.type === 'video' && x.info.hasAudio && x.L.muted !== true);

  // ---- build input list ---------------------------------------------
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

  // ---- filter graph ---------------------------------------------------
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

  let aLabel = null;
  const mixParts = [];
  for (const { idx, track } of audioIdx) {
    graph.push(audioChain(idx, track, dur));
    mixParts.push('[a' + idx + ']');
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
    mixParts.push('[la' + li.idx + ']');
  }
  if (mixParts.length === 1) {
    graph.push(mixParts[0] + 'apad,atrim=0:' + dur.toFixed(3) + ',asetpts=N/SR/TB[aout]');
    aLabel = '[aout]';
  } else if (mixParts.length > 1) {
    graph.push(mixParts.join('') + 'amix=inputs=' + mixParts.length + ':normalize=0:dropout_transition=0,apad,atrim=0:' + dur.toFixed(3) + ',asetpts=N/SR/TB[aout]');
    aLabel = '[aout]';
  }

  if (graph.length) args.push('-filter_complex', graph.join(';'));
  args.push('-map', vLabel || '0:v');
  if (aLabel) args.push('-map', aLabel);
  const pxPerSec = W * H * fps;
  const preset = pxPerSec > 130e6 ? 'veryfast' : 'medium';
  args.push(
    '-c:v', 'libx264', '-preset', preset, '-crf', '18', '-pix_fmt', 'yuv420p',
    '-profile:v', 'high', '-r', String(fps)
  );
  if (aLabel) args.push('-c:a', 'aac', '-b:a', '192k');
  args.push('-movflags', '+faststart', outPath);

  log('ffmpeg: ' + (graph.length ? graph.join(';\n').slice(0, 1500) + '\n' : '') + '(encode preset ' + preset + ')');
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
