'use strict';

/**
 * media.js — v2 "creative freedom" stage: per-asset image preprocessing that
 * runs BEFORE capture/compose:
 *   - edit.removeBg   : background removal via rembg (auto pip-install) with
 *                       ffmpeg chromakey fallback (edit.chroma)
 *   - edit.im         : Linux photo-editing ops via ImageMagick
 *                       ("blur 6", "brightness 110%", "rotate 90", "vignette", ...)
 *   - watermark       : text (ImageMagick rendered) or image watermark overlay
 * Applied to assets[] and layers[] that carry an `edit` object.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { downloadAsset, probe } = require('./assets');
const { clamp } = require('./util');

const IMG_RE = /\.(png|jpe?g|webp|gif|bmp|tiff?|avif)$/i;

/* ---------------- ImageMagick ---------------- */
function findMagick() {
  if (process.env.RK_MAGICK) return process.env.RK_MAGICK;
  const candidates = ['magick', 'magick-im7.q16', 'convert'];
  for (const c of candidates) {
    const r = spawnSync(c, ['-version'], { encoding: 'utf8', timeout: 15000 });
    if (!r.error && r.status === 0) return c;
  }
  return null;
}
let _magick; // memoized

function magickRun(args, log) {
  if (_magick === undefined) _magick = findMagick();
  if (!_magick) {
    throw new Error('ImageMagick not found — install it (apt-get install imagemagick / brew install imagemagick) to use image edits, removeBg chroma mode and text watermarks');
  }
  const r = spawnSync(_magick, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 180000 });
  if (r.error || r.status !== 0) {
    throw new Error('ImageMagick failed (' + (_magick) + ' ' + args.slice(0, 6).join(' ') + '…): ' +
      String(r.stderr || r.error || '').slice(0, 400));
  }
  if (log) log('magick ' + args.filter((a) => a.length < 90).join(' ').slice(0, 200));
  return r;
}

/**
 * translate sugar ops to ImageMagick args. Everything unknown is appended
 * verbatim (full power: any ImageMagick option string works).
 */
function imArgs(ops) {
  const args = [];
  for (const raw of Array.isArray(ops) ? ops : String(ops || '').split(/[,\n]/)) {
    const op = String(raw || '').trim();
    if (!op) continue;
    let m;
    if ((m = /^blur\s*(\d+(?:\.\d+)?)$/i.exec(op))) args.push('-blur', '0x' + m[1]);
    else if ((m = /^gaussian\s*(\d+(?:\.\d+)?)$/i.exec(op))) args.push('-blur', '0x' + m[1]);
    else if ((m = /^sharpen\s*(\d+(?:\.\d+)?)$/i.exec(op))) args.push('-sharpen', '0x' + m[1]);
    else if ((m = /^brightness\s*(\-?\d+(?:\.\d+)?)%?$/i.exec(op))) args.push('-brightness-contrast', m[1]);
    else if ((m = /^contrast\s*(\-?\d+(?:\.\d+)?)%?$/i.exec(op))) args.push('-brightness-contrast', '0x' + m[1]);
    else if ((m = /^(?:saturate|saturation)\s*(\-?\d+(?:\.\d+)?)%?$/i.exec(op))) {
      const s = clamp(m[1] / 100 * 100, 0, 20000); args.push('-modulate', '100,' + s);
    }
    else if (/^(?:grayscale|greyscale|mono)$/i.test(op)) args.push('-colorspace', 'Gray');
    else if (/^(?:negate|invert)$/i.test(op)) args.push('-negate');
    else if (/^flip$/i.test(op)) args.push('-flip');
    else if (/^flop$/i.test(op)) args.push('-flop');
    else if ((m = /^rotate\s*(-?\d+(?:\.\d+)?)$/i.exec(op))) args.push('-rotate', m[1]);
    else if ((m = /^scale\s*(\d+(?:\.\d+)?)%?$/i.exec(op))) args.push('-resize', m[1] + '%');
    else if ((m = /^resize\s*(\d+x\d*)$/i.exec(op))) args.push('-resize', m[1]);
    else if ((m = /^crop\s*(\d+x\d+\+\d+\+\d+)$/i.exec(op))) args.push('-crop', m[1]);
    else if (/^trim$/i.test(op)) args.push('-trim', '+repage');
    else if (/^vignette$/i.test(op)) args.push('-vignette', '0x60');
    else if ((m = /^border\s*(\d+(?:x\d+)?)$/i.exec(op))) args.push('-border', m[1], '-bordercolor', 'black');
    else if ((m = /^sepia\s*(\d+)?$/i.exec(op))) args.push('-sepia-tone', (m[1] || '80') + '%');
    else if ((m = /^edge\s*(\d+)?$/i.exec(op))) args.push('-edge', String(m[1] || 1));
    else if ((m = /^equalize$/i.test(op))) args.push('-equalize');
    else if ((m = /^gamma\s*(\d+(?:\.\d+)?)$/i.exec(op))) args.push('-gamma', m[1]);
    else if ((m = /^(?:quality|q)\s*(\d+)$/i.exec(op))) { args.push('-quality', m[1]); }
    else args.push(op); // verbatim: any ImageMagick option
  }
  return args;
}

