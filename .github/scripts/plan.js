#!/usr/bin/env node
'use strict';
/**
 * plan.js — v8 instant-parallel, zero-queue, zero-collision job planner.
 *
 * - On `push` to queue/**: plans ONLY the queue/*.json files touched in that
 *   commit (so committing a new job starts immediately in its own workflow run
 *   without touching or cancelling already-running jobs).
 * - On `repository_dispatch` / `workflow_dispatch` with JOB_ID: plans only JOB_ID.
 * - On `schedule` / empty dispatch: sweeps pending queue/*.json files.
 * - Deduplicates via live GitHub API checks (done/, failed/, progress/ + active
 *   workflow run check) and atomically claims each job in progress/<id>.json
 *   before returning the matrix so concurrent runs never double-render.
 */
const fs = require('fs');
const path = require('path');

const queueDir = path.join(process.cwd(), 'queue');
const jobIdFilter = (process.env.JOB_ID || '').trim();
let limit = parseInt(process.env.LIMIT || '50', 10);
if (!isFinite(limit) || limit < 1) limit = 100;
limit = Math.min(limit, 100);

const REPO = process.env.GITHUB_REPOSITORY || '';
const TOKEN = process.env.GH_TOKEN || '';
const EVENT = process.env.GITHUB_EVENT_NAME || '';
const SHA = process.env.GITHUB_SHA || '';
const RUN_ID = process.env.RUN_ID || '';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// v11 (H10): ONE duration parser — the engine's. v10's local regex disagreed
// ('2m 30s' = 120s here vs 150s in the engine; '1h 30m' = 3600 vs 5400), so the
// chunk gate evaluated a different duration than the renderer.
const { parseDuration } = require('../../engine/src/util');
function parseDur(v) {
  try {
    if (v == null || v === '') return 0;
    if (typeof v === 'string' && v.trim().toLowerCase() === 'auto') return 0;
    return parseDuration(v);
  } catch (e) { return 0; }
}

async function gh(apiPath, init = {}) {
  if (!TOKEN || !REPO) return null;
  const res = await fetch('https://api.github.com' + apiPath, {
    ...init,
    headers: {
      'Authorization': 'Bearer ' + TOKEN,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'renderkit-plan-v11',
      ...(init.headers || {})
    }
  });
  if (res.status === 404) return null;
  if (res.status === 409) throw Object.assign(new Error('409'), { conflict: true });
  if (!res.ok) return null;
  return res.json();
}

/* v11 (C4): an unparseable queue file is a dead letter the agent can never see.
 * Write failed/<name>.json + open an issue so the submission surfaces loudly. */
async function reportBadJob(file, err) {
  const id = file.replace(/\.json$/, '');
  console.error('[plan] unparseable job file: ' + file + ' (' + err.message + ')');
  try {
    const body = {
      message: 'renderkit: failed ' + id + ' (unparseable queue file)',
      content: Buffer.from(JSON.stringify({
        id,
        stage: 'failed',
        error: 'queue file is not valid JSON: ' + err.message,
        file: 'queue/' + file,
        updatedAt: new Date().toISOString()
      }, null, 2)).toString('base64')
    };
    const prev = await gh('/repos/' + REPO + '/contents/failed/' + encodeURIComponent(id) + '.json');
    if (prev) body.sha = prev.sha;
    await gh('/repos/' + REPO + '/contents/failed/' + encodeURIComponent(id) + '.json', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    await gh('/repos/' + REPO + '/issues', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'RenderKit job ' + id + ' failed preflight: corrupt JSON',
        body: 'queue/' + file + ' is not valid JSON and can never render.\n\nParse error: ' + err.message + '\n\n(reported automatically by plan.js v11)',
        labels: ['renderkit', 'auto']
      })
    });
  } catch (e) {
    console.error('[plan] bad-job report partially failed: ' + e.message);
  }
}

