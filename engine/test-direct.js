'use strict';

/**
 * test-direct.js — D2 director verification suite.
 *
 *   node engine/test-direct.js
 *
 * Gates:
 *   (a) ≥200 derivation rows across all arrays (counted independently here)
 *   (b) the compound-interest brief lands in finance with valid tokens + thesis
 *   (c) determinism: same brief + seed → identical JSON
 *   (d) suggestJob is engine-plausible (duration number, tracks array, look, id,
 *       hook law, windows, completeness, synthable audio names)
 *   (e) EVERY domain's palette/type/motion/texture/rhythm/sound rows (plus hooks,
 *       tensions, shots, devices, sfx/bgm hints) validate against the exact lists
 *       hard-copied from engine/src/looks.js and engine/src/sfx.js
 *   (f) short/empty briefs are rejected
 */

const assert = require('assert');
const path = require('path');
const { DERIVATIONS, directBrief, suggestJob, derivationRowCount } = require(path.join(__dirname, 'src', 'direct.js'));

/* --- ground-truth token names — hard-copied from engine/src/looks.js (v12.4) --- */
const PALETTES = ['goldwindow', 'bloodsimple', 'terminalgreen', 'papercut', 'ultraviolet', 'morningshow', 'moneymoon', 'brutalist', 'botanical', 'sandstorm', 'coldsteel', 'risograph'];
const TYPES = ['broadcast', 'editorial', 'monowave', 'hormozi', 'documentary', 'stencil', 'handcut', 'ticker'];
const MOTIONS = ['punchy', 'smooth', 'kinetic', 'cinematic', 'typewriter', 'glitchcut'];
const TEXTURES = ['cinema', 'clean', 'analog', 'broadcast', 'print', 'hologram'];
const RHYTHMS = ['reel', 'documentary', 'explainer', 'trailer', 'lecture'];
const SOUNDS = ['documentary', 'hype', 'tense', 'playful', 'minimal'];
/* --- synth names hard-copied from engine/src/sfx.js (SFX_ONE_SHOTS / BGM_LOOPS) --- */
const SFX_NAMES = ['tick', 'click', 'pop', 'snap', 'blip', 'typewriter', 'hat', 'whoosh', 'whooshlong', 'swoosh', 'riser', 'downer', 'impact', 'boom', 'subdrop', 'kick', 'drumhit', 'punch', 'coin', 'cash', 'ding', 'bell', 'sparkle', 'alarm', 'shutter', 'glitch', 'zap', 'laser', 'heartbeat', 'airhorn', 'bass'];
const BGM_NAMES = ['dark', 'tense', 'lofi'];

const DEVICES = ['photo', '3d', 'diagram', 'chart', 'type', 'footage', 'texture', 'split', 'collage'];
const HOOK_STYLES = ['question', 'stat', 'contrarian', 'stakes'];
const ARCS = ['rise', 'spiral', 'payoff'];
const AXES = { palette: PALETTES, type: TYPES, motion: MOTIONS, texture: TEXTURES, rhythm: RHYTHMS, sound: SOUNDS };
const ROW_KEYS = ['palettes', 'types', 'motions', 'textures', 'rhythms', 'sounds', 'hooks', 'tensions', 'shots', 'devices'];

const BRIEF = 'Compound interest turned $100/month into $1M — the math they never taught you';
const words = (s) => String(s).split(/\s+/).filter((w) => /[\w$]/.test(w)).length;

let passed = 0;
const pass = (label) => { passed++; console.log('PASS ' + label); };

/* (a) — independent row count ------------------------------------------------ */
let rows = 0;
for (const dom of Object.values(DERIVATIONS)) {
  for (const k of ROW_KEYS) rows += ((dom[k] || []).length);
}
assert.ok(rows >= 200, 'derivation rows ' + rows + ' < 200');
assert.strictEqual(rows, derivationRowCount(), 'test-side row count must match module row count');
pass('(a) ' + rows + ' derivation rows across ' + Object.keys(DERIVATIONS).length + ' domain clusters (floor: 200)');

