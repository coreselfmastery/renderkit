/* RenderKit v4 — GUI enhancement shim. Loaded AFTER app.js (and after
 * rk-boot.js, which ran BEFORE it and preset the access key).
 *
 * Adds on top of the untouched v3 app core:
 *   1. Gallery nav link — every video the farm has ever made
 *   2. Platform safe-zone overlays (TikTok / IG Reels / YouTube Shorts)
 *      over the preview stage, so kinetic text never hides behind UI
 *   3. Preset-key mode: Settings no longer asks for a GitHub token — the
 *      key is embedded (obfuscated) and everyone can Render one-click
 *   4. v4 field upgrades surfaced in the form (transparent / LUT / motion
 *      blur / supersample quick toggles feed the JSON through the Advanced
 *      card — agents and power users can also set them directly)
 */
(function () {
'use strict';

const CFG = Object.assign({ owner: 'coreselfmastery', repo: 'renderkit' }, window.RK_CONFIG || {});
const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));

function css() {
  const st = document.createElement('style');
  st.textContent = `
.nav-gal { color: var(--muted); padding: 7px 13px; border-radius: 8px; font-size: 13.5px; text-decoration: none; }
.nav-gal:hover { color: var(--text); background: var(--panel2); }
.nav-gal .gal-dot { display: inline-block; width: 7px; height: 7px; border-radius: 2px; background: #22d3a7; margin-right: 6px; }

/* safe-zone overlay */
.rk-sz { position: absolute; inset: 0; pointer-events: none; z-index: 30; }
.rk-sz .sz-fill { position: absolute; background: rgba(255, 77, 109, .12); outline: 1px dashed rgba(255, 77, 109, .55); }
.rk-sz .sz-note { position: absolute; font: 700 10px/1.5 Arial; color: rgba(255, 235, 240, .85); background: rgba(0,0,0,.4); padding: 2px 7px; border-radius: 5px; letter-spacing: .3px; }
.rk-sz.tiktok .sz-b { bottom: 0; left: 0; right: 0; height: 17%; }
.rk-sz.tiktok .sz-r { top: 0; right: 0; bottom: 20%; width: 16%; }
.rk-sz.ig .sz-b { bottom: 0; left: 0; right: 0; height: 22%; }
.rk-sz.ig .sz-t { top: 0; left: 0; right: 0; height: 9%; }
.rk-sz.yt .sz-b { bottom: 0; left: 0; right: 0; height: 13%; }
.rk-sz.yt .sz-r { top: 0; right: 0; height: 46%; width: 12%; }

.preset-badge {
  display: inline-flex; align-items: center; gap: 7px; background: var(--panel2);
  border: 1px solid var(--border2); border-radius: 10px; padding: 9px 14px; margin: 10px 0;
  font-size: 12.5px; color: var(--muted);
}
.preset-badge b { color: var(--good); }

.v4-hint { font-size: 12.5px; color: var(--muted); margin: 8px 0 0; }
.v4-chips { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
.v4-chip { background: var(--panel2); color: var(--muted); border: 1px solid var(--border2); border-radius: 999px; padding: 4px 11px; font-size: 12px; cursor: pointer; }
.v4-chip.on { color: #fff; background: linear-gradient(135deg, rgba(124,92,255,.3), rgba(34,211,167,.22)); border-color: var(--accent); }
`;
  document.head.appendChild(st);
}

/* 1. gallery nav link */
function addGalleryLink() {
  const nav = document.querySelector('header nav');
  if (!nav) return;
  const a = document.createElement('a');
  a.className = 'nav-gal';
  a.href = 'gallery.html';
  a.innerHTML = '<span class="gal-dot"></span>Gallery';
  nav.appendChild(a);
  
}

/* 2. safe-zone overlays on the preview stage */
let szMode = 'off';
function addSafeZones() {
  const bar = document.querySelector('.pv-bar');
  const stage = $('#pvStage');
  if (!bar || !stage) return;
  const overlay = document.createElement('div');
  overlay.className = 'rk-sz';
  overlay.style.display = 'none';
  stage.appendChild(overlay);

  const mkBtn = () => {
    const b = document.createElement('button');
    b.className = 'btn small';
    b.id = 'szBtn';
    b.title = 'platform safe-zone guides — keep captions out of the TikTok/IG/YT UI';
    b.textContent = 'safe-zones';
    b.addEventListener('click', () => {
      const order = ['off', 'tiktok', 'ig', 'yt'];
      szMode = order[(order.indexOf(szMode) + 1) % order.length];
      b.textContent = szMode === 'off' ? 'safe-zones' : 'safe: ' + szMode;
      if (szMode === 'off') { overlay.style.display = 'none'; return; }
      overlay.className = 'rk-sz ' + szMode;
      overlay.style.display = 'block';
      overlay.innerHTML =
        '<div class="sz-fill sz-b"></div>' +
        (szMode === 'tiktok' ? '<div class="sz-fill sz-r"></div><div class="sz-note" style="right:2px;top:12px">buttons</div>' : '') +
        (szMode === 'yt' ? '<div class="sz-fill sz-r"></div><div class="sz-note" style="right:2px;top:12px">like bar</div>' : '') +
        '<div class="sz-note" style="left:2px;bottom:calc(' + (szMode === 'ig' ? '22' : szMode === 'tiktok' ? '17' : '13') + '% + 4px)">keep text out of here — ' + (szMode === 'tiktok' ? 'TikTok' : szMode === 'ig' ? 'IG Reels' : 'YT Shorts') + ' UI</div>';
    });
    return b;
  };
  const insertAt = bar.querySelector('#pvFullscreen') || bar.querySelector('#pvReload');
  if (insertAt && insertAt.parentElement) bar.insertBefore(mkBtn(), insertAt);
}

