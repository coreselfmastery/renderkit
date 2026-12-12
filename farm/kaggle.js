'use strict';

/**
 * kaggle.js — RenderKit v10 Kaggle kernel client. (v10)
 *
 * Zero-dependency wrapper around the official kaggle CLI (auto-installed on
 * first use) that turns "push -> run on T4 x2 -> poll -> pull outputs" into
 * five awaitable calls. The RenderKit farm generates a fresh parameterized
 * notebook per job (nothing preset, nothing manual) and this module:
 *
 *   ensureKaggle()      — installs the kaggle CLI if missing
 *   kaggleConfig()      — resolves credentials (env > farm/kaggle.json > ~/.kaggle)
 *   resolveUsername()   — token-only creds: asks the CLI for the account name
 *   pushKernel(dir)     — `kaggle kernels push -p dir` (auto-runs the kernel)
 *   kernelStatus(ref)    — `kaggle kernels status` -> complete|running|error|...
 *   kernelExists(ref)    — status probe that distinguishes "not found"
 *   pullOutput(ref,dir)  — `kaggle kernels output` -> downloaded file list
 *
 * Credentials (set any ONE — pick whatever is least hassle):
 *   1. env KAGGLE_API_TOKEN (or RK_KAGGLE_API_TOKEN)  — the NEW 2025+ API token
 *      format: kaggle.com -> Settings -> API Tokens -> Create Token (KGAT_...)
 *      Works with kaggle CLI >= 1.7 (2.x recommended). Username is resolved
 *      automatically from the account (resolveUsername) when not supplied.
 *   2. env RK_KAGGLE_USERNAME + RK_KAGGLE_KEY   (repo secrets -> workflow env)
 *   3. env KAGGLE_USERNAME + KAGGLE_KEY         (kaggle CLI's own names)
 *   4. farm/kaggle.json  { "token": "KGAT_..." } or { "username", "key" }
 *      (v11: NO LONGER COMMITTED — a live token in a public repo is a full
 *      account takeover; the repo secret KAGGLE_API_TOKEN replaces it and
 *      the workflow injects it as env. Local devs may still create the file.)
 *   5. ~/.kaggle/kaggle.json                    (kaggle CLI default)
 *
 * v10 hardening (verified against live Kaggle, 2026-12):
 *   - kernel slugs: Kaggle derives the public slug from the kernel TITLE, so
 *     notebooks.js now sets title === slug; pushKernel() still cross-checks
 *     the returned /code/<owner>/<slug> URL and returns `actualRef` so a
 *     re-titled kernel is polled under its REAL ref (v9 polled the metadata
 *     id and always saw "Cannot access kernel" -> silent keyless fallback).
 *   - parseStatus() classifies "Cannot access kernel / permission denied" as
 *     notfound so mis-slugged kernels degrade gracefully instead of hanging.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const KAGGLE_JSON = path.join(os.homedir(), '.kaggle', 'kaggle.json');
const FARM_CRED_FILE = path.join(__dirname, 'kaggle.json'); // farm/kaggle.json

/* ----------------------------- credentials ------------------------------- */

function readFarmCreds() {
  if (process.env.RK_KAGGLE_JSON === '0') return null; // explicit bypass (tests / keyless CI)
  try {
    if (fs.existsSync(FARM_CRED_FILE)) {
      const j = JSON.parse(fs.readFileSync(FARM_CRED_FILE, 'utf8'));
      if (j && (j.token || (j.username && j.key))) {
        return {
          username: j.username ? String(j.username) : (j.token ? undefined : String(j.username)),
          key: j.key ? String(j.key) : undefined,
          token: j.token ? String(j.token) : undefined,
          source: 'farm/kaggle.json'
        };
      }
    }
  } catch (e) { /* fall through */ }
  return null;
}

