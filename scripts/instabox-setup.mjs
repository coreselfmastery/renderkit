#!/usr/bin/env node
/**
 * instabox-setup.mjs — RenderKit v12.6 one-command warm preview host on InstaBox.
 *
 * InstaBox (https://instabox.sh) free tier gives ONE 4 vCPU / 8 GB persistent
 * Linux machine (Firecracker microVM, root + Docker, no usage limit, 20 GiB
 * disk, 100 GiB/mo egress). This script turns it into the RenderKit warm
 * preview host — a persistent Chromium that answers /v1/preview in ~1-3s
 * instead of the ~90s Actions runner path (which stays as the automatic
 * fallback inside worker/relay.js).
 *
 * USAGE
 *   INSTABOX_API_KEY=ibk_... node scripts/instabox-setup.mjs
 *   node scripts/instabox-setup.mjs --key ibk_... --keep   # don't delete existing machines
 *   node scripts/instabox-setup.mjs --key ibk_... --reuse  # reuse 'renderkit-preview' if it exists
 *
 * WHAT IT DOES
 *   1. Lists your machines; deletes ALL of them (--keep to skip, --reuse to
 *      keep the renderkit-preview one). Free tier = 1 machine slot, so clear
 *      it first.
 *   2. Creates a fresh machine (name: renderkit-preview).
 *   3. Waits until it is running.
 *   4. Provisions it via the exec API: clones the repo, builds the SLIM
 *      preview image (Dockerfile.preview-slim — the official Playwright image
 *      + the same fonts/libs as the runner; ~3 GB instead of >10 GB so it fits
 *      the free tier's 20 GiB disk), runs it with restart=always.
 *   5. Publishes port 8788 -> a public HTTPS URL.
 *   6. Snapshots the machine (one-click recovery later).
 *   7. Verifies /health through the public URL.
 *
 * THEN WIRE THE RELAY (one command, from the repo root):
 *   wrangler secret put RK_PREVIEW_URL     # paste the printed URL
 *   wrangler deploy
 * After that POST /v1/preview returns frames inline in ~1-3s. The machine
 * auto-pauses when idle; the first preview after idle pays the resume delay
 * (seconds). If the host is ever down, the relay silently falls back to the
 * Actions path — zero risk.
 *
 * API reference: https://instabox.sh/docs (every docs page is also .md;
 * the whole site is at /llms.txt). Base: https://api.instabox.sh
 */

import { readFileSync } from 'node:fs';

const API = 'https://api.instabox.sh';
const REPO_CLONE = 'https://github.com/coreselfmastery/renderkit';
const MACHINE_NAME = 'renderkit-preview';
const PORT = 8788;

const args = process.argv.slice(2);
const flag = (name) => args.includes('--' + name) || args.includes('-' + name);
const argOf = (name) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
};

const KEY = argOf('key') || process.env.INSTABOX_API_KEY || '';
if (!KEY) {
  console.error('error: no API key. Pass --key ibk_... or set INSTABOX_API_KEY.');
  console.error('Create one at https://dashboard.instabox.sh/api-keys');
  process.exit(1);
}
const KEEP = flag('keep');
const REUSE = flag('reuse');
const NO_SNAPSHOT = flag('no-snapshot');

const idem = () => 'rk-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);