/* 3. preset-key mode: retire the "paste a GitHub token" UI */
function presetMode() {
  if (!window.RK_PRESET_KEY_ACTIVE) return;
  const gh = $('#tab-settings .card');
  if (gh) {
    const h2 = gh.querySelector('h2');
    if (h2) h2.innerHTML = 'GitHub <span style="font-weight:400;color:var(--good);font-size:12.5px">v8 preset key active — instant parallel render ready</span>';
    const badge = document.createElement('div');
    badge.className = 'preset-badge';
    badge.innerHTML = '<b>● preset key on</b> every visitor can Render one-click. The embedded (obfuscated) key only ever talks to <span class="mono">api.github.com</span> from your own browser. Power users can still override it below.';
    gh.insertBefore(badge, gh.children[1]);
  }
  // keyless banner: never show the "no token" warning in preset mode
  const banner = $('#keylessBanner');
  if (banner) banner.hidden = true;
  const conn = $('#connText');
  if (conn) conn.textContent = 'preset key';
}

/* 4. v4 quick-output chips (transparent / LUT / motion blur / supersample /
 *    2x supersample) — appends into the job's output via RK_GUI_COLLECT hook */
function addV4OutputChips() {
  const card = document.querySelector('#tab-render .card h2');
  if (!card || !card.parentElement) return;
  const host = document.createElement('div');
  host.className = 'v4-chips';
  host.style.margin = '10px 0 0';
  const chips = [
    { k: 'transparent', label: 'alpha WebM', title: 'output.transparent — VP9 yuva420p, drops over any footage' },
    { k: 'subframes', label: 'shutter blur 2×', title: 'output.subframes: 2 — true sub-exposure shutter blur without ghosting' },
    { k: 'lut', label: 'LUT kodak-2383', title: 'output.lut — cinema color grade' },
    { k: 'supersample', label: 'supersample 2×', title: 'output.supersample — render 2x, Lanczos downscale' },
    { k: 'stems', label: 'stems srt/vtt/wav', title: 'output.stems — captions + audio-mix export' },
    { k: 'cyberpunk', label: 'LUT cyberpunk', title: 'output.lut — neon cyberpunk grade' },
    { k: 'draft', label: 'fast draft 540p', title: 'output.draft — rapid 540p15 preview render' }
  ];
  const state = {};
  chips.forEach((c) => {
    const b = document.createElement('button');
    b.className = 'v4-chip';
    b.textContent = c.label;
    b.title = c.title;
    b.addEventListener('click', () => {
      state[c.k] = !state[c.k];
      b.classList.toggle('on', state[c.k]);
    });
    host.appendChild(b);
  });
  const hint = document.createElement('p');
  hint.className = 'v4-hint';
  hint.innerHTML = 'v4 quick effects — toggled chips land in the job JSON under <span class="mono">output.*</span> on the next Render (see Validate &amp; preview JSON).';
  const mount = card.parentElement.querySelector('.row');
  if (mount) {
    mount.appendChild(host);
    mount.parentElement.appendChild(hint);
  }
  // hook the collect pipeline so chips become job fields
  const prev = window.RK_GUI_COLLECT;
  if (prev) {
    window.RK_GUI_COLLECT = function () {
      const job = prev();
      Object.keys(state).forEach((k) => {
        if (!state[k]) return;
        if (k === 'transparent') job.output.transparent = true;
        if (k === 'subframes') job.output.subframes = 2;
        if (k === 'lut') job.output.lut = 'kodak-2383';
        if (k === 'supersample') job.output.supersample = 2;
        if (k === 'stems') job.output.stems = true;
        if (k === 'cyberpunk') job.output.lut = 'cyberpunk';
        if (k === 'draft') job.output.draft = true;
      });
      return job;
    };
  }
}

function init() {
  css();
  addGalleryLink();
  addSafeZones();
  presetMode();
  addV4OutputChips();
  // app.js already ran; refresh nothing else — v3 core handles the rest
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
})();
