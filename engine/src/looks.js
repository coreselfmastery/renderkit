'use strict';

/**
 * looks.js — v13 composable look tokens. EVERY axis now changes pixels:
 *
 *   palette  -> page bg/ink/accent/accent2 vars + caption colors + scrim color
 *   type     -> display/body font stacks, weight, caps, per-rank size scale
 *   motion   -> REAL enter/exit animations (fadeUp/typewriter/glitch/...),
 *               camera push (kenburns) + default kinetic for text tracks
 *   texture  -> grain/vignette/chroma + timeline fx: letterbox, scanlines,
 *               halftone (print), scrim-behind-type (broadcast)
 *   rhythm   -> sfx hit cadence + default transitions tempo + mean-shot target
 *   sound    -> bgm/sfx suggestions for MISSING audio only
 *
 * 12 x 8 x 6 x 6 x 5 x 5 = 86,400 combinations — and since v13 each axis is
 * observable in the compiled output (test-looks-axes.js proves it per axis).
 * There is still deliberately NO DEFAULT: the engine never silently picks a
 * look — a job that wants one says so:
 *
 *   "look": { "palette": "goldwindow", "type": "broadcast",
 *             "motion": "punchy", "texture": "cinema",
 *             "rhythm": "reel", "sound": "documentary" }
 *
 * applyLook(job) fills ONLY missing fields (explicit job fields always win),
 * so authors can override any single value. Recipes (recipes/index.json) pair
 * structures with token sets — structure only; the taste stays with the author.
 */

const PALETTES = {
  goldwindow: { bg: '#0a0c12', ink: '#f4f1e8', accent: '#d4af37', accent2: '#7ef0c9', scrim: 'rgba(4,6,12,0.55)', name: 'dark navy + gold leaf' },
  bloodsimple: { bg: '#0d0507', ink: '#f7ede8', accent: '#e23b2e', accent2: '#f2c14e', scrim: 'rgba(10,3,5,0.55)', name: 'noir red + amber' },
  terminalgreen: { bg: '#04110a', ink: '#d8ffe9', accent: '#37d67a', accent2: '#9be7ff', scrim: 'rgba(2,10,6,0.55)', name: 'matrix green on black' },
  papercut: { bg: '#f5f0e6', ink: '#17130c', accent: '#c2410c', accent2: '#1d4ed8', scrim: 'rgba(245,240,230,0.65)', name: 'warm paper + burnt orange' },
  ultraviolet: { bg: '#0b0614', ink: '#efeaff', accent: '#8b5cf6', accent2: '#22d3ee', scrim: 'rgba(8,4,16,0.55)', name: 'violet neon + cyan' },
  morningshow: { bg: '#f2f7ff', ink: '#0d1b2a', accent: '#0e7fd6', accent2: '#f59e0b', scrim: 'rgba(240,247,255,0.6)', name: 'bright broadcast blue' },
  moneymoon: { bg: '#04121a', ink: '#e3f6ff', accent: '#22d3ee', accent2: '#ffd54a', scrim: 'rgba(3,15,24,0.55)', name: 'liquidity cyan + gold' },
  brutalist: { bg: '#101010', ink: '#fafafa', accent: '#ffde59', accent2: '#ff5757', scrim: 'rgba(12,12,12,0.6)', name: 'black + hazard yellow' },
  botanical: { bg: '#0d1510', ink: '#ecf5ee', accent: '#4ade80', accent2: '#facc15', scrim: 'rgba(10,20,14,0.5)', name: 'deep green + chartreuse' },
  sandstorm: { bg: '#14100a', ink: '#f8ecd8', accent: '#e8a33d', accent2: '#e2686b', scrim: 'rgba(18,14,8,0.55)', name: 'desert amber + clay' },
  coldsteel: { bg: '#0b0e13', ink: '#e8edf4', accent: '#94a8c4', accent2: '#3b82f6', scrim: 'rgba(9,12,17,0.55)', name: 'gunmetal + signal blue' },
  risograph: { bg: '#fbf6ec', ink: '#1b1b1e', accent: '#ff5470', accent2: '#0078bf', scrim: 'rgba(251,246,236,0.6)', name: 'two-ink riso print' }
};