async function applyImageEdit(file, edit, tmpDir, log) {
  const out = path.join(tmpDir, 'edit-' + Math.random().toString(36).slice(2, 10) + '.png');
  const steps = [];
  const needsAlpha = !!(edit.removeBg || edit.chroma);

  // 1) background removal (rembg AI, or ffmpeg chromakey when edit.chroma given)
  if (edit.removeBg || edit.chroma) {
    const rb = await removeBackground(file, edit, tmpDir, log);
    steps.push({ kind: rb.mode, file: rb.file });
    const imFile = path.join(tmpDir, 'rb-' + Math.random().toString(36).slice(2, 8) + '.png');
    fs.copyFileSync(rb.file, imFile);
    var current = imFile;
  } else {
    var current = file;
  }

  // 2) ImageMagick ops
  const ops = imArgs((edit.im || edit.imArgs || []));
  if (ops.length) {
    magickRun([current].concat(ops, [out]), log);
    steps.push({ kind: 'im', ops: ops.length });
    return { file: out, steps, alpha: needsAlpha };
  }
  if (edit.removeBg || edit.chroma) {
    // v11 (L8): chroma-ONLY edits also reach this branch — v10 returned `out` without
    // ever writing it (edit.removeBg gate was false), so the whole render failed
    // wholesale in run-job / silently dropped in timeline-prep.
    fs.copyFileSync(current, out);
    steps.push({ kind: 'bg-copy', file: out });
    return { file: out, steps, alpha: true };
  }
  return { file: out, steps, alpha: false };
}

/* ---------------- background removal ---------------- */
function whichTool(name) {
  const r = spawnSync(name, ['--version'], { encoding: 'utf8', timeout: 20000 });
  return !r.error && r.status === 0;
}

function ensureRembg(log) {
  if (whichTool('rembg')) return true;
  if (process.env.RK_SKIP_INSTALL === '1') return false;
  const pip = 'pip3';
  log('rembg not found — attempting one-time install (pip3 install --user rembg onnxruntime)…');
  const r = spawnSync(pip, ['install', '--user', '--break-system-packages', 'rembg', 'onnxruntime'], {
    encoding: 'utf8', timeout: 420000, maxBuffer: 20 * 1024 * 1024
  });
  if (r.error || r.status !== 0) {
    log('rembg install failed: ' + String(r.stderr || r.error || '').slice(0, 300));
    return false;
  }
  const homeBin = path.join(process.env.HOME || '/tmp', '.local', 'bin');
  if (fs.existsSync(path.join(homeBin, 'rembg'))) process.env.PATH += path.delimiter + homeBin;
  return whichTool('rembg');
}

