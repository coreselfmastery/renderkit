/* RenderKit v7 — storage.js — storage API hub.
 *
 * GITHUB REPO STORAGE (default): uses the preset key (injected by rk-boot.js,
 * obfuscated in config.js, sent ONLY to api.github.com). Uploads land in
 * uploads/<file> in the repo and get permanent raw.githubusercontent URLs —
 * instantly usable as timeline/asset sources by the GUI, the AI, external
 * agents, AND the render farm (downloadAsset() reads plain URLs).
 *
 * LOCAL STORE (OPFS via navigator.storage when available, else IndexedDB):
 * good for big files / offline drafts; export as a file anytime.
 *
 * Everything is exposed as window.RKStorage with a tiny async API:
 *   RKStorage.put(name, blobOrText) -> {url?}
 *   RKStorage.list() -> [{name, size, when, url?}]
 *   RKStorage.get(name) -> text/blob
 *   RKStorage.del(name)
 *   RKStorage.ready() -> preset key active?
 */
(function () {
'use strict';

// v11 (H15): derive owner/repo from the SITE LOCATION when this GUI runs on a
// fork's own Pages (<fork-owner>.github.io/renderkit). v10 hardcoded the
// ORIGINAL repo, so forks kept uploading to the parent repo (or 403'd) —
// the 'forks run on their own free GITHUB_TOKEN' story was impossible.
function detectFork() {
  try {
    const h = location.hostname || '';
    const m = /^([a-z0-9-]+)\.github\.io$/i.exec(h);
    if (m) {
      const repo = (location.pathname.split('/')[1] || '').replace(/\/$/, '');
      if (repo) return { owner: m[1], repo, branch: 'main', forked: true };
    }
  } catch (e) {}
  return null;
}
const CFG = Object.assign({ owner: 'coreselfmastery', repo: 'renderkit', branch: 'main' }, window.RK_CONFIG || {});
(function () {
  const det = detectFork();
  if (det && det.owner !== CFG.owner) {
    CFG.owner = det.owner;
    CFG.repo = det.repo;
    CFG.branch = det.branch;
    CFG.forked = true;
  }
})();
const LS_KEY = 'renderkit.settings.v2';
const DIR = 'uploads'; // repo dir for uploads
const API = 'https://api.github.com';
const RAWB = 'https://raw.githubusercontent.com/' + CFG.owner + '/' + CFG.repo + '/' + CFG.branch + '/';

function token() {
  try { const s = JSON.parse(localStorage.getItem(LS_KEY) || '{}'); return s.token || ''; } catch (e) { return ''; }
}
function gh(path) { return API + '/repos/' + CFG.owner + '/' + CFG.repo + path; }
async function api(path, opts) {
  const headers = Object.assign({ 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }, (opts && opts.headers) || {});
  const t = token();
  if (t) headers['Authorization'] = 'Bearer ' + t;
  const res = await fetch(API + path, Object.assign({}, opts || {}, { headers }));
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error('GitHub ' + res.status + ' ' + body.slice(0, 140));
  }
  if ((res.headers.get('content-type') || '').includes('json')) return res.json();
  return res.text();
}

/* ---------- GitHub repo storage ---------- */
async function ghPut(name, blobOrText) {
  const b64 = blobOrText instanceof Blob
    ? await new Promise((ok, bad) => {
        const r = new FileReader();
        r.onerror = () => bad(r.error || new Error('Failed to read file'));
        r.onload = () => {
          const bytes = new Uint8Array(r.result);
          let bin = '';
          for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
          }
          ok(btoa(bin));
        };
        r.readAsArrayBuffer(blobOrText);
      })
    : btoa(unescape(encodeURIComponent(String(blobOrText))));
  const safe = String(name).replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'file';
  const path = DIR + '/' + (Date.now().toString(36)) + '-' + safe;
  // create (no sha) — collisions are impossible thanks to the timestamp prefix
  await api('/repos/' + CFG.owner + '/' + CFG.repo + '/contents/' + path, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'storage: upload ' + safe + ' (via RenderKit GUI)', content: b64, branch: CFG.branch })
  });
  return { path, url: RAWB + path, name: safe };
}

