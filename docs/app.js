/* RenderKit v1 — agent-first GUI (vanilla JS, no dependencies) */
(function () {
'use strict';

const CFG = Object.assign({ owner: '', repo: 'renderkit', branch: 'main' }, window.RK_CONFIG || {});
const LS_KEY = 'renderkit.settings.v1';

const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));

/* ---------------- utils ---------------- */
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function b64(str) { return btoa(unescape(encodeURIComponent(str))); }
function unb64(str) { return decodeURIComponent(escape(atob(str))); }
function uid() { return 'rk-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6); }
function fmtBytes(n) { n = Number(n) || 0; if (n < 1024) return n + ' B'; if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'; return (n / 1048576).toFixed(1) + ' MB'; }
function fmtDate(s) { try { return new Date(s).toLocaleString(); } catch (e) { return String(s); } }
function toast(msg, kind) {
  const t = document.createElement('div');
  t.className = 'toast ' + (kind || '');
  t.textContent = msg;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), kind === 'err' ? 9000 : 5000);
}
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('Copied to clipboard', 'ok'); }
  catch (e) { toast('Clipboard blocked — copy manually', 'err'); }
}

/* ---------------- settings ---------------- */
const DEFAULT_SETTINGS = { token: '', owner: CFG.owner, repo: CFG.repo, branch: CFG.branch, aiUrl: '', aiKey: '', aiModel: '' };
let settings = loadSettings();
function loadSettings() {
  try { return Object.assign({}, DEFAULT_SETTINGS, JSON.parse(localStorage.getItem(LS_KEY) || '{}')); }
  catch (e) { return Object.assign({}, DEFAULT_SETTINGS); }
}
function saveSettings() { localStorage.setItem(LS_KEY, JSON.stringify(settings)); }
function repoPath() { return '/repos/' + settings.owner + '/' + settings.repo; }
function pagesUrl() { return 'https://' + settings.owner + '.github.io/' + settings.repo + '/'; }