const TYPES = {
  broadcast: { display: '"Archivo Black", Impact, sans-serif', body: '"Inter", Arial, sans-serif', weight: 900, caps: true, scale: [3.4, 1.9, 1.2], name: 'big caps + tight tracking' },
  editorial: { display: '"Playfair Display", Georgia, serif', body: '"Source Serif", Georgia, serif', weight: 700, caps: false, scale: [3.0, 1.7, 1.1], name: 'serif magazine headline' },
  monowave: { display: '"JetBrains Mono", Consolas, monospace', body: '"JetBrains Mono", monospace', weight: 700, caps: false, scale: [2.6, 1.6, 1.05], name: 'terminal mono' },
  hormozi: { display: '"Archivo Black", sans-serif', body: '"Inter", sans-serif', weight: 900, caps: true, scale: [3.8, 2.1, 1.25], name: 'fat stacked caps (viral)' },
  documentary: { display: '"Libre Baskerville", Georgia, serif', body: '"Inter", sans-serif', weight: 600, caps: false, scale: [2.4, 1.5, 1.0], name: 'quiet lower-case doc' },
  stencil: { display: '"Oswald", Impact, sans-serif', body: '"Inter", sans-serif', weight: 800, caps: true, scale: [3.2, 1.8, 1.15], name: 'condensed poster' },
  handcut: { display: '"Caveat", cursive', body: '"Inter", sans-serif', weight: 700, caps: false, scale: [2.8, 1.7, 1.1], name: 'marker annotation' },
  ticker: { display: '"Archivo Black", sans-serif', body: '"JetBrains Mono", monospace', weight: 900, caps: true, scale: [2.9, 1.75, 1.1], name: 'caps + data mono mix' }
};

const MOTIONS = {
  punchy: { enter: 'popIn', enterDur: 0.35, exit: 'none', exitDur: 0, hold: 0.22, kinetic: 'popWords', camera: { zoom: 1.0, push: 0 }, name: 'fast pops, no exits' },
  smooth: { enter: 'fadeUp', enterDur: 0.5, exit: 'fadeOut', exitDur: 0.4, hold: 0.35, kinetic: 'fade', camera: { zoom: 1.04, push: 0.2 }, name: 'gentle drift' },
  kinetic: { enter: 'slideL', enterDur: 0.4, exit: 'slideR', exitDur: 0.3, hold: 0.2, kinetic: 'charSlide', camera: { zoom: 1.06, push: 0.3 }, name: 'directional slam' },
  cinematic: { enter: 'bounceUp', enterDur: 0.45, exit: 'fadeOut', exitDur: 0.5, hold: 0.3, kinetic: 'bounce', camera: { zoom: 1.1, push: 0.5, rot: 0.4 }, name: '2.5D parallax push' },
  typewriter: { enter: 'typewriter', enterDur: 0.05, exit: 'fadeOut', exitDur: 0.3, hold: 0.4, kinetic: 'typewriter', camera: { zoom: 1.0, push: 0 }, name: 'typed reveals' },
  glitchcut: { enter: 'glitch', enterDur: 0.25, exit: 'glitch', exitDur: 0.2, hold: 0.18, kinetic: 'glitchText', camera: { zoom: 1.05, push: 0.4 }, name: 'hard glitch cuts' }
};

const TEXTURES = {
  cinema: { grain: 6, vignette: true, letterbox: 0.06, chroma: 0, name: 'film grain + letterbox' },
  clean: { grain: 0, vignette: false, letterbox: 0, chroma: 0, name: 'nothing — pure vector' },
  analog: { grain: 14, vignette: true, letterbox: 0.04, chroma: 1, name: 'heavy grain + warm CA' },
  broadcast: { grain: 0, vignette: false, letterbox: 0, chroma: 0, scrim: 0.4, name: 'scrim behind type only' },
  print: { grain: 4, vignette: false, letterbox: 0, chroma: 0, halftone: true, name: 'riso print feel' },
  hologram: { grain: 0, vignette: false, letterbox: 0, chroma: 3, scanlines: 0.2, name: 'RGB-split scanlines' }
};

const RHYTHMS = {
  reel: { hook: [0, 1.2, 2.4], meanShot: 2.0, sfxEvery: 1.6, transitionEvery: 3.0, name: 'shorts hook cadence' },
  documentary: { hook: [0, 4], meanShot: 4.5, sfxEvery: 4.0, transitionEvery: 8.0, name: 'slow burn chapters' },
  explainer: { hook: [0, 2, 4], meanShot: 3.0, sfxEvery: 2.5, transitionEvery: 5.0, name: 'steady step reveals' },
  trailer: { hook: [0, 0.8, 1.6], meanShot: 1.4, sfxEvery: 1.0, transitionEvery: 2.0, name: 'rapid escalation' },
  lecture: { hook: [0], meanShot: 6.0, sfxEvery: 5.0, transitionEvery: 0, name: 'one idea per slide' }
};

