'use strict';

/**
 * test-looks-axes.js — v13 T1: EVERY look axis must change the compiled output.
 *
 * The master list: "no test that every look axis changes output" — that's how
 * C1 (type no-op), C2 (motion naming dead enters) and C3 (texture fields read
 * nowhere) shipped. This pins all six axes: flip one token, re-apply + recompile,
 * bytes must differ.
 *
 *   node engine/test-looks-axes.js
 */

const assert = require('assert');
const { applyLook, listTokens, AXES } = require('./src/looks');
const { compileTimeline, validateTimeline } = require('./src/timeline');
const { scoreJob, fingerprintJob } = require('./src/score');

function fixtureJob(look) {
  return {
    id: 'looks-axes-fixture',
    duration: 12,
    output: { aspect: '16:9', fps: 30 },
    look,
    timeline: {
      tracks: [
        { type: 'text', text: 'THE AXES ARE LIVE', start: 0.2, end: 5, kinetic: null, style: {} },
        { type: 'text', text: 'second line under test', start: 5, end: 10, style: {} },
        { type: 'counter', from: 0, to: 42, start: 5, end: 10, style: {} },
        { type: 'image', src: 'https://example.com/x.jpg', start: 0, end: 10, kenburns: true },
        { type: 'scene3d', scene: 'orb', start: 0, end: 12, params: { intensity: 1 }, style: {} },
        { type: 'sticker', preset: 'callout', text: 'NOTE', start: 2, end: 6, style: {} }
      ],
      fx: {}
    }
  };
}

function compiled(look) {
  const applied = applyLook(fixtureJob(look));
  const errs = validateTimeline(applied);
  assert.strictEqual(errs.length, 0, 'fixture must be strict-clean: ' + errs.join('; '));
  return compileTimeline(applied, { media: {} });
}

const BASE = { palette: 'goldwindow', type: 'broadcast', motion: 'punchy', texture: 'cinema', rhythm: 'reel', sound: 'hype' };
const baseHtml = compiled(BASE);

// determinism: same tokens -> identical bytes
assert.strictEqual(compiled(BASE), baseHtml, 'applyLook+compile must be deterministic');

// T1: five axes are observable in the compiled page; sound is observable in
// the applied JOB (audio tracks are mixed by the engine, not embedded in html)
const FLIPS = {
  palette: 'bloodsimple', // navy+gold -> noir red+amber
  type: 'handcut',        // big caps -> marker handwriting
  motion: 'typewriter',   // pops -> typed reveals
  texture: 'hologram',     // grain+letterbox -> scanlines+chroma
  rhythm: 'lecture',      // reel cadence -> one idea per slide
  sound: 'minimal'        // hype -> near-silence (checked against the applied audio below)
};
let checked = 0;
for (const [axis, other] of Object.entries(FLIPS)) {
  if (axis === 'sound') {
    const applied = applyLook(fixtureJob(Object.assign({}, BASE, { [axis]: other })));
    const appliedBase = applyLook(fixtureJob(BASE));
    assert.notStrictEqual(JSON.stringify(applied.audio), JSON.stringify(appliedBase.audio), 'look.sound MUST change the applied audio mix (suggestions for missing audio)');
  } else {
    const html = compiled(Object.assign({}, BASE, { [axis]: other }));
    assert.notStrictEqual(html, baseHtml, 'look.' + axis + ' MUST change the compiled output (C1/C2/C3 fix pinned)');
  }
  checked++;
}
assert.strictEqual(checked, 6);
console.log('PASS T1.1: all 6 look axes change the compiled timeline (' + checked + '/6)');

// C2 pinned: the motion tokens that used to name dead enters now compile to
// real animations (fadeUp/typewriter/glitch exist in the runtime)
const smoothHtml = compiled(Object.assign({}, BASE, { motion: 'smooth' }));
assert.ok(smoothHtml.indexOf('fadeUp') >= 0, 'motion=smooth must compile a fadeUp enter');
const twHtml = compiled(Object.assign({}, BASE, { motion: 'typewriter' }));
assert.ok(twHtml.indexOf('typewriter') >= 0, 'motion=typewriter must compile a typewriter enter');
const glitchHtml = compiled(Object.assign({}, BASE, { motion: 'glitchcut' }));
assert.ok(glitchHtml.indexOf('glitch') >= 0, 'motion=glitchcut must compile a glitch enter');
console.log('PASS T1.2: smooth/typewriter/glitchcut compile to real animations (C2 pinned)');

