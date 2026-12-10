/* RenderKit v7 — BRAND KIT.
 *
 * One persistent identity for everything the farm renders: brand name,
 * tagline, color palette, typography (heading + body font) and logo URL.
 * Stored in localStorage ('renderkit.brand.v1') and injected automatically
 * into: AI-director prompts (video + graphics), the Design tab templates,
 * and the local builder. The Agent console reads it via /brand or RK_BRAND.
 */
window.RKBrand = (function () {
  'use strict';

  const LS_KEY = 'renderkit.brand.v1';

  const DEFAULTS = {
    name: '',
    tagline: '',
    colors: { primary: '#7c5cff', accent: '#22d3a7', bg: '#0b0e14', text: '#ffffff' },
    fonts: { heading: 'Archivo Black', body: 'Inter' },
    logoUrl: ''
  };

  /* curated Google-font-safe families (the runner image has the top ones baked) */
  const FONTS = [
    'Archivo Black', 'Anton', 'Bebas Neue', 'Inter', 'Space Grotesk',
    'Montserrat', 'Poppins', 'Oswald', 'Playfair Display', 'DM Sans',
    'Rubik', 'Sora', 'Lexend', 'JetBrains Mono', 'Fira Code', 'Cormorant Garamond'
  ];

  /* ready-made palettes — one click fills the four color slots */
  const PALETTES = [
    { label: 'Violet Mint (default)', primary: '#7c5cff', accent: '#22d3a7', bg: '#0b0e14', text: '#ffffff' },
    { label: 'Neon Cyber', primary: '#00e5ff', accent: '#ff2ea6', bg: '#07070f', text: '#ffffff' },
    { label: 'Gold Black', primary: '#ffd54a', accent: '#ffffff', bg: '#0a0a0a', text: '#fffbe6' },
    { label: 'MrBeast Viral', primary: '#ff2d2d', accent: '#ffe600', bg: '#120000', text: '#ffffff' },
    { label: 'Clean Light', primary: '#2563eb', accent: '#0ea5e9', bg: '#f8fafc', text: '#0f172a' },
    { label: 'Forest Calm', primary: '#34d399', accent: '#a3e635', bg: '#052018', text: '#ecfdf5' },
    { label: 'Mono Editorial', primary: '#111111', accent: '#888888', bg: '#f5f5f0', text: '#111111' },
    { label: 'Sunset Pop', primary: '#ff6b35', accent: '#f7c59f', bg: '#1a1423', text: '#ffffff' }
  ];

  let brand = load();

  function load() {
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch (e) { raw = null; }
    if (!raw || typeof raw !== 'object') return JSON.parse(JSON.stringify(DEFAULTS));
    return {
      name: String(raw.name || ''),
      tagline: String(raw.tagline || ''),
      colors: Object.assign({}, DEFAULTS.colors, raw.colors || {}),
      fonts: Object.assign({}, DEFAULTS.fonts, raw.fonts || {}),
      logoUrl: String(raw.logoUrl || '')
    };
  }

  function save(silent) {
    localStorage.setItem(LS_KEY, JSON.stringify(brand));
    window.RK_BRAND = brand;
    paintSwatches();
    if (!silent && window.toast) window.toast('Brand kit saved — new renders, designs and AI prompts pick it up', 'ok');
    else if (!silent) localToast('Brand kit saved');
  }

  function localToast(msg) {
    const host = document.getElementById('toasts');
    if (!host) return;
    const d = document.createElement('div');
    d.className = 'toast ok';
    d.textContent = msg;
    host.appendChild(d);
    setTimeout(() => d.remove(), 2600);
  }

  /* ---------------- consumers ---------------- */

  function get() { return brand; }

  function hasBrand() { return !!(brand.name || brand.logoUrl || brand.tagline); }

  /** one-line summary for AI prompts and the agent console */
  function summary() {
    if (!hasBrand()) return '';
    const c = brand.colors;
    const f = brand.fonts;
    const bits = [];
    if (brand.name) bits.push('name: "' + brand.name + '"');
    if (brand.tagline) bits.push('tagline: "' + brand.tagline + '"');
    bits.push('colors: primary ' + c.primary + ', accent ' + c.accent + ', background ' + c.bg + ', text ' + c.text);
    bits.push('fonts: headings "' + f.heading + '", body "' + f.body + '"');
    if (brand.logoUrl) bits.push('logo: ' + brand.logoUrl);
    return bits.join(' · ');
  }

  /** CSS custom properties — drop into any generated scene */
  function cssVars() {
    const c = brand.colors, f = brand.fonts;
    return ':root{--brand:' + c.primary + ';--brand-accent:' + c.accent +
      ';--brand-bg:' + c.bg + ';--brand-text:' + c.text +
      ';--brand-heading:\'' + f.heading + '\';--brand-body:\'' + f.body + '\';}';
  }

  function fontLinks() {
    const fams = [brand.fonts.heading, brand.fonts.body].filter(Boolean);
    if (!fams.length) return '';
    const q = fams.map((f) => 'family=' + encodeURIComponent(f) + ':wght@400;700;800;900').join('&');
    return '<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>' +
      '<link href="https://fonts.googleapis.com/css2?' + q + '&display=swap" rel="stylesheet">';
  }

  /* ---------------- UI ---------------- */

  function el(id) { return document.getElementById(id); }

  function paintSwatches() {
    const c = brand.colors;
    const fields = [
      ['bkPrimary', c.primary], ['bkAccent', c.accent], ['bkBg', c.bg], ['bkText', c.text]
    ];
    fields.forEach(([id, v]) => { const x = el(id); if (x) x.value = v; });
    const strip = el('bkStrip');
    if (strip) strip.style.background = 'linear-gradient(90deg,' + c.primary + ',' + c.accent + ')';
    const spec = el('bkSpecimen');
    if (spec) {
      spec.style.color = c.text;
      spec.style.background = c.bg;
      spec.style.setProperty('--h', "'" + brand.fonts.heading + "'");
      spec.style.setProperty('--b', "'" + brand.fonts.body + "'");
    }
    const logoPrev = el('bkLogoPrev');
    if (logoPrev) {
      logoPrev.innerHTML = '';
      if (brand.logoUrl) {
        const img = document.createElement('img');
        img.src = brand.logoUrl;
        img.alt = 'logo';
        logoPrev.appendChild(img);
      } else {
        const sp = document.createElement('span');
        sp.className = 'hint';
        sp.textContent = 'no logo yet — paste a URL or upload one';
        logoPrev.appendChild(sp);
      }
    }
    const status = el('bkStatus');
    if (status) status.textContent = hasBrand() ? 'active — used by AI prompts, designs and the local builder' : 'empty — defaults are used';
  }

  function wire() {
    const name = el('bkName'), tagline = el('bkTagline'), logo = el('bkLogoUrl');
    const hsel = el('bkFontHeading'), bsel = el('bkFontBody');
    if (!name) return; // Brand tab not present (gallery page etc.)

    name.value = brand.name;
    tagline.value = brand.tagline;
    logo.value = brand.logoUrl;
    [hsel, bsel].forEach((sel) => {
      if (!sel) return;
      sel.innerHTML = FONTS.map((f) => '<option value="' + f + '">' + f + '</option>').join('');
    });
    hsel.value = brand.fonts.heading;
    bsel.value = brand.fonts.body;

    const palRow = el('bkPalettes');
    if (palRow) {
      palRow.innerHTML = PALETTES.map((p, i) =>
        '<button class="btn tiny bk-pal" data-pal="' + i + '" title="' + p.label + '">' +
        '<span class="bk-pal-dot" style="background:' + p.primary + '"></span>' +
        '<span class="bk-pal-dot" style="background:' + p.accent + '"></span>' +
        '<span class="bk-pal-dot" style="background:' + p.bg + '"></span>' +
        (p.label.split(' ')[0]) + '</button>').join('');
      palRow.querySelectorAll('.bk-pal').forEach((b) => b.addEventListener('click', () => {
        const p = PALETTES[Number(b.dataset.pal)];
        brand.colors = { primary: p.primary, accent: p.accent, bg: p.bg, text: p.text };
        save();
      }));
    }

    const saveBtn = el('bkSave');
    if (saveBtn) saveBtn.addEventListener('click', () => {
      brand.name = name.value.trim();
      brand.tagline = tagline.value.trim();
      brand.logoUrl = logo.value.trim();
      brand.fonts = { heading: hsel.value, body: bsel.value };
      brand.colors = {
        primary: el('bkPrimary').value || DEFAULTS.colors.primary,
        accent: el('bkAccent').value || DEFAULTS.colors.accent,
        bg: el('bkBg').value || DEFAULTS.colors.bg,
        text: el('bkText').value || DEFAULTS.colors.text
      };
      save();
    });

    const resetBtn = el('bkReset');
    if (resetBtn) resetBtn.addEventListener('click', () => {
      brand = JSON.parse(JSON.stringify(DEFAULTS));
      name.value = ''; tagline.value = ''; logo.value = '';
      hsel.value = DEFAULTS.fonts.heading; bsel.value = DEFAULTS.fonts.body;
      save();
      localToast('Brand kit reset to defaults');
    });

    const copyBtn = el('bkCopy');
    if (copyBtn) copyBtn.addEventListener('click', () => {
      const css = cssVars();
      (navigator.clipboard ? navigator.clipboard.writeText(css) : Promise.reject())
        .then(() => localToast('CSS variables copied — paste into any scene'))
        .catch(() => {
          const root = document.getElementById('modalRoot');
          if (root) {
            root.innerHTML = '<div class="modal-back"><div class="modal"><div class="m-head"><h2>Brand CSS variables</h2><button class="btn small" id="bkModalClose">✕ close</button></div><div class="m-body"><textarea id="bkCssOut" class="code" readonly style="min-height:110px"></textarea></div></div></div>';
            const ta = document.getElementById('bkCssOut');
            if (ta) { ta.value = css; ta.focus(); ta.select(); }
            const cl = document.getElementById('bkModalClose');
            if (cl) cl.addEventListener('click', () => { root.innerHTML = ''; });
          } else {
            localToast(css);
          }
        });
    });

    const upBtn = el('bkUpload');
    if (upBtn) upBtn.addEventListener('click', () => {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = 'image/*';
      inp.onchange = async () => {
        const f = (inp.files || [])[0];
        if (!f) return;
        if (!window.RKStorage) return localToast('storage.js not loaded');
        upBtn.disabled = true;
        try {
          const r = await RKStorage.put('brand-' + f.name, f);
          brand.logoUrl = r.url;
          logo.value = r.url;
          save();
        } catch (e) { localToast('upload failed: ' + e.message); }
        finally { upBtn.disabled = false; }
      };
      inp.click();
    });

    ['bkPrimary', 'bkAccent', 'bkBg', 'bkText'].forEach((id) => {
      const x = el(id);
      if (x) x.addEventListener('input', () => paintSwatches());
    });

    paintSwatches();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();

  window.RK_BRAND = brand;
  return { get, save, summary, cssVars, fontLinks, FONTS, hasBrand, PALETTES };
})();
