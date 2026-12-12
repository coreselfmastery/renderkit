'use strict';
/* test-scene3d.js — D4 archetype library tests.
 * Plain node assert; exits nonzero on failure, prints PASS lines.
 *   node engine/test-scene3d.js
 */
const assert = require('assert');
const { SCENES, PARAM_KEYS, defaultParams, validateScene, scene3dRuntime, PRELUDE } =
  require('./src/scene3d');

let n = 0;
function ok(cond, msg) { assert.ok(cond, 'FAIL: ' + msg); n++; console.log('PASS ' + n + '/6 ' + msg); }

const IDS = ['orb', 'strata', 'flow', 'lattice', 'waveform', 'particles', 'tunnel', 'nebula',
  'rings', 'terrain', 'grid', 'helix', 'vortex', 'bloom', 'starfield', 'plasma', 'crystal',
  'smoke', 'ocean', 'fireflies', 'ribbons', 'kaleido', 'monolith', 'tunnelRings'];
const STD = { intensity: [0, 2], speed: [0, 3], density: [0, 2], warp: [0, 2] };

/* 1 — 24 archetypes, exact ids, entry shape, standard param contract */
ok(Object.keys(SCENES).length === 24 &&
   IDS.every((id) => SCENES[id] && typeof SCENES[id].name === 'string' && SCENES[id].params &&
     typeof SCENES[id].frag === 'string' &&
     Object.keys(STD).every((k) => SCENES[id].params[k] &&
       SCENES[id].params[k].min === STD[k][0] && SCENES[id].params[k].max === STD[k][1])),
'24 archetypes present (exact ids, name/params/frag, std params 0..2/0..3/0..2/0..2)');

/* 2 — validateScene: strict rejections + a good track */
assert.ok(validateScene({ type: 'scene3d', scene: 'nope' }, 0).length >= 1, 'unknown scene');
assert.ok(validateScene({ type: 'scene3d', scene: 'orb', params: { bogus: 1 } }, 1).length >= 1, 'unknown param');
assert.ok(validateScene({ type: 'scene3d', scene: 'orb', params: { sides: 6 } }, 1).length >= 1, 'other archetype param');
assert.ok(validateScene({ type: 'scene3d', scene: 'orb', params: { speed: 9 } }, 2).length >= 1, 'out of range');
assert.ok(validateScene({ type: 'scene3d', scene: 'orb', params: { speed: 'fast' } }, 2).length >= 1, 'non-number');
assert.deepStrictEqual(
  validateScene({ type: 'scene3d', scene: 'nebula', params: { speed: 1.4, warp: 0.6, glow: 1.2 } }, 3), []);
ok(true, 'validateScene catches unknown scene/param + out-of-range, passes a good track');

/* 3 — runtime is syntactically valid JS */
new Function(scene3dRuntime());
ok(true, 'scene3dRuntime() compiles via new Function(...)');

/* 4 — runtime hygiene + per-frag GLSL ES 1.00 hygiene */
const rt = scene3dRuntime();
assert.ok(rt.indexOf('__rkScene3DTick') !== -1, 'runtime must define __rkScene3DTick');
assert.ok(rt.indexOf('requestAnimationFrame') === -1, 'runtime must have no rAF loop');
const bad = [];
for (const id of Object.keys(SCENES)) {
  const f = SCENES[id].frag;
  if (/\bin\s+varying|\bin\s+vec/.test(f)) bad.push(id + ' uses ES3 in/varying');
  if (f.indexOf('u_time') === -1) bad.push(id + ' missing u_time');
  if ((f.match(/{/g) || []).length !== (f.match(/}/g) || []).length) bad.push(id + ' unbalanced braces');
  if ((f.match(/\(/g) || []).length !== (f.match(/\)/g) || []).length) bad.push(id + ' unbalanced parens');
}
ok(bad.length === 0, 'runtime defines __rkScene3DTick (no rAF); every frag: no "in varying/in vec", u_time, balanced braces' +
  (bad.length ? ' -> ' + bad.join('; ') : ''));

/* 5 — defaultParams clamped numbers for every archetype */
const badP = [];
for (const id of Object.keys(SCENES)) {
  const d = defaultParams(id);
  for (const k of Object.keys(SCENES[id].params)) {
    const pd = SCENES[id].params[k];
    if (typeof d[k] !== 'number' || !isFinite(d[k]) || d[k] < pd.min || d[k] > pd.max) badP.push(id + '.' + k);
  }
}
assert.throws(() => defaultParams('nope'), /unknown scene/, 'unknown id throws');
ok(badP.length === 0, 'defaultParams returns in-range numbers for every archetype param');

/* 6 — shared prelude embedded in every frag + PARAM_KEYS union */
ok(PARAM_KEYS.indexOf('intensity') !== -1 && PARAM_KEYS.indexOf('speed') !== -1 &&
   PARAM_KEYS.indexOf('density') !== -1 && PARAM_KEYS.indexOf('warp') !== -1 &&
   IDS.every((id) => SCENES[id].frag.indexOf(PRELUDE) === 0),
  'PARAM_KEYS has the 4 standard params and every frag starts with the shared prelude');

console.log('ALL PASS (' + n + '/6 checks over ' + Object.keys(SCENES).length + ' archetypes)');
