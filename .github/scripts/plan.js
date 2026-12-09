#!/usr/bin/env node
'use strict';

/**
 * plan.js — lists pending render jobs for the matrix.
 * Reads queue/*.json from the checkout, validates ids, optionally filters to a
 * single JOB_ID, caps to LIMIT (default 100) and prints a JSON array:
 *   [{"id":"rk-..."}, ...]
 */

const fs = require('fs');
const path = require('path');

const queueDir = path.join(process.cwd(), 'queue');
const jobIdFilter = (process.env.JOB_ID || '').trim();
let limit = parseInt(process.env.LIMIT || '100', 10);
if (!isFinite(limit) || limit < 1) limit = 100;
limit = Math.min(limit, 100);

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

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
  try {
    const job = JSON.parse(fs.readFileSync(path.join(queueDir, f), 'utf8'));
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
  out.push({ id });
  if (out.length >= limit) break;
}

console.log(JSON.stringify(out));
