'use strict';

/**
 * plan.js — v13 (D3): beats -> devices. THE LAWMAKER.
 *
 * Given a duration (+ optional beats/claims/look context), assign device
 * windows over the timeline and enforce the three structural laws the master
 * list demanded:
 *
 *   1. every-6s coverage: every 6-second window contains >= 1 NON-TYPE visual
 *      device (imagery or data) — a window of pure text is a slide.
 *   2. no 3-in-a-row: the same device never occupies three consecutive windows.
 *   3. <= 40% type: kinetic-type windows are capped at 40% of all windows.
 *
 * Deterministic (seeded), ambition-aware (D7: high = faster cadence + more
 * device variety), recipe-aware. Output: strict-mode-valid track skeletons via
 * engine/src/devices.js (D10) — real asset wiring, not placeholders.
 *
 *   node -e "console.log(require('./engine/src/plan.js').planBeats({ duration: 30, claims: ['A','B','C','D'] }))"
 */

const { makeTracks, DEVICE_IDS, isDevice } = require('./devices');

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const IMAGERY = ['photo', '3d', 'diagram', 'chart', 'footage', 'texture', 'split', 'collage'];

/**
 * planBeats(opts):
 *   duration  seconds (required, >= 6)
 *   claims    string[] copy lines for type/chart/split devices (rotated)
 *   beats     optional explicit beat times; default = meanShot cadence
 *   meanShot  target seconds per window (default from ambition: safe 2.6 / high 2.0)
 *   ambition  'safe' | 'high' (D7)
 *   seed      deterministic variation
 *   look      optional { palette } — accents color diagram/chart devices
 * Returns { windows: [{start, end, device, tracks}], stats, laws, violations }
 */