/* ---------------- GitHub API ---------------- */
async function api(path, opts = {}) {
  if (!settings.token) throw new Error('No token configured — open Settings');
  const headers = { 'Authorization': 'Bearer ' + settings.token, 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch('https://api.github.com' + path, { method: opts.method || 'GET', headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  if (!res.ok) {
    let msg = 'HTTP ' + res.status;
    try { const j = await res.json(); msg += ' — ' + (j.message || ''); } catch (e) {}
    if (res.status === 401) msg += ' (token invalid or expired)';
    if (res.status === 403) msg += ' (token missing a required permission scope?)';
    if (res.status === 404) msg += ' (repo/branch not found — check owner/repo in Settings, or token lacks access)';
    if (res.status === 409) msg += ' (conflict — file changed concurrently, retry)';
    throw new Error(msg);
  }
  if (res.status === 204) return null;
  return res.json();
}

/* ---------------- tabs ---------------- */
$$('nav button').forEach((b) => b.addEventListener('click', () => activateTab(b.dataset.tab)));
function activateTab(name) {
  $$('nav button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('main > section').forEach((s) => { s.hidden = s.id !== 'tab-' + name; });
  if (name === 'jobs') refreshJobs();
  if (name === 'guide') loadGuide();
}

/* ---------------- dynamic rows ---------------- */
const ROW_DEFS = {
  assets: { mount: '#rowsAssets', fields: [
    { k: 'id', ph: 'badge', w: 110 }, { k: 'url', ph: 'https://… or assets/x.png', w: 320 },
    { k: 'kind', sel: ['', 'image', 'video', 'audio', 'json', 'font', 'text'], w: 92 } ] },
  layers: { mount: '#rowsLayers', fields: [
    { k: 'type', sel: ['image', 'video'], w: 84 }, { k: 'src', ph: 'URL / path / asset id', w: 240 },
    { k: 'start', num: 1, ph: '0', w: 58 }, { k: 'end', num: 1, ph: 'end', w: 58 },
    { k: 'x', num: 1, ph: '.5', w: 52 }, { k: 'y', num: 1, ph: '.5', w: 52 }, { k: 'w', num: 1, ph: '1', w: 52 },
    { k: 'opacity', num: 1, ph: '1', w: 60 }, { k: 'fit', sel: ['contain', 'cover'], w: 92 } ] },
  vo: { mount: '#rowsVo', fields: [
    { k: 'src', ph: 'URL / path / asset id', w: 320 }, { k: 'start', num: 1, ph: '0', w: 58 },
    { k: 'volume', num: 1, ph: '1', w: 62 }, { k: 'fadeIn', num: 1, ph: '0', w: 58 }, { k: 'fadeOut', num: 1, ph: '0', w: 60 } ] },
  bgm: { mount: '#rowsBgm', fields: [
    { k: 'src', ph: 'URL / path / asset id', w: 300 }, { k: 'start', num: 1, ph: '0', w: 54 },
    { k: 'volume', num: 1, ph: '.25', w: 60 }, { k: 'loop', chk: 1, w: 44 }, { k: 'fadeIn', num: 1, ph: '.3', w: 52 }, { k: 'fadeOut', num: 1, ph: '1.5', w: 56 } ] },
  sfx: { mount: '#rowsSfx', fields: [
    { k: 'src', ph: 'URL / path / asset id', w: 320 }, { k: 'at', num: 1, ph: 's', w: 62 }, { k: 'volume', num: 1, ph: '.8', w: 66 } ] },
  caps: { mount: '#rowsCaps', fields: [
    { k: 'start', num: 1, ph: '0', w: 60 }, { k: 'end', num: 1, ph: '3', w: 60 }, { k: 'text', ph: 'caption text…', w: 420 } ] }
};
function addRow(type, data) {
  const def = ROW_DEFS[type];
  const row = document.createElement('div');
  row.className = 'dyn-row';
  row.dataset.type = type;
  def.fields.forEach((f) => {
    const wrap = document.createElement('div');
    wrap.className = 'field';
    let input;
    if (f.sel) {
      input = document.createElement('select');
      f.sel.forEach((o) => { const op = document.createElement('option'); op.value = o; op.textContent = o || '—'; input.appendChild(op); });
      input.value = data && data[f.k] != null ? data[f.k] : f.sel[0];
    } else if (f.chk) {
      input = document.createElement('input'); input.type = 'checkbox'; input.checked = data ? data[f.k] !== false : true;
    } else {
      input = document.createElement('input');
      if (f.num) input.type = 'number'; else input.type = 'text';
      input.step = 'any';
      input.placeholder = f.ph || '';
      input.value = data && data[f.k] != null ? data[f.k] : '';
    }
    if (f.w) input.style.width = f.w + 'px';
    input.dataset.k = f.k;
    wrap.appendChild(input);
    row.appendChild(wrap);
  });
  const del = document.createElement('button');
  del.className = 'btn small danger del'; del.textContent = '✕';
  del.addEventListener('click', () => row.remove());
  row.appendChild(del);
  $(def.mount).appendChild(row);
}
function collectRows(type) {
  return $$(ROW_DEFS[type].mount + ' .dyn-row').map((row) => {
    const o = {};
    $$('input, select', row).forEach((i) => {
      if (!i.dataset.k) return;
      o[i.dataset.k] = i.type === 'checkbox' ? i.checked : (i.type === 'number' ? (i.value === '' ? undefined : Number(i.value)) : i.value);
    });
    return o;
  }).filter((o) => Object.values(o).some((v) => v !== '' && v !== undefined && v !== false));
}
function clearRows(type) { $$(ROW_DEFS[type].mount + ' .dyn-row').forEach((r) => r.remove()); }
$$('button[data-add]').forEach((b) => b.addEventListener('click', () => addRow(b.dataset.add)));

/* ---------------- job collect / validate / fill ---------------- */
function collectJob() {
  const job = {
    id: $('#fId').value.trim(),
    createdAt: new Date().toISOString(),
    output: { aspect: $('#fAspect').value, resolution: $('#fRes').value, fps: Number($('#fFps').value), format: 'mp4' },
    duration: Number($('#fDur').value),
    html: $('#fHtml').value,
    background: $('#fBg').value || '#000000'
  };
  if ($('#fBase').value.trim()) job.baseUrl = $('#fBase').value.trim();
  const settle = Number($('#fSettle').value); if (settle !== 300) job.settleMs = settle;
  if ($('#fScript').value.trim()) job.script = $('#fScript').value;
  if ($('#fNotes').value.trim()) job.notes = $('#fNotes').value;
  const assets = collectRows('assets'); if (assets.length) job.assets = assets;
  const layers = collectRows('layers'); if (layers.length) job.layers = layers;
  const audio = {};
  const vo = collectRows('vo'); if (vo.length) audio.vo = vo;
  const bgm = collectRows('bgm'); if (bgm.length) audio.bgm = bgm;
  const sfx = collectRows('sfx'); if (sfx.length) audio.sfx = sfx;
  if (Object.keys(audio).length) job.audio = audio;
  const caps = collectRows('caps');
  if (caps.length) {
    job.captions = caps.map((c) => ({ start: c.start || 0, end: c.end || 0, text: c.text || '' }));
    job.captionsStyle = { position: $('#capPos').value, size: Number($('#capSize').value) || 0.05, color: $('#capColor').value, background: $('#capBg').value };
  }
  return job;
}
function validateJob(job) {
  const errs = [];
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(job.id || '')) errs.push('id: required, [A-Za-z0-9._-], max 64 chars');
  if (!['16:9', '9:16', '1:1'].includes(job.output.aspect)) errs.push('aspect invalid');
  if (!['1080p', '4k'].includes(job.output.resolution)) errs.push('resolution invalid');
  if (![24, 30, 60].includes(job.output.fps)) errs.push('fps must be 24/30/60');
  if (!(job.duration >= 0.5 && job.duration <= 600)) errs.push('duration must be 0.5..600 s');
  if (!(job.html && job.html.trim()) && !job.htmlUrl) errs.push('html document (or htmlUrl) required');
  if ((job.html || '').includes('<script') && !/<\/script>/i.test(job.html || '')) errs.push('html: unclosed <script> tag');
  (job.captions || []).forEach((c, i) => { if (!(c.end > c.start)) errs.push('caption ' + (i + 1) + ': end must be > start'); });
  (job.layers || []).forEach((l, i) => { if (!l.src) errs.push('layer ' + (i + 1) + ': src required'); });
  return errs;
}
function fillForm(job) {
  $('#fId').value = job.id || uid();
  if (job.output) { $('#fAspect').value = job.output.aspect || '16:9'; $('#fRes').value = job.output.resolution || '1080p'; $('#fFps').value = String(job.output.fps || 30); }
  $('#fDur').value = job.duration || 6;
  $('#fHtml').value = job.html || '';
  $('#fBg').value = job.background || '#000000';
  $('#fSettle').value = job.settleMs != null ? job.settleMs : 300;
  $('#fBase').value = job.baseUrl || '';
  $('#fScript').value = job.script || '';
  $('#fNotes').value = job.notes || '';
  ['assets', 'layers', 'vo', 'bgm', 'sfx', 'caps'].forEach(clearRows);
  (job.assets || []).forEach((a) => addRow('assets', a));
  (job.layers || []).forEach((l) => addRow('layers', l));
  if (job.audio) {
    (job.audio.vo || []).forEach((t) => addRow('vo', t));
    (job.audio.bgm || []).forEach((t) => addRow('bgm', t));
    (job.audio.sfx || []).forEach((t) => addRow('sfx', t));
  }
  (job.captions || []).forEach((c) => addRow('caps', c));
  const cs = job.captionsStyle || {};
  $('#capPos').value = cs.position || 'bottom';
  $('#capSize').value = cs.size != null ? cs.size : 0.05;
  $('#capColor').value = cs.color || '#ffffff';
  $('#capBg').value = cs.background || 'rgba(0,0,0,0.55)';
  toast('Form filled from job JSON', 'ok');
}

/* ---------------- preview / submit ---------------- */
$('#btnPreview').addEventListener('click', () => {
  const job = collectJob();
  const errs = validateJob(job);
  openModal('Job JSON' + (errs.length ? ' — ' + errs.length + ' problem(s)' : ' — valid'), JSON.stringify(job, null, 2), errs);
});
$('#btnRegen').addEventListener('click', () => { $('#fId').value = uid(); });
$$('button[data-preset]').forEach((b) => b.addEventListener('click', () => {
  const [a, r, f] = b.dataset.preset.split(',');
  $('#fAspect').value = a; $('#fRes').value = r; $('#fFps').value = f;
}));
$('#fExample').addEventListener('change', async (e) => {
  const name = e.target.value;
  if (!name) return;
  try {
    const url = 'https://raw.githubusercontent.com/' + settings.owner + '/' + settings.repo + '/' + settings.branch + '/examples/' + name + '.json';
    const res = await fetch(url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    fillForm(await res.json());
  } catch (err) { toast('Could not load example: ' + err.message, 'err'); }
  e.target.value = '';
});

function openModal(title, text, errs) {
  const root = $('#modalRoot');
  root.innerHTML =
    '<div class="modal-back"><div class="modal">' +
    '<div class="m-head"><h2>' + esc(title) + '</h2><button class="btn small" id="mClose">✕ close</button></div>' +
    '<div class="m-body">' +
    (errs && errs.length ? '<ul class="err-list">' + errs.map((e) => '<li>' + esc(e) + '</li>').join('') + '</ul>' : '') +
    '<textarea class="code" spellcheck="false" readonly>' + esc(text) + '</textarea>' +
    '</div></div></div>';
  $('#mClose').addEventListener('click', () => { root.innerHTML = ''; });
  root.firstChild.addEventListener('click', (e) => { if (e.target === root.firstChild) root.innerHTML = ''; });
}

async function commitJobFile(job) {
  const path = 'queue/' + job.id + '.json';
  const body = { message: 'renderkit: queue ' + job.id, content: b64(JSON.stringify(job, null, 2)) };
  // re-submitting an existing job id: fetch its sha so the PUT updates it
  try {
    const existing = await api(repoPath() + '/contents/' + path);
    if (existing && existing.sha) body.sha = existing.sha;
  } catch (e) { /* 404 = new file, no sha needed */ }
  const res = await api(repoPath() + '/contents/' + path, { method: 'PUT', body });
  return res.commit.sha;
}
async function dispatchRender() {
  // NOTE: client_payload only allows a narrow set of keys ("jobId" is
  // rejected with 422) — the sweep picks up ALL pending jobs anyway.
  await api(repoPath() + '/dispatches', {
    method: 'POST',
    body: { event_type: 'renderkit-render' }
  });
}

const pollState = { timer: null, sha: null, runId: null, done: false };

$('#btnSubmit').addEventListener('click', async () => {
  const job = collectJob();
  const errs = validateJob(job);
  if (errs.length) { openModal('Job JSON — fix these first', JSON.stringify(job, null, 2), errs); return; }
  const btn = $('#btnSubmit'); btn.disabled = true; btn.textContent = 'Submitting…';
  resetStatusUI();
  try {
    setStep('stCommit', 'running', 'committing queue/' + job.id + '.json …');
    const sha = await commitJobFile(job);
    setStep('stCommit', 'ok', 'committed <a href="https://github.com/' + settings.owner + '/' + settings.repo + '/blob/' + settings.branch + '/queue/' + job.id + '.json" target="_blank" rel="noopener">queue/' + job.id + '.json</a>');
    setStep('stDispatch', 'running', 'dispatching render workflow…');
    await dispatchRender();
    setStep('stDispatch', 'ok', 'dispatched');
    setStep('stRun', 'running', 'waiting for run to appear…');
    startPolling(sha, job.id);
  } catch (e) {
    toast('Submit failed: ' + e.message, 'err');
    setStep('stDispatch', 'bad', e.message.slice(0, 300));
    setStep('stRun', 'bad', 'not started');
  } finally { btn.disabled = false; btn.textContent = '▶ Render'; }
});

$('#btnBatch').addEventListener('click', () => {
  const root = $('#modalRoot');
  root.innerHTML =
    '<div class="modal-back"><div class="modal">' +
    '<div class="m-head"><h2>Batch submit</h2><button class="btn small" id="mClose">✕ close</button></div>' +
    '<div class="m-body">' +
    '<p class="hint">Paste an array of job JSONs (or pick .json files). All are committed in ONE commit, then one sweep renders them in parallel (up to 20 concurrent runners, rest auto-queued).</p>' +
    '<input type="file" id="bFiles" accept=".json,application/json" multiple style="margin:8px 0">' +
    '<textarea id="bText" class="code" spellcheck="false" placeholder=\'[ { "id": "rk-…", … }, { … } ]\'></textarea>' +
    '<div style="margin-top:12px"><button class="btn primary" id="bGo">Submit batch</button></div>' +
    '</div></div></div>';
  $('#mClose').addEventListener('click', () => { root.innerHTML = ''; });
  $('#bFiles').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    const jobs = [];
    for (const f of files) { try { jobs.push(JSON.parse(await f.text())); } catch (err) { toast(f.name + ': not JSON — ' + err.message, 'err'); } }
    $('#bText').value = JSON.stringify(jobs, null, 2);
  });
  $('#bGo').addEventListener('click', async () => {
    let jobs;
    try { jobs = JSON.parse($('#bText').value); } catch (e) { toast('Invalid JSON array: ' + e.message, 'err'); return; }
    if (!Array.isArray(jobs) || !jobs.length) { toast('Need a non-empty array of jobs', 'err'); return; }
    const bad = [];
    const seen = new Set();
    jobs.forEach((j, i) => {
      const errs = validateJob(j);
      if (errs.length) bad.push('#' + (i + 1) + ' (' + (j.id || '?') + '): ' + errs.join('; '));
      if (seen.has(j.id)) bad.push('#' + (i + 1) + ': duplicate id ' + j.id);
      seen.add(j.id);
    });
    if (bad.length) { toast('Fix first: ' + bad.slice(0, 3).join(' | '), 'err'); return; }
    const go = $('#bGo'); go.disabled = true; go.textContent = 'Committing…';
    try {
      resetStatusUI();
      setStep('stCommit', 'running', 'committing ' + jobs.length + ' job file(s)…');
      const sha = await commitMany(jobs.map((j) => ({ path: 'queue/' + j.id + '.json', content: JSON.stringify(j, null, 2) })), 'renderkit: queue ' + jobs.length + ' job(s)');
      setStep('stCommit', 'ok', 'committed ' + jobs.length + ' job(s)');
      setStep('stDispatch', 'running', 'dispatching…');
      await dispatchRender();
      setStep('stDispatch', 'ok', 'dispatched');
      setStep('stRun', 'running', 'waiting for run…');
      startPolling(sha, jobs.map((j) => j.id).join(', '));
      root.innerHTML = '';
      toast('Batch of ' + jobs.length + ' submitted', 'ok');
    } catch (e) {
      toast('Batch failed: ' + e.message, 'err');
      setStep('stCommit', 'bad', e.message.slice(0, 300));
    } finally { go.disabled = false; go.textContent = 'Submit batch'; }
  });
});

async function commitMany(files, message) {
  const head = await api(repoPath() + '/git/ref/heads/' + settings.branch);
  const baseCommit = await api(repoPath() + '/git/commits/' + head.object.sha);
  const tree = await api(repoPath() + '/git/trees', {
    method: 'POST',
    body: { base_tree: baseCommit.tree.sha, tree: files.map((f) => ({ path: f.path, mode: '100644', type: 'blob', content: f.content })) }
  });
  const commit = await api(repoPath() + '/git/commits', {
    method: 'POST', body: { message: message, tree: tree.sha, parents: [head.object.sha] }
  });
  await api(repoPath() + '/git/refs/heads/' + settings.branch, { method: 'PATCH', body: { sha: commit.sha } });
  return commit.sha;
}

/* ---------------- run polling + artifacts ---------------- */
function resetStatusUI() {
  if (pollState.timer) clearInterval(pollState.timer);
  Object.assign(pollState, { timer: null, sha: null, runId: null, done: false });
  ['stCommit', 'stDispatch', 'stRun'].forEach((id) => setStep(id, '', '—'));
  $('#artifactWrap').style.display = 'none';
  $('#artifactTable tbody').innerHTML = '';
  $('#pipelineSummary').innerHTML = '<p class="hint">No active run.</p>';
}
function setStep(id, cls, html) {
  const el = $('#' + id);
  el.className = cls === 'ok' ? 'ok' : cls === 'bad' ? 'bad' : cls;
  el.innerHTML = html;
}
function startPolling(sha, jobIds) {
  pollState.sha = sha;
  const started = Date.now();
  pollState.timer = setInterval(async () => {
    try {
      if (!pollState.runId) {
        const runs = await api(repoPath() + '/actions/runs?per_page=15');
        const run = (runs.workflow_runs || []).find((r) => r.head_sha === pollState.sha && r.name === 'Render');
        if (run) {
          pollState.runId = run.id;
          setStep('stRun', 'ok', '<a href="' + run.html_url + '" target="_blank" rel="noopener">run #' + run.run_number + '</a> — <span id="runState">' + esc(run.status) + '</span>');
          $('#artifactWrap').style.display = '';
        } else if (Date.now() - started > 120000) {
          setStep('stRun', 'bad', 'no run appeared after 2 min — check <a href="https://github.com/' + settings.owner + '/' + settings.repo + '/actions" target="_blank" rel="noopener">Actions</a> (dispatch permission?)');
          clearInterval(pollState.timer);
        }
        return;
      }
      const run = await api(repoPath() + '/actions/runs/' + pollState.runId);
      const stateEl = $('#runState');
      if (stateEl) stateEl.textContent = run.status + (run.conclusion ? ' → ' + run.conclusion : '');
      const jobsData = await api(repoPath() + '/actions/runs/' + pollState.runId + '/jobs?per_page=100');
      const rj = jobsData.jobs || [];
      const doneCount = rj.filter((j) => j.status === 'completed').length;
      $('#pipelineSummary').innerHTML =
        '<p style="margin:4px 0"><span class="badge ' + (run.conclusion === 'success' ? 'success' : run.conclusion ? 'failure' : run.status === 'in_progress' ? 'running' : 'queued') + '"><span class="b-led"></span>' +
        esc(run.conclusion || run.status) + '</span></p>' +
        '<p class="hint">' + doneCount + '/' + rj.length + ' runner jobs finished' + (jobIds ? ' · submitted: <span class="mono">' + esc(String(jobIds).slice(0, 120)) + '</span>' : '') + '</p>' +
        '<p class="hint"><a href="' + run.html_url + '" target="_blank" rel="noopener">open run ↗</a></p>';
      const arts = await api(repoPath() + '/actions/runs/' + pollState.runId + '/artifacts?per_page=100');
      renderArtifacts('#artifactTable', arts.artifacts || []);
      if (run.status === 'completed') {
        clearInterval(pollState.timer); pollState.timer = null;
        setStep('stRun', run.conclusion === 'success' ? 'ok' : 'bad', '<a href="' + run.html_url + '" target="_blank" rel="noopener">run #' + run.run_number + '</a> — ' + esc(run.conclusion || 'completed'));
        toast('Run ' + run.conclusion + ' — ' + (arts.artifacts || []).length + ' artifact(s) ready', run.conclusion === 'success' ? 'ok' : 'err');
      }
    } catch (e) { /* transient network — keep polling */ }
  }, 4000);
}
function renderArtifacts(tableSel, artifacts) {
  const tb = $(tableSel + ' tbody');
  tb.innerHTML = artifacts.map((a) => {
    const curl = 'curl -L -H "Authorization: Bearer $TOKEN" -o ' + a.name + '.zip https://api.github.com' + repoPath() + '/actions/artifacts/' + a.id + '/zip';
    const gh = 'gh api ' + repoPath() + '/actions/artifacts/' + a.id + '/zip > ' + a.name + '.zip';
    return '<tr><td class="mono">' + esc(a.name) + '</td><td>' + fmtBytes(a.size_in_bytes) + (a.expired ? ' <span class="badge failure">expired</span>' : '') + '</td>' +
      '<td>' +
      '<button class="btn small good" data-dl="' + a.id + '" data-name="' + esc(a.name) + '" ' + (a.expired ? 'disabled' : '') + '>download</button> ' +
      '<button class="btn small" data-curl="' + esc(curl) + '">curl</button> ' +
      '<button class="btn small" data-gh="' + esc(gh) + '">gh</button>' +
      '</td></tr>';
  }).join('') || '<tr><td colspan="3" class="hint">none yet…</td></tr>';
  $$('button[data-dl]', tb).forEach((b) => b.addEventListener('click', () => downloadArtifact(Number(b.dataset.dl), b.dataset.name)));
  $$('button[data-curl]', tb).forEach((b) => b.addEventListener('click', () => copy(b.dataset.curl)));
  $$('button[data-gh]', tb).forEach((b) => b.addEventListener('click', () => copy(b.dataset.gh)));
}
async function downloadArtifact(id, name) {
  try {
    toast('Downloading ' + name + ' …');
    const res = await fetch('https://api.github.com' + repoPath() + '/actions/artifacts/' + id + '/zip', {
      headers: { 'Authorization': 'Bearer ' + settings.token, 'Accept': 'application/vnd.github+json' }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name + '.zip';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    toast('Saved ' + name + '.zip', 'ok');
  } catch (e) {
    toast('Browser download blocked (' + e.message + ') — use the curl / gh button instead', 'err');
  }
}

/* ---------------- Jobs tab ---------------- */
async function listDirJson(dir, max) {
  const list = await api(repoPath() + '/contents/' + dir + '?per_page=100');
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const f of list.filter((x) => x.name.endsWith('.json')).slice(0, max || 30)) {
    try {
      const d = await api(repoPath() + '/contents/' + dir + '/' + f.name);
      out.push({ name: f.name.replace(/\.json$/, ''), meta: JSON.parse(unb64(d.content)) });
    } catch (e) { out.push({ name: f.name.replace(/\.json$/, ''), meta: {} }); }
  }
  return out;
}
async function refreshJobs() {
  const fill = (sel, html) => { $(sel + ' tbody').innerHTML = html || '<tr><td colspan="5" class="hint">empty</td></tr>'; };
  try {
    const q = await listDirJson('queue', 40);
    fill('#queueTable', q.map((x) =>
      '<tr><td class="mono">' + esc(x.name) + '</td><td>' + esc(fmtDate(x.meta.createdAt)) + '</td>' +
      '<td>' + esc((x.meta.output || {}).aspect + ' ' + ((x.meta.output || {}).resolution || '') + ' ' + ((x.meta.output || {}).fps || '') + 'fps') + '</td>' +
      '<td>' + esc(x.meta.attempts || 0) + '</td></tr>').join(''));
  } catch (e) { fill('#queueTable', '<tr><td colspan="5" class="hint">' + esc(e.message) + '</td></tr>'); }
  try {
    const d = await listDirJson('done', 40);
    fill('#doneTable', d.map((x) =>
      '<tr><td class="mono">' + esc(x.name) + '</td><td>' + esc(fmtDate(x.meta.renderedAt)) + '</td>' +
      '<td>' + fmtBytes((x.meta.artifact || {}).sizeBytes) + '</td>' +
      '<td><a href="https://github.com/' + settings.owner + '/' + settings.repo + '/actions/runs/' + (x.meta.runId || '') + '" target="_blank" rel="noopener">#' + esc(x.meta.runId || '?') + '</a></td></tr>').join(''));
  } catch (e) { fill('#doneTable', ''); }
  try {
    const f = await listDirJson('failed', 40);
    fill('#failedTable', f.map((x) =>
      '<tr><td class="mono">' + esc(x.name) + '</td><td>' + esc(x.meta.attempts || '?') + '</td>' +
      '<td><a href="https://github.com/' + settings.owner + '/' + settings.repo + '/actions/runs/' + (x.meta.runId || '') + '" target="_blank" rel="noopener">#' + esc(x.meta.runId || '?') + '</a></td></tr>').join(''));
  } catch (e) { fill('#failedTable', ''); }
  try {
    const runs = await api(repoPath() + '/actions/runs?per_page=10');
    fill('#runsTable', (runs.workflow_runs || []).map((r) =>
      '<tr><td class="mono">#' + r.run_number + '</td><td>' + esc(r.event) + '</td>' +
      '<td><span class="badge ' + (r.conclusion === 'success' ? 'success' : r.conclusion ? 'failure' : r.status === 'in_progress' ? 'running' : 'queued') + '"><span class="b-led"></span>' + esc(r.conclusion || r.status) + '</span></td>' +
      '<td>' + esc(fmtDate(r.created_at)) + '</td>' +
      '<td><button class="btn small" data-run="' + r.id + '">artifacts</button> <a href="' + r.html_url + '" target="_blank" rel="noopener">↗</a></td></tr>').join(''));
    $$('#runsTable button[data-run]').forEach((b) => b.addEventListener('click', async () => {
      $('#runIdInput').value = b.dataset.run;
      loadRunArtifacts(Number(b.dataset.run));
    }));
  } catch (e) { fill('#runsTable', '<tr><td colspan="5" class="hint">' + esc(e.message) + '</td></tr>'); }
}
$('#btnRefreshJobs').addEventListener('click', refreshJobs);
$('#btnLoadArtifacts').addEventListener('click', () => {
  const id = Number($('#runIdInput').value.trim());
  if (id) loadRunArtifacts(id);
});
async function loadRunArtifacts(runId) {
  try {
    const arts = await api(repoPath() + '/actions/runs/' + runId + '/artifacts?per_page=100');
    renderArtifacts('#runArtifactsTable', arts.artifacts || []);
  } catch (e) { toast('Could not load artifacts: ' + e.message, 'err'); }
}

/* ---------------- guide ---------------- */
let guideLoaded = false;
async function loadGuide() {
  if (guideLoaded) return;
  try {
    const res = await fetch('guide.html');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    $('#guideContent').innerHTML = await res.text();
    guideLoaded = true;
  } catch (e) {
    $('#guideContent').innerHTML = '<p>Guide failed to load (' + esc(e.message) + '). Read it in the repo: <a href="https://github.com/' + settings.owner + '/' + settings.repo + '/blob/' + settings.branch + '/README.md" target="_blank" rel="noopener">README.md</a></p>';
  }
}

/* ---------------- AI chat ---------------- */
const RK_SYSTEM_PROMPT =
  'You are RenderKit Assistant. RenderKit renders videos from a single JSON job: the page described by "html" (a COMPLETE HTML document, any CSS/JS/CDN libs) is captured frame-by-frame in headless Chromium under a deterministic virtual clock (requestAnimationFrame, setTimeout, CSS/Web Animations and <video> all driven by virtual time; window.renderkit = {job, assets, fps, duration, time()} is available). ' +
  'Job fields: id (^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$), output{aspect:"16:9"|"9:16"|"1:1", resolution:"1080p"|"4k", fps:24|30|60}, duration (0.5-600s), html (string, required), background, assets[{id,url,kind}], layers[{type:"image"|"video",src,start,end,x,y,w,opacity,fit}] (FFmpeg overlays on top, x/y are CENTER fractions, w is width fraction), audio{vo:[{src,start,volume,fadeIn,fadeOut}], bgm:[{src,volume,loop,fadeIn,fadeOut}], sfx:[{src,at,volume}]}, captions[{start,end,text}] (burned-in), captionsStyle{position,size,color,background}. ' +
  'When asked for a video, output ONE complete job JSON in a single ```json code block, nothing else. Make the HTML visually excellent: gradients, big typography, tasteful animation. Use requestAnimationFrame loops reading window.renderkit.time(). Prefer 1080p/30fps unless told otherwise.';
let chatHistory = [];
function renderChatMsg(role, content) {
  const div = document.createElement('div');
  div.className = 'msg ' + role;
  if (role === 'user') { div.textContent = content; }
  else {
    const parts = String(content).split(/```/);
    parts.forEach((p, i) => {
      if (i % 2 === 0) {
        if (p.trim()) { const s = document.createElement('span'); s.textContent = p.trim(); div.appendChild(s); }
      } else {
        const body = p.replace(/^[a-zA-Z]*\n/, '');
        const pre = document.createElement('pre'); pre.textContent = body;
        div.appendChild(pre);
        try {
          const parsed = JSON.parse(body);
          if (parsed && typeof parsed === 'object' && (parsed.html || parsed.output)) {
            const b = document.createElement('button');
            b.className = 'btn small good';
            b.textContent = '→ fill Render form';
            b.addEventListener('click', () => { try { fillForm(parsed); activateTab('render'); } catch (e) { toast('Not a valid job: ' + e.message, 'err'); } });
            div.appendChild(b);
          }
        } catch (e) { /* not JSON */ }
      }
    });
  }
  $('#chatMsgs').appendChild(div);
  $('#chatMsgs').scrollTop = $('#chatMsgs').scrollHeight;
}
$('#btnChatSend').addEventListener('click', sendChat);
$('#chatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); } });
async function sendChat() {
  const text = $('#chatInput').value.trim();
  if (!text) return;
  if (!settings.aiUrl || !settings.aiKey) { toast('Configure the AI endpoint & key in Settings first', 'err'); activateTab('settings'); return; }
  $('#chatInput').value = '';
  renderChatMsg('user', text);
  chatHistory.push({ role: 'user', content: text });
  const btn = $('#btnChatSend'); btn.disabled = true;
  const thinking = document.createElement('div');
  thinking.className = 'msg assistant'; thinking.textContent = '…';
  $('#chatMsgs').appendChild(thinking);
  try {
    const res = await fetch(settings.aiUrl.replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + settings.aiKey },
      body: JSON.stringify({ model: settings.aiModel || 'gpt-4o-mini', temperature: 0.4, messages: [{ role: 'system', content: RK_SYSTEM_PROMPT }].concat(chatHistory.slice(-12)) })
    });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200));
    const data = await res.json();
    const reply = ((data.choices || [])[0] || {}).message || {};
    thinking.remove();
    renderChatMsg('assistant', reply.content || '(empty reply)');
    chatHistory.push({ role: 'assistant', content: reply.content || '' });
  } catch (e) {
    thinking.textContent = 'Error: ' + e.message;
    toast('AI request failed: ' + e.message, 'err');
  } finally { btn.disabled = false; }
}

/* ---------------- settings UI ---------------- */
function syncSettingsUI() {
  $('#sToken').value = settings.token;
  $('#sOwner').value = settings.owner;
  $('#sRepo').value = settings.repo;
  $('#sBranch').value = settings.branch;
  $('#sAiUrl').value = settings.aiUrl;
  $('#sAiKey').value = settings.aiKey;
  $('#sAiModel').value = settings.aiModel;
}
$('#btnSaveSettings').addEventListener('click', () => {
  settings.token = $('#sToken').value.trim();
  settings.owner = $('#sOwner').value.trim() || CFG.owner;
  settings.repo = $('#sRepo').value.trim() || CFG.repo;
  settings.branch = $('#sBranch').value.trim() || 'main';
  saveSettings(); updateRepoHints();
  toast('Settings saved', 'ok');
  if (settings.token) testConnection(false);
});
$('#btnSaveAi').addEventListener('click', () => {
  settings.aiUrl = $('#sAiUrl').value.trim();
  settings.aiKey = $('#sAiKey').value.trim();
  settings.aiModel = $('#sAiModel').value.trim();
  saveSettings();
  toast('AI settings saved', 'ok');
});
$('#btnShowToken').addEventListener('click', () => {
  const i = $('#sToken'); i.type = i.type === 'password' ? 'text' : 'password';
});
$('#btnWipe').addEventListener('click', () => {
  localStorage.removeItem(LS_KEY);
  settings = loadSettings(); syncSettingsUI(); updateRepoHints();
  setConn(false, 'not connected');
  toast('Local data wiped', 'ok');
});
$('#btnTestConn').addEventListener('click', () => testConnection(true));
async function testConnection(verbose) {
  if (!settings.token) { setConn(false, 'no token'); if (verbose) toast('Set a token first', 'err'); return; }
  setConn(false, 'checking…');
  try {
    const user = await api('/user');
    let extra = '';
    try {
      const r = await api(repoPath());
      extra = ' · ' + (r.private ? 'private' : 'public') + ' repo';
      if (r.permissions && !r.permissions.push) extra += ' · ⚠ no push';
    } catch (e) { extra = ' · repo ' + settings.owner + '/' + settings.repo + ' not accessible'; }
    setConn(true, '@' + user.login + extra);
    if (verbose) toast('Connected as @' + user.login + extra, 'ok');
  } catch (e) {
    setConn(false, 'failed: ' + e.message.slice(0, 60));
    if (verbose) toast('Connection failed: ' + e.message, 'err');
  }
}
function setConn(ok, text) {
  $('#connBadge').classList.toggle('ok', ok);
  $('#connText').textContent = text;
}
function updateRepoHints() {
  $('#hintRepo').textContent = settings.owner + '/' + settings.repo + ' @ ' + settings.branch;
  $('#footRepo').href = 'https://github.com/' + settings.owner + '/' + settings.repo;
  $('#footActions').href = 'https://github.com/' + settings.owner + '/' + settings.repo + '/actions';
  $('#footSchema').href = 'https://github.com/' + settings.owner + '/' + settings.repo + '/blob/' + settings.branch + '/schema/renderkit-job.schema.json';
}

/* ---------------- init ---------------- */
$('#fId').value = uid();
syncSettingsUI();
updateRepoHints();
if (settings.token) testConnection(false);
if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.protocol !== 'file:') { /* pages always https */ }
})();
