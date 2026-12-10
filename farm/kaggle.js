'use strict';

/**
 * kaggle.js — RenderKit v9 Kaggle kernel client. (v9)
 *
 * Zero-dependency wrapper around the official kaggle CLI (auto-installed on
 * first use) that turns "push -> run on T4 x2 -> poll -> pull outputs" into
 * five awaitable calls. The RenderKit farm generates a fresh parameterized
 * notebook per job (nothing preset, nothing manual) and this module:
 *
 *   ensureKaggle()      — installs the kaggle CLI if missing
 *   kaggleConfig()      — resolves credentials (env > farm/kaggle.json > ~/.kaggle)
 *   pushKernel(dir)     — `kaggle kernels push -p dir` (auto-runs the kernel)
 *   kernelStatus(ref)    — `kaggle kernels status` -> complete|running|error|...
 *   kernelExists(ref)    — status probe that distinguishes "not found"
 *   pullOutput(ref,dir) — `kaggle kernels output` -> downloaded file list
 *
 * Credentials (set any ONE — pick whatever is least hassle):
 *   1. env RK_KAGGLE_USERNAME + RK_KAGGLE_KEY   (repo secrets -> workflow env)
 *   2. env KAGGLE_USERNAME + KAGGLE_KEY         (kaggle CLI's own names)
 *   3. farm/kaggle.json  { "username": "...", "key": "..." }   ("in the code")
 *   4. ~/.kaggle/kaggle.json                    (kaggle CLI default)
 *
 * Get credentials: kaggle.com -> Settings -> API -> Create New Token.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const KAGGLE_JSON = path.join(os.homedir(), '.kaggle', 'kaggle.json');
const FARM_CRED_FILE = path.join(__dirname, 'kaggle.json'); // farm/kaggle.json

/** Resolve Kaggle credentials. Returns { username, key, source } or null. */
function kaggleConfig() {
  if (process.env.RK_KAGGLE_USERNAME && process.env.RK_KAGGLE_KEY) {
    return { username: process.env.RK_KAGGLE_USERNAME, key: process.env.RK_KAGGLE_KEY, source: 'RK_KAGGLE_* env' };
  }
  if (process.env.KAGGLE_USERNAME && process.env.KAGGLE_KEY) {
    return { username: process.env.KAGGLE_USERNAME, key: process.env.KAGGLE_KEY, source: 'KAGGLE_* env' };
  }
  try {
    if (fs.existsSync(FARM_CRED_FILE)) {
      const j = JSON.parse(fs.readFileSync(FARM_CRED_FILE, 'utf8'));
      if (j.username && j.key) return { username: String(j.username), key: String(j.key), source: 'farm/kaggle.json' };
    }
  } catch (e) { /* fall through */ }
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

/** Spawn `kaggle <args>` (CLI auto-installed) with credentials in env. */
function kaggle(args, opts = {}) {
  return new Promise((resolve) => {
    execFile('kaggle', args, {
      cwd: opts.cwd || process.cwd(),
      env: Object.assign({}, process.env, {
        KAGGLE_USERNAME: process.env.KAGGLE_USERNAME || process.env.RK_KAGGLE_USERNAME || '',
        KAGGLE_KEY: process.env.KAGGLE_KEY || process.env.RK_KAGGLE_KEY || ''
      }),
      timeout: opts.timeout || 300000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true
    }, (error, stdout, stderr) => {
      resolve({ code: error && error.code ? (typeof error.code === 'number' ? error.code : 1) : 0, ok: !error, stdout: String(stdout || ''), stderr: String(stderr || ''), error: error ? String(error.message || error) : null });
    });
  });
}

/** Install the kaggle CLI if it is not already on PATH. Idempotent. */
async function ensureKaggle(log) {
  const probe = await kaggle(['--version'], { timeout: 30000 }).catch(() => null);
  if (probe && probe.ok) return true;
  const l = log || (() => {});
  l('farm: installing kaggle CLI (pip3 install kaggle)');
  const inst = await new Promise((resolve) => {
    execFile('pip3', ['install', '--quiet', '--no-input', 'kaggle'], { timeout: 180000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, stderr: String(stderr || ''), error: error ? String(error.message || error) : null });
    });
  });
  if (!inst.ok) {
    // some images map pip differently — try `python3 -m pip`
    const inst2 = await new Promise((resolve) => {
      execFile('python3', ['-m', 'pip', 'install', '--quiet', '--no-input', 'kaggle'], { timeout: 180000, maxBuffer: 16 * 1024 * 1024 }, (error) => {
        resolve({ ok: !error, error: error ? String(error.message || error) : null });
      });
    });
    if (!inst2.ok) {
      l('farm: kaggle CLI install failed — ' + ((inst.stderr || inst.error || inst2.error || '').slice(0, 200)));
      return false;
    }
  }
  const again = await kaggle(['--version'], { timeout: 30000 }).catch(() => null);
  return !!(again && again.ok);
}