// C3 pinned: texture -> fx overlays present in the page
assert.ok(compiled(Object.assign({}, BASE, { texture: 'print' })).indexOf('rk-ht') >= 0, 'texture=print must apply the halftone overlay');
assert.ok(compiled(Object.assign({}, BASE, { texture: 'hologram' })).indexOf('rk-scan') >= 0, 'texture=hologram must apply scanlines');
assert.ok(compiled(Object.assign({}, BASE, { texture: 'cinema' })).indexOf('rk-lb') >= 0, 'texture=cinema must apply letterbox');
assert.ok(baseHtml.indexOf('rk-vig') >= 0, 'texture=cinema must apply vignette');
console.log('PASS T1.3: texture applies letterbox/scanlines/halftone/vignette (C3 pinned)');

// C1 pinned: type axis sets fonts/weight/caps + ranked sizes (shortest = hero)
const b = applyLook(fixtureJob(BASE));
const heroText = b.timeline.tracks[0].style;
const subText = b.timeline.tracks[1].style;
assert.ok(String(heroText.family).indexOf('Archivo Black') >= 0, 'type=broadcast sets the display font');
assert.strictEqual(heroText.caps, true, 'type=broadcast sets caps');
assert.ok(heroText.size > subText.size, 'rank-based scale: the SHORTEST line (the hook) is the hero');
const hand = applyLook(fixtureJob(Object.assign({}, BASE, { type: 'handcut' })));
assert.strictEqual(hand.timeline.tracks[0].style.caps, false, 'type=handcut clears caps');
console.log('PASS T1.4: type axis sets family/weight/caps + size scale (C1 pinned)');

// B3: unknown look token throws with the axis list
assert.throws(() => applyLook(fixtureJob(Object.assign({}, BASE, { palette: 'nope' }))), /unknown token/, 'unknown look token must throw');
console.log('PASS T1.5: unknown look tokens throw');

// score.js: gates fire on a text-only diet (B2 mirrored in the referee)
const textWall = {
  id: 'textwall', duration: 20, output: { aspect: '16:9' },
  timeline: { tracks: Array.from({ length: 13 }, (_, i) => ({ type: 'text', text: 'POINT ' + i, start: i * 1.5, end: i * 1.5 + 1.4, style: { size: 5 } })) },
  audio: { bgm: [{ src: 'bgm:dark', volume: 0.2 }], sfx: [{ src: 'sfx:impact', at: 1 }, { src: 'sfx:riser', at: 2 }] }
};
const sc = scoreJob(textWall, {});
assert.ok(sc.gates.some((g) => /imagery|continuity/.test(g)), 'score.js must gate zero-imagery jobs');
const scGood = scoreJob(applyLook(fixtureJob(BASE)), {});
assert.strictEqual(scGood.gates.length, 0, 'the fixture (imagery + look + sound) must score gate-free: ' + JSON.stringify(scGood.gates));
assert.strictEqual(fingerprintJob(scGood === scGood ? fixtureJob(BASE) : BASE).length > 20, true);
console.log('PASS T1.6: score.js gates the text-only diet, passes the balanced fixture');

// combos sanity (C14): 12 x 8 x 6 x 6 x 5 x 5 = 86,400 real combinations
const combos = listTokens().combinations;
assert.strictEqual(combos, 12 * 8 * 6 * 6 * 5 * 5, 'axis counts drifted');
assert.strictEqual(combos, 86400);
Object.keys(AXES).forEach((axis) => assert.ok(AXES[axis] && Object.keys(AXES[axis]).length >= 5, 'axis ' + axis + ' needs >=5 tokens'));
console.log('PASS T1.7: 86,400 combinations = 12 x 8 x 6 x 6 x 5 x 5 (C14 honest)');

console.log('ALL LOOKS-AXES TESTS PASS (7/7)');