/* (b) — finance brief -------------------------------------------------------- */
const d1 = directBrief(BRIEF, { seed: 7 });
assert.strictEqual(d1.domain, 'finance', 'compound-interest brief should land in finance, got ' + d1.domain);
assert.strictEqual(typeof d1.thesis, 'string');
assert.ok(d1.thesis.length > 0 && words(d1.thesis) <= 12, 'thesis must be a punchy ≤12-word sentence, got "' + d1.thesis + '" (' + words(d1.thesis) + 'w)');
assert.ok(Array.isArray(d1.altTheses) && d1.altTheses.length === 3 && d1.altTheses.every((s) => typeof s === 'string' && s.length > 0), 'altTheses: 3 non-empty strings');
assert.strictEqual(Object.keys(d1.look).length, 6, 'look carries exactly the 6 axes');
for (const [axis, list] of Object.entries(AXES)) {
  assert.ok(list.includes(d1.look[axis]), 'look.' + axis + '="' + d1.look[axis] + '" is not a token from looks.js');
}
assert.ok(typeof d1.confidence === 'number' && d1.confidence > 0 && d1.confidence <= 1);
assert.ok(Array.isArray(d1.domainScores) === false && typeof d1.domainScores === 'object');
for (const k of Object.keys(DERIVATIONS)) assert.ok(k in d1.domainScores, 'domainScores covers ' + k);
assert.ok(Array.isArray(d1.reasons) && d1.reasons.length >= 10 && d1.reasons.every((r) => typeof r === 'string' && !/\n/.test(r)), 'reasons: one-liners per derived axis');
assert.ok(typeof d1.plan.meanShot === 'number' && d1.plan.meanShot >= 0.8 && d1.plan.meanShot <= 8);
assert.ok(Array.isArray(d1.plan.hookBeats) && d1.plan.hookBeats.length >= 1 && d1.plan.hookBeats[0] === 0);
assert.ok(ARCS.includes(d1.plan.tension));
assert.ok(HOOK_STYLES.includes(d1.plan.hookStyle));
assert.ok(Array.isArray(d1.plan.devices) && d1.plan.devices.length >= 2 && d1.plan.devices.every((x) => DEVICES.includes(x.device) && x.weight >= 1));
assert.ok(typeof d1.plan.wordsPerSecond === 'number' && d1.plan.wordsPerSecond >= 1.8 && d1.plan.wordsPerSecond <= 3.4);
pass('(b) finance direction: ' + JSON.stringify(d1.look) + ' · hook=' + d1.plan.hookStyle + ' tension=' + d1.plan.tension + ' · "' + d1.thesis + '"');

/* (c) — determinism ----------------------------------------------------------- */
const c1 = JSON.stringify(directBrief(BRIEF, { seed: 7 }));
const c2 = JSON.stringify(directBrief(BRIEF, { seed: 7 }));
assert.strictEqual(c1, c2, 'same brief + seed must be identical');
const c3 = JSON.stringify(directBrief({ text: BRIEF, seed: 7 }, {}));
assert.strictEqual(c1, c3, 'string brief and {text} brief must agree');
const c4 = JSON.stringify(directBrief(BRIEF));
assert.strictEqual(c4, JSON.stringify(directBrief(BRIEF)), 'seedless brief is hash-seeded, still stable');
assert.strictEqual(JSON.stringify(directBrief(BRIEF, { seed: 7 })), c1, 'repeat calls stay stable');
pass('(c) deterministic: same brief + seed → identical JSON (object form + hash default too)');