/** Kernel slug rules: lowercase alnum + dashes, <= 50 chars, must start alnum. */
function buildSlug(jobId, modality, shard) {
  const base = String(jobId).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 26);
  return ('rk-' + base + '-' + modality + '-s' + shard).replace(/-+/g, '-').slice(0, 50).replace(/^-+/, '');
}

/** Classify `kaggle kernels status` output. */
function parseStatus(stdout, stderr, code) {
  const raw = ((stdout || '') + ' ' + (stderr || '')).toLowerCase();
  if (code !== 0 && /not found|404|does not exist|no such/i.test(raw)) return 'notfound';
  if (/cancel/i.test(raw)) return 'cancel';
  if (/error|failed/i.test(raw)) return 'error';
  if (/complete/i.test(raw)) return 'complete';
  if (/run|execut|queue|unknown|pending|starting/i.test(raw)) return 'running';
  return code === 0 ? 'running' : 'notfound';
}

/** Probe a kernel. -> { status: 'complete'|'running'|'error'|'cancel'|'notfound' } */
async function kernelStatus(ref) {
  const r = await kaggle(['kernels', 'status', ref], { timeout: 60000 });
  return { status: parseStatus(r.stdout, r.stderr, r.code), raw: (r.stdout || r.stderr || '').trim().slice(0, 400) };
}

/** True when the kernel exists on the account (any status incl. errored). */
async function kernelExists(ref) {
  const s = await kernelStatus(ref);
  return s.status !== 'notfound';
}

/**
 * Push a kernel dir (kernel-metadata.json + notebook) to Kaggle. Kaggle starts
 * running it immediately (kaggle kernels push auto-runs). Pins the T4 x2
 * accelerator when the CLI supports --accelerator; falls back to a plain push.
 * Returns { ref, version }.
 */
async function pushKernel(dir, { ref, accelerator = true } = {}) {
  let r = await kaggle(['kernels', 'push', '-p', dir].concat(accelerator ? ['--accelerator', 'NvidiaTeslaT4'] : []), { timeout: 180000 });
  if (!r.ok && /accelerator|unrecognized|unknown argument|usage:|no such option/i.test((r.stderr || '') + (r.stdout || ''))) {
    // older CLI without --accelerator: T4 x2 is the default GPU anyway
    r = await kaggle(['kernels', 'push', '-p', dir], { timeout: 180000 });
  }
  if (!r.ok) {
    throw new Error('kaggle push failed: ' + String(r.stderr || r.stdout || r.error || '').trim().slice(0, 400));
  }
  const out = (r.stdout || '') + (r.stderr || '');
  const ver = /version\s*#?(\d+)/i.exec(out);
  return { ref, version: ver ? parseInt(ver[1], 10) : null, raw: out.trim() };
}

/** Download all output files of a kernel run into destDir. Returns file paths. */
async function pullOutput(ref, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const r = await kaggle(['kernels', 'output', ref, '-p', destDir, '-o'], { timeout: 600000 });
  if (!r.ok) {
    throw new Error('kaggle output download failed: ' + String(r.stderr || r.stdout || r.error || '').trim().slice(0, 400));
  }
  const before = new Set((fs.readdirSync(destDir)));
  return (fs.readdirSync(destDir) || [])
    .filter((f) => before.has(f))
    .map((f) => path.join(destDir, f))
    .filter((f) => fs.existsSync(f) && fs.statSync(f).isFile());
}

function kernelUrl(ref) {
  return 'https://www.kaggle.com/code/' + ref;
}

module.exports = {
  kaggleConfig, farmAvailable, ensureKaggle, kaggle,
  buildSlug, parseStatus, kernelStatus, kernelExists, pushKernel, pullOutput, kernelUrl
};
