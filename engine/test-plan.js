'use strict';

/**
 * test-plan.js — v13 (D3 + D10): the planner's three laws + device wiring.
 *
 *   node engine/test-plan.js
 */

const assert = require('assert');
const { planBeats } = require('./src/plan');
const { makeTracks, DEVICES, DEVICE_IDS } = require('./src/devices');
const { validateTimeline } = require('./src/timeline');

// D10: all 9 devices build strict-valid tracks
const WANT = ['photo', '3d', 'diagram', 'chart', 'type', 'footage', 'texture', 'split', 'collage'];
for (const d of WANT) assert.ok(DEVICES[d], 'device ' + d + ' must exist');
assert.deepStrictEqual(DEVICE_IDS.slice().sort(), WANT.slice().sort());
for (const d of WANT) {
  const tracks = makeTracks(d, { start: 1, end: 4, src: 'https://example.com/x.jpg', text: 'CLAIM', srcs: ['https://a/1.jpg', 'https://a/2.jpg', 'https://a/3.jpg', 'https://a/4.jpg'] });
  assert.ok(tracks.length >= 1, d + ' must produce tracks');
  const errs = validateTimeline({ id: 't', duration: 6, timeline: { tracks } });
  assert.strictEqual(errs.length, 0, d + ' tracks must be strict-clean: ' + errs.join('; '));
}
assert.throws(() => makeTracks('bogus', {}), /unknown device/);
console.log('PASS D10: 9 devices wired to real track templates, strict-valid, unknown device errors');

// D3 law 1: every 6s window has a non-type visual
for (const dur of [12, 30, 60]) {
  const p = planBeats({ duration: dur, claims: ['HOOK', 'CLAIM', 'PROOF', 'PAYOFF'], seed: 11 });
  for (let s = 0; s < dur; s += 6) {
    const wEnd = Math.min(dur, s + 6);
    const inWin = p.windows.filter((w) => w.start < wEnd && w.end > s);
    assert.ok(inWin.length && inWin.some((w) => w.device !== 'type'), dur + 's plan: 6s window at ' + s + 's must contain a non-type device');
  }
}
console.log('PASS D3.1: every-6s coverage holds at 12/30/60s');

// D3 law 2: no device 3 windows in a row
for (const seed of [1, 7, 42, 99, 8712]) {
  const p = planBeats({ duration: 60, seed, claims: ['A', 'B', 'C'] });
  const seq = p.windows.map((w) => w.device);
  for (let i = 2; i < seq.length; i++) {
    assert.ok(!(seq[i] === seq[i - 1] && seq[i] === seq[i - 2]), 'seed ' + seed + ': 3-in-a-row ' + seq[i] + ' at window ' + i);
  }
}
console.log('PASS D3.2: no three identical devices in a row (5 seeds)');

// D3 law 3: type share <= 40%
for (const dur of [12, 30, 60, 120]) {
  const p = planBeats({ duration: dur, seed: 5 });
  assert.ok(p.laws.typeShare <= 0.4, 'type share ' + p.laws.typeShare + ' > 0.4 at ' + dur + 's');
}
console.log('PASS D3.3: kinetic-type windows capped at 40% (12/30/60/120s)');

// ambition dial (D7): high = tighter cadence -> more windows
const safe = planBeats({ duration: 60, ambition: 'safe', seed: 3 });
const high = planBeats({ duration: 60, ambition: 'high', seed: 3 });
assert.ok(high.stats.windows >= safe.stats.windows, 'high ambition must not widen the cadence');
assert.strictEqual(high.stats.meanShot, 2.0);
assert.strictEqual(safe.stats.meanShot, 2.6);
console.log('PASS D7: ambition dial drives cadence (safe ' + safe.stats.windows + ' windows @2.6s vs high ' + high.stats.windows + ' @2.0s)');

// determinism
assert.deepStrictEqual(JSON.stringify(planBeats({ duration: 30, seed: 21 })), JSON.stringify(planBeats({ duration: 30, seed: 21 })));
// plan tracks are strict-valid as a whole timeline
const p30 = planBeats({ duration: 30, seed: 21, claims: ['THE 8TH WONDER', 'IS PAYING YOU INTEREST'] });
const errs = validateTimeline({ id: 't', duration: 30, timeline: { tracks: p30.tracks } });
assert.strictEqual(errs.length, 0, 'planner output must compile under strict mode: ' + errs.join('; '));
assert.ok(p30.tracks.every((t) => Number(t.end) <= 30.01), 'no window may cross the duration');
console.log('PASS D3.4: planner output is deterministic + strict-valid end to end');

console.log('ALL PLANNER TESTS PASS (D3 + D10 + D7 pinned)');