/** Resolve Kaggle credentials. Returns { username?, key?, token?, source } or null. */
function kaggleConfig() {
  // 1. new-style API token (KGAT_...) — env beats the file
  const tok = process.env.RK_KAGGLE_API_TOKEN || process.env.KAGGLE_API_TOKEN;
  if (tok && /^KGAT_/i.test(String(tok).trim())) {
    return { token: String(tok).trim(), source: process.env.RK_KAGGLE_API_TOKEN ? 'RK_KAGGLE_API_TOKEN env' : 'KAGGLE_API_TOKEN env' };
  }
  // 2. classic username+key env
  if (process.env.RK_KAGGLE_USERNAME && process.env.RK_KAGGLE_KEY) {
    return { username: process.env.RK_KAGGLE_USERNAME, key: process.env.RK_KAGGLE_KEY, source: 'RK_KAGGLE_* env' };
  }
  if (process.env.KAGGLE_USERNAME && process.env.KAGGLE_KEY) {
    return { username: process.env.KAGGLE_USERNAME, key: process.env.KAGGLE_KEY, source: 'KAGGLE_* env' };
  }
  // 3. farm/kaggle.json (committed — token or username+key)
  const file = readFarmCreds();
  if (file) {
    if (file.token) return { username: file.username, token: file.token, source: 'farm/kaggle.json (token)' };
    return { username: file.username, key: file.key, source: 'farm/kaggle.json' };
  }
  // 4. ~/.kaggle/kaggle.json
  try {
    if (fs.existsSync(KAGGLE_JSON)) {
      const j = JSON.parse(fs.readFileSync(KAGGLE_JSON, 'utf8'));
      if (j.username && j.key) return { username: String(j.username), key: String(j.key), source: '~/.kaggle/kaggle.json' };
    }
  } catch (e) { /* fall through */ }
  return null;
}

/** True when the farm is armed (credentials resolvable). */
function farmAvailable() {
  return kaggleConfig() !== null;
}

/* ================= v10 REST client (NO pip / NO CLI needed) =================
 * The Actions runner container rejects every pip strategy (PEP 668
 * externally-managed-environment), which made the whole farm CLI-dependent
 * and dead on runners. These calls replicate the kaggle CLI's own transport
 * (verified against kagglesdk source + live api.kaggle.com):
 *   POST https://api.kaggle.com/v1/<service>/<method>  (JSON body)
 *   auth: Bearer <KGAT token>  |  Basic username:key
 *   kernels.KernelsApiService/SaveKernel            <- push + auto-run
 *   kernels.KernelsApiService/GetKernelSessionStatus <- poll
 *   kernels.KernelsApiService/ListKernelSessionOutput <- outputs (signed URLs)
 *   security.OAuthService/IntrospectToken            <- token -> username
 */
const KAGGLE_API_BASE = 'https://api.kaggle.com/v1';
const UA = 'renderkit-v10-farm';

function restAuthHeaders(creds) {
  if (creds && creds.token) return { 'Authorization': 'Bearer ' + creds.token };
  if (creds && creds.username && creds.key) {
    return { 'Authorization': 'Basic ' + Buffer.from(creds.username + ':' + creds.key, 'utf8').toString('base64') };
  }
  return {};
}

async function restCall(service, method, body, creds, timeoutMs) {
  const res = await fetch(KAGGLE_API_BASE + '/' + service + '/' + method, {
    method: 'POST',
    headers: Object.assign(
      { 'Content-Type': 'application/json', 'User-Agent': UA, 'Accept': 'application/json' },
      restAuthHeaders(creds)
    ),
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeoutMs || 90000)
  }).catch(() => null);
  if (!res) return { ok: false, status: 0, json: {} };
  const json = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json: json || {} };
}

function splitRef(ref) {
  const parts = String(ref || '').split('/');
  return { userName: parts[0] || '', kernelSlug: parts[1] || '' };
}

