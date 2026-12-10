'use strict';

/**
 * Frame capture: loads the job's HTML into headless Chromium and steps virtual
 * time frame by frame (0 .. duration), writing JPEG frames to disk.
 *
 * v2: the timeline is split into contiguous segments rendered by SEPARATE
 * Chromium instances IN PARALLEL (workers = CPU cores by default, capped by
 * RAM) — full hardware utilization. Frames keep global numbering so FFmpeg
 * sees one seamless sequence.
 */

const fs = require('fs');
const path = require('path');
const { VIRTUAL_RUNTIME, bootstrapScript } = require('./runtime');
const { parseDuration, clamp, planWorkers, splitFrames, engineInfo } = require('./util');

const VIEWPORTS = {
  '16:9': { w: 1920, h: 1080 },
  '9:16': { w: 1080, h: 1920 },
  '1:1': { w: 1080, h: 1080 }
};

function outputSpec(job) {
  const out = job.output || {};
  const vp = VIEWPORTS[out.aspect || '16:9'] || VIEWPORTS['16:9'];
  const dsf = (out.resolution === '4k') ? 2 : 1;
  return {
    width: vp.w * dsf,
    height: vp.h * dsf,
    viewport: vp,
    deviceScaleFactor: dsf,
    fps: Number(out.fps) || 30,
    aspect: out.aspect || '16:9',
    resolution: out.resolution === '4k' ? '4k' : '1080p',
    format: (['mp4', 'webm', 'gif'].includes(out.format) ? out.format : 'mp4'),
    jpegQuality: Math.round(clamp(out.jpegQuality, 40, 100, 92))
  };
}

async function fetchHtml(job) {
  if (job.html && job.html.trim()) {
    let html = job.html;
    if (job.baseUrl) {
      const base = '<base href="' + String(job.baseUrl).replace(/"/g, '&quot;') + '">';
      if (/<head[^>]*>/i.test(html)) html = html.replace(/<head([^>]*)>/i, '<head$1>' + base);
      else html = base + html;
    }
    return html;
  }
  if (job.htmlUrl) {
    const res = await fetch(job.htmlUrl, { signal: AbortSignal.timeout(60000) });
    if (!res.ok) throw new Error('htmlUrl fetch failed: HTTP ' + res.status);
    return await res.text();
  }
  throw new Error('job needs "html" (inline HTML document) or "htmlUrl"');
}

async function settle(page, ms) {
  await page.evaluate(async () => {
    const waits = [];
    try { if (document.fonts && document.fonts.ready) waits.push(document.fonts.ready.catch(() => {})); } catch (e) {}
    try {
      for (const img of Array.from(document.images || [])) {
        if (!img.complete) waits.push(new Promise((r) => { img.onload = img.onerror = r; }));
      }
    } catch (e) {}
    if (window.__RK_READY__) { try { const p = window.__RK_READY__; if (p && p.then) waits.push(p.catch(() => {})); } catch (e) {} }
    if (typeof window.renderkitReady === 'function') {
      try { const p = window.renderkitReady(); if (p && p.then) waits.push(p.catch(() => {})); } catch (e) {}
    }
    await Promise.race([
      Promise.all(waits),
      new Promise((r) => window.__RK__.realTimeout(r, 20000))
    ]);
  });
  await page.evaluate(() => window.__RK__.setTime(0));
  if (ms > 0) await page.waitForTimeout(ms);
}

async function injectCaptions(page, job, spec) {
  const caps = Array.isArray(job.captions) ? job.captions : [];
  if (!caps.length) return;
  const style = Object.assign(
    { position: 'bottom', size: 0.05, color: '#ffffff', background: 'rgba(0,0,0,0.55)', family: 'Arial, Helvetica, sans-serif', weight: 700, inset: 0.09 },
    job.captionsStyle || {}
  );
  await page.evaluate(({ caps, style, vh }) => {
    const el = document.createElement('div');
    el.id = 'renderkit-captions';
    const pos = style.position === 'top' ? 'top:' + (style.inset * 100) + '%' : (style.position === 'center' ? 'top:50%;transform:translate(-50%,-50%)' : 'bottom:' + (style.inset * 100) + '%');
    el.setAttribute('style',
      'position:fixed;left:50%;transform:translateX(-50%);' + pos + ';max-width:86%;' +
      'padding:0.35em 0.7em;background:' + style.background + ';color:' + style.color + ';' +
      'font-family:' + style.family + ';font-weight:' + style.weight + ';' +
      'font-size:' + Math.round(style.size * vh) + 'px;text-align:center;border-radius:0.3em;' +
      'line-height:1.35;z-index:2147483647;pointer-events:none;white-space:pre-wrap;');
    el.textContent = '';
    document.body.appendChild(el);
    window.__RK__.onFrame = function (t) {
      let text = '';
      for (const c of caps) {
        if (t >= c.start && t < c.end) { text = c.text || ''; break; }
      }
      if (el.textContent !== text) el.textContent = text;
    };
  }, { caps, style, vh: spec.height });
}

/** capture one contiguous frame range [start,end) in its own browser. */
async function captureSegment({ job, spec, html, framesDir, seg, log, tag, duration, fps, onFrame }) {
  const { chromium } = require('playwright');
  const total = Math.max(1, Math.round(duration * fps));
  const segLen = seg.end - seg.start;
  const background = job.background || '#000000';

  const browser = await chromium.launch({
    args: [
      '--force-color-profile=srgb',
      '--hide-scrollbars',
      '--mute-audio',
      // software WebGL fallback (SwiftShader) — headless Chrome 129+ disables
      // it by default; this flag re-enables it. NOTE: do NOT add
      // --use-angle=swiftshader — it forces ALL compositing through software
      // GL and makes CSS filters (blur etc.) 10-50x slower.
      '--enable-unsafe-swiftshader'
    ]
  });
  const t0 = Date.now();
  try {
    const context = await browser.newContext({
      viewport: { width: spec.viewport.w, height: spec.viewport.h },
      deviceScaleFactor: spec.deviceScaleFactor
    });
    await context.addInitScript(VIRTUAL_RUNTIME);
    await context.addInitScript(bootstrapScript(job));
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    page.on('console', (m) => { if (m.type() === 'error') pageErrors.push(m.text()); });

    await page.setContent(html, { waitUntil: 'load', timeout: 120000 });
    await page.addStyleTag({ content: 'html{background:' + background + '}' });
    await settle(page, Math.min(Number(job.settleMs ?? 300), 30000));
    await injectCaptions(page, job, spec);

    const rkErrors = await page.evaluate(() => (window.__RK__ && window.__RK__.errors) || []).catch(() => []);
    if (rkErrors.length) log(tag + ' page runtime errors (first 5): ' + rkErrors.slice(0, 5).join(' | ').slice(0, 600));

    for (let i = seg.start; i < seg.end; i++) {
      const t = i / fps;
      try {
        await page.evaluate(async (tt) => { await window.__RK__.setTime(tt); }, t);
      } catch (e) {
        throw new Error('page crashed/eval failed at frame ' + i + ': ' + e.message);
      }
      let shotErr = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await page.screenshot({
            path: path.join(framesDir, 'f' + String(i).padStart(6, '0') + '.jpg'),
            type: 'jpeg',
            quality: spec.jpegQuality,
            animations: 'allow',
            caret: 'hide',
            timeout: 90000
          });
          shotErr = null;
          break;
        } catch (e) {
          shotErr = e;
          if (attempt === 0) {
            log(tag + ' screenshot timeout at frame ' + i + ' — retrying with a longer budget ' +
                '(heavy CSS filters like large blur() are expensive on 2-vCPU runners)');
            await page.waitForTimeout(2000);
          }
        }
      }
      if (shotErr) throw new Error('screenshot failed at frame ' + i + ': ' + shotErr.message);
      const done = i - seg.start + 1;
      if (onFrame) onFrame();
      if (done % Math.max(30, Math.round(fps)) === 0 || i === seg.end - 1) {
        log(tag + ' frame ' + done + '/' + segLen + ' (t=' + t.toFixed(2) + 's)');
      }
    }
    if (pageErrors.length) {
      log(tag + ' page console/page errors (' + pageErrors.length + ', first 5): ' + pageErrors.slice(0, 5).join(' | ').slice(0, 600));
    }
    log(tag + ' segment done in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's (' + segLen + ' frames)');
    return segLen;
  } finally {
    await browser.close().catch(() => {});
  }
}