async function ghList() {
  try {
    const d = await api('/repos/' + CFG.owner + '/' + CFG.repo + '/contents/' + DIR);
    if (!Array.isArray(d)) return [];
    return d.map((f) => ({ name: f.name, size: f.size, url: RAWB + DIR + '/' + f.name, sha: f.sha, kind: 'repo' }));
  } catch (e) { return []; } // dir not created yet
}

async function ghDel(name) {
  const refQ = CFG.branch ? ('?ref=' + encodeURIComponent(CFG.branch)) : '';
  const d = await api('/repos/' + CFG.owner + '/' + CFG.repo + '/contents/' + DIR + '/' + encodeURIComponent(name) + refQ);
  const sha = (d && d.sha) || '';
  const headers = { 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json' };
  const t = token();
  if (t) headers['Authorization'] = 'Bearer ' + t;
  const res = await fetch(API + '/repos/' + CFG.owner + '/' + CFG.repo + '/contents/' + DIR + '/' + encodeURIComponent(name), {
    method: 'DELETE',
    headers,
    body: JSON.stringify({ message: 'storage: delete ' + name, sha, branch: CFG.branch })
  });
  if (!res.ok) throw new Error('GitHub delete ' + res.status);
  return true;
}

/* ---------- local store (IndexedDB) ---------- */
function idb() {
  return new Promise((ok, bad) => {
    const rq = indexedDB.open('renderkit-storage', 1);
    rq.onupgradeneeded = () => { rq.result.createObjectStore('files', { keyPath: 'name' }); };
    rq.onsuccess = () => ok(rq.result); rq.onerror = () => bad(rq.error);
  });
}
async function localPut(name, blobOrText) {
  const db = await idb();
  const blob = blobOrText instanceof Blob ? blobOrText : new Blob([String(blobOrText)], { type: 'text/plain' });
  await new Promise((ok, bad) => {
    const tx = db.transaction('files', 'readwrite');
    tx.objectStore('files').put({ name: String(name), blob, when: Date.now() });
    tx.oncomplete = ok; tx.onerror = () => bad(tx.error);
  });
  return { name: String(name), local: true };
}
async function localList() {
  const db = await idb();
  return await new Promise((ok) => {
    const rq = db.transaction('files').objectStore('files').getAll();
    rq.onsuccess = () => ok((rq.result || []).map((r) => ({ name: r.name, size: r.blob.size, when: r.when, kind: 'local' })));
    rq.onerror = () => ok([]);
  });
}
async function localGet(name) {
  const db = await idb();
  const r = await new Promise((ok) => {
    const rq = db.transaction('files').objectStore('files').get(String(name));
    rq.onsuccess = () => ok(rq.result || null); rq.onerror = () => ok(null);
  });
  return r ? r.blob : null;
}
async function localDel(name) {
  const db = await idb();
  await new Promise((ok) => {
    const tx = db.transaction('files', 'readwrite');
    tx.objectStore('files').delete(String(name));
    tx.oncomplete = ok;
  });
}

/* ---------- export helper ---------- */
function download(blobOrText, filename) {
  const blob = blobOrText instanceof Blob ? blobOrText : new Blob([String(blobOrText)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

window.RKStorage = {
  ready: () => { const t = token(); return !!(t && /gh[pousr]_|github_pat_|github_oauth_/.test(t)); },
  put: async (name, data, where) => (where === 'local' ? localPut(name, data) : ghPut(name, data)),
  list: async (where) => (where === 'local' ? localList() : ghList()),
  get: localGet,
  del: (name, where) => (where === 'local' ? localDel(name) : ghDel(name)),
  download,
  dir: DIR,
  rawBase: () => RAWB
};
})();
