#!/usr/bin/env node
/**
 * kaggle-cleanup.js — free stuck Kaggle GPU sessions (workflow_dispatch or CLI).
 *
 * Deletes orphaned/running RenderKit Kaggle kernels (which immediately releases
 * Kaggle's 2-slot batch GPU lock in <2s via DeleteKernel).
 *
 * Usage (in .github/workflows/kaggle-cleanup.yml):
 *   node farm/kaggle-cleanup.js corethrive/rk-foo-i0-abc,corethrive/rk-foo-s0-def
 * No args -> auto-discovers stuck rk-* kernels via ListKernels + repo manifests.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { kaggleConfig, resolveUsername, kernelStatus, cancelKernel, restListKernels, restQuotaStats } = require('./kaggle');

function discoverRepoKernelRefs(username) {
  const refs = new Set();
  for (const dir of ['progress', 'done', 'failed']) {
    try {
      const p = path.join(process.cwd(), dir);
      if (!fs.existsSync(p)) continue;
      for (const f of fs.readdirSync(p)) {
        if (!f.endsWith('.json')) continue;
        try {
          const j = JSON.parse(fs.readFileSync(path.join(p, f), 'utf8'));
          for (const k of ((j.__farm && j.__farm.kernels) || [])) {
            if (k && k.ref && (!username || k.ref.startsWith(username + '/'))) refs.add(k.ref);
          }
        } catch (e) {}
      }
    } catch (e) {}
  }
  return Array.from(refs);
}

async function main() {
  const argRefs = String(process.argv[2] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const creds = kaggleConfig();
  if (!creds || !(creds.token || (creds.username && creds.key))) {
    console.error('no Kaggle credentials — nothing to do');
    process.exit(1);
  }
  if (!creds.username && creds.token) creds.username = await resolveUsername(creds);

  const qBefore = await restQuotaStats(creds).catch(() => null);
  if (qBefore && qBefore.ok) {
    console.log('quota before:', JSON.stringify(qBefore.json.gpuQuota || {}));
  }

  let refs = argRefs;
  let forceAll = argRefs.length > 0;
  if (!refs.length) {
    const discovered = new Set(discoverRepoKernelRefs(creds.username));
    const listed = await restListKernels(creds, { pageSize: 60 }).catch(() => ({ kernels: [] }));
    for (const k of (listed.kernels || [])) {
      const ref = k && (k.ref || (creds.username && k.title && /^rk-/i.test(k.title) ? (creds.username + '/' + k.title) : null));
      if (ref && /^rk-/i.test(ref.split('/')[1] || '')) discovered.add(ref);
    }
    refs = Array.from(discovered);
  }

  console.log('cleanup account:', creds.username, '| candidates:', refs.length, forceAll ? '(explicit)' : '(auto-scan running)');
  let freed = 0;
  for (const ref of refs) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(ref)) { console.log('skip bad ref:', ref); continue; }
    const st = await kernelStatus(ref, { creds }).catch(() => ({ status: 'error' }));
    if (!forceAll && st.status !== 'running') {
      continue;
    }
    console.log(ref, '-> current status:', st.status);
    const c = await cancelKernel(creds, ref);
    if (c.ok) freed++;
    console.log('  cancel/delete:', c.ok ? ('ok (' + (c.method || 'delete') + ')') : 'failed: ' + (c.error || ('HTTP ' + c.status)));
    await new Promise((r) => setTimeout(r, 300));
  }
  console.log('cleanup done — freed:', freed);
}

main().catch((e) => { console.error(e && e.message ? e.message : e); process.exit(1); });