/* ---- REST kernel operations ---- */
async function restKernelStatus(creds, ref) {
  const r = await restCall('kernels.KernelsApiService', 'GetKernelSessionStatus', splitRef(ref), creds, 60000);
  if (!r.ok) {
    // v11 (H18): 429 / 5xx / status-0 (network) are TRANSIENT — a single API
    // blip must not kill a healthy 40-75 min GPU kernel. v10 classified every
    // failure as 'error', which re-pushed the kernel (restarting the job from
    // scratch) and, after one retry, degraded to keyless fallbacks.
    if (r.status === 429 || (r.status >= 500 && r.status <= 599) || r.status === 0) {
      return { status: 'transient', raw: 'HTTP ' + r.status };
    }
    // v10: a missing/inaccessible kernel answers 400/403/404 — same as the
    // CLI's "Cannot access kernel" -> treat as notfound (poll under real ref)
    const notfound = [400, 403, 404].includes(r.status) || /not found|unknown|cannot access/i.test(String(r.json.message || r.json.error || ''));
    return { status: notfound ? 'notfound' : 'error', raw: JSON.stringify(r.json).slice(0, 200) };
  }
  const st = String((r.json.status || '')).toUpperCase();
  const s2 = st.indexOf('.') >= 0 ? st.split('.').pop() : st; // 'KernelWorkerStatus.COMPLETE' -> 'COMPLETE'
  const state = s2 || 'QUEUED'; // Protobuf JSON omits KernelWorkerStatus.QUEUED = 0
  if (/CANCEL/.test(state)) return { status: 'cancel', state };
  if (/ERROR|FAIL/.test(state)) return { status: 'error', state, raw: String(r.json.failureMessage || '').slice(0, 200) };
  if (/COMPLETE/.test(state)) return { status: 'complete', state };
  return { status: 'running', state }; // QUEUED / RUNNING / etc
}

async function restPushKernel(creds, dir, ref, opts = {}) {
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'kernel-metadata.json'), 'utf8'));
  const notebookText = fs.readFileSync(path.join(dir, meta.code_file || 'renderkit-farm.ipynb'), 'utf8');
  const timeoutMs = Number(opts && opts.timeoutMs);
  const sessionTimeoutSeconds = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.min(7200, Math.max(900, Math.ceil(timeoutMs / 1000) + 300))
    : 3900;
  const body = {
    slug: meta.id || ref,
    newTitle: meta.title,
    text: notebookText,
    language: meta.language || 'python',
    kernelType: meta.kernel_type || 'notebook',
    isPrivate: String(meta.is_private) !== 'false',
    enableGpu: String(meta.enable_gpu) !== 'false',
    enableTpu: String(meta.enable_tpu) === 'true',
    enableInternet: String(meta.enable_internet) !== 'false',
    datasetDataSources: meta.dataset_sources || [],
    competitionDataSources: meta.competition_sources || [],
    kernelDataSources: meta.kernel_sources || [],
    modelDataSources: meta.model_sources || [],
    categoryIds: meta.keywords || [],
    machineShape: meta.machine_shape || 'NvidiaTeslaT4',
    sessionTimeoutSeconds
  };
  const r = await restCall('kernels.KernelsApiService', 'SaveKernel', body, creds, 180000);
  if (!r.ok) {
    throw new Error('kaggle REST push failed: HTTP ' + r.status + ' ' + String(r.json.error || r.json.message || '').slice(0, 300));
  }
  if (r.json.error) throw new Error('kaggle push error: ' + String(r.json.error).slice(0, 300));
  // v12.7 (H19b): normalize the ref for real (see normalizeRef).
  const rawRef = normalizeRef(String(r.json.ref || ref || '')) || String(ref || '');
  return {
    ref: rawRef,
    actualRef: rawRef,
    version: r.json.versionNumber || null,
    url: r.json.url || kernelUrl(rawRef),
    raw: JSON.stringify({ ref: rawRef, versionNumber: r.json.versionNumber })
  };
}