// sfx names MUST come from SFX_ONE_SHOTS in sfx.js — anything else aborts the
// render with "not a synthable name".
const SOUNDS = {
  documentary: { bgm: 'bgm:dark', sfx: ['sfx:shutter', 'sfx:bass', 'sfx:boom'], duck: true, name: 'archival + low pulse' },
  hype: { bgm: 'bgm:lofi', sfx: ['sfx:impact', 'sfx:whoosh', 'sfx:riser'], duck: true, name: 'hits + risers' },
  tense: { bgm: 'bgm:tense', sfx: ['sfx:tick', 'sfx:alarm', 'sfx:subdrop'], duck: true, name: 'clock + drones' },
  playful: { bgm: 'bgm:lofi', sfx: ['sfx:pop', 'sfx:coin', 'sfx:ding'], duck: false, name: 'pops + coins' },
  minimal: { bgm: null, sfx: ['sfx:click', 'sfx:ding'], duck: false, name: 'almost silent — clicks' }
};

const AXES = { palette: PALETTES, type: TYPES, motion: MOTIONS, texture: TEXTURES, rhythm: RHYTHMS, sound: SOUNDS };

/** Token names per axis (for GUI pickers + CLI listing). */
function listTokens() {
  const out = {};
  for (const [axis, tokens] of Object.entries(AXES)) {
    out[axis] = Object.entries(tokens).map(([id, t]) => ({ id, name: t.name }));
  }
  out.combinations = Object.values(AXES).reduce((a, t) => a * Object.keys(t).length, 1);
  return out;
}

const VISUAL_TYPES = ['image', 'video', 'text', 'shape', 'counter', 'sticker', 'graphic', 'scene3d'];

/**
 * Apply a job's chosen look (job.look = {...tokens}). Fills ONLY missing
 * fields — explicit job styling always wins. No job.look -> no-op (there is
 * no default look, on purpose: default looks are how every render ends up
 * looking the same).
 *
 * v13: every axis is now OBSERVABLE —
 *   type     -> missing style.family/weight/caps/size on text/counter tracks
 *               (sizes by rank: longest text = display scale, then h2, body)
 *   motion   -> enter/exit + kinetic + camera push (all previously partial)
 *   texture  -> timeline.fx (letterbox/scanlines/halftone) + scrim bg on type
 *   rhythm   -> sfx cadence + transition tempo hint (job.timeline.rhythm)
 */