async function removeBackground(file, edit, tmpDir, log) {
  const out = path.join(tmpDir, 'nobg-' + Math.random().toString(36).slice(2, 10) + '.png');
  const wantsAI = !!edit.removeBg; // chroma-only edits skip the rembg path entirely

  // A) rembg (AI U2-Net) — best quality
  if (wantsAI && ensureRembg(log)) {
    const model = (edit.removeBg && edit.removeBg.model) || edit.model || 'u2net';
    const t0 = Date.now();
    const r = spawnSync('rembg', ['i', '-m', model, file, out], {
      encoding: 'utf8', timeout: 900000, maxBuffer: 20 * 1024 * 1024
    });
    if (!r.error && r.status === 0 && fs.existsSync(out) && fs.statSync(out).size > 0) {
      log('removeBg: rembg(' + model + ') done in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
      return { file: out, mode: 'rembg/' + model };
    }
    log('removeBg: rembg failed (' + String(r.stderr || r.error || '').slice(0, 200) + ') — trying fallback');
  }

  // B) chromakey fallback (green/blue screen footage)
  let chroma = edit.chroma || (edit.removeBg && edit.removeBg.chroma);
  if (chroma) {
    const col = String(chroma).toLowerCase().startsWith('#') ? '0x' + String(chroma).slice(1) : String(chroma).replace(/^0x/, '0x');
    const sim = clamp(edit.similarity, 0.01, 1, 0.18);
    const blend = clamp(edit.blend, 0, 1, 0.1);
    const t0 = Date.now();
    const r = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', file,
      '-filter_complex', '[0:v]chromakey=' + col + ':similarity=' + sim + ':blend=' + blend + ',format=rgba',
      '-frames:v', '1', '-c:v', 'png', out], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
    if (!r.error && r.status === 0 && fs.existsSync(out)) {
      log('removeBg: chromakey(' + col + ') done in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
      return { file: out, mode: 'chromakey' };
    }
    throw new Error('removeBg: chromakey failed: ' + String(r.stderr || r.error || '').slice(0, 300));
  }

  throw new Error('removeBg: no usable method — for AI cutout install rembg (pip3 install rembg onnxruntime; the CI runner auto-installs it), or set edit.chroma: "#00ff00" for green-screen material');
}

/* ---------------- watermark ---------------- */
const WM_POSITIONS = {
  'top-left': [0, 0], 'top': [0.5, 0], 'top-right': [1, 0],
  'left': [0, 0.5], 'center': [0.5, 0.5], 'right': [1, 0.5],
  'bottom-left': [0, 1], 'bottom': [0.5, 1], 'bottom-right': [1, 1]
};

async function buildWatermarkLayer(wm, W, H, dur, tmpDir, jobDir, job, log) {
  const opacity = clamp(wm.opacity, 0.05, 1, 0.85);
  const margin = clamp(wm.margin, 0, 0.3, 0.03);
  const wFrac = clamp(wm.w, 0.02, 1, 0.22); // width as fraction of frame width
  const rawPos = wm.position || 'bottom-right';
  const pos = (rawPos === 'custom' && wm.x != null)
    ? 'custom'
    : (WM_POSITIONS[rawPos] ? rawPos : 'bottom-right');
  let png;
  if (wm.src) {
    png = await downloadAsset(wm.src, tmpDir, jobDir, job);
    if (/\.(png|webp)$/i.test(png) === false) { // normalize to png for alpha
      const p2 = path.join(tmpDir, 'wm-' + Math.random().toString(36).slice(2, 8) + '.png');
      magickRun([png, p2]); png = p2;
    }
  } else {
    const text = String(wm.text == null ? '© RenderKit' : wm.text).slice(0, 200);
    const font = wm.font || 'DejaVu-Sans';
    png = path.join(tmpDir, 'wm-text-' + Math.random().toString(36).slice(2, 8) + '.png');
    // text watermarks render white with alpha at a resolution relative to frame height
    const point = Math.max(12, Math.round(H * clamp(wm.size, 0.01, 0.2, 0.035)));
    magickRun(['-background', 'none', '-fill', wm.color || '#ffffff', '-font', font,
      '-pointsize', String(point), 'label:' + text, 'png:' + png], log);
  }
  const info = probe(png);
  if (!info.w) throw new Error('watermark: generated image has no video stream (probe failed)');
  const ar = info.w / info.h;
  const tw = Math.max(2, Math.round(wFrac * W));
  const th = Math.round(tw / ar);
  const mx = Math.round(margin * W);
  const my = Math.round(margin * H);
  let x0, y0; // top-left pixel of the watermark box
  const anchor = WM_POSITIONS[pos];
  if (pos === 'custom' && wm.x != null) {
    const cx = clamp(wm.x, 0, 1, 0.5);
    const cy = clamp(wm.y != null ? wm.y : 1, 0, 1, 1);
    x0 = Math.round(cx * W - tw / 2);
    y0 = Math.round(cy * H - th / 2);
  } else {
    const ax = anchor[0], ay = anchor[1];
    x0 = ax === 0 ? mx : (ax === 1 ? W - tw - mx : Math.round((W - tw) / 2));
    y0 = ay === 0 ? my : (ay === 1 ? H - th - my : Math.round((H - th) / 2));
  }
  x0 = Math.min(Math.max(0, x0), Math.max(0, W - tw));
  y0 = Math.min(Math.max(0, y0), Math.max(0, H - th));
  log('watermark: ' + (wm.src ? 'image' : 'text') + ' ' + tw + 'x' + th + ' @(' + x0 + ',' + y0 + ') opacity ' + opacity.toFixed(2));
  return {
    type: 'image', src: png, start: 0, end: dur, x: (x0 + tw / 2) / W, y: (y0 + th / 2) / H,
    w: wFrac, opacity, fit: 'contain', __file: png
  };
}

/* ---------------- preprocessing orchestration ---------------- */
function collectEdits(job) {
  const out = [];
  (job.assets || []).forEach((a, i) => {
    if (a.edit && (a.edit.removeBg || a.edit.chroma || a.edit.im || a.edit.imArgs)) out.push({ kind: 'asset', i, edit: a.edit, name: a.id || ('asset#' + i) });
  });
  (job.layers || []).forEach((L, i) => {
    if (L.edit && (L.edit.removeBg || L.edit.chroma || L.edit.im || L.edit.imArgs)) out.push({ kind: 'layer', i, edit: L.edit, name: String(L.src).slice(0, 40) });
  });
  return out;
}

/**
 * Runs every declared edit; returns replacements to apply:
 *   { assets: {i: {file, dataUrl}}, layers: {i: file} }
 */
async function preprocessJobMedia({ job, tmpDir, jobDir, log }) {
  const edits = collectEdits(job);
  const res = { assets: {}, layers: {}, applied: [] };
  if (!edits.length) return res;
  fs.mkdirSync(tmpDir, { recursive: true });

  log('media stage: ' + edits.length + ' edit(s) to apply');
  for (const e of edits) {
    const owner = e.kind === 'asset' ? job.assets[e.i] : job.layers[e.i];
    const file = await downloadAsset(owner.src || owner.url, tmpDir, jobDir, job);
    if (!IMG_RE.test(file)) throw new Error('edit on non-image file is not supported yet: ' + String(owner.src).slice(0, 80) + ' (' + path.extname(file) + ')');
    const { file: out, steps } = await applyImageEdit(file, e.edit, tmpDir, log);
    res.applied.push({ on: e.name, kind: e.kind, steps });
    if (e.kind === 'asset') {
      const buf = fs.readFileSync(out);
      res.assets[e.i] = { file: out, dataUrl: 'data:image/png;base64,' + buf.toString('base64') };
    } else {
      res.layers[e.i] = out;
    }
  }
  log('media stage done: ' + res.applied.map((a) => a.on + ' [' + a.steps.map((s) => s.kind).join('+') + ']').join(', ').slice(0, 400));
  return res;
}

/** Apply replacements onto the job (assets become data: URLs so the page sees them). */
function applyMediaReplacements(job, replacements) {
  if (!replacements) return;
  Object.entries(replacements.assets || {}).forEach(([i, r]) => {
    job.assets[Number(i)].url = r.dataUrl;
    job.assets[Number(i)].__processed = true;
  });
  Object.entries(replacements.layers || {}).forEach(([i, file]) => {
    job.layers[Number(i)].__file = file;
    job.layers[Number(i)].__processed = true;
  });
}

module.exports = {
  findMagick, magickRun, imArgs,
  applyImageEdit, removeBackground, ensureRembg,
  buildWatermarkLayer, collectEdits, preprocessJobMedia, applyMediaReplacements,
  WM_POSITIONS
};
