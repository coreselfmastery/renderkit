/* RenderKit v10 — studio human-edit panel · fullscreen previews · live Actions popover.
 *
 * v10 additions (loaded after app.js):
 *   1. STUDIO "Human Edit" panel — every text track, VO script and BGM volume
 *      editable in one place with live apply-to-timeline (no clip hunting).
 *      Edits write into the timeline editor model + JSON + live preview.
 *   2. Studio preview fullscreen button (render tab already had one).
 *   3. Live Actions popover — click the header badge for the last runs with
 *      status, elapsed time and direct log links (progress visibility).
 *   4. Progress rows gain stage notes + ETA (read from progress/<id>.json).
 */
(function () {
'use strict';

const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function ghApi(path) {
  const o = window.RK_CONFIG || {};
  const H = 'https://api.github.com/repos/' + (o.owner || 'coreselfmastery') + '/' + (o.repo || 'renderkit');
  // same auth as app.js: user token > preset key (rk-boot injects it into localStorage)
  let token = '';
  try {
    const s = JSON.parse(localStorage.getItem('renderkit.settings.v2') || '{}');
    if (s.token) token = s.token;
  } catch (e) {}
  return fetch(H + path, {
    headers: Object.assign({ 'Accept': 'application/vnd.github+json' }, token ? { 'Authorization': 'Bearer ' + token } : {})
  }).then((r) => r.ok ? r.json() : null).catch(() => null);
}
function ghUrl() { const o = window.RK_CONFIG || {}; return 'https://github.com/' + (o.owner || 'coreselfmastery') + '/' + (o.repo || 'renderkit'); }

/* ------------------------------------------------ studio fullscreen button */
function addStudioFullscreen() {
  const bar = $('#tab-studio .pv-bar');
  if (!bar || $('#tlFullscreen')) return;
  const b = document.createElement('button');
  b.className = 'btn small pv-fullscreen-btn';
  b.id = 'tlFullscreen';
  b.title = 'toggle fullscreen preview';
  b.textContent = '⤢ full';
  b.addEventListener('click', () => {
    const w = $('#pvStageWrap2');
    if (!w) return;
    if (document.fullscreenElement) document.exitFullscreen();
    else if (w.requestFullscreen) w.requestFullscreen();
  });
  bar.appendChild(b);
}

/* ------------------------------------------------ studio human-edit panel */
function getTimelineModel() {
  let m = null;
  if (window.RKTimelineEditor && RKTimelineEditor.getModel) {
    const em = RKTimelineEditor.getModel();
    if (em && Array.isArray(em.tracks) && em.tracks.length) m = em;
  }
  if (!m) {
    try {
      const o = JSON.parse($('#tlJson').value);
      if (o && Array.isArray(o.tracks) && o.tracks.length) m = o;
    } catch (e) {}
  }
  if (m && window.RKTimelineEditor && RKTimelineEditor.setModel &&
      (!RKTimelineEditor.getModel() || !(RKTimelineEditor.getModel().tracks || []).length)) {
    // the JSON holds the timeline but the editor never loaded it — sync it in
    try { RKTimelineEditor.setModel(m, false); } catch (e) {}
  }
  return m;
}
function commitTimeline(m) {
  if (window.RKTimelineEditor && RKTimelineEditor.setModel) RKTimelineEditor.setModel(m, true);
  else { const ta = $('#tlJson'); if (ta) ta.value = JSON.stringify(m, null, 2); }
  if (window.RKStudio && RKStudio.previewCurrent) RKStudio.previewCurrent(true);
}

function buildQuickEdit() {
  const host = $('#tab-studio .grid > .col');
  if (!host || $('#v10QuickEdit')) return;
  const card = document.createElement('div');
  card.className = 'card v10qe-card';
  card.id = 'v10QuickEdit';
  card.innerHTML =
    '<h2>Human edit <span class="tagv3">v10 · every text, script &amp; mix in one place</span></h2>' +
    '<p class="hint" style="margin:2px 0 12px">Edit any headline, VO script or BGM volume directly — Apply writes it into the timeline editor, the JSON and the live preview. Humans and AI agents edit the same model.</p>' +
    '<div id="v10qeRows"></div>' +
    '<div class="row" style="margin-top:10px">' +
    '<button class="btn primary" id="v10qeApply">✓ Apply edits</button>' +
    '<button class="btn" id="v10qeRescan">↻ re-scan timeline</button>' +
    '<span class="hint" id="v10qeStatus"></span></div>';
  // insert after the timeline editor card (first card in the studio column)
  const firstCard = $('#tab-studio .card');
  if (firstCard && firstCard.parentElement) firstCard.parentElement.insertBefore(card, firstCard.nextSibling);
  else host.appendChild(card);

  const render = () => {
    const m = getTimelineModel();
    const rows = $('#v10qeRows');
    if (!m) { rows.innerHTML = '<p class="hint">Load a timeline (preset / editor / Render tab) first.</p>'; return; }
    const tracks = m.tracks || [];
    const editable = [];
    tracks.forEach((t, i) => {
      if (t && t.type === 'text' && t.text) editable.push({ i, kind: 'text', text: t.text, start: t.start, end: t.end });
      if (t && t.type === 'vo' && t.src) editable.push({ i, kind: 'vo', src: t.src, start: t.start });
      if (t && t.type === 'bgm') editable.push({ i, kind: 'bgm', src: t.src, volume: t.volume });
    });
    if (!editable.length) { rows.innerHTML = '<p class="hint">No editable text / vo / bgm tracks in the current timeline.</p>'; return; }
    rows.innerHTML = editable.map((e, n) => {
      if (e.kind === 'text') {
        return '<div class="qe-row" data-qi="' + e.i + '" data-qkind="text">' +
          '<span class="qe-kind text">text</span>' +
          '<input data-qf="text" value="' + esc(e.text) + '" placeholder="headline text">' +
          '<input data-qf="start" type="number" min="0" step="0.1" value="' + esc(Number(e.start) || 0) + '">' +
          '<input data-qf="end" type="number" min="0" step="0.1" value="' + esc((e.end === 'end' || e.end === 'auto') ? 60 : (Number(e.end) || 0)) + '">' + // v11 (H12): resolve anchors
          '<span class="hint" style="text-align:center">s→s</span></div>';
      }
      if (e.kind === 'vo') {
        const mm = /^kokoro:([^:]+):(.*)$/s.exec(String(e.src));
        const voice = mm ? mm[1] : 'af_heart';
        const script = mm ? mm[2] : String(e.src);
        return '<div class="qe-row" data-qi="' + e.i + '" data-qkind="vo">' +
          '<span class="qe-kind vo">vo</span>' +
          '<textarea data-qf="script" rows="2" placeholder="voiceover script">' + esc(script) + '</textarea>' +
          '<input data-qf="voice" value="' + esc(voice) + '" title="kokoro voice id">' +
          '<input data-qf="start" type="number" min="0" step="0.1" value="' + esc(Number(e.start) || 0) + '" title="start s">' +
          '<span class="hint" style="text-align:center">kokoro</span></div>';
      }
      return '<div class="qe-row" data-qi="' + e.i + '" data-qkind="bgm">' +
        '<span class="qe-kind bgm">bgm</span>' +
        '<input data-qf="src" value="' + esc(e.src) + '" placeholder="bgm:dark | gen:prompt | url">' +
        '<input data-qf="volume" type="number" min="0" max="2" step="0.05" value="' + esc(Number(e.volume != null ? e.volume : 0.3)) + '" title="volume">' +
        '<span class="hint" style="text-align:center">vol</span>' +
        '<span class="hint" style="text-align:center">♪</span></div>';
    }).join('');
  };
  render();

  $('#v10qeRescan').addEventListener('click', () => { render(); $('#v10qeStatus').textContent = 're-scanned'; });
  $('#v10qeApply').addEventListener('click', () => {
    const m = getTimelineModel();
    if (!m) { $('#v10qeStatus').textContent = 'no timeline loaded'; return; }
    let n = 0;
    $$('#v10qeRows .qe-row').forEach((row) => {
      const t = (m.tracks || [])[Number(row.dataset.qi)];
      if (!t) return;
      const gv = (f) => { const el = row.querySelector('[data-qf="' + f + '"]'); return el ? el.value : null; };
      if (row.dataset.qkind === 'text') {
        if (gv('text') != null) t.text = gv('text');
        const st = parseFloat(gv('start')), en = parseFloat(gv('end'));
        if (isFinite(st)) t.start = st;
        if (isFinite(en)) t.end = en;
        n++;
      } else if (row.dataset.qkind === 'vo') {
        const voice = gv('voice') || 'af_heart';
        const script = gv('script') || '';
        const st = parseFloat(gv('start'));
        if (/^kokoro:/.test(String(t.src))) t.src = 'kokoro:' + voice + ':' + script;
        else if (/^tts:/.test(String(t.src)) || /^clone:/.test(String(t.src))) t.src = 'kokoro:' + voice + ':' + script;
        else if (String(t.src).startsWith('http')) { /* uploaded vo file — keep */ }
        else t.src = 'kokoro:' + voice + ':' + script;
        if (isFinite(st)) t.start = st;
        n++;
      } else if (row.dataset.qkind === 'bgm') {
        if (gv('src') != null) t.src = gv('src');
        const v = parseFloat(gv('volume'));
        if (isFinite(v)) t.volume = v;
        n++;
      }
    });
    commitTimeline(m);
    $('#v10qeStatus').textContent = n + ' track(s) applied — preview updated';
    render();
  });
}

/* ------------------------------------------------ live actions popover */
function buildActionsPopover() {
  const badge = $('#liveActionsBadge');
  if (!badge || $('#v10ActsPop')) return;
  const pop = document.createElement('div');
  pop.className = 'v10acts-pop';
  pop.id = 'v10ActsPop';
  pop.hidden = true;
  document.body.appendChild(pop);
  let timer = null;
  const close = (e) => { if (pop.hidden) return; if (pop.contains(e.target) || badge.contains(e.target)) return; pop.hidden = true; clearInterval(timer); timer = null; };
  document.addEventListener('click', close);
  badge.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!pop.hidden) { pop.hidden = true; clearInterval(timer); timer = null; return; }
    pop.hidden = false;
    const load = async () => {
      const d = await ghApi('/actions/runs?per_page=8');
      const runs = (d && d.workflow_runs) || [];
      if (!runs.length) { pop.innerHTML = '<div class="hint" style="padding:8px">no workflow runs yet — render something first</div>'; return; }
      pop.innerHTML = '<div class="v10acts-head"><h3>LIVE ACTIONS — last ' + runs.length + ' runs</h3>' +
        '<a href="' + ghUrl() + '/actions" target="_blank" rel="noopener">all runs ↗</a></div>' +
        runs.map((r) => {
          const st = r.conclusion || r.status;
          const cls = r.conclusion === 'success' ? 'success' : r.conclusion ? 'failure' : (r.status === 'in_progress' ? 'running' : 'queued');
          const el = r.created_at ? Math.max(0, Math.round((Date.now() - new Date(r.created_at)) / 1000)) : 0;
          return '<div class="arow"><span class="badge ' + cls + '"><span class="b-led"></span>' + esc(st) + '</span>' +
            '<span class="aname">#' + r.run_number + ' ' + esc(r.name) + '</span>' +
            '<span class="awhen">' + (el ? Math.round(el / 60) + 'm' : '') + '</span>' +
            '<a class="btn tiny" href="' + r.html_url + '" target="_blank" rel="noopener">logs ↗</a></div>';
        }).join('');
    };
    await load();
    if (!timer) timer = setInterval(async () => { if (pop.hidden) { clearInterval(timer); timer = null; return; } await load(); }, 10000);
  });
}

/* ------------------------------------------------ boot */
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { addStudioFullscreen(); buildQuickEdit(); buildActionsPopover(); });
else { addStudioFullscreen(); buildQuickEdit(); buildActionsPopover(); }
})();