/* (d) — suggestJob engine-side plausibility ---------------------------------- */
const job = suggestJob(BRIEF, { seed: 7 });
assert.strictEqual(job.duration, 30, 'default duration is 30');
assert.ok(typeof job.duration === 'number');
assert.ok(job.timeline && Array.isArray(job.timeline.tracks) && job.timeline.tracks.length >= 3, 'timeline hint list present');
assert.ok(job.look && Object.keys(job.look).length === 6, 'look applied');
for (const [axis, list] of Object.entries(AXES)) assert.ok(list.includes(job.look[axis]), 'job.look.' + axis + ' token');
assert.ok(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(job.id), 'id hygiene: ' + job.id);
assert.ok(['16:9', '9:16', '1:1', '4:5', '3:4', '21:9', '2:1', 'custom'].includes(job.output.aspect), 'aspect valid');
assert.strictEqual(job.output.fps, 30);
assert.ok(job.timeline.tracks.some((t) => (Number(t.start) || 0) <= 0.5 && ['image', 'video', 'text', 'shape', 'counter', 'sticker', 'graphic'].includes(t.type)), 'hook law: visual in first 0.5s');
for (const t of job.timeline.tracks) {
  assert.ok(t && typeof t.type === 'string', 'track typed');
  if (t.start != null && t.end != null) {
    assert.ok(Number(t.end) > Number(t.start), 'window ' + t.type + ' ' + t.start + '-' + t.end + ' is sane');
    assert.ok(Number(t.end) <= job.duration + 0.05, 'window ends within duration');
  }
  if (t.type === 'image') assert.ok(t.src || t.search || t.gen, 'image completeness (search hint)');
  if (t.type === 'text') assert.ok(String(t.text || '').trim(), 'text completeness');
  if (t.type === 'counter') assert.ok(t.to != null, 'counter needs to');
  if (t.type === 'image' && (Number(t.end) - Number(t.start)) > 6) assert.ok(t.kenburns, 'static hold >6s needs kenburns');
}
const jsfx = (job.audio && job.audio.sfx) || [];
assert.ok(jsfx.length >= 2, 'audio floor: at least 2 sfx hints');
for (const s of jsfx) {
  assert.ok(/^sfx:[a-z][a-z0-9-]*$/.test(s.src) && SFX_NAMES.includes(s.src.slice(4)), 'sfx hint "' + s.src + '" must be synthable');
  assert.ok(typeof s.at === 'number' && s.at >= 0 && s.at <= job.duration, 'sfx at within duration');
}
for (const b of (job.audio && job.audio.bgm) || []) {
  assert.ok(/^bgm:[a-z][a-z0-9-]*$/.test(b.src) && BGM_NAMES.includes(b.src.slice(4)), 'bgm hint "' + b.src + '" must be synthable');
}
assert.strictEqual(JSON.stringify(suggestJob(BRIEF, { seed: 7 })), JSON.stringify(job), 'suggestJob deterministic');
const job45 = suggestJob(BRIEF, { seed: 7, duration: 45, id: 'rk-direct-check' });
assert.strictEqual(job45.duration, 45);
assert.strictEqual(job45.id, 'rk-direct-check');
for (const t of job45.timeline.tracks) if (t.end != null) assert.ok(t.end <= 45.05, 'custom duration windows hold');
const jobObj = suggestJob({ text: BRIEF, seed: 7 });
assert.strictEqual(jobObj.duration, 30, 'object brief works');
pass('(d) suggestJob plausible: duration=' + job.duration + ' tracks=' + job.timeline.tracks.length + ' sfx=' + jsfx.length + ' id=' + job.id);

