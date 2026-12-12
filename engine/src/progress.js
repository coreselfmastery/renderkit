'use strict';

/**
 * progress.js — RenderKit v10 live render progress.
 *
 * run-job.js reports stage/percent through this module. The file lands in the
 * job's out dir; when the workflow provides RK_PROGRESS_REPO + GITHUB_TOKEN,
 * it is ALSO committed to progress/<id>.json in the repo via the Contents API,
 * so the GUI (or any agent polling the public repo) sees live progress.
 *
 * v10 visibility upgrades ("we want to SEE the progress"):
 *   - capture MILESTONES every 10% (10..90) instead of 25/50/75 — a 20-runner
 *     sweep still makes a sane number of commits because remote PUTs are
 *     throttled to one per 25s per job (stage changes always push immediately)
 *   - 'farm' stage notes are pushed whenever the NOTE changes (kernel
 *     push/poll/done/queue counts from the Kaggle farm), min 15s apart — you
 *     watch each T4x2 notebook land, run and complete
 *   - every state carries { stage, percent, note, framesDone, framesTotal,
 *     minutesRendered, etaSec, seconds } so the GUI renders a real progress bar
 *
 * v4 throttling logic kept: 20 parallel runners used to fight over git push
 * locks with ~15 progress commits per job; now a job makes ~6-10 commits.
 */

const fs = require('fs');
const path = require('path');

const API = 'https://api.github.com';
const MILESTONES = [10, 20, 30, 40, 50, 60, 70, 80, 90];
const CAPTURE_MIN_INTERVAL_MS = 25000;  // milestone PUTs, per job
const FARM_MIN_INTERVAL_MS = 15000;     // farm note changes, per job

function createProgress({ jobId, outDir, upload, log }) {
  // upload = { repo, runId, token } | null
  let lastSent = null;
  let lastNote = null;
  let lastMilestone = -1;
  let lastRemoteAt = 0;
  let sha = null;
  let claimedRunId = null; // v11 (H8): plan.js's claim runId must survive every PUT
  let claimedAt = null;    // v12.6: the claim timestamp survives too — done.renderSec is measured from it
  const filePath = path.join(outDir, 'progress.json');

  async function putRemote(state) {
    if (!upload || !upload.repo || !upload.token) return;
    // v10 FIX: plan.js pre-creates progress/<id>.json ("claimed") BEFORE the
    // engine first PUT — the Contents API then rejects a sha-less PUT with a
    // silent 422 and live progress NEVER lands (v9 only ever published the
    // final state via finalize.js). Resolve the current blob sha up front.
    if (!sha) {
      try {
        const g = await fetch(API + '/repos/' + upload.repo + '/contents/progress/' + jobId + '.json', {
          headers: {
            'Authorization': 'Bearer ' + upload.token,
            'Accept': 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'renderkit-progress'
          },
          signal: AbortSignal.timeout(15000)
        });
        if (g.ok) {
          const jg = await g.json();
          sha = jg.sha;
          // v11 (H8): v10 rewrote progress/<id>.json wholesale WITHOUT the runId
          // plan.js claimed with — the sweep's 45-min active-run guard could never
          // see a claim it respected, so any render >30 min got re-claimed and
          // re-rendered by the cron sweep. The claim now survives every PUT.
          try {
            const prev = JSON.parse(Buffer.from(jg.content || '', 'base64').toString('utf8'));
            if (prev && prev.runId) claimedRunId = prev.runId;
            if (prev && prev.claimedAt) claimedAt = prev.claimedAt; // v12.6
          } catch (e) {}
        }
      } catch (e) { /* network — try the sha-less PUT (file may not exist yet) */ }
    }
    // preserve the plan.js claim (or the env-provided run id) on every write
    const payload = Object.assign({}, state);
    if (!payload.runId) payload.runId = claimedRunId || (upload && upload.runId) || undefined;
    if (!payload.claimedAt && claimedAt) payload.claimedAt = claimedAt; // v12.6: render wall-clock start line
    const body = { message: 'renderkit: progress ' + jobId + ' — ' + state.stage + ' ' + Math.round(state.percent) + '%', content: Buffer.from(JSON.stringify(payload, null, 2)).toString('base64') };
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
      } else if (res.status === 404 || res.status === 409 || res.status === 422) {
        // remote file vanished (finalize cleaned up) or sha stale: retry fresh once
        sha = null;
      }
    } catch (e) { /* transient network — progress is best-effort */ }
  }

  async function report(stage, extra) {
    const started = createProgress._t0 || (createProgress._t0 = Date.now());
    const state = Object.assign({
      id: jobId,
      stage,                     // prepare | farm | speech | media | capture | compose | qa | thumbs | publish | done | failed
      percent: 0,
      updatedAt: new Date().toISOString()
    }, extra || {});
    // v10: live ETA on capture progress
    // v11 (M36): run-job passes the REAL minutesRendered — this block used to
    // clobber it with a 0..1 ratio, so done files carried 'minutesRendered: 0.87'.
    if (state.framesDone && state.framesTotal) {
      state.progressFraction = Math.round((state.framesDone / (state.framesTotal || 1)) * 1000) / 1000;
    }
    const elapsed = (Date.now() - started) / 1000;
    if (state.percent > 3 && elapsed > 5) {
      state.etaSec = Math.max(0, Math.round(elapsed * (100 / Math.max(1, state.percent)) - elapsed));
    }
    state.seconds = Math.round(elapsed);
    try { fs.writeFileSync(filePath, JSON.stringify(state, null, 2)); } catch (e) {}
    const pct = Number(state.percent) || 0;
    const now = Date.now();
    const forcedStages = ['done', 'failed', 'compose', 'thumbs', 'qa', 'publish', 'media', 'prepare', 'speech'];
    if (forcedStages.indexOf(stage) >= 0) {
      lastSent = stage;
      lastRemoteAt = now;
      await putRemote(state);
      if (upload) log('progress: ' + stage + ' ' + Math.round(pct) + '%');
      return;
    }
    if (stage === 'farm') {
      // v10: farm notes are stream-like — push whenever the note CHANGES
      // (throttled to one per 15s so 20 parallel runners stay lock-friendly)
      const note = String(state.note || '');
      if (stage !== lastSent || (note && note !== lastNote && now - lastRemoteAt >= FARM_MIN_INTERVAL_MS)) {
        lastSent = stage;
        lastNote = note;
        lastRemoteAt = now;
        await putRemote(state);
        if (upload) log('progress: farm — ' + note.slice(0, 90));
      }
      return;
    }
    if (stage !== lastSent) {
      lastSent = stage;
      lastNote = null;
      lastMilestone = -1;
      lastRemoteAt = now;
      await putRemote(state);
      if (upload) log('progress: ' + stage + ' ' + Math.round(pct) + '%');
      return;
    }
    // capture stage: milestone commits every 10% (v10), 25s throttled
    const ms = MILESTONES.find((m) => pct >= m && lastMilestone < m);
    if (ms != null && now - lastRemoteAt >= CAPTURE_MIN_INTERVAL_MS) {
      lastMilestone = ms;
      lastRemoteAt = now;
      await putRemote(state);
      if (upload) log('progress: capture ' + Math.round(pct) + '% (milestone ' + ms + '%)');
    }
  }

  return {
    report,
    filePath,
    /** v13 (B5): the plan.js claim timestamp this instance has seen (if any) —
     * lets callers report claim→release renderSec even when publish is off. */
    claimedAt: () => claimedAt || null
  };
}

module.exports = { createProgress };
