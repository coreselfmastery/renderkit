'use strict';

/**
 * score.js — v13 the referee (D1). Six observable metrics over a job (no
 * render needed) + a compact fingerprint for the anti-sameness history.
 *
 *   novelty      0..1   distance from the last 50 rendered jobs (creative/history.json)
 *   entropy      0..1   internal variety (devices, palettes, kinetics, sfx, z-planes)
 *   coherence    0..1   timing laws hold (hook, windows, ordering, gaps)
 *   density      0..1   cut cadence inside the 1.5-3.5s mean-shot band (rhythm-scaled)
 *   legibility   0..1   size floor, caption chunks, contrast ratio vs background
 *   continuity   0..1   no >6s static holds, every 6s window has a visual, bgm span
 *
 * Hard gates (verdict 'blocked') fire on: novelty < minNovelty(ambition),
 * coherence < 0.5, legibility < 0.5, text-ratio > 0.7 with >= 4 visuals,
 * zero imagery on a >= 15s timeline. Gates list the exact fix, so an agent can
 * act on them without a human.
 *
 * Determinism: pure function of (job, opts) — no clock, no randomness.
 */

const fs = require('fs');
const path = require('path');

const VISUAL = ['image', 'video', 'text', 'shape', 'counter', 'sticker', 'graphic', 'scene3d'];
const IMAGERY = ['image', 'video', 'graphic', 'scene3d'];
const AMBITION = {
  safe: { minNovelty: 0.22, deviceMin: 2, meanShot: [1.5, 3.5], notes: 'ambition=safe — familiar forms, tight cadence' },
  high: { minNovelty: 0.42, deviceMin: 4, meanShot: [1.2, 2.8], notes: 'ambition=high — novelty target raised, more devices, faster cuts' }
};

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Compact string signature used for history similarity. */
function fingerprintJob(job) {
  const t = job.timeline || {};
  const tracks = (t.tracks || []).filter(Boolean);
  const parts = [];
  parts.push('p:' + (((job.__look && job.__look.tokens && job.__look.tokens.palette) ||
    (job.look && job.look.palette) || (t.background || '')).slice(0, 24)));
  parts.push('t:' + (((job.__look && job.__look.tokens && job.__look.tokens.type) || (job.look && job.look.type) || '')).slice(0, 24));
  parts.push('m:' + (((job.__look && job.__look.tokens && job.__look.tokens.motion) || (job.look && job.look.motion) || '')).slice(0, 24));
  parts.push('x:' + (((job.__look && job.__look.tokens && job.__look.tokens.texture) || (job.look && job.look.texture) || '')).slice(0, 24));
  parts.push('r:' + (((job.__look && job.__look.tokens && job.__look.tokens.rhythm) || (job.look && job.look.rhythm) || '')).slice(0, 24));
  parts.push('s:' + (((job.__look && job.__look.tokens && job.__look.tokens.sound) || (job.look && job.look.sound) || '')).slice(0, 24));
  parts.push('d:' + tracks.map((tr) => tr.type).join(',').slice(0, 200));
  parts.push('k:' + [...new Set(tracks.map((tr) => tr && tr.kinetic).filter(Boolean))].join(',').slice(0, 60));
  parts.push('e:' + [...new Set(tracks.map((tr) => tr && tr.enter && tr.enter.type).filter(Boolean))].join(',').slice(0, 60));
  return parts.join('|');
}

function jaccard(a, b) {
  const A = new Set(String(a).split(/[|,]/));
  const B = new Set(String(b).split(/[|,]/));
  let inter = 0;
  A.forEach((x) => { if (B.has(x)) inter++; });
  const uni = A.size + B.size - inter;
  return uni === 0 ? 0 : inter / uni;
}

/** Load the rolling history. File path first (repo checkout), else opts.history. */
function loadHistory(opts) {
  if (opts && Array.isArray(opts.history)) return opts.history;
  try {
    const p = path.join(__dirname, '..', '..', 'creative', 'history.json');
    if (fs.existsSync(p)) {
      const h = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (h && Array.isArray(h.recent)) return h.recent;
    }
  } catch (e) { /* no history yet — every look is novel */ }
  return [];
}

