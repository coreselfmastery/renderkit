'use strict';

/**
 * Frame capture: loads the job's HTML into headless Chromium and steps virtual
 * time frame by frame (0 .. duration), writing JPEG frames to disk.
 */

const fs = require('fs');
const path = require('path');
const { VIRTUAL_RUNTIME, bootstrapScript } = require('./runtime');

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
    resolution: out.resolution === '4k' ? '4k' : '1080p'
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

async function captureFrames({ job, framesDir, log }) {
  const { chromium } = require('playwright');
  const spec = outputSpec(job);
  const fps = spec.fps;
  const duration = Math.min(Math.max(Number(job.duration) || 0, 0.5), 600);
  const total = Math.max(1, Math.round(duration * fps));
  const background = job.background || '#000000';

  fs.mkdirSync(framesDir, { recursive: true });
  const html = await fetchHtml(job);
  log('viewport ' + spec.viewport.w + 'x' + spec.viewport.h + ' @x' + spec.deviceScaleFactor +
      ' -> ' + spec.width + 'x' + spec.height + ', ' + fps + 'fps, ' + total + ' frames, ' + duration + 's');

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

    // surface page/runtime errors early (rAF-callback exceptions are captured
    // by the virtual runtime instead of hitting console.error)
    const rkErrors = await page.evaluate(() => (window.__RK__ && window.__RK__.errors) || []).catch(() => []);
    if (rkErrors.length) {
      log('WARNING page runtime errors (first 5): ' + rkErrors.slice(0, 5).join(' | ').slice(0, 800));
    }

    for (let i = 0; i < total; i++) {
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
            quality: 92,
            animations: 'allow',
            caret: 'hide',
            timeout: 90000
          });
          shotErr = null;
          break;
        } catch (e) {
          shotErr = e;
          if (attempt === 0) {
            log('WARNING screenshot timeout at frame ' + i + ' — retrying with a longer budget ' +
                '(heavy CSS filters like large blur() are expensive on 2-vCPU runners)');
            await page.waitForTimeout(2000);
          }
        }
      }
      if (shotErr) throw new Error('screenshot failed at frame ' + i + ': ' + shotErr.message);
      if (i % Math.max(30, Math.round(fps)) === 0 || i === total - 1) {
        log('frame ' + (i + 1) + '/' + total + ' (t=' + t.toFixed(2) + 's)');
      }
    }
    if (pageErrors.length) {
      log('page console/page errors (' + pageErrors.length + ', first 5): ' + pageErrors.slice(0, 5).join(' | ').slice(0, 800));
    }
    log('capture done in ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
    return { total, fps, duration, spec };
  } finally {
    await browser.close().catch(() => {});
  }
}

module.exports = { captureFrames, outputSpec, VIEWPORTS };