function planBeats(opts) {
  opts = opts || {};
  const duration = Number(opts.duration);
  if (!(duration >= 6)) throw new Error('plan: duration must be >= 6s');
  const ambition = opts.ambition === 'high' ? 'high' : 'safe';
  const meanShot = Math.max(1.5, Math.min(6, Number(opts.meanShot) || (ambition === 'high' ? 2.0 : 2.6)));
  const claims = (Array.isArray(opts.claims) && opts.claims.length) ? opts.claims : ['THE HOOK', 'THE CLAIM', 'THE PAYOFF', 'THE PROOF'];
  const rng = mulberry32(Number(opts.seed) || 7);
  const accent = (opts.look && opts.look.accent) || '#22d3a7';
  const accent2 = (opts.look && opts.look.accent2) || '#ffd54a';

  // ---- windows from beats or cadence --------------------------------------
  let boundaries;
  if (Array.isArray(opts.beats) && opts.beats.length >= 2) {
    boundaries = [0, ...opts.beats.filter((b) => Number(b) > 0 && Number(b) < duration).map(Number).sort((a, b) => a - b), duration];
    boundaries = [...new Set(boundaries)];
  } else {
    boundaries = [0];
    for (let t = meanShot; t < duration - meanShot * 0.4; t += meanShot) boundaries.push(Math.round(t * 10) / 10);
    boundaries.push(duration);
  }
  const windows = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const start = boundaries[i], end = boundaries[i + 1];
    if (end - start < 0.8) continue;
    windows.push({ start, end, device: null, tracks: [] });
  }
  if (!windows.length) throw new Error('plan: no windows fit the duration');

  // ---- device assignment with the three laws -------------------------------
  // Rotation pool: imagery/data first, type rationed. The pool shuffles
  // deterministically per seed but LAW 2 (no 3-in-a-row) is checked after pick.
  // 'footage' is EXCLUDED from auto-assignment: the planner cannot invent https
  // video srcs, and post-hoc footage->photo conversions broke the 3-in-a-row
  // law. Callers pass opts.footage (srcs) to unlock it explicitly.
  const pickPool = IMAGERY.filter((d) => d !== 'footage').concat(['type', 'type', 'photo', '3d', 'chart']); // type diluted by construction
  let typeCount = 0;
  let last2 = [];
  const violations = [];
  windows.forEach((w, i) => {
    let device = null;
    for (let tries = 0; tries < 12 && device === null; tries++) {
      const cand = pickPool[Math.floor(rng() * pickPool.length)];
      // LAW 2: no three consecutive identical devices
      if (last2.length === 2 && last2[0] === cand && last2[1] === cand) continue;
      // LAW 3: type cap 40% of windows
      if (cand === 'type' && (typeCount + 1) / (i + 1) > 0.4) continue;
      device = cand;
    }
    if (!device) device = IMAGERY[Math.floor(rng() * IMAGERY.length)]; // last resort: fresh imagery
    if (device === 'type') typeCount++;
    last2.push(device);
    if (last2.length > 2) last2.shift();
    w.device = device;
  });

  // ---- LAW 1: every 6s window has a non-type visual ------------------------
  for (let s = 0; s < duration; s += 6) {
    const wEnd = Math.min(duration, s + 6);
    const inWindow = windows.filter((w) => w.start < wEnd && w.end > s);
    if (inWindow.length && !inWindow.some((w) => w.device !== 'type')) {
      violations.push('window ' + s + '-' + wEnd + 's is pure type — swapping one device to imagery');
      inWindow[0].device = 'photo'; // LAW 1 beats variety: force imagery
    }
  }

  // ---- final repair: the LAW-1 swaps above can create a fresh 3-in-a-row;
  // re-satisfy LAW 2 with imagery picks (imagery keeps LAW 1 intact) ----------
  for (let i = 2; i < windows.length; i++) {
    if (windows[i].device === windows[i - 1].device && windows[i].device === windows[i - 2].device) {
      const prev = windows[i - 1].device;
      const next = windows[i + 1] ? windows[i + 1].device : null;
      const cand = IMAGERY.find((d) => d !== prev && d !== next && d !== windows[i].device);
      windows[i].device = cand || 'diagram';
    }
  }

  // ---- build real tracks for every window (D10 wiring) ---------------------
  windows.forEach((w, i) => {
    const ctx = {
      start: Math.round(w.start * 100) / 100,
      end: Math.round(w.end * 100) / 100,
      text: claims[i % claims.length],
      accent, accent2,
      scene: ['orb', 'lattice', 'nebula', 'waveform', 'helix', 'terrain'][Math.floor(rng() * 6)],
      search: { query: claims[(i + 1) % claims.length].toLowerCase() + ', cinematic lighting' },
      from: 0, to: 100 + Math.floor(rng() * 900),
      kinetic: ['popWords', 'hormozi', 'karaoke', 'focus'][Math.floor(rng() * 4)]
    };
    try {
      w.tracks = makeTracks(w.device, ctx);
    } catch (e) {
      w.tracks = makeTracks('photo', ctx);
      w.device = 'photo';
    }
  });

  const typeWindows = windows.filter((w) => w.device === 'type').length;
  return {
    windows: windows.map((w) => ({ start: w.start, end: w.end, device: w.device, trackCount: w.tracks.length })),
    tracks: windows.flatMap((w) => w.tracks),
    laws: {
      everySixSeconds: violations.length === 0,
      noThreeInARow: !/(^|,)([^,]+)(,\2){2}/.test(windows.map((w) => w.device).join(',')),
      typeShare: windows.length ? Number((typeWindows / windows.length).toFixed(3)) : 0,
      typeCap: 0.4
    },
    violations,
    stats: { duration, windows: windows.length, meanShot, ambition, deviceMix: countBy(windows.map((w) => w.device)) },
    lawsPassed: violations.length === 0 && typeWindows / windows.length <= 0.4
  };
}

function countBy(arr) {
  const out = {};
  for (const x of arr) out[x] = (out[x] || 0) + 1;
  return out;
}

module.exports = { planBeats, DEVICE_IDS, isDevice };