async function getCommitQueueFiles() {
  if (EVENT !== 'push' || !SHA || !TOKEN || !REPO) return null;
  // v11 (C5): read the push event payload — a multi-commit push only exposed its
  // HEAD commit's files in v10, so queue files in earlier commits of the push were
  // invisible and never planned. Compare before..after to see ALL changed files.
  let before = null;
  try {
    if (process.env.GITHUB_EVENT_PATH) {
      const ev = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
      before = ev && ev.before && /^[0-9a-f]{40}$/i.test(ev.before) ? ev.before : null;
    }
  } catch (e) { /* fall through to head-commit mode */ }
  if (before) {
    try {
      const cmp = await gh('/repos/' + REPO + '/compare/' + before + '...' + SHA);
      if (cmp && Array.isArray(cmp.files)) {
        const names = cmp.files
          .filter((f) => f.status !== 'removed' && /^queue\/[^/]+\.json$/.test(f.filename))
          .map((f) => path.basename(f.filename));
        if (names.length) return names;
      }
    } catch (e) { /* fall through */ }
  }
  try {
    const c = await gh('/repos/' + REPO + '/commits/' + SHA);
    if (!c || !Array.isArray(c.files)) return null;
    return c.files
      .filter((f) => f.status !== 'removed' && /^queue\/[^/]+\.json$/.test(f.filename))
      .map((f) => path.basename(f.filename));
  } catch (e) {
    return null;
  }
}

async function isRunStillActive(runId) {
  if (!runId || String(runId) === String(RUN_ID)) return false;
  const r = await gh('/repos/' + REPO + '/actions/runs/' + encodeURIComponent(runId));
  if (!r) return false;
  return r.status === 'in_progress' || r.status === 'queued' || r.status === 'pending' || r.status === 'waiting';
}

