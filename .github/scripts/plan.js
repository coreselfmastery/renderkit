#!/usr/bin/env node
'use strict';

/**
 * plan.js — lists pending render jobs for the render matrix. (v5)
 * Reads queue/*.json from the checkout, validates ids, optionally filters to a
 * single JOB_ID, caps to LIMIT (default 100) and prints a JSON array:
 *   [{"id":"rk-..."}]
 * or, for long jobs with engine.chunked = N, a per-chunk fan-out:
 *   [{"id":"long-1","chunk":0,"chunks":4},{"id":"long-1","chunk":1,"chunks":4}, ...]
 *
 * v5 chunked long-form: videos >= ~10 min with engine.chunked set are split
 * across N parallel runners (each renders one time-slice segment); the stitch
 * job in render.yml concats + composes + publishes the final video.
 */

const fs = require('fs');
const path = require('path');

const queueDir = path.join(process.cwd(), 'queue');
const jobIdFilter = (process.env.JOB_ID || '').trim();
let limit = parseInt(process.env.LIMIT || '100', 10);
if (!isFinite(limit) || limit < 1) limit = 100;
limit = Math.min(limit, 100);

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function parseDur(v) {
  if (v == null) return 0;
  if (typeof v === 'number' && isFinite(v)) return v;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const clock = /^(\d{1,3}):(\d{1,2})(?::(\d{1,2}))?$/.exec(s);
  if (clock) {
    const a = +clock[1], b = +clock[2], c = clock[3] != null ? +clock[3] : null;
    return c != null ? a * 3600 + b * 60 + c : a * 60 + b;
  }
  const m = /(\d+(?:\.\d+)?)\s*(m|min|s|sec|h|hr)/i.exec(s);
  if (m) {
    const n = +m[1], u = m[2].toLowerCase();
    return n * (u[0] === 'h' ? 3600 : u[0] === 'm' ? 60 : 1);
  }
  return 0;
}

let files = [];
try {
  files = fs.readdirSync(queueDir).filter((f) => f.endsWith('.json')).sort();
} catch (e) {
  console.log('[]');
  process.exit(0);
}

const out = [];
for (const f of files) {
  let id = null;
  let job = null;
  try {
    job = JSON.parse(fs.readFileSync(path.join(queueDir, f), 'utf8'));
    id = typeof job.id === 'string' ? job.id : null;
  } catch (e) {
    console.error('[plan] unparseable job file skipped: ' + f + ' (' + e.message + ')');
    continue;
  }
  if (!id) id = f.replace(/\.json$/, '');
  if (!ID_RE.test(id)) {
    console.error('[plan] invalid id skipped: ' + JSON.stringify(id));
    continue;
  }
  if (jobIdFilter && id !== jobIdFilter) continue;

  // ---- v5: chunked long-form fan-out ---------------------------------
  const eng = (job && job.engine) || {};
  const chunks = Math.max(2, Math.min(10, Number(eng.chunked) || 0));
  const dur = parseDur(job && job.duration);
  if (chunks >= 2 && dur >= 600) {
    for (let c = 0; c < chunks; c++) {
      out.push({ id, chunk: c, chunks });
      if (out.length >= limit) break;
    }
  } else {
    out.push({ id });
  }
  if (out.length >= limit) break;
}

console.log(JSON.stringify(out));