async function api(method, p, body, extraHeaders = {}, timeoutMs = 60000) {
  const res = await fetch(API + p, {
    method,
    headers: {
      'Authorization': 'Bearer ' + KEY,
      'Content-Type': 'application/json',
      'Idempotency-Key': idem(),
      ...extraHeaders
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { /* non-JSON */ }
  if (!res.ok) {
    const err = new Error(p + ' -> HTTP ' + res.status + ' ' + String(text).slice(0, 300));
    err.status = res.status;
    err.body = json;
    throw err;
  }
  return json;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function machineId(m) {
  return String(m.id || m.machineId || (m.machine && m.machine.id) || m.name || '');
}

async function listMachines() {
  const d = await api('GET', '/v1/machines');
  if (Array.isArray(d)) return d;
  if (Array.isArray(d.machines)) return d.machines;
  if (d && typeof d === 'object') return [d];
  return [];
}

async function exec(machineId, cmd, timeoutMs = 15 * 60 * 1000) {
  // POST /v1/machines/{id}/exec  {"cmd": "..."} -> stdout/stderr events, then exit
  const d = await api('POST', '/v1/machines/' + encodeURIComponent(machineId) + '/exec', { cmd }, {}, timeoutMs);
  // Normalize the possible event/JSON shapes into a printable transcript.
  const parts = [];
  const push = (x) => { if (x) parts.push(typeof x === 'string' ? x : JSON.stringify(x)); };
  if (Array.isArray(d)) d.forEach(push);
  else if (d && typeof d === 'object') {
    if (typeof d.output === 'string') push(d.output);
    if (Array.isArray(d.events)) d.events.forEach((e) => push(e.data || e.stdout || e.stderr || e.text || e));
    if (d.stdout) push(d.stdout);
    if (d.stderr) push(d.stderr);
    if (!parts.length) push(d);
  } else push(d);
  const out = parts.join('\n').trim();
  const failed = /\berror\b|exit[^0-9]*[1-9]/i.test(out.slice(0, 400)) && !/0/.test(String(d && d.exitCode));
  console.log('  $ ' + cmd + '\n' + (out.split('\n').slice(-30).join('\n') || '(no output)'));
  return { ok: !failed, out, raw: d };
}

async function main() {
  console.log('== RenderKit v12.6 · InstaBox warm preview host setup ==\n');

  // ---- 1. list + clean machines (free tier = one slot) -----------------
  console.log('[1/7] Listing machines...');
  const machines = await listMachines();
  console.log('      found ' + machines.length + ' machine(s)' + (machines.length ? ': ' + machines.map((m) => machineId(m) + ' (' + (m.status || m.state || '?') + ')').join(', ') : ''));
  const target = machines.find((m) => (m.name || '') === MACHINE_NAME);
  if (REUSE && target) {
    console.log('      --reuse: keeping machine ' + machineId(target));
  } else {
    for (const m of machines) {
      const mid = machineId(m);
      if (!mid) continue;
      if (KEEP) { console.log('      --keep: not deleting ' + mid); continue; }
      console.log('      deleting ' + mid + ' ...');
      await api('DELETE', '/v1/machines/' + encodeURIComponent(mid), undefined, { 'X-Confirm-Delete': mid });
      await sleep(3000);
    }
  }

  // ---- 2. create the machine --------------------------------------------
  let machine = (REUSE && target) || null;
  if (!machine) {
    console.log('[2/7] Creating machine "' + MACHINE_NAME + '" (free tier: 4 vCPU / 8 GB)...');
    try {
      machine = await api('POST', '/v1/machines', { name: MACHINE_NAME });
    } catch (e) {
      // try minimal/default body shapes documented at /docs/api/machines
      if (e.status === 400 || e.status === 422) {
        console.log('      default body rejected (' + String(e.message).slice(0, 160) + ') — retrying with {}');
        machine = await api('POST', '/v1/machines', {});
        if (machine && (machine.name === undefined) && machineId(machine)) machine.name = MACHINE_NAME;
      } else throw e;
    }
    console.log('      created: ' + JSON.stringify(machine).slice(0, 300));
  } else {
    console.log('[2/7] Reusing machine ' + machineId(machine));
    try { await api('POST', '/v1/machines/' + encodeURIComponent(machineId(machine)) + '/resume', {}); } catch (e) {}
  }
  const mid = machineId(machine);
  if (!mid) throw new Error('could not read machine id from: ' + JSON.stringify(machine).slice(0, 300));

  // ---- 3. wait until running ---------------------------------------------
  console.log('[3/7] Waiting for the machine to run...');
  let status = '';
  for (let i = 0; i < 60; i++) {
    const m = await api('GET', '/v1/machines/' + encodeURIComponent(mid));
    status = String((m && (m.status || m.state)) || '');
    if (/running|ready|active|started/i.test(status)) break;
    if (i % 5 === 4) console.log('      status: ' + (status || 'unknown') + '...');
    await sleep(5000);
  }
  if (!/running|ready|active|started/i.test(status)) {
    console.log('      WARNING: status is "' + status + '" after 5 min — continuing anyway (exec may queue until boot).');
  }

  // ---- 4. provision --------------------------------------------------------
  console.log('[4/7] Provisioning (clone + slim docker build + run)...');
  const CLONE_DIR = '/data/renderkit'; // the persistent disk — 20 GiB vs 16 GiB root
  // The full runner image extracts to >10 GB and will NOT fit a free-tier
  // machine: point BOTH docker and containerd at the persistent disk first.
  const storage = "df -h / /data | tail -2 && (grep -q /data/docker /etc/docker/daemon.json 2>/dev/null || (sudo mkdir -p /data/docker /data/containerd && printf '{\\\"data-root\\\":\\\"/data/docker\\\"}\\n' | sudo tee /etc/docker/daemon.json >/dev/null && (sudo sed -i '1i root = \\\"/data/containerd\\\"' /etc/containerd/config.toml 2>/dev/null || true) && (sudo systemctl restart containerd docker 2>/dev/null || sudo service docker restart || true) && sleep 2 && echo storage-moved))";
  const clone = 'mkdir -p ' + CLONE_DIR + ' && (git -C ' + CLONE_DIR + '/.git rev-parse --git-dir 2>/dev/null && git -C ' + CLONE_DIR + ' pull --depth 1) || git clone --depth 1 ' + REPO_CLONE + ' ' + CLONE_DIR;
  const quick = ['docker --version || (curl -fsSL https://get.docker.com | sh)', storage, clone];
  for (const s of quick) {
    const r = await exec(mid, s);
    if (!r.ok && /docker --version|storage/.test(s)) {
      throw new Error('provisioning step failed: ' + s + '\n' + r.out.slice(-600));
    }
  }

  // The docker build exceeds the exec API's own timeout — run it in the
  // background and poll the log (cached layers make rebuilds near-instant).
  const cached = await exec(mid, 'docker image inspect rk-preview --format cached-ok 2>/dev/null || echo no');
  if (!/cached-ok/.test(cached.out)) {
    console.log('      building Dockerfile.preview-slim in the background (first build ~3-6 min)...');
    await exec(mid, "nohup bash -c 'cd " + CLONE_DIR + " && docker build -f Dockerfile.preview-slim -t rk-preview . > /data/build.log 2>&1; echo BUILD_EXIT=$? >> /data/build.log' >/dev/null 2>&1 & echo started");
    const t0 = Date.now();
    for (;;) {
      await sleep(15000);
      const st = await exec(mid, 'tail -c 200 /data/build.log 2>/dev/null; grep -o "BUILD_EXIT=[0-9]*" /data/build.log 2>/dev/null || true');
      const m = /BUILD_EXIT=(\d+)/.exec(st.out || '');
      if (m) {
        if (m[1] !== '0') throw new Error('docker build failed (exit ' + m[1] + ') — see /data/build.log:\n' + (await exec(mid, 'tail -40 /data/build.log')).out);
        console.log('      build ok in ' + Math.round((Date.now() - t0) / 1000) + 's');
        break;
      }
      if (Date.now() - t0 > 20 * 60 * 1000) throw new Error('docker build timed out after 20 min — see /data/build.log:\n' + st.out);
    }
  } else {
    console.log('      image already cached — skipping build');
  }

  const run = [
    'docker rm -f rk-preview 2>/dev/null; docker run -d --name rk-preview --restart unless-stopped -p ' + PORT + ':' + PORT + ' rk-preview',
    'sleep 4 && curl -s -m 10 http://127.0.0.1:' + PORT + '/health && echo && docker ps --filter name=rk-preview --format "{{.Status}}"'
  ];
  for (const s of run) {
    const r = await exec(mid, s);
    if (!r.ok) throw new Error('provisioning step failed: ' + s + '\n' + r.out.slice(-600));
  }

  // ---- 5. publish the port -------------------------------------------------
  console.log('[5/7] Publishing port ' + PORT + ' (public HTTPS URL)...');
  let portInfo = null;
  try {
    portInfo = await api('POST', '/v1/machines/' + encodeURIComponent(mid) + '/ports', { port: PORT });
  } catch (e) {
    if (e.status === 409 || /exist/i.test(String(e.message))) {
      portInfo = await api('GET', '/v1/machines/' + encodeURIComponent(mid) + '/ports');
    } else throw e;
  }
  console.log('      port info: ' + JSON.stringify(portInfo).slice(0, 400));
  const urlOf = (x) => (x && (x.url || x.publicUrl || x.httpsUrl || (typeof x === 'string' && /^https?:/.test(x) ? x : null)));
  let publicUrl = urlOf(portInfo) || urlOf(Array.isArray(portInfo) && portInfo[0]) ||
    urlOf(portInfo && portInfo.port) || urlOf(portInfo && (portInfo.ports && portInfo.ports[0]));
  if (!publicUrl) {
    // last resort: scan the machine object
    const m = await api('GET', '/v1/machines/' + encodeURIComponent(mid));
    const s = JSON.stringify(m);
    const match = s.match(/https:\/\/[a-z0-9.-]+instabox[a-z0-9.-]*[^\s"']*/i) || s.match(/https?:\/\/[a-z0-9.-]+\/[^"' ]*/i);
    publicUrl = match ? match[0] : null;
  }

  // ---- 6. snapshot ---------------------------------------------------------
  if (!NO_SNAPSHOT) {
    console.log('[6/7] Snapshotting (one-click recovery)...');
    try {
      const snap = await api('POST', '/v1/machines/' + encodeURIComponent(mid) + '/snapshots', { name: MACHINE_NAME + '-v12.6' });
      console.log('      snapshot: ' + JSON.stringify(snap).slice(0, 200));
    } catch (e) {
      console.log('      snapshot failed (non-fatal): ' + String(e.message).slice(0, 160));
    }
  } else {
    console.log('[6/7] --no-snapshot: skipping snapshot');
  }

  // ---- 7. verify through the public URL ------------------------------------
  console.log('[7/7] Verifying /health through the public URL...');
  if (publicUrl) {
    const clean = publicUrl.replace(/\/+$/, '');
    for (let i = 0; i < 12; i++) {
      try {
        const r = await fetch(clean + '/health', { signal: AbortSignal.timeout(15000) });
        if (r.ok) {
          console.log('      HEALTH OK: ' + (await r.text()).slice(0, 200));
          break;
        }
      } catch (e) { /* retry while the proxy warms up */ }
      await sleep(10000);
    }
  } else {
    console.log('      could not auto-detect the URL — read it from:');
    console.log('      https://dashboard.instabox.sh (machine ' + MACHINE_NAME + ' -> published ports)');
  }

  console.log('\n== DONE ==');
  console.log('machine : ' + MACHINE_NAME + ' (' + mid + ')');
  console.log('health  : ' + (publicUrl || 'see dashboard') + '/health');
  console.log('\nWire the relay now (from the repo root):');
  console.log('  wrangler secret put RK_PREVIEW_URL   # paste: ' + (publicUrl || '<the public URL>'));
  console.log('  wrangler deploy');
  console.log('Optional faster failover: wrangler secret put RK_PREVIEW_TIMEOUT_MS  (e.g. 20000)');
  console.log('\nPreviews via POST /v1/preview will return frames INLINE in ~1-3s; any host');
  console.log('failure silently falls back to the ~90s Actions path (zero risk).');
}

main().catch((e) => {
  console.error('\nFATAL: ' + (e && e.message ? e.message : e));
  if (e && e.body) console.error('body: ' + JSON.stringify(e.body).slice(0, 500));
  console.error('\nIf the API shape differs from this script (InstaBox evolves fast),');
  console.error('check https://instabox.sh/docs/api and adapt scripts/instabox-setup.mjs.');
  process.exit(1);
});
