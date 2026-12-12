'use strict';

/**
 * preview-lib.js — warm-browser preview pool shared by preview-server.js.
 *
 * ONE Chromium stays launched between requests (the cold start is the whole
 * cost of a preview); each job gets a fresh incognito context, renders its
 * frames, and the context closes. ~1-3s per preview after the first one.
 */

const { VIRTUAL_RUNTIME, RK_HELPERS, bootstrapScript } = require('./src/runtime');
const { outputSpec } = require('./src/render');

function createPool() {
  let browser = null;
  let launching = null;
  let jobs = 0;

  async function getBrowser() {
    if (browser && browser.isConnected()) return browser;
    if (launching) return launching;
    launching = (async () => {
      const { chromium } = require('playwright');
      const rkArgs = ['--force-color-profile=srgb', '--hide-scrollbars', '--mute-audio', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader'];
      if (typeof process.getuid === 'function' && process.getuid() === 0) rkArgs.push('--no-sandbox');
      browser = await chromium.launch({ args: rkArgs });
      return browser;
    })();
    const b = await launching;
    launching = null;
    return b;
  }

  /** Render frames for one job. Returns { frames: [{t, buf}], errors, report }. */
  async function render(job, atIn, maxW) {
    if (!job || typeof job !== 'object' || !(job.html || job.htmlUrl || job.timeline)) {
      throw new Error('job needs html, htmlUrl or timeline');
    }
    // v13 (B6): the warm host must apply the look, same as preview-frames.js —
    // applyLook was render-only, so warm previews lied about colors/type/motion.
    if (job.look) {
      try { const { applyLook } = require('./src/looks'); job = applyLook(job); } catch (e) {}
    }
    if (job.timeline && !job.html) {
      const { compileTimeline } = require('./src/timeline');
      const { extractTimelineAudioTracks } = require('./src/timeline-prep');
      try { extractTimelineAudioTracks(job); } catch (e) {}
      job = Object.assign({}, job, { html: compileTimeline(job, { media: {} }) });
    }
    if (!job.html && job.htmlUrl) {
      const { safeFetch } = require('./src/util');
      const res = await safeFetch(job.htmlUrl, { timeoutMs: 20000, maxBytes: 8 * 1024 * 1024 });
      if (!res.ok) throw new Error('htmlUrl fetch failed: HTTP ' + res.status);
      job = Object.assign({}, job, { html: await res.text() });
    }

    const spec = outputSpec(job);
    const duration = Number.isFinite(Number(job.duration)) && Number(job.duration) > 0 ? Number(job.duration) : 6;
    const k = Math.min(1, (maxW || 1280) / spec.viewport.w);
    const vw = Math.round(spec.viewport.w * k);
    const vh = Math.round(spec.viewport.h * k);
    let times = (Array.isArray(atIn) ? atIn : [3, 12, 27])
      .map((t) => Number(t))
      .filter((t) => Number.isFinite(t) && t >= 0)
      .slice(0, 12)
      .map((t) => Math.min(t, Math.max(0, duration - 0.05)));
    if (!times.length) times = [3, 12, 27];
    times = [...new Set(times.map((t) => Math.round(t * 100) / 100))].sort((a, b) => a - b);

    const b = await getBrowser();
    const context = await b.newContext({ viewport: { width: vw, height: vh }, deviceScaleFactor: 1 });
    const errors = [];
    const frames = [];
    try {
      await context.addInitScript(VIRTUAL_RUNTIME);
      await context.addInitScript(RK_HELPERS);
      const payload = {
        job: Object.assign({}, job, { html: undefined }),
        assets: Array.isArray(job.assets) ? job.assets : [],
        fps: spec.fps, duration, vars: job.vars || {}, words: job.words || [], preview: true
      };
      await context.addInitScript(bootstrapScript(payload, { audio: null, viewport: { w: vw, h: vh }, sfxNames: [] }));
      const page = await context.newPage();
      page.on('pageerror', (e) => errors.push(String(e)));
      page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
      await page.setContent(job.html, { waitUntil: 'load', timeout: 60000 });
      await page.evaluate((ms) => new Promise((r) => (window.__RK__ && window.__RK__.realTimeout ? window.__RK__.realTimeout : setTimeout)(r, ms)), 400);
      for (const t of times) {
        await page.evaluate(async (t2) => { await window.__RK__.setTime(t2); }, t);
        const buf = await page.screenshot({ type: 'jpeg', quality: 88, animations: 'allow', caret: 'hide', timeout: 30000 });
        frames.push({ t, buf });
      }
    } finally {
      await context.close().catch(() => {});
    }
    jobs++;
    // v13 (C10): same visual report the Actions preview writes — inline here.
    let report = null;
    try {
      const durations = duration;
      const VIS = ['image', 'video', 'text', 'shape', 'counter', 'sticker', 'graphic', 'scene3d'];
      const tracks = ((job.timeline || {}).tracks || []).filter(Boolean);
      const visuals = tracks.filter((t) => VIS.includes(t.type));
      const imagery = visuals.filter((t) => ['image', 'video', 'graphic', 'scene3d'].includes(t.type));
      const spans = imagery.map((t) => [Math.max(0, Number(t.start) || 0), Math.min(durations, t.end != null ? Number(t.end) : durations)]).filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
      let covered = 0, curS = null, curE = null;
      for (const [s, e] of spans) {
        if (curS == null) { curS = s; curE = e; }
        else if (s <= curE) { curE = Math.max(curE, e); }
        else { covered += curE - curS; curS = s; curE = e; }
      }
      if (curS != null) covered += curE - curS;
      const textish = visuals.filter((t) => ['text', 'counter', 'sticker'].includes(t.type)).length;
      report = {
        coverage: durations > 0 ? Number((covered / durations).toFixed(3)) : 0,
        textRatio: visuals.length ? Number((textish / visuals.length).toFixed(3)) : 0,
        zPlanes: new Set(visuals.map((t) => Number(t.z) || 0)).size,
        visualTracks: visuals.length,
        imageryTracks: imagery.length,
        look: (job.__look && job.__look.tokens) || job.look || null,
        errors: errors.slice(0, 5)
      };
    } catch (e) {}
    return { frames, errors: errors.slice(0, 5), report };
  }

  return {
    render,
    stats: () => ({ jobs, browserUp: !!(browser && browser.isConnected()) }),
    recycle: async () => {
      try { if (browser) await browser.close(); } catch (e) {}
      browser = null;
    },
    close: async () => {
      try { if (browser) await browser.close(); } catch (e) {}
      browser = null;
    }
  };
}

module.exports = { createPool };
