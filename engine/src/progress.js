'use strict';

/**
 * progress.js — RenderKit v3 live render progress.
 *
 * run-job.js reports stage/percent through this module. The file lands in the
 * job's out dir; when the workflow provides RK_PROGRESS_REPO + GITHUB_TOKEN,
 * it is ALSO committed to progress/<id>.json in the repo via the Contents API,
 * so the GUI (or any agent polling the public repo) sees live progress:
 * stage, percent, frames, minutes rendered, workers, ETA. Throttled to real
 * changes (min 5% capture steps or stage changes).
 */

const fs = require('fs');
const path = require('path');

const API = 'https://api.github.com';

function createProgress({ jobId, outDir, upload, log }) {
  // upload = { repo, runId, token } | null
  let lastSent = null;
  let lastPctSent = -100;
  let sha = null;
  const filePath = path.join(outDir, 'progress.json');

  async function putRemote(state) {
    if (!upload || !upload.repo || !upload.token) return;
    const body = { message: 'renderkit: progress ' + jobId + ' — ' + state.stage + ' ' + Math.round(state.percent) + '%', content: Buffer.from(JSON.stringify(state, null, 2)).toString('base64') };
    if (sha) body.sha = sha;
    try {
      const res = await fetch(API + '/repos/' + upload.repo + '/contents/progress/' + jobId + '.json', {
        method: 'PUT',
        headers: {
          'Authorization': 'Bearer ' + upload.token,
          'Accept': 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'renderkit-progress'
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000)
      });
      if (res.ok) {
        const j = await res.json();
        sha = j.content && j.content.sha;
      } else if (res.status === 404 || res.status === 409) {
        // remote file vanished (finalize cleaned up) or sha stale: retry fresh once
        sha = null;
      }
    } catch (e) { /* transient network — progress is best-effort */ }
  }

  async function report(stage, extra) {
    const state = Object.assign({
      id: jobId,
      stage,                     // prepare | media | capture | compose | thumbs | done | failed
      percent: 0,
      updatedAt: new Date().toISOString()
    }, extra || {});
    try { fs.writeFileSync(filePath, JSON.stringify(state, null, 2)); } catch (e) {}
    // throttle remote PUTs: stage change, or >=5% capture progress, or done/failed
    const force = ['done', 'failed', 'compose', 'thumbs', 'media', 'prepare'].indexOf(stage) >= 0;
    const pct = Number(state.percent) || 0;
    if (!force && pct - lastPctSent < 5 && stage === lastSent) return;
    lastSent = stage;
    if (stage === 'capture') lastPctSent = pct;
    await putRemote(state);
    if (upload) log('progress: ' + stage + ' ' + Math.round(pct) + '%');
  }

  return { report, filePath };
}

module.exports = { createProgress };