function lum(hex) {
  let c = String(hex || '').trim();
  const m = /^#([0-9a-f]{6})$/i.exec(c) || /^#([0-9a-f]{3})$/i.exec(c);
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h.split('').map((x) => x + x).join('');
  const [r, g, b] = [0, 2, 4].map((i) => {
    const v = parseInt(h.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrastRatio(a, b) {
  const la = lum(a), lb = lum(b);
  if (la == null || lb == null) return null;
  const hi = Math.max(la, lb), lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

function scoreJob(job, opts) {
  opts = opts || {};
  const ambition = AMBITION[job && job.ambition] ? job.ambition : (opts.ambition && AMBITION[opts.ambition] ? opts.ambition : 'safe');
  const A = AMBITION[ambition];
  const t = (job && job.timeline) || {};
  const tracks = (t.tracks || []).filter(Boolean);
  const dur = job && typeof job.duration === 'number' ? job.duration : (job && typeof job.duration === 'string' && /^[\d.]+$/.test(job.duration) ? Number(job.duration) : 0);
  const visuals = tracks.filter((tr) => VISUAL.includes(tr.type));
  const imagery = visuals.filter((tr) => IMAGERY.includes(tr.type));
  const history = loadHistory(opts).filter((h) => h && h.fingerprint);
  const gates = [];
  const notes = [];

  // ---- novelty (D5 anti-sameness) -----------------------------------------
  const fp = fingerprintJob(job);
  let novelty = 1;
  let nearest = null;
  if (history.length) {
    const sims = history.map((h) => ({ id: h.id, s: jaccard(fp, h.fingerprint) }));
    sims.sort((a, b) => b.s - a.s);
    nearest = sims[0];
    novelty = Number((1 - Math.min(1, nearest.s)).toFixed(3));
  } else {
    notes.push('novelty: no history yet — first job scores 1.0 by definition');
  }

  // ---- entropy ------------------------------------------------------------
  const types = new Set(tracks.map((tr) => tr.type));
  const devices = types.size;
  const kinetics = new Set(tracks.map((tr) => tr && tr.kinetic).filter(Boolean));
  const sfx = ((job.audio && job.audio.sfx) || []).concat(tracks.filter((tr) => tr.type === 'audio'));
  const sfxNames = new Set(sfx.map((tr) => String(tr.src || '').replace(/^[a-z]+:/i, '')));
  const colors = new Set(visuals.map((tr) => (tr.style && tr.style.color) || '').filter(Boolean));
  const zPlanes = new Set(visuals.map((tr) => Number(tr.z) || 0));
  const parts = [devices / 6, Math.min(1, kinetics.size / 4), Math.min(1, sfxNames.size / 4), Math.min(1, (colors.size - 1) / 3), Math.min(1, zPlanes.size / 3)];
  const entropy = Number(Math.max(0, Math.min(1, parts.reduce((a, b) => a + b, 0) / parts.length)).toFixed(3));
  if (devices < A.deviceMin) gates.push('entropy: ' + devices + ' device type(s) < ' + A.deviceMin + ' for ambition=' + ambition + ' — add ' + (A.deviceMin - devices) + ' more (image/scene3d/chart/type/...)');
  if (sfxNames.size < 2) notes.push('entropy: <2 distinct sfx — the mix will feel flat');

  // ---- coherence ----------------------------------------------------------
  let coh = 1;
  if (!visuals.length) coh -= 0.5;
  if (visuals.length && !visuals.some((tr) => (Number(tr.start) || 0) <= 0.5)) { coh -= 0.25; gates.push('coherence: no visual in the first 0.5s — the hook law'); }
  let windowErr = 0;
  for (const tr of visuals) {
    if (tr.end != null && dur && Number(tr.end) > dur + 0.05) windowErr++;
    if (tr.end != null && tr.start != null && Number(tr.end) <= Number(tr.start)) windowErr++;
  }
  coh -= Math.min(0.4, windowErr * 0.1);
  if (dur >= 15) {
    let uncovered = 0;
    for (let s = 0; s < dur; s += 6) {
      const wEnd = Math.min(dur, s + 6);
      if (!visuals.some((tr) => (Number(tr.start) || 0) < wEnd && (tr.end == null || Number(tr.end) > s))) uncovered++;
    }
    coh -= Math.min(0.3, uncovered * 0.1);
    if (uncovered) gates.push('coherence: ' + uncovered + ' six-second window(s) have no visual at all');
  }
  for (const c of (job.captions || [])) {
    if (dur && Number(c.end) > dur + 0.05) { coh -= 0.1; break; }
  }
  const coherence = Number(Math.max(0, Math.min(1, coh)).toFixed(3));
  if (coherence < 0.5) gates.push('coherence ' + coherence + ' < 0.5 — fix the timing errors above first');

  // ---- density -------------------------------------------------------------
  let density = 0;
  const starts = visuals.map((tr) => Number(tr.start) || 0).sort((a, b) => a - b);
  const cuts = starts.filter((s, i) => i === 0 || s - starts[i - 1] > 0.25).length;
  const meanShot = cuts && dur ? dur / cuts : 0;
  if (dur && cuts >= 2) {
    const [lo, hi] = A.meanShot;
    if (meanShot >= lo && meanShot <= hi) density = 1;
    else if (meanShot < lo) density = Math.max(0, Number((1 - (lo - meanShot) / lo).toFixed(3)));
    else density = Math.max(0, Number((1 - (meanShot - hi) / hi / 2).toFixed(3)));
  } else if (dur && cuts === 1) {
    density = dur > 6 ? 0.15 : 0.5;
  }
  if (dur >= 20 && density < 0.4) notes.push('density: mean shot ' + meanShot.toFixed(1) + 's vs band ' + A.meanShot.join('-') + 's (ambition=' + ambition + ')');

  // ---- legibility ----------------------------------------------------------
  let leg = 1;
  let legErr = 0;
  for (const tr of tracks.filter((x) => x.type === 'text' || x.type === 'counter')) {
    const size = Number((tr.style && tr.style.size) || 0);
    if (size && size < 2.5) legErr++;
    const cr = contrastRatio((tr.style && tr.style.color) || '#ffffff', ((job.__look && job.__look.tokens && (job.vars || {}).bg)) || (t.background || '#0a0c12'));
    if (cr != null && cr < 3.0) legErr++;
  }
  leg -= Math.min(0.6, legErr * 0.15);
  const bigCaptions = (job.captions || []).filter((c) => String(c.text || '').trim().split(/\s+/).length > 7).length;
  leg -= Math.min(0.2, bigCaptions * 0.05);
  const voWords = ((job.audio && job.audio.vo) || []).concat(tracks.filter((tr) => tr.type === 'vo'))
    .map((x) => String(x.src || x.script || '')).join(' ').split(/\s+/).filter(Boolean).length;
  if (voWords && dur && (voWords / 2.6 + 0.6) > dur * 1.1) leg -= 0.2;
  const legibility = Number(Math.max(0, Math.min(1, leg)).toFixed(3));
  if (legibility < 0.5) gates.push('legibility ' + legibility + ' < 0.5 — text sizes, contrast, caption chunks or VO fit');

  // ---- continuity ----------------------------------------------------------
  let cont = 1;
  let staticHolds = 0;
  for (const tr of visuals) {
    const st = Number(tr.start) || 0, en = Number(tr.end) || dur || st;
    const animated = !!(tr.kenburns || tr.camera || tr.keyframes || (tr.kinetic && tr.kinetic !== 'none') ||
      (tr.type === 'counter' && tr.pop !== false) || tr.type === 'scene3d'); // v13: WebGL archetypes + pop counters are motion by construction
    if (en - st > 6 && !animated) staticHolds++;
  }
  cont -= Math.min(0.5, staticHolds * 0.15);
  if (staticHolds) gates.push('continuity: ' + staticHolds + ' static hold(s) > 6s — add kenburns / camera / kinetic');
  const bgm = ((job.audio && job.audio.bgm) || []).concat(tracks.filter((tr) => tr.type === 'bgm'));
  if (tracks.length && !bgm.length) cont -= 0.2;
  if (dur >= 15 && imagery.length === 0) gates.push('continuity: zero imagery (image/video/scene3d/graphic) on a ' + Math.round(dur) + 's timeline — a text-only job reads as slides');
  if (visuals.length >= 4) {
    const textish = visuals.filter((tr) => ['text', 'counter', 'sticker'].includes(tr.type)).length;
    const ratio = textish / visuals.length;
    if (ratio > 0.7) gates.push('continuity: text-ratio ' + (ratio * 100).toFixed(0) + '% of visuals are text/counter/sticker (max 70%) — swap some for imagery');
  }
  const continuity = Number(Math.max(0, Math.min(1, cont)).toFixed(3));

  if (novelty < A.minNovelty) gates.push('novelty ' + novelty + ' < ' + A.minNovelty + ' for ambition=' + ambition + (nearest ? ' (nearest past job: ' + nearest.id + ', similarity ' + (nearest.s * 100).toFixed(0) + '%)' : '') + ' — change palette/type/devices');

  const scores = { novelty, entropy, coherence, density, legibility, continuity };
  const total = Number((novelty * 0.25 + entropy * 0.2 + coherence * 0.2 + density * 0.1 + legibility * 0.15 + continuity * 0.1).toFixed(3));
  const verdict = gates.length ? 'blocked' : total >= 0.75 ? 'strong' : total >= 0.55 ? 'solid' : 'thin';
  return {
    ambition, scores, total, verdict,
    gates, notes: notes.slice(0, 6),
    stats: { tracks: tracks.length, visuals: visuals.length, imagery: imagery.length, devices, cuts, meanShot: Number(meanShot.toFixed(2)), voWords, fingerprint: fp },
    scale: { novelty: '0-1 vs creative/history.json (rolling 50)', entropy: '0-1 internal variety', coherence: '0-1 timing laws', density: '0-1 cut cadence band ' + A.meanShot.join('-') + 's', legibility: '0-1 size/contrast/chunks', continuity: '0-1 holds + coverage' }
  };
}

module.exports = { scoreJob, fingerprintJob, jaccard, AMBITION };