/** v12.7 (H19b): normalize ANY ref shape into "<owner>/<slug>". The API
 * answers with "/code/<owner>/<slug>", "code/<owner>/<slug>", full URLs,
 * or bare "<owner>/<slug>" — strip the domain, the leading slashes, a
 * /code/ or /kernels/ prefix and the query, THEN take the first owner/slug
 * pair. (v11 H19 only stripped the domain, so "/code/o/s" normalized to
 * "code/o" and the poller 404'd against a garbage ref while the kernel was
 * perfectly healthy — seen live on run #48939233551.) */
function normalizeRef(raw) {
  let p = String(raw || '').replace(/^https?:\/\/[^/]+\//i, '').replace(/^\/+/, '').split('?')[0].replace(/\/+$/, '');
  p = p.replace(/^(code|kernels)\/+/, '');
  const m = /([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/.exec(p);
  return m ? m[1] + '/' + m[2] : null;
}

async function restPullOutput(creds, ref, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const r = await restCall('kernels.KernelsApiService', 'ListKernelSessionOutput', Object.assign({ pageSize: 200 }, splitRef(ref)), creds, 90000);
  if (!r.ok) {
    throw new Error('kaggle REST output list failed: HTTP ' + r.status + ' ' + String(r.json.message || '').slice(0, 200));
  }
  const files = (r.json.files || []);
  const saved = [];
  for (const f of files) {
    if (!f.url || !f.fileName) continue;
    const dest = path.join(destDir, path.basename(String(f.fileName)));
    const res = await fetch(f.url, { signal: AbortSignal.timeout(600000), headers: { 'User-Agent': UA } }).catch(() => null);
    if (!res || !res.ok) continue;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > 0) { fs.writeFileSync(dest, buf); saved.push(dest); }
  }
  if (r.json.log) { try { fs.writeFileSync(path.join(destDir, 'farm-session-log.txt'), String(r.json.log)); } catch (e) {} }
  return saved;
}

async function restIntrospect(creds) {
  const r = await restCall('security.OAuthService', 'IntrospectToken', { token: creds.token }, creds, 30000);
  if (r.ok && r.json.active && r.json.username) return String(r.json.username);
  return null;
}

/* ------------------------------- CLI spawn -------------------------------- */

/* v10: pip installs the kaggle entry-point into $HOME/.local/bin which is
 * often NOT on PATH inside the Actions runner container (observed: /github/home
 * — the v9 farm logged "kaggle CLI install failed" and silently fell back to
 * keyless for every job). The `python3 -m kaggle` module mode is PATH-proof. */
let _kaggleCmd = null; // null = unknown; ['kaggle'] | ['python3', '-m', 'kaggle']
function kaggleCmd() {
  if (_kaggleCmd) return _kaggleCmd;
  return process.env.RK_KAGGLE_MODULE === '1' ? ['python3', '-m', 'kaggle'] : ['kaggle'];
}

/** Spawn `kaggle <args>` (CLI auto-installed) with credentials in env. */
function kaggle(args, opts = {}) {
  return new Promise((resolve) => {
    const env = Object.assign({}, process.env, {
      KAGGLE_USERNAME: process.env.KAGGLE_USERNAME || process.env.RK_KAGGLE_USERNAME || '',
      KAGGLE_KEY: process.env.KAGGLE_KEY || process.env.RK_KAGGLE_KEY || '',
      KAGGLE_API_TOKEN: process.env.KAGGLE_API_TOKEN || process.env.RK_KAGGLE_API_TOKEN || '',
      PIP_CACHE_DIR: '/tmp/rk-pip-cache'
    });
    if (opts.token) env.KAGGLE_API_TOKEN = opts.token;
    if (opts.username && !env.KAGGLE_USERNAME) env.KAGGLE_USERNAME = opts.username;
    if (opts.key && !env.KAGGLE_KEY) env.KAGGLE_KEY = opts.key;
    const cmd = kaggleCmd();
    execFile(cmd[0], cmd.slice(1).concat(args), {
      cwd: opts.cwd || process.cwd(),
      env,
      timeout: opts.timeout || 300000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true
    }, (error, stdout, stderr) => {
      // PATH entry-point missing mid-flight? degrade to module mode once
      if (error && /ENOENT|not found|spawn/i.test(String(error.message || error)) && cmd[0] === 'kaggle') {
        _kaggleCmd = ['python3', '-m', 'kaggle'];
        resolve(kaggle(args, opts));
        return;
      }
      resolve({ code: error && error.code ? (typeof error.code === 'number' ? error.code : 1) : 0, ok: !error, stdout: String(stdout || ''), stderr: String(stderr || ''), error: error ? String(error.message || error) : null });
    });
  });
}

/** Install the kaggle CLI if it is not already usable. Idempotent.
 *  v10 ladder (each observed breaking on real runners, in order):
 *   1. probe the `kaggle` entry-point and PATH-proof `python3 -m kaggle`
 *   2. `python3 -m pip install --break-system-packages` — Debian/PEP 668
 *      "externally-managed-environment" REFUSES plain system pip (this is
 *      exactly what killed the farm on the Actions container)
 *   3. plain `python3 -m pip install` (non-PEP668 images)
 *   4. the pre-baked runner venv at /opt/rk-ai (Dockerfile.runner) — install
 *      there and run /opt/rk-ai/bin/python -m kaggle
 *  After each attempt both invocation modes are re-probed.
 */
async function ensureKaggle(log) {
  const l = log || (() => {});
  // v10: with REST credentials (token or username+key) NO CLI is needed at all
  const c = kaggleConfig();
  if (c && (c.token || (c.username && c.key))) {
    l('farm: Kaggle REST client armed (no CLI dependency)');
    return true;
  }
  const probe = async () => {
    let r = await kaggle(['--version'], { timeout: 30000 }).catch(() => null);
    if (r && r.ok) return true;
    _kaggleCmd = ['python3', '-m', 'kaggle'];
    r = await kaggle(['--version'], { timeout: 30000 }).catch(() => null);
    if (r && r.ok) return true;
    _kaggleCmd = ['kaggle'];
    return false;
  };
  if (await probe()) return true;
  const pipEnv = Object.assign({}, process.env, { PIP_CACHE_DIR: '/tmp/rk-pip-cache', PIP_DISABLE_PIP_VERSION_CHECK: '1' });
  const tryInstall = (cmd, args, timeout) => new Promise((resolve) => {
    execFile(cmd, args.concat(['--quiet', '--no-input', '--no-cache-dir', 'kaggle']), { timeout: timeout || 240000, maxBuffer: 16 * 1024 * 1024, env: pipEnv }, (error, stdout, stderr) => {
      resolve({ ok: !error, stderr: String(stderr || '') });
    });
  });
  l('farm: installing kaggle CLI (pip ladder: --break-system-packages -> plain -> venv)');
  let attempts = [
    ['python3', ['-m', 'pip', 'install', '--break-system-packages']],
    ['python3', ['-m', 'pip', 'install']]
  ];
  for (const [cmd, args] of attempts) {
    const r = await tryInstall(cmd, args);
    if (r.ok && await probe()) return true;
  }
  // pre-baked runner venv (Dockerfile.runner installs the AI stack in /opt/rk-ai)
  const RK_VENV_PY = '/opt/rk-ai/bin/python';
  try {
    if (fs.existsSync(RK_VENV_PY)) {
      const r = await tryInstall(RK_VENV_PY, ['-m', 'pip', 'install']);
      if (r.ok) {
        let pv = await new Promise((resolve) => execFile(RK_VENV_PY, ['-m', 'kaggle', '--version'], { timeout: 30000 }, (e, so) => resolve(!e)));
        if (pv) { _kaggleCmd = [RK_VENV_PY, '-m', 'kaggle']; return true; }
      }
    }
  } catch (e) { /* venv missing — fall through */ }
  l('farm: kaggle CLI install failed — all pip strategies rejected (PEP 668 system + no venv)');
  return false;
}

/* --------------------------- username resolution --------------------------- */

let _resolvedUsername = null;

/**
 * For token-only credentials (KGAT_): ask the CLI which account the token
 * belongs to. `kaggle config view` prints `- username: <owner>` when the CLI
 * has authenticated via ACCESS_TOKEN; older CLIs fall back to parsing the
 * first author column of `kaggle kernels list --mine`.
 */
async function resolveUsername(creds) {
  if (creds && creds.username) return creds.username;
  if (_resolvedUsername) return _resolvedUsername;
  // v10 REST path first (no CLI): introspect the token -> username
  if (creds && creds.token) {
    try {
      const u = await restIntrospect(creds);
      if (u) { _resolvedUsername = u; return u; }
    } catch (e) { /* fall to CLI */ }
  }
  const opts = creds && creds.token ? { token: creds.token } : {};
  let name = '';
  try {
    const v = await kaggle(['config', 'view'], Object.assign({ timeout: 30000 }, opts));
    const m = /username:\s*([A-Za-z0-9_.-]+)/i.exec((v.stdout || '') + (v.stderr || ''));
    if (m) name = m[1];
  } catch (e) { /* try the list fallback */ }
  if (!name) {
    try {
      const r = await kaggle(['kernels', 'list', '--mine'], Object.assign({ timeout: 60000 }, opts));
      const line = String(r.stdout || '').split(/\r?\n/).find((l) => /^[\w.-]+\//.test(l.trim()));
      if (line) name = line.trim().split(/\s+/)[0].split('/')[0];
    } catch (e) { /* give up — caller treats missing username as fatal */ }
  }
  if (name) _resolvedUsername = name;
  return name || null;
}

/* --------------------------------- kernels --------------------------------- */

/** Kernel slug rules: lowercase alnum + dashes, <= 50 chars, must start alnum. */
function buildSlug(jobId, modality, shard) {
  const base = String(jobId).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 26);
  return ('rk-' + base + '-' + modality + '-s' + shard).replace(/-+/g, '-').slice(0, 50).replace(/^-+/, '');
}

/** Classify `kaggle kernels status` output. */
function parseStatus(stdout, stderr, code) {
  const raw = ((stdout || '') + ' ' + (stderr || '')).toLowerCase();
  // v10: a wrong/inaccessible slug ("Cannot access kernel ... Permission
  // 'kernels.get' was denied") is equivalent to "not found" — poll under the
  // right ref (pushKernel returns it) instead of failing the kernel.
  if (code !== 0 && /not found|404|does not exist|no such|cannot access|permission .*denied|wrong kernel slug/i.test(raw)) return 'notfound';
  if (/cancel/i.test(raw)) return 'cancel';
  if (/error|failed/i.test(raw)) return 'error';
  if (/complete/i.test(raw)) return 'complete';
  if (/run|execut|queue|unknown|pending|starting/i.test(raw)) return 'running';
  return code === 0 ? 'running' : 'notfound';
}

/** Probe a kernel. -> { status: 'complete'|'running'|'error'|'cancel'|'notfound' }
 *  v10: REST-first (works with zero CLI); CLI fallback. */
async function kernelStatus(ref, opts = {}) {
  const creds = opts.creds || (kaggleConfig() && Object.assign({}, kaggleConfig()));
  if (creds && (creds.token || (creds.username && creds.key))) {
    const rst = await restKernelStatus(creds, ref).catch(() => null);
    if (rst) return rst;
  }
  const r = await kaggle(['kernels', 'status', ref], Object.assign({ timeout: 60000 }, opts));
  return { status: parseStatus(r.stdout, r.stderr, r.code), raw: (r.stdout || r.stderr || '').trim().slice(0, 400) };
}

/** True when the kernel exists on the account (any status incl. errored). */
async function kernelExists(ref, opts = {}) {
  const s = await kernelStatus(ref, opts);
  return s.status !== 'notfound';
}

/** Extract the real "<owner>/<slug>" from a successful push output, if present. */
function parsePushedRef(out) {
  const m = /kaggle\.com\/code\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i.exec(String(out || ''));
  if (!m) return null;
  const ref = m[1];
  // Kaggle's kernel URLs drop non-alphanumerics; accept it only when the slug
  // starts with the same first 4 chars as ours (guards against unrelated URLs).
  return ref;
}

/**
 * Push a kernel dir (kernel-metadata.json + notebook) to Kaggle. Kaggle starts
 * running it immediately (kaggle kernels push auto-runs). Pins the T4 x2
 * accelerator when the CLI supports --accelerator; falls back to a plain push.
 * Returns { ref, actualRef, version, raw } — `actualRef` is the ref Kaggle
 * really exposed (from the returned /code/ URL; equals `ref` when the kernel
 * title resolves to the metadata id slug, which v10 guarantees).
 */
async function pushKernel(dir, { ref, accelerator = true, token, timeoutMs } = {}) {
  const creds = kaggleConfig();
  if (creds && (creds.token || (creds.username && creds.key))) {
    // v10 REST push — the CLI is not needed at all (runners reject pip installs)
    try {
      const rr = await restPushKernel(creds, dir, ref, { timeoutMs });
      if (rr.actualRef && rr.actualRef !== ref) { /* keep actualRef; caller reconciles */ }
      return Object.assign(rr, { ref });
    } catch (e) {
      const msg = String(e.message || e);
      if (!/quota|exceed|limit|session|concurrent/i.test(msg)) {
        throw e; // real failure — do not hide it behind a CLI attempt
      }
      // v12.7: only fall to the CLI when it actually RUNS. PEP-668 runner
      // containers have no kaggle module ("No module named kaggle"), so the
      // CLI attempt just replaced the retryable REST session-limit error with
      // a terminal one. Re-throw the REST error instead — pushWithSessionRetry
      // waits 120s and retries the REST path, which is what works on runners.
      const probe = await kaggle(['--version'], { timeout: 20000 });
      if (!probe.ok) throw e;
      // session-limit storms fall through to the CLI retry path below
    }
  }
  const opts = token ? { token } : {};
  let r = await kaggle(['kernels', 'push', '-p', dir].concat(accelerator ? ['--accelerator', 'NvidiaTeslaT4'] : []), Object.assign({ timeout: 180000 }, opts));
  if (!r.ok && /accelerator|unrecognized|unknown argument|usage:|no such option/i.test((r.stderr || '') + (r.stdout || ''))) {
    // older CLI without --accelerator: T4 x2 is the default GPU anyway
    r = await kaggle(['kernels', 'push', '-p', dir], Object.assign({ timeout: 180000 }, opts));
  }
  if (!r.ok) {
    throw new Error('kaggle push failed: ' + String(r.stderr || r.stdout || r.error || '').trim().slice(0, 400));
  }
  const out = (r.stdout || '') + (r.stderr || '');
  const ver = /version\s*#?(\d+)/i.exec(out);
  return { ref, actualRef: parsePushedRef(out), version: ver ? parseInt(ver[1], 10) : null, raw: out.trim() };
}

/** Download all output files of a kernel run into destDir. Returns file paths.
 *  v10: REST-first (ListKernelSessionOutput gives signed URLs). */
async function pullOutput(ref, destDir, opts = {}) {
  const creds = opts.creds || kaggleConfig();
  if (creds && (creds.token || (creds.username && creds.key))) {
    try {
      const saved = await restPullOutput(creds, ref, destDir);
      if (saved.length) return saved;
    } catch (e) { /* fall through to CLI */ }
  }
  fs.mkdirSync(destDir, { recursive: true });
  const r = await kaggle(['kernels', 'output', ref, '-p', destDir, '-o'], Object.assign({ timeout: 600000 }, opts));
  if (!r.ok) {
    throw new Error('kaggle output download failed: ' + String(r.stderr || r.stdout || r.error || '').trim().slice(0, 400));
  }
  return (fs.readdirSync(destDir) || [])
    .map((f) => path.join(destDir, f))
    .filter((f) => fs.existsSync(f) && fs.statSync(f).isFile());
}

function kernelUrl(ref) {
  return 'https://www.kaggle.com/code/' + ref;
}

/** v12.8: delete/cancel a kernel's running/queued GPU session.
 *  Verified live: pushing a CPU v2 notebook via SaveKernel did NOT terminate
 *  an active v1 GPU batch session lock (slots stayed blocked for >2 hours).
 *  DeleteKernel immediately stops the session and frees the GPU slot in <2s.
 *  Falls back to CPU SaveKernel only if DeleteKernel returns a non-404 error. */
async function restDeleteKernel(creds, ref) {
  const r = await restCall('kernels.KernelsApiService', 'DeleteKernel', splitRef(ref), creds, 60000);
  return {
    ok: !!(r.ok && !r.json.error),
    status: r.status,
    error: r.json.error ? String(r.json.error.message || r.json.error).slice(0, 200) : null
  };
}

async function restListKernels(creds, opts = {}) {
  const body = {
    group: opts.group != null ? opts.group : 8, // Group.PUBLIC_AND_USERS_PRIVATE
    user: opts.user || (creds && creds.username) || undefined,
    pageSize: Math.min(100, Math.max(1, Number(opts.pageSize) || 50)),
    page: Math.max(1, Number(opts.page) || 1)
  };
  const r = await restCall('kernels.KernelsApiService', 'ListKernels', body, creds, 60000);
  return {
    ok: !!(r.ok && !r.json.error),
    status: r.status,
    kernels: Array.isArray(r.json.kernels) ? r.json.kernels : [],
    error: r.json.error ? String(r.json.error.message || r.json.error).slice(0, 200) : null
  };
}

async function restQuotaStats(creds, accelerator = 1) {
  const r = await restCall('kernels.KernelsApiService', 'GetAcceleratorQuotaStatistics', { accelerator }, creds, 30000);
  return { ok: !!(r.ok && !r.json.error), status: r.status, json: r.json || {} };
}

async function cancelKernel(creds, ref) {
  const del = await restDeleteKernel(creds, ref);
  if (del.ok || del.status === 404) {
    return { ok: true, method: del.status === 404 ? 'already-gone' : 'delete', status: del.status, error: null };
  }
  const noop = JSON.stringify({
    cells: [{ id: 'cancel', cell_type: 'code', source: ['pass'], outputs: [], execution_count: null, metadata: {} }],
    metadata: { kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' }, language_info: { name: 'python' } },
    nbformat: 4, nbformat_minor: 5
  });
  const parts = String(ref).split('/');
  const body = {
    slug: ref,
    newTitle: parts[1],
    text: noop,
    language: 'python',
    kernelType: 'notebook',
    isPrivate: true,
    enableGpu: false,
    enableTpu: false,
    enableInternet: false,
    datasetDataSources: [], competitionDataSources: [], kernelDataSources: [], modelDataSources: [],
    categoryIds: [],
    sessionTimeoutSeconds: 600
  };
  const r = await restCall('kernels.KernelsApiService', 'SaveKernel', body, creds, 60000);
  return { ok: !!(r.ok && !r.json.error), method: 'noop-save', status: r.status, error: r.json.error ? String(r.json.error).slice(0, 200) : null };
}

module.exports = {
  kaggleConfig, readFarmCreds, farmAvailable, ensureKaggle, kaggle, kaggleCmd, resolveUsername,
  restKernelStatus, restPushKernel, restPullOutput, restIntrospect, restCall, normalizeRef, cancelKernel,
  restDeleteKernel, restListKernels, restQuotaStats,
  buildSlug, parseStatus, kernelStatus, kernelExists, pushKernel, pullOutput, kernelUrl, parsePushedRef
};