async function claimJob(id) {
  if (!TOKEN || !REPO) return true; // offline/local dry-run
  // Skip if already done or failed
  const doneFile = await gh('/repos/' + REPO + '/contents/done/' + encodeURIComponent(id) + '.json');
  if (doneFile) {
    console.error('[plan] already in done/: ' + id);
    return false;
  }
  const failFile = await gh('/repos/' + REPO + '/contents/failed/' + encodeURIComponent(id) + '.json');
  if (failFile) {
    console.error('[plan] already in failed/: ' + id);
    return false;
  }

  const progPath = '/repos/' + REPO + '/contents/progress/' + encodeURIComponent(id) + '.json';
  const existing = await gh(progPath);
  let sha;
  if (existing && existing.content) {
    sha = existing.sha;
    try {
      const p = JSON.parse(Buffer.from(existing.content, 'base64').toString('utf8'));
      const ageMs = Date.now() - (new Date(p.updatedAt || 0).getTime() || 0);
      if (p.runId && String(p.runId) !== String(RUN_ID) && ageMs < 45 * 60 * 1000) {
        if (await isRunStillActive(p.runId)) {
          console.error('[plan] job ' + id + ' already claimed by active run #' + p.runId);
          return false;
        }
      }
    } catch (e) { /* overwrite corrupt progress */ }
  }

  const payload = {
    id,
    stage: 'claimed',
    percent: 2,
    runId: RUN_ID || null,
    // v12.6: videos count time — the render wall clock starts HERE (the
    // claim is the farm's real start line; done.renderSec is measured from it)
    claimedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  // v11 (H7): the claim is only real when the PUT returns 200/201 — v10 never
  // checked the result, so two runs racing the same job BOTH believed they owned
  // it and rendered duplicates.
  const putClaim = async (withSha) => {
    const body = {
      message: 'renderkit: claim ' + id + (RUN_ID ? ' (run #' + RUN_ID + ')' : ''),
      content: Buffer.from(JSON.stringify(payload, null, 2)).toString('base64')
    };
    if (withSha) body.sha = withSha;
    const res = await fetch('https://api.github.com' + progPath, {
      method: 'PUT',
      headers: {
        'Authorization': 'Bearer ' + TOKEN,
        'Accept': 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'renderkit-plan-v11'
      },
      body: JSON.stringify(body)
    });
    return res.status;
  };
  try {
    let status = await putClaim(sha);
    if (status === 422 && sha) status = await putClaim(undefined); // stale sha -> fresh create
    if (status === 200 || status === 201) return true;
    if (status === 409) {
      console.error('[plan] 409 claim race lost for ' + id + ' — another run grabbed it');
      return false;
    }
    console.error('[plan] claim PUT failed for ' + id + ' (HTTP ' + status + ') — NOT claiming');
    return false;
  } catch (e) {
    // network error: the claim state is UNKNOWN — refuse rather than double-render
    console.error('[plan] claim network error for ' + id + ' (' + e.message + ') — NOT claiming');
    return false;
  }
}

(async () => {
  let files = [];
  try {
    files = fs.readdirSync(queueDir).filter((f) => f.endsWith('.json')).sort();
  } catch (e) {
    console.log('[]');
    process.exit(0);
  }

  // v10.1: sweep ALL pending queue/*.json files on any trigger (push/dispatch/schedule) for maximum parallel batch throughput up to limit

  const out = [];
  for (const f of files) {
    let id = null;
    let job = null;
    try {
      job = JSON.parse(fs.readFileSync(path.join(queueDir, f), 'utf8'));
      id = typeof job.id === 'string' ? job.id : null;
    } catch (e) {
      await reportBadJob(f, e); // v11 (C4): corrupt queue files become visible failures
      continue;
    }
    if (!id) id = f.replace(/\.json$/, '');
    if (!ID_RE.test(id)) {
      console.error('[plan] invalid id skipped: ' + JSON.stringify(id));
      continue;
    }
    if (jobIdFilter && id !== jobIdFilter) continue;

    // Atomically claim job so concurrent runs never duplicate work
    const claimed = await claimJob(id);
    if (!claimed) continue;

    // Chunked long-form fan-out (v12.6): EVERY job >= 120s drives the FULL
    // 20-runner farm — always. v12.4 auto-chunked at ~60s of video per chunk,
    // so a 6-minute reel only ever woke 6 of 20 runners and a 100-min bench
    // hogged 20 runners x 5 sequential chunks. v12.6 fans every eligible job
    // out to the GitHub public-repo concurrency cap (20) so the farm runs
    // at full width on reel-sized work (a 3-min reel = 20 x 9s chunks) and
    // long-form alike. Explicit engine.chunked (2..20) still wins;
    // engine.chunked: 1 = single-runner opt-out.
    const eng = (job && job.engine) || {};
    const wantChunks = Number(eng.chunked) || 0;
    const dur = parseDur(job && job.duration);
    const MAX_CHUNKS = 20;
    const autoChunk = dur >= 120 && wantChunks !== 1;
    const chunks = wantChunks >= 2
      ? Math.min(MAX_CHUNKS, wantChunks)
      : (autoChunk ? MAX_CHUNKS : 0);
    // v13 (F3): short-form lane — jobs <= 60s render on a WARM bare runner
    // (cached playwright browsers, no container pull): ~4min setup -> ~2min.
    const short = chunks === 0 && dur > 0 && dur <= 60 && eng.shortForm !== false;
    if (chunks >= 2) {
      console.error('[plan] chunked fan-out: ' + id + ' -> ' + chunks + ' runner(s) (' + dur + 's)');
      for (let c = 0; c < chunks; c++) {
        out.push({ id, chunk: c, chunks });
        if (out.length >= limit) break;
      }
    } else if (short) {
      console.error('[plan] short-form lane: ' + id + ' (' + dur + 's -> warm runner, no container)');
      out.push({ id, short: true });
    } else {
      out.push({ id });
    }
    if (out.length >= limit) break;
  }

  // v13 (F3): one combined matrix on stdout (the workflow splits by .short so
  // the container lane never spins up for jobs the warm lane renders in ~2min)
  const shortCount = out.filter((x) => x.short).length;
  console.error('[plan] lanes: ' + (out.length - shortCount) + ' container job(s), ' + shortCount + ' short-form job(s)');
  console.log(JSON.stringify(out));
})();