function applyLook(job) {
  const choice = job && job.look;
  if (!choice || typeof choice !== 'object') return job;
  const bad = Object.keys(choice).filter((k) => !AXES[k] || !AXES[k][choice[k]]);
  if (bad.length) {
    throw new Error('look: unknown token(s) ' + bad.join(', ') + ' — run `rk lint` or see engine/src/looks.js; axes: ' + Object.keys(AXES).join('/'));
  }
  const pal = PALETTES[choice.palette];
  const typ = TYPES[choice.type];
  const mot = MOTIONS[choice.motion];
  const tex = TEXTURES[choice.texture];
  const snd = SOUNDS[choice.sound];
  const rh = RHYTHMS[choice.rhythm] || RHYTHMS.reel;
  const out = Object.assign({}, job);
  out.vars = Object.assign({ accent: pal.accent, accent2: pal.accent2, ink: pal.ink, bg: pal.bg }, out.vars || {});
  out.output = Object.assign({}, out.output || {});
  if (out.output.grain == null && tex.grain) out.output.grain = Math.max(0, Math.min(1, Math.round((tex.grain / 20) * 100) / 100)); // 0..1 scale
  if (out.output.vignette == null) out.output.vignette = tex.vignette ? true : undefined;
  if (out.output.chroma == null && tex.chroma) out.output.chroma = tex.chroma;

  // ---- texture -> timeline.fx (C3: letterbox / scanlines / halftone) ----
  if (out.timeline) {
    const fx = Object.assign({}, out.timeline.fx || {});
    if (fx.letterbox == null && tex.letterbox) fx.letterbox = tex.letterbox;
    if (fx.scanlines == null && tex.scanlines) { fx.scanlines = true; if (fx.scanOpacity == null) fx.scanOpacity = tex.scanlines; }
    if (fx.halftone == null && tex.halftone) fx.halftone = true;
    if (fx.vignette == null && tex.vignette) fx.vignette = 0.5;
    out.timeline = Object.assign({}, out.timeline, { fx });
    out.timeline.rhythm = out.timeline.rhythm || { meanShot: rh.meanShot, transitionEvery: rh.transitionEvery || undefined };
  }

  out.captionsStyle = Object.assign({
    style: 'hormozi-pop', position: out.output.aspect === '9:16' ? 'center' : 'bottom',
    color: pal.ink, emphColor: pal.accent, stroke: '#000', strokeWidth: 0.35
  }, out.captionsStyle || {});
  if (out.captionsStyle.family == null) out.captionsStyle.family = typ.body; // C1: body font

  if (out.timeline && Array.isArray(out.timeline.tracks)) {
    out.timeline = JSON.parse(JSON.stringify(out.timeline));
    // rank text tracks by length so the display scale lands on the hero line —
    // the SHORTEST text is the hook ("THE 8TH WONDER"), not the longest sentence
    const textIdx = [];
    (out.timeline.tracks || []).forEach((tr, i) => {
      if (tr && (tr.type === 'text')) textIdx.push({ i, len: String(tr.text || '').length });
    });
    textIdx.sort((a, b) => a.len - b.len);
    for (const tr of out.timeline.tracks || []) {
      if (!tr) continue;
      const isType = tr.type === 'text' || tr.type === 'counter';
      // C1: type axis — fonts, weight, caps, scale
      if (isType) {
        tr.style = Object.assign({}, tr.style || {});
        if (tr.style.family == null) tr.style.family = typ.display;
        if (tr.style.weight == null) tr.style.weight = typ.weight;
        if (tr.style.caps == null) tr.style.caps = typ.caps;
        if (tr.style.color == null) tr.style.color = tr.type === 'counter' ? pal.accent : pal.ink;
      }
      // C3: scrim behind type only (broadcast texture)
      if (isType && tr.style && tr.style.bg == null && tex.scrim && !tr.style.stroke) {
        tr.style.bg = pal.scrim;
      }
      // C2: motion axis — enter/exit/kinetic now REAL
      const visualish = VISUAL_TYPES.includes(tr.type);
      if (visualish && tr.enter == null && mot.enter && mot.enter !== 'none') {
        tr.enter = { type: mot.enter, dur: mot.enterDur };
      }
      if (visualish && tr.exit == null && mot.exit && mot.exit !== 'none') {
        tr.exit = { type: mot.exit, dur: mot.exitDur };
      }
      if (isType && tr.kinetic == null) tr.kinetic = mot.kinetic || undefined;
      if (isType && tr.hold == null && mot.hold) tr.hold = mot.hold;
      if (tr.type === 'image' && tr.kenburns == null) tr.kenburns = mot.camera.push > 0;
      if (tr.type === 'image' && mot.camera.push > 0 && tr.kenburns === true) {
        tr.kenburns = { from: { zoom: 1.0 }, to: { zoom: 1 + 0.12 + mot.camera.push * 0.08 } };
      }
    }
    // second pass: rank-based sizes (C1 scale) — text tracks only, missing size
    let rank = 0;
    for (const e of textIdx) {
      const tr = out.timeline.tracks[e.i];
      if (tr && tr.style && tr.style.size == null) tr.style.size = typ.scale[rank === 0 ? 0 : rank === 1 ? 1 : 2];
      rank++;
    }
    for (const tr of out.timeline.tracks || []) {
      if (tr && tr.type === 'counter' && tr.style && tr.style.size == null) tr.style.size = typ.scale[0];
      if (tr && tr.type === 'counter' && tr.style && tr.style.family == null) tr.style.family = typ.display;
    }
  }
  // sound token: only suggestions for MISSING audio — never override authored mixes
  if (!out.audio) out.audio = {};
  if (snd.bgm && !(out.audio.bgm || []).length && !((out.timeline || {}).tracks || []).some((t) => t && t.type === 'bgm')) {
    out.audio.bgm = [{ src: snd.bgm, start: 0, volume: 0.22, loop: true }];
  }
  if (snd.sfx.length && !(out.audio.sfx || []).length) {
    out.audio.sfx = snd.sfx.slice(0, 3).map((s, i) => ({ src: s, at: Number((rh.hook[i] != null ? rh.hook[i] : (0.6 * (i + 1) + i * rh.sfxEvery * 0.5)).toFixed(2)), volume: 0.5 }));
  }
  if (snd.duck && out.audio.duck == null) out.audio.duck = { enabled: true };
  out.__look = {
    tokens: choice,
    names: { palette: pal.name, type: typ.name, motion: mot.name, texture: tex.name, rhythm: rh.name, sound: snd.name },
    // v13 (C4): consumers exist — publish.js embeds this into the release body
    // + done metadata; docs/gallery.js surfaces it on the gallery card.
    texture: { grain: tex.grain, vignette: !!tex.vignette, letterbox: tex.letterbox || 0, chroma: tex.chroma || 0, halftone: !!tex.halftone, scanlines: tex.scanlines || 0, scrim: tex.scrim || 0 },
    rhythm: { meanShot: rh.meanShot, sfxEvery: rh.sfxEvery }
  };
  return out;
}

module.exports = { PALETTES, TYPES, MOTIONS, TEXTURES, RHYTHMS, SOUNDS, AXES, listTokens, applyLook };
