'use strict';

/**
 * devices.js — v13 (D10): the device vocabulary, wired to REAL asset paths.
 *
 * Nine devices, each a track-template factory producing strict-mode-valid
 * timeline tracks (B3-clean keys only). plan.js assigns them to beats; every
 * device template lands as concrete engine-renderable output:
 *
 *   photo    -> stock search (keyless providers) + kenburns
 *   3d       -> scene3d WebGL archetype (engine/src/scene3d.js, 24 archetypes)
 *   diagram  -> shape composition (underline + bar + ring), animated via keyframes
 *   chart    -> counter + progress bar (numbers that move)
 *   type     -> kinetic text (popWords/hormozi/karaoke ...)
 *   footage  -> https video b-roll (src required, never relative)
 *   texture  -> bg image + grain/vignette layer
 *   split    -> two half-width panels (image|scene3d + type)
 *   collage  -> 2x2 image grid (grid of photo cards)
 */

const DEVICES = {
  photo: {
    name: 'stock b-roll',
    description: 'literal subject + setting + lighting photo, kenburns drift',
    kind: 'imagery',
    make: (ctx) => [{ type: 'image', src: ctx.src, search: ctx.search || null, gen: ctx.gen || null, start: ctx.start, end: ctx.end, z: -8, w: 1, h: 1, kenburns: true, opacity: 0.92 }]
  },
  '3d': {
    name: 'WebGL archetype',
    description: 'scene3d archetype (orb/lattice/nebula/...) as a living backdrop',
    kind: 'imagery',
    make: (ctx) => [{ type: 'scene3d', scene: ctx.scene || 'nebula', start: ctx.start, end: ctx.end, z: -12, params: Object.assign({ intensity: 1, speed: 0.8, density: 1, warp: 0.5 }, ctx.params || {}) }]
  },
  diagram: {
    name: 'shape diagram',
    description: 'underline + bar + ring composition (animated via keyframes)',
    kind: 'imagery',
    make: (ctx) => [
      { type: 'shape', shape: 'underline', start: ctx.start, end: ctx.end, z: 4, style: { x: 0.5, y: 0.72, w: 0.62, h: 0.012, color: ctx.accent || '#22d3a7' }, keyframes: [{ t: ctx.start, w: 0.1 }, { t: ctx.start + 0.5, w: 0.62 }, { t: ctx.end, w: 0.62 }] },
      { type: 'shape', shape: 'ring', start: ctx.start + 0.3, end: ctx.end, z: 3, style: { x: 0.78, y: 0.3, w: 0.16, color: ctx.accent2 || '#ffd54a', opacity: 0.85 } }
    ]
  },
  chart: {
    name: 'data counter',
    description: 'a counter + moving progress bar (numbers that move)',
    kind: 'data',
    make: (ctx) => [
      { type: 'counter', from: ctx.from != null ? ctx.from : 0, to: ctx.to != null ? ctx.to : 100, start: ctx.start + 0.2, end: ctx.end, pop: true, format: ctx.format || 'smart', prefix: ctx.prefix || '', style: { size: 9, y: 0.46, color: ctx.accent || '#ffd54a' } },
      { type: 'sticker', preset: 'progress-bar', start: ctx.start, end: ctx.end, z: 30, style: { x: 0.5, y: 0.82, w: 0.7, h: 0.014, accent: ctx.accent || '#22d3a7', color: ctx.ink || '#f4f1e8' } }
    ]
  },
  type: {
    name: 'kinetic type',
    description: 'the claim as kinetic text (popWords/hormozi/karaoke)',
    kind: 'type',
    make: (ctx) => [{ type: 'text', text: ctx.text || 'THE CLAIM', start: ctx.start, end: ctx.end, kinetic: ctx.kinetic || 'popWords', style: { size: ctx.size || 6.4, y: ctx.y || 0.6 }, emphasis: ctx.emphasis || [] }]
  },
  footage: {
    name: 'video b-roll',
    description: 'https video footage (src required — never a relative path)',
    kind: 'imagery',
    make: (ctx) => [{ type: 'video', src: ctx.src, start: ctx.start, end: ctx.end, z: -6, w: 1, h: 1, trim: ctx.trim || undefined, volume: 0 }]
  },
  texture: {
    name: 'texture bed',
    description: 'grain/vignette layer over a soft background image',
    kind: 'imagery',
    make: (ctx) => [{ type: 'image', src: ctx.src, search: ctx.search || null, start: ctx.start, end: ctx.end, z: -20, w: 1, h: 1, opacity: 0.5, blur: 3, kenburns: true }]
  },
  split: {
    name: 'split panel',
    description: 'two half-width panels: visual left, claim right',
    kind: 'imagery',
    make: (ctx) => [
      { type: 'image', src: ctx.src, search: ctx.search || null, start: ctx.start, end: ctx.end, z: -8, w: 0.55, h: 1, x: 0.27, y: 0.5, kenburns: true },
      { type: 'text', text: ctx.text || 'THE CLAIM', start: ctx.start + 0.3, end: ctx.end, kinetic: 'fade', style: { size: 4.2, y: 0.5, x: 0.72, w: 0.4, align: 'left' } }
    ]
  },
  collage: {
    name: 'collage grid',
    description: '2x2 image grid (four photo cards)',
    kind: 'imagery',
    make: (ctx) => {
      const cells = [[0.26, 0.26], [0.74, 0.26], [0.26, 0.74], [0.74, 0.74]];
      return cells.map((pos, i) => ({ type: 'image', src: ctx.srcs ? ctx.srcs[i % ctx.srcs.length] : ctx.src, search: !ctx.src && !ctx.srcs ? { query: (ctx.queries && ctx.queries[i % ctx.queries.length]) || 'abstract texture' } : null, start: ctx.start + i * 0.12, end: ctx.end, z: -8, w: 0.44, h: 0.44, x: pos[0], y: pos[1], rounded: 0.05, kenburns: i % 2 === 0 }));
    }
  }
};

const DEVICE_IDS = Object.keys(DEVICES);

/** Validate a device id, list the vocabulary otherwise. */
function isDevice(id) { return !!DEVICES[id]; }

/** Build the timeline tracks for a device call. Unknown device = error (strict). */
function makeTracks(id, ctx) {
  if (!DEVICES[id]) throw new Error('devices: unknown device "' + id + '" — valid: ' + DEVICE_IDS.join(', '));
  return DEVICES[id].make(Object.assign({ start: 0, end: 3 }, ctx || {})).filter(Boolean);
}

/** The device diet of a track list (counts by kind) — plan.js enforces from this. */
function dietOf(tracks, kindOf) {
  const out = {};
  for (const tr of tracks || []) {
    if (!tr) continue;
    const k = kindOf && kindOf(tr) || tr.type;
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

module.exports = { DEVICES, DEVICE_IDS, isDevice, makeTracks, dietOf };
