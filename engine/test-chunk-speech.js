#!/usr/bin/env node
'use strict';
/* v12.4 slice-aware speech unit tests.
 * Invariants that MUST hold (they are what makes the 20× -> 1× win real):
 *   1. COVERAGE: with windows computed by the same splitFrames math render.js
 *      uses, every sentence is assigned to EXACTLY ONE window — no gaps
 *      (a sentence nobody speaks) and no duplicates (two workers speaking it).
 *   2. DETERMINISM: same inputs => same window text + same localStart, so all
 *      20 workers compute the identical plan independently.
 *   3. BOUNDARIES: a sentence belongs to the window containing its START.
 */
const assert = require('assert');
const { splitSpeechUnits, estimateSentenceSeconds, planSpeechWindow, trackIntersectsWindow, INTER_SENTENCE_GAP } = require('./src/chunk-speech');
const { splitFrames } = require('./src/util');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('ok   ' + name); }
  catch (e) { fail++; console.error('FAIL ' + name + ': ' + e.message); }
}

t('splitSpeechUnits: plain text', () => {
  const units = splitSpeechUnits('Hello world. This is the second sentence! A third one follows? Yes.');
  assert.strictEqual(4, units.length);
  assert.strictEqual('Hello world.', units[0].text);
  assert.strictEqual('This is the second sentence!', units[1].text);
  assert.strictEqual('A third one follows?', units[2].text);
  assert.strictEqual('Yes.', units[3].text);
});

t('splitSpeechUnits: abbreviations are not boundaries', () => {
  const units = splitSpeechUnits('Dr. Smith went to Washington. He spoke to Mr. Jones and Mrs. Lee.');
  assert.ok(!units.some((u) => /^Dr\.$/.test(u.text)), 'Dr. must never end a unit');
  assert.ok(!units.some((u) => /Mr\.$/.test(u.text)), 'Mr. must never end a unit');
  assert.ok(!units.some((u) => /Mrs\.$/.test(u.text)), 'Mrs. must never end a unit');
});

t('splitSpeechUnits: decimals stay whole', () => {
  const units = splitSpeechUnits('Pi equals 3.14159 and e is 2.71828. Both are irrational.');
  assert.strictEqual(2, units.length);
  assert.strictEqual('Pi equals 3.14159 and e is 2.71828.', units[0].text);
});

