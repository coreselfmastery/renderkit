#!/usr/bin/env node
'use strict';

/**
 * farm/warm.js — v13 (F7): pre-warm the Kaggle kernel lanes.
 *
 * Cold start was 18.4 min (notebook container install + T4 session boot); a
 * warmed lane answers in ~2.4 min. This pushes ONE tiny kernel per modality
 * through the SAME buildKernel pipeline (identical container image, model
 * mounts and pip layers as the real kernels), waits for it to settle, then
 * deletes the session (DeleteKernel — the v12.8 session-leak fix) so the warm
 * layers stay in Kaggle's cache without holding a GPU slot.
 *
 *   node farm/warm.js [--modalities image,sfx,bgm] [--dry]
 *
 * Run by .github/workflows/farm-warm.yml (cron, only when creds exist), and
 * safe by hand. Doubles as the F8 regression check: every session this script
 * pushes must be gone before exit.
 */

const fs = require('fs');
const path = require('path');
const { buildKernel, buildSfxNotebook } = require('./notebooks');
const { kaggleConfig, ensureKaggle, resolveUsername, kernelStatus, pushKernel, restDeleteKernel, kernelExists } = require('./kaggle');

async function main() {
  const argv = process.argv.slice(2);
  const dry = argv.includes('--dry');
  const mIdx = argv.indexOf('--modalities');
  const modalities = mIdx >= 0 && argv[mIdx + 1] ? argv[mIdx + 1].split(',').map((m) => m.trim()).filter(Boolean) : ['image', 'sfx', 'bgm'];
  const log = (m) => console.log('[rk-farm-warm] ' + m);

  const creds = kaggleConfig();
  if (!creds) { log('no Kaggle credentials — nothing to warm (keyless tier)'); return 0; }
  if (!creds.username && creds.token) {
    const uname = await resolveUsername(creds);
    if (!uname) { log('could not resolve username — aborting'); return 1; }
    creds.username = uname;
  }
  if (!(await ensureKaggle(log))) { log('kaggle CLI unavailable'); return 1; }
  log('arming warm lanes: ' + modalities.join(', ') + (dry ? ' (dry run)' : ''));

  let warmed = 0, leaked = 0;
  for (const modality of modalities) {
    // one trivial task keeps the notebook identical to production shape
    const tasks = modality === 'image'
      ? [{ id: 'warm', prompt: 'a single dark blue gradient', count: 1, w: 256, h: 256 }]
      : modality === 'sfx'
        ? [{ id: 'warm', prompt: 'soft click', seconds: 1 }]
        : [{ id: 'warm', prompt: 'calm ambient pad', seconds: 10 }];
    const jobId = 'rk-warm-' + modality + '-' + Date.now().toString(36);
    const kernel = buildKernel({ jobId, modality, shard: 0, tasks, username: creds.username });
    const dir = path.join('.rk-warm', kernel.slug);
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, content] of Object.entries(kernel.files)) fs.writeFileSync(path.join(dir, name), content);
    if (dry) { log('DRY: would push ' + kernel.ref); continue; }
    try {
      const r = await pushKernel(dir, { ref: kernel.ref, token: creds.token || null, timeoutMs: 10 * 60 * 1000 });
      const actualRef = (r && r.actualRef) || kernel.ref;
      log('pushed warm kernel ' + actualRef);
      const t0 = Date.now();
      for (;;) {
        await new Promise((res) => setTimeout(res, 6000));
        const st = await kernelStatus(actualRef, { creds });
        const state = String((st && (st.status || st.state)) || '').toLowerCase();
        if (/complete|done|error|cancel|fail|notfound/.test(state) || Date.now() - t0 > 20 * 60 * 1000) {
          log('lane ' + modality + ' settled: ' + (state || 'timeout') + ' in ' + Math.round((Date.now() - t0) / 1000) + 's');
          break;
        }
      }
      // F8 invariant: DELETE the session — warm layers persist in the registry
      try {
        const d = await restDeleteKernel(creds, actualRef);
        if (d && d.ok) log('deleted warm session ' + actualRef + ' (slot freed, layers cached)');
        else { leaked++; log('WARNING DeleteKernel not ok for ' + actualRef + ' — ' + (d && d.error || 'unknown') + ' (run farm/kaggle-cleanup.js)'); }
      } catch (e) {
        leaked++;
        log('WARNING DeleteKernel threw for ' + actualRef + ' — ' + String(e.message || e).slice(0, 160));
      }
      warmed++;
    } catch (e) {
      log('warm push failed for ' + modality + ': ' + String(e.message || e).slice(0, 160));
    }
  }
  log('done: ' + warmed + '/' + modalities.length + ' lane(s) warmed' + (leaked ? ' — ' + leaked + ' LEAKED SESSION(S) — investigate F8' : ' — no session leaks'));
  return leaked ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code || 0)).catch((e) => { console.error('[rk-farm-warm] fatal: ' + (e.message || e)); process.exit(1); });
}
module.exports = { main };