/* (e) — full-table validation against the hardcoded looks.js / sfx.js names --- */
let checked = 0;
for (const [name, dom] of Object.entries(DERIVATIONS)) {
  assert.ok(Array.isArray(dom.palettes) && dom.palettes.length >= 3, name + ': palettes needs 3+ candidate rows');
  assert.ok(Array.isArray(dom.types) && dom.types.length >= 3, name + ': types needs 3+ candidate rows');
  const TOKEN_TABLES = { palettes: ['pick', PALETTES], types: ['pick', TYPES], motions: ['pick', MOTIONS], textures: ['pick', TEXTURES], rhythms: ['pick', RHYTHMS], sounds: ['pick', SOUNDS], hooks: ['style', HOOK_STYLES], tensions: ['arc', ARCS] };
  for (const [key, [field, valid]] of Object.entries(TOKEN_TABLES)) {
    const arr = dom[key];
    assert.ok(Array.isArray(arr) && arr.length >= 1, name + '.' + key + ' missing');
    arr.forEach((r, i) => {
      assert.ok(r && typeof r.when === 'string' && r.when.length > 0, name + '.' + key + '[' + i + '] needs `when`');
      assert.ok(valid.includes(r[field]), name + '.' + key + '[' + i + '] ' + field + ' "' + r[field] + '" is not a real token');
    });
    const last = arr[arr.length - 1];
    assert.strictEqual(last.when, '*', name + '.' + key + ' must end with a catch-all row');
    checked += arr.length;
  }
  dom.shots.forEach((r, i) => {
    assert.ok(r && typeof r.when === 'string', name + '.shots[' + i + '] needs `when`');
    assert.ok(Array.isArray(r.range) && r.range.length === 2 && r.range.every((n) => typeof n === 'number') &&
      r.range[0] >= 0.8 && r.range[1] <= 8 && r.range[0] < r.range[1], name + '.shots[' + i + '] range window sane');
  });
  checked += dom.shots.length;
  dom.devices.forEach((r, i) => {
    assert.ok(r && typeof r.when === 'string' && typeof r.mix === 'string', name + '.devices[' + i + '] needs when + mix');
    for (const part of r.mix.split(/\s+/)) {
      const [dev, w] = part.split(':');
      assert.ok(DEVICES.includes(dev), name + '.devices[' + i + '] "' + dev + '" is not a valid device');
      assert.ok(Number(w) >= 1, name + '.devices[' + i + '] weight for ' + dev + ' must be >= 1');
    }
  });
  checked += dom.devices.length;
  for (const s of dom.sfx || []) assert.ok(SFX_NAMES.includes(s), name + ' sfx hint "' + s + '" must be synthable');
  if (dom.bgm) assert.ok(BGM_NAMES.includes(dom.bgm), name + ' bgm hint "' + dom.bgm + '" must be synthable');
}
assert.strictEqual(checked, rows, 'per-table check covers every row');
pass('(e) all ' + rows + ' rows in ' + Object.keys(DERIVATIONS).length + ' clusters use only real looks.js / sfx.js names');

/* (f) — input gates ----------------------------------------------------------- */
assert.throws(() => directBrief(''), /too short|at least 8 characters/i);
assert.throws(() => directBrief('pay me'), /too short|at least 8 characters/i);
assert.throws(() => directBrief({ text: '   ' }), /too short|at least 8 characters/i);
assert.throws(() => directBrief('seven!!'), /too short|at least 8 characters/i);
assert.throws(() => suggestJob('tiny'), /too short|at least 8 characters/i);
assert.throws(() => directBrief({ seed: 7 }), /must be a string or/);
const dUnknown = directBrief(BRIEF, { goal: 'subrogate the zeitgeist', audience: 'time travelers', seed: 7 });
assert.ok(dUnknown.reasons.some((r) => /not recognized/.test(r)), 'unknown goal/audience produce a reason note');
const dGoal = directBrief('How to cook ramen at home, step by step', { goal: 'teach', seed: 3 });
assert.strictEqual(dGoal.plan.hookStyle, 'question', 'how-to opens on a question');
pass('(f) empty/short briefs throw; unknown goal/audience fall back with a note');

/* sample direction (for the D2 report) ---------------------------------------- */
console.log('\nSAMPLE — directBrief(' + JSON.stringify(BRIEF) + ', {seed:7})');
console.log('  domain     : ' + d1.domain + '  (confidence ' + d1.confidence + ')');
console.log('  look       : ' + JSON.stringify(d1.look));
console.log('  plan       : ' + JSON.stringify(d1.plan));
console.log('  thesis     : ' + d1.thesis);
d1.altTheses.forEach((a, i) => console.log('  altThesis ' + (i + 1) + ': ' + a));
console.log('  reasons    :');
d1.reasons.forEach((r) => console.log('    - ' + r));

console.log('\nALL ' + passed + ' CHECKS PASS');