t('splitSpeechUnits: [voice] markers start units and stay attached', () => {
  const src = '[af_heart]Line one. Line two. [am_michael]Line three. Line four.';
  const units = splitSpeechUnits(src);
  const heart = units.filter((u) => u.marker === 'af_heart');
  const mike = units.filter((u) => u.marker === 'am_michael');
  assert.ok(heart.length >= 2, 'af_heart owns its two sentences, got ' + heart.length);
  assert.ok(mike.length >= 2, 'am_michael owns its two sentences, got ' + mike.length);
  assert.ok(units.every((u) => !/^\[/.test(u.text)), 'marker text never leaks into the sentence body');
});

t('estimate: monotonic and deterministic; speed halves', () => {
  const a = estimateSentenceSeconds('A short one.', 1);
  const b = estimateSentenceSeconds('A somewhat longer sentence than the first one.', 1);
  assert.ok(b > a, 'longer text -> longer estimate');
  assert.strictEqual(a, estimateSentenceSeconds('A short one.', 1));
  const faster = estimateSentenceSeconds('A short one.', 2);
  assert.ok(faster < a, 'speed 2x must shorten the estimate');
});

/* ---- the big ones: coverage across 20-runner fan-outs ---------------- */
function windowsFor(totalSeconds, fps, n) {
  const total = Math.max(1, Math.round(totalSeconds * fps));
  return splitFrames(total, n).map((s) => ({ t0: s.start / fps, t1: s.end / fps }));
}

t('COVERAGE+DETERMINISM: 240s job, 20 windows — script spoken exactly once', () => {
  // ~4.2s/sentence x 40 fits inside the 240s budget (an overlong script would
  // legitimately run past the last window — the video cuts it off too)
  const script = Array.from({ length: 40 }, (_, i) =>
    'Sentence number ' + (i + 1) + ' explains the gold window for the audience.').join(' ');
  const windows = windowsFor(240, 30, 20);
  assert.strictEqual(20, windows.length);
  const wordCounts = [];
  for (const w of windows) {
    const plan = planSpeechWindow({ text: script, start: 0, speed: 1, t0: w.t0, t1: w.t1 });
    if (!plan) continue;
    wordCounts.push(plan.text.split(/\s+/).length);
    assert.ok(plan.localStart >= 0, 'localStart never negative');
    const again = planSpeechWindow({ text: script, start: 0, speed: 1, t0: w.t0, t1: w.t1 });
    assert.deepStrictEqual(again, plan, 'identical inputs must give the identical plan (determinism)');
  }
  const totalWords = script.split(/\s+/).filter(Boolean).length;
  const spoken = wordCounts.reduce((a, b) => a + b, 0);
  assert.strictEqual(totalWords, spoken,
    'windows must partition the script exactly — no gap, no duplicate (expected ' + totalWords + ' words, got ' + spoken + ')');
});

t('COVERAGE: dense 100-min script across 20 windows', () => {
  const script = Array.from({ length: 900 }, (_, i) =>
    'Chapter line ' + (i + 1) + ' says something worth narrating on the documentary timeline.').join(' ');
  const windows = windowsFor(6000, 30, 20);
  const spoken = windows
    .map((w) => planSpeechWindow({ text: script, start: 0, speed: 1, t0: w.t0, t1: w.t1 }))
    .filter(Boolean)
    .reduce((a, p) => a + p.text.split(/\s+/).length, 0);
  assert.strictEqual(script.split(/\s+/).filter(Boolean).length, spoken, 'full 100-min script partitioned');
});

t('COVERAGE: sparse multi-speaker script with markers', () => {
  const sparse = 'First sentence at the top. [am_michael]Then a gap. The end comes much much later.';
  const windows = windowsFor(120, 30, 4);
  const plans = windows
    .map((x) => planSpeechWindow({ text: sparse, start: 0, speed: 1, t0: x.t0, t1: x.t1 }))
    .filter(Boolean);
  // partition by SENTENCE UNITS (word counts differ by the marker token, which
  // re-serializes as "[voice] text" — an extra whitespace token by design)
  const claimed = [];
  for (const p of plans) {
    for (const u of splitSpeechUnits(p.text)) claimed.push((u.marker ? '[' + u.marker + ']' : '') + '|' + u.text);
  }
  const original = splitSpeechUnits(sparse).map((u) => (u.marker ? '[' + u.marker + ']' : '') + '|' + u.text);
  assert.deepStrictEqual(claimed.sort(), original.sort(), 'every marker-tagged sentence claimed exactly once');
  assert.ok(plans.some((p) => p.text.includes('[am_michael]')), 'speaker marker preserved for re-synthesis');
});

t('COVERAGE: track starting at 25s inside a 60s job (offset windows)', () => {
  const script = 'Offset one. Offset two. Offset three. Offset four.';
  const windows = windowsFor(60, 30, 4);
  const plans = windows
    .map((w) => planSpeechWindow({ text: script, start: 25, speed: 1, t0: w.t0, t1: w.t1 }))
    .filter(Boolean);
  const claimed = plans.flatMap((p) => splitSpeechUnits(p.text).map((u) => u.text)).sort();
  const original = splitSpeechUnits(script).map((u) => u.text).sort();
  assert.deepStrictEqual(claimed, original, 'offset track partitioned too');
  const first = plans[0];
  assert.strictEqual(0, first.localStart, 'localStart is relative to the TRACK start (25s), so the first plan starts at 0');
});

t('no window -> null only when nothing starts inside', () => {
  const script = 'Only sentence. Another one.';
  const plan = planSpeechWindow({ text: script, start: 0, speed: 1, t0: 50, t1: 60 });
  assert.strictEqual(null, plan, 'entire script before the window -> skip');
  const plan2 = planSpeechWindow({ text: script, start: 55, speed: 1, t0: 50, t1: 60 });
  assert.ok(plan2 && plan2.count >= 1, 'track starting inside the window -> planned');
});

t('trackIntersectsWindow', () => {
  const win = { t0: 60, t1: 120 };
  assert.ok(trackIntersectsWindow({ start: 90, __duration: 10 }, win), 'inside');
  assert.ok(trackIntersectsWindow({ start: 55, __duration: 10 }, win), 'spills in from before');
  assert.ok(!trackIntersectsWindow({ start: 0, __duration: 30 }, win), 'entirely before');
  assert.ok(!trackIntersectsWindow({ start: 200, __duration: 10 }, win), 'entirely after');
  assert.ok(trackIntersectsWindow({ start: 100 }, win), 'unknown duration, start inside');
  assert.ok(trackIntersectsWindow({ start: 0 }, null), 'no window -> always intersects');
});

t('INTER_SENTENCE_GAP advances time', () => {
  const units = splitSpeechUnits('One. Two. Three.');
  assert.strictEqual(3, units.length);
  let t = 0;
  for (const u of units) t += estimateSentenceSeconds(u.text, 1) + INTER_SENTENCE_GAP;
  assert.ok(t > 3 * INTER_SENTENCE_GAP, 'time advances with the inter-sentence gap');
});

console.log((pass + ' passed, ' + fail + ' failed').trim());
if (fail) process.exit(1);
