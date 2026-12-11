'use strict';

/**
 * thumbs.js — RenderKit v3 thumbnail generator.
 *
 * job.output.thumbnails: true | { count: 4, times: [1.2, 3.4, …], style: "bold|dark|neon|minimal|clean", title: "…" }
 *
 * Renders N styled thumbnail candidates from the finished video:
 *   - ffmpeg accurate frame grabs from the composed MP4
 *   - ImageMagick stylization (gradient + typography) so they look like real
 *     YouTube thumbnails, not raw frames.
 * Multiple candidates per job = "multiple thumbnail options" — pick the winner.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { magickRun } = require('./media');

function findMagick2() {
  for (const c of ['magick', 'magick-im7.q16', 'convert']) {
    const r = spawnSync(c, ['-version'], { encoding: 'utf8', timeout: 15000 });
    if (!r.error && r.status === 0) return c;
  }
  return null;
}

function grabFrame(video, t, out) {
  const r = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-ss', String(Math.max(0, t)), '-i', video, '-frames:v', '1', '-q:v', '2', out],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 60000 });
  return !r.error && r.status === 0 && fs.existsSync(out);
}

/**
 * Stylize one thumbnail with ImageMagick.
 * W x H target = e.g. 1280x720 (16:9) / 720x1280 / 1080x1080.
 */
function stylize(frame, out, style, title, W, H) {
  const magick = findMagick2();
  if (!magick) return false;
  const args = [frame];
  args.push('-resize', W + 'x' + H + '^', '-gravity', 'center', '-extent', W + 'x' + H);

  if (style === 'dark') {
    args.push('-brightness-contrast', '-22x8');
  } else if (style === 'clean') {
    args.push('-brightness-contrast', '4x6');
  } else if (style === 'minimal') {
    // v11 (L8): 'minimal' was advertised but not implemented — subtle clean grade
    args.push('-brightness-contrast', '2x2', '-modulate', '100,97');
  } else if (style === 'neon') {
    args.push('-modulate', '100,140', '-gamma', '1.05');
  } else if (style === 'viral') {
    // v6: high-contrast red/yellow MrBeast-style grade
    args.push('-modulate', '108,170', '-gamma', '0.98', '-brightness-contrast', '6x14');
  } else if (style === 'code') {
    // v6: terminal look — dark, slightly green, scanline vibe
    args.push('-modulate', '82,72', '-brightness-contrast', '-8x4');
  }

  // gradient scrim for legibility
  const grad = style === 'bold' ? 'black' : style === 'neon' ? '#12002a' : style === 'code' ? '#02110a' : 'black';
  args.push('(', '-size', W + 'x' + Math.round(H * 0.52), 'gradient:none-' + grad, ')',
    '-gravity', 'south', '-composite');

  if (title) {
    const words = String(title).toUpperCase().split(/\s+/);
    const line1 = words.slice(0, Math.ceil(words.length / 2)).join(' ');
    const line2 = words.slice(Math.ceil(words.length / 2)).join(' ');
    const point = Math.max(28, Math.round(H * (style === 'bold' ? 0.115 : 0.09)));
    const fill = style === 'neon' ? '#7df9ff' : style === 'dark' ? '#ffd54a'
      : style === 'viral' ? '#ffe600' : style === 'code' ? '#39ff88' : 'white';
    const stroke = style === 'minimal' ? 'none' : style === 'viral' ? '#b3001b' : 'black';
    const label = (line2 ? line1 + '\n' + line2 : line1).replace(/"/g, '');
    args.push('-gravity', 'southwest', '-geometry', '+' + Math.round(W * 0.045) + '+' + Math.round(H * 0.05),
      '-font', style === 'code' ? 'DejaVu-Sans-Mono-Bold' : 'DejaVu-Sans-Bold', '-pointsize', String(point),
      '-fill', fill, '-stroke', stroke, '-strokewidth', style === 'viral' ? '6' : '4',
      '-annotate', '0', label);
  }
  if (style === 'neon') {
    args.push('-bordercolor', '#7df9ff', '-border', String(Math.round(W * 0.012)));
  }
  if (style === 'code') {
    // terminal chrome bar + prompt
    args.push('-gravity', 'northwest', '-geometry', '+0+0',
      '(', '-size', W + 'x' + Math.round(H * 0.055), 'xc:#0a1f14', ')', '-composite');
    args.push('-gravity', 'northwest', '-geometry', '+' + Math.round(W * 0.02) + '+' + Math.round(H * 0.012),
      '-font', 'DejaVu-Sans-Mono-Bold', '-pointsize', String(Math.max(16, Math.round(H * 0.03))),
      '-fill', '#39ff88', '-stroke', 'none', '-annotate', '0', '$ renderkit');
  }
  args.push('-quality', '90', out);
  try {
    magickRun(args, null);
    return fs.existsSync(out) && fs.statSync(out).size > 1000;
  } catch (e) {
    return false;
  }
}

/**
 * Generate thumbnails for a finished render.
 * Returns [{ file, t, style, ok }]
 */
function generateThumbnails({ video, duration, outDir, spec, cfg, log }) {
  const t = cfg;
  const count = Math.max(1, Math.min(8, Number(t.count) || 4));
  const style = t.style || 'bold';
  const title = String(t.title || t.text || '').slice(0, 60);
  // pick times: explicit, else spread across the video avoiding the first 5%
  let times = Array.isArray(t.times) ? t.times.map(Number).filter((x) => isFinite(x)) : [];
  if (!times.length) {
    times = [];
    for (let i = 0; i < count; i++) {
      times.push(Math.max(0.2, duration * (0.08 + 0.84 * (i / Math.max(1, count - 1 || 1)))));
    }
  }
  times = times.slice(0, count).map((x) => Math.min(Math.max(0, x), Math.max(0, duration - 0.05)));
  const results = [];
  times.forEach((tv, i) => {
    const frame = path.join(outDir, 'thumb-' + i + '-raw.jpg');
    const out = path.join(outDir, id_safe(style) + '-' + (i + 1) + '.jpg');
    if (!grabFrame(video, tv, frame)) { log('thumbs: frame grab failed at t=' + tv); results.push({ file: out, t: tv, ok: false }); return; }
    let ok = stylize(frame, out, style, title, spec.width, spec.height);
    if (!ok) {
      // ImageMagick unavailable → raw frame as fallback (still usable)
      try { fs.copyFileSync(frame, out); ok = true; log('thumbs: ImageMagick missing — raw frame used'); } catch (e) {}
    } else {
      try { fs.unlinkSync(frame); } catch (e) {}
    }
    results.push({ file: out, t: tv, style, ok });
  });
  return results.filter((r) => r.ok);
}
function id_safe(s) { return String(s).replace(/[^a-z0-9]+/gi, '-').toLowerCase(); }

module.exports = { generateThumbnails };
