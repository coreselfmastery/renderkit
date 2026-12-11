#!/usr/bin/env node
'use strict';

/**
 * diversity-check.js — v12.4 CI diversity gate (Phase 4 #31).
 *
 * The creative layer only pays off if the fleet's OUTPUTS don't converge to
 * the same video. This gate measures structural similarity across all job
 * files in queue/ + examples/ (the fleet's collective brief) and FAILS the
 * build when they drift too close together:
 *
 *   fingerprint = set( track types used, sfx names, bgm src, aspect, format,
 *                       fps bucket, duration bucket, look tokens, palette,
 *                       caption style, kinetic style )
 *   similarity   = mean pairwise Jaccard(fingerprintA, fingerprintB)
 *   PASS          = mean similarity < 0.55   (diversity > 0.45)
 *
 * The point is a floor, not a ceiling: nothing here caps how good a single
 * video can look — it just refuses "everything is the same video in
 * different fonts". 0.31 is the hard floor called out in the v12 DoD
 * (similarity 0.69 fails LOUDLY); 0.55 is the day-to-day gate.
 */
const fs = require('fs');
const path = require('path');

const MAX_MEAN_SIMILARITY = 0.55;
const HARD_FLOOR_SIMILARITY = 0.69; // above this, exit 2 with a loud message

function fingerprint(job) {
  const s = new Set();
  const tl = (job.timeline && job.timeline.tracks) || [];
  for (const t of tl) if (t && t.type) s.add('track:' + t.type);
  const a = job.audio || {};
  for (const t of a.sfx || []) if (t && t.src) s.add('sfx:' + String(t.src).replace(/^sfx:/i, ''));
  for (const t of a.bgm || []) if (t && t.src) s.add('bgm:' + String(t.src).replace(/^bgm:/i, ''));
  for (const t of a.vo || []) if (t && t.voice) s.add('voice:' + t.voice);
  const out = job.output || {};
  if (out.aspect) s.add('aspect:' + out.aspect);
  if (out.format) s.add('format:' + out.format);
  if (out.fps) s.add('fps:' + (out.fps > 40 ? 'hi' : out.fps > 20 ? 'mid' : 'lo'));
  const d = Number(job.duration);
  if (Number.isFinite(d)) s.add('dur:' + (d <= 15 ? 's' : d <= 60 ? 'm' : d <= 300 ? 'l' : 'xl'));
  if (job.captionsStyle && job.captionsStyle.style) s.add('caps:' + job.captionsStyle.style);
  if (job.look) for (const [k, v] of Object.entries(job.look)) s.add('look:' + k + ':' + v);
  if (job.kind === 'graphic' || out.kind === 'graphic') s.add('graphic');
  if (job.html) s.add('html-job');
  if (job.farm) s.add('farm');
  return s;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function main() {
  const jobs = [];
  for (const dir of ['queue', 'examples']) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch (e) { continue; }
    for (const f of files) {
      try {
        const job = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (job && typeof job === 'object' && (job.timeline || job.html || job.htmlUrl)) {
          jobs.push({ name: dir + '/' + f, fp: fingerprint(job) });
        }
      } catch (e) { /* ci-test's ajv gate reports bad json separately */ }
    }
  }
  if (jobs.length < 2) {
    console.log('diversity: fewer than 2 comparable jobs — skip (nothing to compare)');
    return 0;
  }
  let sum = 0, pairs = 0, worst = { sim: -1, a: '', b: '' };
  for (let i = 0; i < jobs.length; i++) {
    for (let j = i + 1; j < jobs.length; j++) {
      const sim = jaccard(jobs[i].fp, jobs[j].fp);
      sum += sim;
      pairs++;
      if (sim > worst.sim) worst = { sim, a: jobs[i].name, b: jobs[j].name };
    }
  }
  const mean = pairs ? sum / pairs : 0;
  const diversity = 1 - mean;
  console.log('diversity: ' + jobs.length + ' jobs · ' + pairs + ' pairs · mean similarity ' + mean.toFixed(3) +
    ' · diversity ' + diversity.toFixed(3) + ' (gate: similarity < ' + MAX_MEAN_SIMILARITY + ')');
  console.log('  most-alike pair: ' + worst.a + ' ~ ' + worst.b + ' (' + worst.sim.toFixed(2) + ')');
  if (mean >= HARD_FLOOR_SIMILARITY) {
    console.error('diversity: HARD FLOOR BREACH — mean similarity ' + mean.toFixed(3) + ' >= ' + HARD_FLOOR_SIMILARITY +
      '. The fleet is converging on one video. Rotate look tokens / recipes / sfx sets before submitting more.');
    process.exit(2);
  }
  if (mean >= MAX_MEAN_SIMILARITY) {
    console.error('diversity: FAIL — mean similarity ' + mean.toFixed(3) + ' >= ' + MAX_MEAN_SIMILARITY +
      '. Vary aspects, sfx names, look tokens, durations, or caption styles across jobs.');
    process.exit(1);
  }
  console.log('diversity: PASS');
  return 0;
}

process.exit(main());
