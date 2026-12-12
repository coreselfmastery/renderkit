#!/usr/bin/env node
/**
 * kaggle-cleanup.js — free stuck Kaggle GPU sessions (workflow_dispatch).
 *
 * Kaggle free accounts allow 2 concurrent GPU sessions (running OR queued).
 * The v12.7 e2e-1 run leaked sessions: kernels were pushed successfully
 * (sessions allocated) but the poll failed on a garbage ref, so nobody
 * freed them — every later farm job hit "Maximum batch GPU session count
 * of 2 reached" for hours.
 *
 * Kaggle has no public cancel API (kaggle-cli#1169), but pushing a NEW
 * VERSION of the same kernel slug with a no-op CPU notebook ends the
 * previous version's session — the GPU slot frees seconds later.
 *
 * Usage (in .github/workflows/kaggle-cleanup.yml):
 *   node farm/kaggle-cleanup.js corethrive/rk-foo-i0-abc,corethrive/rk-foo-s0-def
 * No args -> cancel the known e2e-1 orphans (the leak that started this).
 */
'use strict';

const { kaggleConfig, resolveUsername, kernelStatus, cancelKernel } = require('./kaggle');

async function main() {
  const argRefs = String(process.argv[2] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ORPHANS = [
    'corethrive/rk-rk-cf-kaggle-e2e-1-i0-b30ac6',
    'corethrive/rk-rk-cf-kaggle-e2e-1-s0-e33002',
    'corethrive/rk-rk-cf-kaggle-e2e-1-b0-d81f4d',
    'corethrive/rk-rk-cf-kaggle-e2e-1-b0-d9f939'
  ];
  const refs = argRefs.length ? argRefs : ORPHANS;
  const creds = kaggleConfig();
  if (!creds || !(creds.token || (creds.username && creds.key))) {
    console.error('no Kaggle credentials — nothing to do');
    process.exit(1);
  }
  if (!creds.username && creds.token) creds.username = await resolveUsername(creds);
  console.log('cleanup account:', creds.username, '| targets:', refs.length);
  for (const ref of refs) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(ref)) { console.log('skip bad ref:', ref); continue; }
    const st = await kernelStatus(ref, creds).catch(() => ({ status: 'error' }));
    console.log(ref, '-> current status:', st.status);
    const c = await cancelKernel(creds, ref);
    console.log('  cancel push:', c.ok ? 'ok (no-op CPU version — session freed)' : 'failed: ' + (c.error || ('HTTP ' + c.status)));
  }
  console.log('cleanup done — GPU slots free up within seconds');
}

main().catch((e) => { console.error(e && e.message ? e.message : e); process.exit(1); });