async function captureFrames({ job, framesDir, log, onProgress }) {
  const spec = outputSpec(job);
  const fps = spec.fps;
  const duration = clamp(parseDuration(job.duration), 0.5, 3600, 6);
  const total = Math.max(1, Math.round(duration * fps));

  const { workers, info } = planWorkers(job, total);
  const segments = splitFrames(total, workers);

  fs.mkdirSync(framesDir, { recursive: true });
  const html = await fetchHtml(job);
  log('engine: ' + info.cores + ' cores (' + info.model + '), ' + info.memGB + ' GB RAM — ' + workers +
      ' parallel capture worker(s), ' + segments.length + ' segment(s)');
  log('viewport ' + spec.viewport.w + 'x' + spec.viewport.h + ' @x' + spec.deviceScaleFactor +
      ' -> ' + spec.width + 'x' + spec.height + ', ' + fps + 'fps, ' + total + ' frames, ' + duration + 's');

  const t0 = Date.now();
  let capturedSoFar = 0;
  const onFrame = () => {
    capturedSoFar++;
    if (onProgress) onProgress(capturedSoFar / total, capturedSoFar, total);
  };
  if (segments.length === 1) {
    await captureSegment({ job, spec, html, framesDir, seg: segments[0], log, tag: '[cap]', duration, fps, onFrame });
  } else {
    const results = await Promise.all(segments.map((seg) =>
      captureSegment({ job, spec, html, framesDir, seg, log, tag: '[cap w' + seg.w + ']', duration, fps, onFrame })
        .catch((e) => { e.__seg = seg.w; throw e; })
    ));
    const captured = results.reduce((a, b) => a + b, 0);
    if (captured !== total) throw new Error('parallel capture mismatch: ' + captured + '/' + total + ' frames written');
  }
  // verify the sequence is complete & contiguous (ffmpeg needs f000000..fNNNNNN)
  for (let i = 0; i < total; i++) {
    const p = path.join(framesDir, 'f' + String(i).padStart(6, '0') + '.jpg');
    if (!fs.existsSync(p)) throw new Error('frame missing after capture: ' + path.basename(p));
  }
  log('capture done in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's (' + workers + ' worker(s), ' + total + ' frames)');
  return { total, fps, duration, spec, workers };
}

module.exports = { captureFrames, outputSpec, VIEWPORTS };
