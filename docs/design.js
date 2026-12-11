/* RenderKit v7 — DESIGN STUDIO (graphics: thumbnails · banners · logos ·
 * carousels · single/Instagram posts · stories · X headers).
 *
 * The same HTML/CSS render pipeline that makes videos now also makes STILL
 * GRAPHICS: the job gets output.kind === "graphic" and the engine (v7
 * captureStills) renders the page at the chosen virtual times and exports
 * PNG (alpha for logos) or JPG slides — auto-published as release assets
 * and shown in the gallery with REAL designed thumbnails.
 *
 * Two engines drive it:
 *   ✦ AI GENERATE — the keyless AI director (or your custom endpoint) writes
 *     a complete static HTML design at the exact size, using your Brand Kit.
 *   ⚡ LOCAL TEMPLATE — a deterministic code template (viral/bold/neon/clean/
 *     dark/code styles) built instantly from title/sub/brand — zero network.
 */
window.RKDesign = (function () {
  'use strict';

  const $ = (s, r) => (r || document).querySelector(s);

  /* ---- graphic size presets (output.width × output.height) ---- */
  const TYPES = {
    thumbnail: { w: 1280, h: 720, label: 'YouTube thumbnail 1280×720', slides: 1, alpha: false },
    banner: { w: 1920, h: 640, label: 'Web / channel banner 1920×640', slides: 1, alpha: false },
    logo: { w: 1024, h: 1024, label: 'Logo (transparent) 1024×1024', slides: 1, alpha: true },
    logo512: { w: 512, h: 512, label: 'Logo (transparent) 512×512', slides: 1, alpha: true },
    post: { w: 1080, h: 1080, label: 'Single post / IG post 1080×1080', slides: 1, alpha: false },
    portrait: { w: 1080, h: 1350, label: 'IG portrait post 1080×1350', slides: 1, alpha: false },
    carousel: { w: 1080, h: 1350, label: 'IG carousel 1080×1350 ×N', slides: 3, alpha: false },
    story: { w: 1080, h: 1920, label: 'Story / reel cover 1080×1920', slides: 1, alpha: false },
    twitter: { w: 1500, h: 500, label: 'X / Twitter header 1500×500', slides: 1, alpha: false }
  };

  const STYLES = ['viral', 'bold', 'neon', 'clean', 'dark', 'code'];

  let uidSeed = Date.now() % 8912;
  function uid() { return 'rk-dz-' + (Date.now() % 46656).toString(36) + (uidSeed++ % 1296).toString(36); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function toast(msg, kind) {
    const host = document.getElementById('toasts');
    if (!host) return;
    const d = document.createElement('div');
    d.className = 'toast ' + (kind || 'ok');
    d.textContent = msg;
    host.appendChild(d);
    setTimeout(() => d.remove(), 3000);
  }
  function brand() {
    return (window.RKBrand && RKBrand.get()) || { name: '', tagline: '', colors: { primary: '#7c5cff', accent: '#22d3a7', bg: '#0b0e14', text: '#ffffff' }, fonts: { heading: 'Archivo Black', body: 'Inter' }, logoUrl: '' };
  }

  /* ================= local template generator ================= */
  /* Builds a complete static HTML design document from {type,title,sub,style,badge,slides,seed}. */

  function resolveSpec(cfg) {
    const rawType = cfg && cfg.type;
    const base = TYPES[rawType] || (rawType === 'custom'
      ? { w: 1080, h: 1080, label: 'Custom graphic', slides: 1, alpha: false }
      : TYPES.thumbnail);
    const w = Math.max(16, Math.min(7680, Number(cfg && cfg.w) || base.w));
    const h = Math.max(16, Math.min(7680, Number(cfg && cfg.h) || base.h));
    return {
      type: TYPES[rawType] ? rawType : (rawType === 'custom' ? 'custom' : 'thumbnail'),
      w, h,
      label: rawType === 'custom' ? ('Custom ' + w + '×' + h) : base.label,
      slides: base.slides || 1,
      alpha: cfg && cfg.alpha != null ? !!cfg.alpha : !!base.alpha
    };
  }

  function buildGraphicHtml(cfg) {
    const T = resolveSpec(cfg);
    const type = T.type;
    const b = brand();
    const c = b.colors;
    const heading = b.fonts.heading || 'Archivo Black';
    const body = b.fonts.body || 'Inter';
    const style = STYLES.includes(cfg.style) ? cfg.style : 'viral';
    const title = String(cfg.title || 'YOUR BIG TITLE').toUpperCase();
    const sub = String(cfg.sub || '').trim();
    const badge = String(cfg.badge || '').trim();
    const slides = Math.max(1, Math.min(10, Number(cfg.slides) || T.slides || 1));
    const seed = Number(cfg.seed) || 42;
    const logoUrl = cfg.logoUrl || b.logoUrl || '';

    // deterministic pseudo-random from seed (stable previews + re-renders)
    function rnd() { seed_r = (seed_r * 16807) % 2147483647; return seed_r / 2147483647; }
    let seed_r = (Number(cfg.seed) || 42) % 2147483647 + 1;

    const theme = {
      viral: { bg1: '#16000a', bg2: '#3c000a', grad: 'linear-gradient(120deg,#16000a,#3c000a 55%,#52000d)', titleColor: '#ffffff', stroke: '#ffe600', strokeW: Math.max(4, T.w / 90), accentWord: c.accent, chipBg: '#ff2d2d', chipColor: '#fff', sub: '#ffd7d7', overlay: 'radial-gradient(circle at 78% 18%, rgba(255,230,0,.28), transparent 46%)' },
      bold: { bg1: c.bg, bg2: '#101726', grad: 'linear-gradient(135deg,' + c.bg + ',' + c.bg + ' 60%,#101726)', titleColor: c.text, stroke: c.primary, strokeW: 0, accentWord: c.accent, chipBg: c.primary, chipColor: '#fff', sub: '#aab3c5', overlay: 'radial-gradient(circle at 82% 12%, ' + c.primary + '33, transparent 40%)' },
      neon: { bg1: '#05060f', bg2: '#0b0f24', grad: 'linear-gradient(150deg,#05060f,#0b0f24)', titleColor: '#e8fbff', stroke: '#00e5ff', strokeW: Math.max(3, T.w / 160), accentWord: '#00e5ff', chipBg: '#00e5ff', chipColor: '#031018', sub: '#9fdcff', overlay: 'radial-gradient(circle at 18% 84%, rgba(0,229,255,.22), transparent 44%),radial-gradient(circle at 84% 16%, rgba(255,46,166,.25), transparent 42%)' },
      clean: { bg1: '#f8fafc', bg2: '#eef2f7', grad: 'linear-gradient(135deg,#ffffff,#f1f5fb)', titleColor: '#0f172a', stroke: c.primary, strokeW: 0, accentWord: c.primary, chipBg: c.primary, chipColor: '#fff', sub: '#5b6577', overlay: 'radial-gradient(circle at 85% 88%, ' + c.primary + '22, transparent 38%)' },
      dark: { bg1: '#000000', bg2: '#0a0a0a', grad: 'linear-gradient(160deg,#000,#0a0a0a)', titleColor: '#f2f2f2', stroke: c.accent, strokeW: 0, accentWord: c.accent, chipBg: '#1a1a1a', chipColor: c.accent, sub: '#8a8a8a', overlay: 'radial-gradient(circle at 50% 120%, ' + c.accent + '26, transparent 55%)' },
      code: { bg1: '#0a0f0a', bg2: '#030603', grad: 'linear-gradient(160deg,#0a0f0a,#030603)', titleColor: '#39ff88', stroke: '#39ff88', strokeW: 0, accentWord: '#ffd54a', chipBg: '#39ff88', chipColor: '#031018', sub: '#7dd9a0', overlay: 'repeating-linear-gradient(0deg, rgba(57,255,136,.04) 0 2px, transparent 2px 4px)' }
    }[style];

    const fontLinks = (window.RKBrand && RKBrand.fontLinks) ? RKBrand.fontLinks() : '';
    const px = (v) => Math.round(v) + 'px';

    // sizes scale with the canvas
    const minDim = Math.min(T.w, T.h);
    const titleSize = Math.round(minDim * (type === 'logo' ? 0.16 : type === 'twitter' || type === 'banner' ? 0.17 : 0.115));
    const subSize = Math.round(minDim * 0.042);
    const badgeSize = Math.round(minDim * 0.03);

    function logoMark(size) {
      const initial = (b.name || title || 'R').trim().charAt(0).toUpperCase();
      return '<div style="width:' + px(size) + ';height:' + px(size) + ';border-radius:' + px(size * 0.26) + ';background:linear-gradient(135deg,' + c.primary + ',' + c.accent + ');display:flex;align-items:center;justify-content:center;font:900 ' + px(size * 0.5) + '/1 ' + heading + ';color:#fff;box-shadow:0 ' + px(size * 0.06) + ' ' + px(size * 0.18) + ' rgba(0,0,0,.35)">' + esc(initial) + '</div>';
    }

    function chrome(t) {
      // small type + page marker used by every layout
      const bits = [];
      if (badge) bits.push('<span class="rk-chip" style="font-size:' + px(badgeSize) + '">' + esc(badge.toUpperCase()) + '</span>');
      return bits.join('');
    }

    function slideInner(i, n) {
      // content that varies per slide (carousel): numbered progress + rotating accent
      const dots = n > 1 ? '<div class="rk-dots">' + Array.from({ length: n }, (_, d) => '<span' + (d === i ? ' class="on"' : '') + ' style="background:' + theme.accentWord + '"></span>').join('') + '</div>' : '';
      const num = n > 1 ? ('<div class="rk-num" style="font-size:' + px(subSize) + '">' + (i + 1) + ' / ' + n + '</div>') : '';
      return dots + num;
    }

    function titleHtml(cls) {
      // split title into words; the most punchy word gets the accent color
      const words = title.split(/\s+/).filter(Boolean).slice(0, 8);
      let hot = -1, best = 0;
      words.forEach((w, i) => { const s = w.replace(/\W/g, '').length; if (s > best) { best = s; hot = i; } });
      return '<div class="' + (cls || 'rk-title') + '" style="font-size:' + px(titleSize) + (theme.strokeW ? ';-webkit-text-stroke:' + px(theme.strokeW) + ' ' + theme.stroke : '') + '">' +
        words.map((w, i) => (i === hot && words.length > 1 ? '<span style="color:' + theme.accentWord + '">' + esc(w) + '</span>' : esc(w))).join(' ') + '</div>';
    }

    const subHtml = sub ? '<div class="rk-sub" style="font-size:' + px(subSize) + '">' + esc(sub) + '</div>' : '';

    /* per-type layouts */
    let inner = '';
    if (type === 'logo') {
      inner = '<div class="rk-logo-wrap">' +
        (logoUrl ? '<img class="rk-logo-img" src="' + esc(logoUrl) + '" alt="">' : logoMark(minDim * 0.52)) +
        '<div class="rk-logo-word" style="font-size:' + px(minDim * 0.13) + ';font-family:' + esc(heading) + '">' + esc(b.name || title) + '</div>' +
        (sub || b.tagline ? '<div class="rk-sub" style="font-size:' + px(minDim * 0.032) + '">' + esc(sub || b.tagline) + '</div>' : '') +
        '</div>';
    } else if (type === 'twitter' || type === 'banner') {
      inner = '<div class="rk-wide">' + chrome() + titleHtml() + subHtml +
        (logoUrl ? '<img class="rk-corner-logo" src="' + esc(logoUrl) + '" alt="">' : '') + '</div>';
    } else if (type === 'story') {
      inner = '<div class="rk-story">' + chrome() + titleHtml() + subHtml +
        '<div class="rk-cta" style="font-size:' + px(subSize * 1.15) + '">' + esc(badge || 'SWIPE UP') + ' →</div></div>';
    } else { // thumbnail / post / portrait / carousel slides
      inner = '<div class="rk-post">' + chrome() + titleHtml() + subHtml + slideDots() + '</div>';
    }

    function slideDots() { return '<div class="rk-dots-slot"></div>'; }

    // carousel: N copies with data-slide markers + the virtual-clock switch script
    let slidesHtml = '';
    const slideData = [];
    for (let i = 0; i < slides; i++) slideData.push(i);
    if (slides > 1) {
      slidesHtml = slideData.map((i) =>
        '<div class="rk-slide" data-slide="' + i + '">' + inner.replace('<div class="rk-dots-slot"></div>', slideInner(i, slides)) + '</div>'
      ).join('');
    } else {
      slidesHtml = '<div class="rk-slide" data-slide="0">' + inner.replace('<div class="rk-dots-slot"></div>', '') + '</div>';
    }

    const switcher = slides > 1 ? (
      '<script>(function(){var W=' + (0.5) + ';function upd(){var t=(window.renderkit&&window.renderkit.time)?window.renderkit.time():0;' +
      'var idx=Math.floor(t/W);var els=document.querySelectorAll("[data-slide]");' +
      'for(var i=0;i<els.length;i++){els[i].style.display=(Number(els[i].getAttribute("data-slide"))===idx)?"flex":"none";}}' +
      'setInterval(upd,60);upd();})();</scr' + 'ipt>'
    ) : '';

    const doc = '<!doctype html><html><head><meta charset="utf-8">' + fontLinks +
      '<style>' +
      '*{margin:0;padding:0;box-sizing:border-box}' +
      'html,body{width:100%;height:100%;overflow:hidden;font-family:\'' + esc(body) + '\',sans-serif;background:' + (T.alpha ? 'transparent' : theme.grad) + '}' +
      '.rk-stage{position:relative;width:100vw;height:100vh;display:flex;align-items:center;justify-content:center}' +
      '.rk-slide{display:flex;width:100vw;height:100vh;position:absolute;inset:0;align-items:center;justify-content:center;flex-direction:column;text-align:center;padding:' + px(minDim * 0.07) + '}' +
      '.rk-slide::before{content:"";position:absolute;inset:0;background:' + theme.overlay + ';pointer-events:none}' +
      '.rk-title{font-family:\'' + esc(heading) + '\',sans-serif;color:' + theme.titleColor + ';line-height:.98;letter-spacing:-.01em;text-transform:uppercase;z-index:2;max-width:88%' +
      (style === 'viral' ? ';transform:rotate(-2deg);text-shadow:' + px(minDim * 0.02) + ' ' + px(minDim * 0.02) + ' 0 rgba(0,0,0,.45)' : '') + '}' +
      '.rk-sub{color:' + theme.sub + ';margin-top:' + px(minDim * 0.03) + ';z-index:2;font-weight:500;max-width:74%;line-height:1.4}' +
      '.rk-chip{background:' + theme.chipBg + ';color:' + theme.chipColor + ';font-family:\'' + esc(heading) + '\',sans-serif;padding:' + px(badgeSize * 0.35) + ' ' + px(badgeSize * 0.9) + ';border-radius:999px;letter-spacing:.08em;display:inline-block;margin-bottom:' + px(minDim * 0.035) + ';z-index:2}' +
      '.rk-dots{display:flex;gap:' + px(minDim * 0.012) + ';position:absolute;bottom:' + px(minDim * 0.06) + ';left:50%;transform:translateX(-50%);z-index:3}' +
      '.rk-dots span{width:' + px(minDim * 0.014) + ';height:' + px(minDim * 0.014) + ';border-radius:999px;opacity:.4}' +
      '.rk-dots span.on{opacity:1;transform:scale(1.25)}' +
      '.rk-num{position:absolute;top:' + px(minDim * 0.05) + ';right:' + px(minDim * 0.05) + ';color:' + theme.sub + ';font-family:monospace;z-index:3}' +
      '.rk-wide{display:flex;flex-direction:column;justify-content:center;align-items:flex-start;width:100%;height:100%;padding:' + px(minDim * 0.14) + '}' +
      '.rk-post{display:flex;flex-direction:column;align-items:center;justify-content:center;width:100%;height:100%;padding:' + px(minDim * 0.09) + '}' +
      '.rk-story{display:flex;flex-direction:column;align-items:center;justify-content:flex-start;width:100%;height:100%;padding:' + px(minDim * 0.16) + ' ' + px(minDim * 0.1) + ' ' + px(minDim * 0.18) + '}' +
      '.rk-cta{margin-top:' + px(minDim * 0.35) + ';color:' + theme.accentWord + ';font-weight:800;letter-spacing:.06em;z-index:2}' +
      '.rk-logo-wrap{display:flex;flex-direction:column;align-items:center;gap:' + px(minDim * 0.045) + ';z-index:2}' +
      '.rk-logo-word{color:' + theme.titleColor + ';letter-spacing:.14em;z-index:2;text-transform:uppercase}' +
      '.rk-logo-img{width:' + px(minDim * 0.5) + ';height:auto;object-fit:contain;z-index:2}' +
      '.rk-corner-logo{position:absolute;right:' + px(minDim * 0.08) + ';bottom:' + px(minDim * 0.08) + ';width:' + px(minDim * 0.14) + ';object-fit:contain;z-index:2}' +
      '</style></head><body><div class="rk-stage">' + slidesHtml + '</div>' + switcher + '</body></html>';
    return doc;
  }

  /* ================= job builder ================= */

  function buildJob(html, opts) {
    const type = opts.type;
    const T = resolveSpec(opts);
    const slides = Math.max(1, Math.min(10, Number(opts.slides) || T.slides || 1));
    const fmt = (T.alpha || opts.fmt === 'png') ? 'png' : (opts.fmt || 'png');
    return {
      id: opts.id || uid(),
      createdAt: new Date().toISOString(),
      notes: opts.notes || ('design · ' + type + ' — ' + String(opts.title || '').slice(0, 48)),
      output: {
        kind: 'graphic',
        width: T.w,
        height: T.h,
        fps: 30,
        format: fmt,
        transparent: T.alpha ? true : undefined
      },
      graphic: { slides: slides > 1 ? slides : undefined },
      duration: slides * 0.5,
      html: html,
      background: (T.alpha ? 'transparent' : (opts.background || '#000000')),
      settleMs: 400
    };
  }

  /* ================= AI generation ================= */

  function aiSystemPrompt(cfg) {
    const T = resolveSpec(cfg);
    const b = brand();
    const brandLine = (window.RKBrand && RKBrand.hasBrand && RKBrand.hasBrand())
      ? ('BRAND KIT (follow it): ' + RKBrand.summary()) : '';
    return 'You are RenderKit Design — an elite graphic designer that outputs complete static HTML designs.\n' +
      'TASK: design a ' + T.label + ' as ONE self-contained HTML document.\n' +
      'HARD RULES:\n' +
      '- canvas: exactly ' + T.w + 'x' + T.h + ' CSS pixels — html,body {width:100%;height:100%;margin:0;overflow:hidden}. Use vw/vh or px sized for that canvas.\n' +
      '- STATIC design: no entrance animations, no JS motion, no video. It is captured as a still image.\n' +
      '- ALL styling inline in one <style> block inside the document. Google Fonts <link> allowed. No external images except the brand logo if provided.\n' +
      '- High contrast, readable at thumbnail size, generous type, strong visual hierarchy, one focal point.\n' +
      (T.alpha ? '- background MUST be transparent (html,body background:transparent) — it is exported as an alpha PNG logo.' : '- background: full-bleed color/gradient.') +
      '\n' + brandLine + '\n' +
      'Style: ' + (cfg.style || 'viral') + '. Title: "' + (cfg.title || '') + '"' + (cfg.sub ? ' · subtext: "' + cfg.sub + '"' : '') + (cfg.badge ? ' · badge: "' + cfg.badge + '"' : '') + '.\n' +
      'OUTPUT: reply with the full HTML document in ONE ```html code block and nothing else.';
  }

  async function aiGenerate(cfg) {
    if (!window.RK_APIS) throw new Error('apis.js not loaded');
    const prompt = aiSystemPrompt(cfg);
    // keyless director (or custom endpoint) — same call path the Agent console uses
    const reply = await RK_APIS.aiChat([{ role: 'user', content: prompt }], { temperature: 0.55 });
    const text = String(reply.content || '');
    const m = /```html?\n?([\s\S]*?)```/i.exec(text) || /```(?:\w*)\n?(<!doctype[\s\S]*?)```/i.exec(text);
    let html = m ? m[1].trim() : (/<html[\s\S]*<\/html>/i.test(text) ? text.trim() : '');
    if (!html || !/<html|<!doctype/i.test(html)) {
      if (/<body|<div[\s\S]*<\/div>/i.test(html)) html = '<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0">' + html + '</body></html>';
      else throw new Error('the AI reply had no HTML design');
    }
    // enforce the canvas size + transparent rule on the AI output
    html = html.replace(/<head[^>]*>/i, (h) => h + '<style>html,body{width:100%;height:100%;margin:0;overflow:hidden' +
      ((TYPES[cfg.type] || {}).alpha ? ';background:transparent' : '') + '}</style>');
    return html;
  }

  /* ================= UI wiring ================= */

  let lastJob = null;
  let lastCfg = null;

  function typeSel() { return $('#dzType'); }
  function curType() { const s = typeSel(); return s ? s.value : 'thumbnail'; }

  function refreshTypeUI() {
    const t = curType();
    const T = TYPES[t] || { w: 1080, h: 1080, alpha: false };
    const cw = $('#dzCustomWrap'), sw = $('#dzSlidesWrap');
    if (cw) cw.hidden = t !== 'custom';
    if (sw) sw.hidden = !(t === 'carousel');
    const info = $('#dzSizeInfo');
    if (info) {
      const cwVal = Math.max(16, Math.min(7680, parseInt(($('#dzW') || {}).value, 10) || 1080));
      const chVal = Math.max(16, Math.min(7680, parseInt(($('#dzH') || {}).value, 10) || 1080));
      info.textContent = t === 'custom' ? (cwVal + ' × ' + chVal + ' · custom') : (T.w + ' × ' + T.h + (T.alpha ? ' · transparent PNG' : ''));
    }
    const fmt = $('#dzFmt');
    if (fmt && T.alpha) fmt.value = 'png';
    const alpha = $('#dzAlpha');
    if (alpha) alpha.checked = !!T.alpha;
    dzLayout();
  }

  function cfgFromUI() {
    const t = curType();
    let T = TYPES[t] || TYPES.thumbnail;
    let w = T.w, h = T.h;
    if (t === 'custom') {
      w = Math.max(16, Math.min(7680, parseInt($('#dzW').value, 10) || 1080));
      h = Math.max(16, Math.min(7680, parseInt($('#dzH').value, 10) || 1080));
    }
    const slides = t === 'carousel' ? Math.max(1, Math.min(10, parseInt($('#dzSlides').value, 10) || 3)) : 1;
    return {
      type: t, w, h, slides,
      title: ($('#dzTitle') || {}).value || '',
      sub: ($('#dzSub') || {}).value || '',
      badge: ($('#dzBadge') || {}).value || '',
      style: (($('#dzStyle') || {}).value) || 'viral',
      fmt: (($('#dzFmt') || {}).value) || 'png',
      seed: parseInt(($('#dzSeed') || {}).value, 10) || 42
    };
  }

  let dzT = 0; // v11 (M22): virtual clock for carousel previews
  function preview(html) {
    const frame = $('#dzFrame');
    if (!frame) return;
    // v11 (M22): the carousel switcher reads window.renderkit.time() — the raw
    // srcdoc had NO runtime, so t stayed 0 and only slide 1 was ever visible.
    // Inject a tiny virtual clock + scrub control (the Studio preview parity shim).
    const clock = '<script>(function(){window.renderkit=window.renderkit||{};' +
      'window.renderkit.time=function(){return window.__dzT||0};' +
      'window.renderkit.setTime=function(t){window.__dzT=t};})();</scr' + 'ipt>' +
      '<input type="range" min="0" max="30" step="0.05" value="0" ' +
      'style="position:fixed;left:12px;bottom:12px;width:calc(100% - 24px);z-index:99999" ' +
      'oninput="window.__dzT=parseFloat(this.value*1);document.dispatchEvent(new Event(\'dzscrub\'))">';
    let doc = String(html || '');
    if (/<head[^>]*>/i.test(doc)) doc = doc.replace(/<head([^>]*)>/i, '<head$1>' + clock);
    else doc = clock + doc;
    frame.srcdoc = doc;
    const ta = $('#dzHtml');
    if (ta) ta.value = html || '';
    dzLayout();
  }

  function dzLayout() {
    const stage = $('#dzStage');
    const frame = $('#dzFrame');
    if (!stage || !frame) return;
    const cfg = cfgFromUI();
    const T = TYPES[cfg.type] || TYPES.thumbnail;
    const w = cfg.w, h = cfg.h;
    const availW = (stage.parentElement && stage.parentElement.clientWidth) || 640;
    const maxH = window.innerWidth < 720 ? Math.min(Math.max(220, window.innerHeight * 0.52), 560) : Math.min(Math.max(380, window.innerHeight * 0.66), 760);
    const ar = w / h;
    let sw = Math.min(availW, maxH * ar);
    let sh = sw / ar;
    if (sh > maxH) { sh = maxH; sw = sh * ar; }
    stage.style.width = Math.round(sw) + 'px';
    stage.style.height = Math.round(sh) + 'px';
    stage.style.margin = '0 auto';
    const scale = sw / w;
    frame.style.width = w + 'px';
    frame.style.height = h + 'px';
    frame.style.transform = 'scale(' + scale + ')';
    frame.style.transformOrigin = '0 0';
  }

  function sendToRender(autoSubmit) {
    const html = ($('#dzHtml') || {}).value || '';
    if (!html.trim()) { toast('Generate a design first (✦ AI or ⚡ template)', 'err'); return; }
    const cfg = cfgFromUI();
    const T = TYPES[cfg.type] || TYPES.thumbnail;
    const job = buildJob(html, {
      type: cfg.type, w: cfg.w, h: cfg.h, title: cfg.title, slides: cfg.slides,
      notes: 'design · ' + cfg.type + (cfg.title ? ' — ' + cfg.title.slice(0, 48) : ''),
      fmt: T.alpha ? 'png' : cfg.fmt
    });
    lastJob = job; lastCfg = cfg;
    if (window.RK_GUI_FILL) {
      try { RK_GUI_FILL(job); } catch (e) { toast('fill failed: ' + e.message, 'err'); return; }
    } else { toast('app.js not loaded', 'err'); return; }
    if (window.activateTabRK) window.activateTabRK('render');
    if (autoSubmit) {
      const b = document.getElementById('btnSubmit');
      if (b) { toast('Submitting ' + job.id + ' to the render farm…'); b.click(); }
    } else {
      toast('Graphic job loaded — check the preview and press ▶ Render', 'ok');
    }
  }

  function wire() {
    const gen = $('#dzGenerate');
    if (!gen) return; // Design tab not present

    // type select + style select options
    const ts = typeSel();
    if (ts) {
      ts.innerHTML = Object.keys(TYPES).map((k) => '<option value="' + k + '">' + TYPES[k].label + '</option>').join('') + '<option value="custom">Custom size…</option>';
      ts.addEventListener('change', refreshTypeUI);
    }
    const ss = $('#dzStyle');
    if (ss) {
      ss.innerHTML = STYLES.map((s) => '<option value="' + s + '">' + s + '</option>').join('');
      ss.value = 'viral';
    }

    // ⚡ local template
    const tmpl = $('#dzTemplate');
    if (tmpl) tmpl.addEventListener('click', () => {
      const cfg = cfgFromUI();
      if (!cfg.title) { toast('Type a title first — the template is built from it', 'err'); return; }
      preview(buildGraphicHtml(cfg));
      toast('Local template built (code + brand kit) — tweak and send to Render', 'ok');
    });

    // ✦ AI generate
    if (gen) gen.addEventListener('click', async () => {
      const cfg = cfgFromUI();
      if (!cfg.title && !cfg.sub) { toast('Describe the design first — a title at minimum', 'err'); return; }
      gen.disabled = true;
      const label = gen.textContent;
      gen.textContent = '… generating';
      $('#dzStatus').textContent = '';
      try {
        const html = await aiGenerate(cfg);
        preview(html);
        $('#dzStatus').textContent = 'AI design ready — ' + cfg.w + '×' + cfg.h + ' · ' + cfg.style + ' style';
        toast('AI design generated (keyless Pollinations + your brand kit)', 'ok');
      } catch (e) {
        // AI offline → deterministic local template fallback
        preview(buildGraphicHtml(cfg));
        $('#dzStatus').textContent = 'AI offline (' + e.message.slice(0, 60) + ') — local template built instead';
        toast('AI offline — built the local template instead', 'err');
      } finally { gen.disabled = false; gen.textContent = label; }
    });

    // re-roll template seed
    const roll = $('#dzRoll');
    if (roll) roll.addEventListener('click', () => {
      const cfg = cfgFromUI();
      const s = $('#dzSeed');
      if (s) s.value = Math.floor(Math.random() * 9999);
      preview(buildGraphicHtml(cfgFromUI()));
    });

    // preview refresh on resize & custom size inputs
    window.addEventListener('resize', dzLayout);
    ['#dzW', '#dzH', '#dzSlides'].forEach((sel) => {
      const el = $(sel);
      if (el) el.addEventListener('input', () => refreshTypeUI());
    });

    // re-preview the hand-edited HTML textarea
    const rep = $('#dzPreviewHtml');
    if (rep) rep.addEventListener('click', () => {
      const ta = $('#dzHtml');
      const html = ta ? ta.value : '';
      if (!html.trim()) { toast('Nothing to preview — generate a design first', 'err'); return; }
      const f = $('#dzFrame');
      if (f) f.srcdoc = html;
      dzLayout();
      toast('Design preview updated from the HTML', 'ok');
    });

    // send to render / render now
    const send = $('#dzSend');
    if (send) send.addEventListener('click', () => sendToRender(false));
    const now = $('#dzNow');
    if (now) now.addEventListener('click', () => sendToRender(true));

    // brand kit echo
    const bkt = $('#dzBrandNote');
    if (bkt) bkt.textContent = (window.RKBrand && RKBrand.hasBrand && RKBrand.hasBrand())
      ? 'Brand kit active — colors & fonts are baked into every design'
      : 'No brand kit yet — set one in the Brand tab and designs pick it up';

    refreshTypeUI();
    // initial sample template so the tab is never blank
    preview(buildGraphicHtml({ type: 'thumbnail', title: 'YOUR NEXT VIDEO', sub: 'designed by the RenderKit v8 design studio', badge: 'v8', style: 'viral', slides: 1, seed: 42 }));
  }

  /* agent console hook: "/design thumbnail about X" → fills the Design tab */
  window.RK_DESIGN_APPLY = function (desc) {
    const d = String(desc || '').toLowerCase();
    let type = 'thumbnail';
    if (/banner|header|channel art/.test(d)) type = 'banner';
    else if (/logo/.test(d)) type = 'logo';
    else if (/carousel|album/.test(d)) type = 'carousel';
    else if (/story|reel cover/.test(d)) type = 'story';
    else if (/portrait|4:5/.test(d)) type = 'portrait';
    else if (/post|instagram|square/.test(d)) type = 'post';
    else if (/twitter|x header/.test(d)) type = 'twitter';
    const style = /viral|mrb/.test(d) ? 'viral' : /neon|cyber/.test(d) ? 'neon' : /clean|minimal|white/.test(d) ? 'clean' : /code|terminal/.test(d) ? 'code' : /dark/.test(d) ? 'dark' : 'bold';
    // strip the type/style words from the title
    const title = String(desc || '').replace(/\b(a|an|the)\b/gi, '')
      .replace(/\b(thumbnail|banner|logo|carousel|story|reel|cover|portrait|post|instagram|square|twitter|x header|about|for me|make|create|design)\b/gi, '')
      .replace(/\b(viral|bold|neon|clean|dark|code|mrb)\b/gi, '')
      .replace(/[:—-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'YOUR TITLE';
    const cfg = { type, style, title: title.slice(0, 60), sub: (brand().tagline || ''), badge: brand().name || '', slides: type === 'carousel' ? 3 : 1, seed: Math.floor(Math.random() * 9999) };
    if (window.activateTabRK) window.activateTabRK('design');
    const ts = typeSel(); if (ts) { ts.value = type; }
    const ss = $('#dzStyle'); if (ss) ss.value = style;
    const tEl = $('#dzTitle'); if (tEl) tEl.value = cfg.title;
    refreshTypeUI();
    preview(buildGraphicHtml(cfg));
    return cfg;
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();

  window.RK_DESIGN_LAYOUT = dzLayout;
  return { buildGraphicHtml, buildJob, TYPES, STYLES, aiSystemPrompt, layout: dzLayout };
})();
