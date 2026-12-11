/* RenderKit v7 — docs/studio.js
 * Studio tab: multi-track timeline JSON editor + style presets + track
 * templates + live virtual-clock preview (same engine compiler as the farm).
 */
window.RKStudio = (function () {
  'use strict';
  const $ = (s) => document.querySelector(s);

  /* ---------------- track templates (click to append) ---------------- */
  const TRACK_TEMPLATES = {
    'image': { type: 'image', src: 'https://picsum.photos/seed/rk-bg/1600/900', start: 0, end: 4, z: -30, w: 1, h: 1, x: .5, y: .5, fit: 'cover', kenburns: true },
    'image+search': { type: 'image', search: { query: 'city skyline night', source: 'openverse', pick: 0 }, start: 0, end: 4, z: -30, w: 1, fit: 'cover', kenburns: true },
    'image+gen': { type: 'image', gen: { prompt: 'cinematic gold vault, dramatic light', w: 1920, h: 1080, seed: 42 }, start: 0, end: 4, z: -30, w: 1, fit: 'cover', kenburns: true },
    'image cutout (removeBg parallax)': { type: 'image', src: 'assets/demo/greenscreen.png', start: 0, end: 4, z: 40, w: .6, x: .7, y: .6, fit: 'contain', edit: { removeBg: true } },
    'video': { type: 'video', src: 'https://…/clip.mp4', trim: [0, 3], start: 0, end: 3, w: .8, volume: .8 },
    'text popWords': { type: 'text', text: 'THE MARKET NEVER SLEEPS', start: .2, end: 3, kinetic: 'popWords', stagger: .08, emphasis: ['MARKET'], style: { size: 9, color: '#ffffff', family: 'Archivo Black', y: .4 } },
    'text focus (magnates)': { type: 'text', text: 'every bubble is the same movie', start: .2, end: 4, kinetic: 'focus', stagger: .3, hold: .22, style: { size: 6, color: '#ffffff', family: 'Archivo Black', y: .5 } },
    'text hormozi': { type: 'text', text: 'WATCH THIS SECRET TRICK', start: .2, end: 3.2, kinetic: 'hormozi', stagger: .05, hold: .25, style: { size: 9.5, color: '#ffffff', emphColor: '#ffd54a', stroke: '#000000', strokeWidth: 0.4, family: 'Archivo Black', y: .52 } },
    'sticker subscribe': { type: 'sticker', preset: 'subscribe', text: 'SUBSCRIBE', start: 1, end: 5, style: { x: .5, y: .82, w: .44 }, enter: { type: 'popIn', dur: .35 } },
    'sticker lower-third': { type: 'sticker', preset: 'lower-third', text: 'RENDERKIT V8', sub: 'AI Video Studio', start: .5, end: 4.5, style: { x: .36, y: .82, w: .54, accent: '#22d3a7' }, enter: { type: 'slideL', dur: .4 } },
    'sticker progress-bar': { type: 'sticker', preset: 'progress-bar', start: 0, end: 6, style: { x: .5, y: .035, w: .9, h: .015, accent: '#22d3a7' } },
    'counter': { type: 'counter', from: 0, to: 2500000000, start: .4, end: 5.6, prefix: '$', format: 'smart', style: { size: 12, color: '#7df9ff', y: .62 } },
    'shape bar': { type: 'shape', shape: 'bar', start: 0, end: 6, style: { color: '#1a1a3a', x: .5, y: .5, w: 1, h: 1 } },
    'shape underline': { type: 'shape', shape: 'underline', start: .3, end: 3, style: { color: '#ffd54a', x: .5, y: .55, w: .4 } },
    'audio sfx': { type: 'audio', src: 'sfx:impact', at: 0.1, volume: .9 },
    'audio whoosh': { type: 'audio', src: 'sfx:whoosh', at: 2.8, volume: .7 },
    'bgm dark': { type: 'bgm', src: 'bgm:dark', start: 0, volume: .3 },
    'vo': { type: 'vo', src: 'https://…/vo.mp3', start: 0, volume: 1 },
    'transition ink': { _transition: true, at: 3, type: 'ink', dur: .6 },
    'camera keyframes': { _camera: true, keyframes: [{ t: 0, zoom: 1, x: 0, y: 0 }, { t: 6, zoom: 1.1, x: .04, y: -.02 }] }
  };

  /* ---------------- style presets (full timelines) ---------------- */
  const PRESETS = {
    'finance-doc': {
      background: '#0a0a10',
      fonts: [{ family: 'Archivo Black', gfont: true }, { family: 'Inter', gfont: true }],
      camera: { keyframes: [{ t: 0, zoom: 1 }, { t: 4, zoom: 1.07, x: .03, y: -.02, ease: 'inout' }] },
      parallax: 1,
      fx: { grain: .06, vignette: .55, letterbox: .05 },
      tracks: [
        { type: 'image', search: { query: 'stock market trading floor', source: 'openverse', pick: 0 }, start: 0, end: 4, z: -30, w: 1, fit: 'cover', blur: 2, kenburns: true },
        { type: 'shape', shape: 'bar', start: 0, end: 4, style: { color: 'rgba(5,6,10,.35)', x: .5, y: .5, w: 1, h: 1 } },
        { type: 'text', text: 'THE DAY THE MARKET DIED', start: .3, end: 3.6, kinetic: 'popWords', stagger: .09, emphasis: ['MARKET'], style: { size: 9, color: '#ffffff', family: 'Archivo Black', y: .42, emphColor: '#e33' } },
        { type: 'text', text: 'october 1987 — a story about greed', start: 1.2, end: 3.8, kinetic: 'fade', style: { size: 3.4, color: '#9aa', family: 'Inter', y: .6, caps: false, weight: 400 } },
        { type: 'audio', src: 'sfx:impact', at: .05, volume: .9 },
        { type: 'bgm', src: 'bgm:dark', start: 0, volume: .32 },
        { type: 'audio', src: 'sfx:tick', at: 2.0, volume: .6 }
      ],
      transitions: [{ at: 3.7, type: 'ink', dur: .6, color: '#0a0a10' }]
    },
    'reel-hook': {
      background: '#05060a',
      fonts: [{ family: 'Archivo Black', gfont: true }],
      parallax: 1.4,
      fx: { grain: .05, vignette: .4 },
      tracks: [
        { type: 'shape', shape: 'bar', start: 0, end: 6, style: { color: '#111327', x: .5, y: .5, w: 1, h: 1 } },
        { type: 'counter', from: 0, to: 100, start: .1, end: 1.0, suffix: '%', style: { size: 26, color: '#22d3a7', y: .3 } },
        { type: 'text', text: 'this changes everything', start: 1.0, end: 3.0, kinetic: 'popWords', stagger: .07, style: { size: 8, color: '#fff', family: 'Archivo Black', y: .5 } },
        { type: 'text', text: 'watch till the end', start: 3.4, end: 5.6, kinetic: 'focus', stagger: .25, hold: .2, style: { size: 7, color: '#ffd54a', family: 'Archivo Black', y: .5 } },
        { type: 'audio', src: 'sfx:pop', at: .1, volume: .9 },
        { type: 'bgm', src: 'bgm:tense', start: 0, volume: .3 },
        { type: 'audio', src: 'sfx:whoosh', at: 1.0, volume: .8 },
        { type: 'audio', src: 'sfx:impact', at: 3.4, volume: .9 }
      ],
      transitions: [{ at: 3.2, type: 'flash', dur: .3 }]
    },
    'kinetic-quote': {
      background: '#0e0e12',
      fonts: [{ family: 'Playfair Display', gfont: true }],
      fx: { grain: .04, vignette: .35 },
      tracks: [
        { type: 'text', text: 'compound interest', start: .2, end: 2.0, kinetic: 'focus', stagger: .28, hold: .3, style: { size: 8, color: '#fff', family: 'Playfair Display', y: .45 } },
        { type: 'text', text: 'is the eighth wonder', start: 2.0, end: 4.0, kinetic: 'charSlide', stagger: .05, style: { size: 7, color: '#ffd54a', family: 'Playfair Display', y: .45 } },
        { type: 'text', text: '— attributed to einstein', start: 4.0, end: 5.6, kinetic: 'fade', style: { size: 3.2, color: '#889', family: 'Playfair Display', y: .62, caps: false, weight: 400 } },
        { type: 'bgm', src: 'bgm:lofi', start: 0, volume: .25 },
        { type: 'audio', src: 'sfx:ding', at: 2.0, volume: .5 }
      ],
      transitions: [{ at: 1.9, type: 'fade', dur: .5 }]
    },
    'countdown': {
      background: '#05060a',
      fonts: [{ family: 'Archivo Black', gfont: true }],
      fx: { vignette: .45, grain: .04 },
      tracks: [
        { type: 'text', text: 'top 5 money rules', start: .2, end: 2.2, kinetic: 'popWords', stagger: .08, style: { size: 8, color: '#fff', family: 'Archivo Black', y: .18 } },
        { type: 'counter', from: 5, to: 1, start: 2.4, end: 5.4, decimals: 0, style: { size: 30, color: '#ffd54a', y: .45 } },
        { type: 'shape', shape: 'underline', start: 2.6, end: 5.4, style: { color: '#22d3a7', x: .5, y: .63, w: .5 } },
        { type: 'audio', src: 'sfx:drumhit', at: 2.4, volume: .8 },
        { type: 'bgm', src: 'bgm:dark', start: 0, volume: .28 },
        { type: 'audio', src: 'sfx:tick', at: 4.4, volume: .7 }
      ],
      transitions: [{ at: 2.3, type: 'glitch', dur: .4 }]
    },
    'dataviz': {
      background: '#071018',
      fonts: [{ family: 'Archivo Black', gfont: true }, { family: 'Inter', gfont: true }],
      fx: { vignette: .35, scanlines: false },
      tracks: [
        { type: 'text', text: 'the math they never taught you', start: .2, end: 2.4, kinetic: 'popWords', stagger: .07, style: { size: 6.5, color: '#fff', family: 'Archivo Black', y: .2 } },
        { type: 'counter', from: 0, to: 349000, start: .4, end: 4.0, prefix: '$', style: { size: 15, color: '#7df9ff', y: .45 } },
        { type: 'shape', shape: 'bar', start: .4, end: 4, style: { color: 'rgba(125,249,255,.12)', x: .5, y: .62, w: .5, h: .06 } },
        { type: 'text', text: 'from 48000 invested', start: 2.2, end: 4.4, kinetic: 'fade', style: { size: 3.6, color: '#9bb', family: 'Inter', y: .72, caps: false, weight: 400 } },
        { type: 'audio', src: 'sfx:riser', at: .2, volume: .4 },
        { type: 'bgm', src: 'bgm:tense', start: 0, volume: .26 },
        { type: 'audio', src: 'sfx:cash', at: 3.6, volume: .7 }
      ],
      transitions: [{ at: 2.3, type: 'wipe', dur: .5, accent: '#7df9ff' }]
    },
    'ai-slideshow': {
      background: '#0a0a0f',
      fonts: [{ family: 'Archivo Black', gfont: true }],
      camera: { keyframes: [{ t: 0, zoom: 1 }, { t: 6, zoom: 1.09, x: .05 }] },
      parallax: 1.2,
      fx: { grain: .07, vignette: .5 },
      tracks: [
        { type: 'image', gen: { prompt: 'cinematic gold vault interior, moody light, photorealistic', w: 1920, h: 1080, seed: 11 }, start: 0, end: 3, z: -30, w: 1, fit: 'cover', kenburns: true },
        { type: 'image', gen: { prompt: 'wall street skyscrapers at dusk, cinematic, photorealistic', w: 1920, h: 1080, seed: 22 }, start: 3, end: 6, z: -30, w: 1, fit: 'cover', kenburns: true },
        { type: 'text', text: 'where money sleeps', start: .4, end: 2.6, kinetic: 'popWords', stagger: .1, style: { size: 8, color: '#fff', family: 'Archivo Black', y: .5 } },
        { type: 'text', text: 'and where it hunts', start: 3.4, end: 5.6, kinetic: 'focus', stagger: .3, style: { size: 7, color: '#ffd54a', family: 'Archivo Black', y: .5 } },
        { type: 'audio', src: 'sfx:whoosh', at: 3.0, volume: .7 },
        { type: 'bgm', src: 'bgm:dark', start: 0, volume: .3 },
        { type: 'audio', src: 'sfx:boom', at: 5.5, volume: .6 }
      ],
      transitions: [{ at: 3.0, type: 'burn', dur: .7 }]
    },
    'story-stock': {
      background: '#0d0d0d',
      fonts: [{ family: 'Archivo Black', gfont: true }],
      fx: { grain: .05, vignette: .4 },
      tracks: [
        { type: 'image', search: { query: '1920s great depression breadline', source: 'openverse', pick: 0 }, start: 0, end: 3, z: -30, w: 1, fit: 'cover', kenburns: true },
        { type: 'image', search: { query: 'vintage bank building facade', source: 'openverse', pick: 1 }, start: 3, end: 6, z: -30, w: 1, fit: 'cover', kenburns: true },
        { type: 'text', text: '1933. banks failed. everything froze.', start: .4, end: 5.6, kinetic: 'typewriter', stagger: .06, style: { size: 5.5, color: '#f4ead8', family: 'Archivo Black', y: .78, bg: 'rgba(0,0,0,.45)' } },
        { type: 'audio', src: 'sfx:typewriter', at: .5, volume: .5 },
        { type: 'bgm', src: 'bgm:lofi', start: 0, volume: .22 },
        { type: 'audio', src: 'sfx:shutter', at: 3.05, volume: .6 }
      ],
      transitions: [{ at: 3.0, type: 'paper', dur: .6 }]
    },
    'glitch-promo': {
      background: '#08000f',
      fonts: [{ family: 'Archivo Black', gfont: true }],
      fx: { scanlines: true, scanOpacity: .22, vignette: .5, grain: .06 },
      tracks: [
        { type: 'shape', shape: 'bar', start: 0, end: 5, style: { color: '#12002a', x: .5, y: .5, w: 1, h: 1 } },
        { type: 'text', text: 'SYSTEM ONLINE', start: .2, end: 2.4, kinetic: 'shake', stagger: .05, style: { size: 9, color: '#7df9ff', family: 'Archivo Black', y: .4, emphColor: '#ff2e88' } },
        { type: 'counter', from: 0, to: 999999, start: .2, end: 2.4, style: { size: 6, color: '#ff2e88', y: .68 } },
        { type: 'text', text: 'renderkit v3', start: 2.6, end: 4.8, kinetic: 'wobble', stagger: .07, style: { size: 10, color: '#fff', family: 'Archivo Black', y: .5 } },
        { type: 'audio', src: 'sfx:glitch', at: .15, volume: .8 },
        { type: 'audio', src: 'sfx:zap', at: 1.2, volume: .6 },
        { type: 'audio', src: 'sfx:laser', at: 2.6, volume: .7 },
        { type: 'bgm', src: 'bgm:dark', start: 0, volume: .3 }
      ],
      transitions: [{ at: 2.5, type: 'glitch', dur: .45 }]
    },
    'lofi-loop': {
      background: '#101014',
      fonts: [{ family: 'Playfair Display', gfont: true }],
      fx: { grain: .09, vignette: .45 },
      tracks: [
        { type: 'image', gen: { prompt: 'lofi anime girl studying by rainy window, cozy, illustration', w: 1920, h: 1080, seed: 7 }, start: 0, end: 8, z: -30, w: 1, fit: 'cover', kenburns: true, blur: 1 },
        { type: 'text', text: 'study with me', start: 1, end: 7, kinetic: 'fade', style: { size: 5, color: '#fff', family: 'Playfair Display', y: .8, caps: false } },
        { type: 'bgm', src: 'bgm:lofi', start: 0, volume: .35 },
        { type: 'audio', src: 'sfx:hat', at: 1.0, volume: .4 }
      ]
    },
    'viral-hormozi': {
      background: '#05060c',
      fonts: [{ family: 'Archivo Black', gfont: true }, { family: 'Inter', gfont: true }],
      parallax: 1.3,
      fx: { grain: .04, vignette: .42 },
      tracks: [
        { type: 'image', search: { query: 'neon cyber city night', source: 'openverse', pick: 0 }, start: 0, end: 6, z: -30, w: 1, fit: 'cover', blur: 1, kenburns: true },
        { type: 'shape', shape: 'bar', start: 0, end: 6, style: { color: 'rgba(5,7,14,0.48)', x: .5, y: .5, w: 1, h: 1 } },
        { type: 'sticker', preset: 'progress-bar', start: 0, end: 6, z: 40, style: { x: .5, y: .035, w: .9, h: .014, accent: '#22d3a7' } },
        { type: 'sticker', preset: 'badge-live', text: 'VIRAL V8', start: .2, end: 5.8, z: 30, style: { x: .24, y: .12, w: .28 }, enter: { type: 'popIn', dur: .3 } },
        { type: 'text', text: 'STOP SCROLLING RIGHT NOW', start: .15, end: 2.8, z: 25, kinetic: 'hormozi', stagger: .05, hold: .25, style: { size: 9.5, color: '#ffffff', emphColor: '#ffd54a', stroke: '#000', strokeWidth: .45, family: 'Archivo Black', y: .45 } },
        { type: 'text', text: 'THIS ONE MOVE CHANGES EVERYTHING', start: 3.0, end: 5.8, z: 25, kinetic: 'hormozi', stagger: .05, hold: .24, style: { size: 8.5, color: '#ffffff', emphColor: '#22d3a7', stroke: '#000', strokeWidth: .45, family: 'Archivo Black', y: .45 } },
        { type: 'sticker', preset: 'arrow-up', start: 3.4, end: 5.8, z: 32, style: { x: .5, y: .66, w: .14, accent: '#ffd54a' }, keyframes: [{ t: 0, x: .5, y: .72, scale: .8 }, { t: .4, x: .5, y: .64, scale: 1.08, ease: 'spring' }] },
        { type: 'sticker', preset: 'subscribe', text: 'FOLLOW FOR PART 2', start: 3.5, end: 5.9, z: 35, style: { x: .5, y: .82, w: .62 }, enter: { type: 'bounceUp', dur: .35 } },
        { type: 'bgm', src: 'bgm:dark', start: 0, volume: .32 },
        { type: 'audio', src: 'sfx:impact', at: .1, volume: .85 },
        { type: 'audio', src: 'sfx:whoosh', at: 2.95, volume: .8 },
        { type: 'audio', src: 'sfx:pop', at: 3.5, volume: .75 }
      ],
      transitions: [{ at: 2.95, type: 'whip', dur: .35 }]
    },
    'cinematic-trailer': {
      background: '#040508',
      fonts: [{ family: 'Archivo Black', gfont: true }, { family: 'Inter', gfont: true }],
      camera: { keyframes: [{ t: 0, zoom: 1 }, { t: 6, zoom: 1.12, x: .02, ease: 'inout' }] },
      fx: { grain: .07, vignette: .55, letterbox: .12 },
      tracks: [
        { type: 'image', gen: { prompt: 'epic futuristic space station orbit, moody cinema light, photorealistic', w: 1920, h: 1080, seed: 77 }, start: 0, end: 6, z: -30, w: 1, fit: 'cover', kenburns: true },
        { type: 'text', text: 'THE FUTURE ARRIVES', start: .4, end: 2.8, kinetic: 'charSlide', stagger: .04, style: { size: 7.5, color: '#fff', family: 'Archivo Black', y: .46 } },
        { type: 'counter', from: 2020, to: 2026, decimals: 0, start: 3.2, end: 5.6, style: { size: 18, color: '#22d3a7', y: .46 } },
        { type: 'sticker', preset: 'lower-third', text: 'RENDERKIT V8 ENGINE', sub: 'ZERO-SETUP CINEMA PIPELINE', start: 1.0, end: 5.5, z: 30, style: { x: .34, y: .80, w: .46, accent: '#7c5cff' }, enter: { type: 'slideL', dur: .45 } },
        { type: 'bgm', src: 'bgm:tense', start: 0, volume: .35 },
        { type: 'audio', src: 'sfx:riser', at: .2, volume: .5 },
        { type: 'audio', src: 'sfx:boom', at: 3.1, volume: .85 }
      ],
      transitions: [{ at: 3.0, type: 'burn', dur: .6, accent: '#7c5cff' }]
    },
    'product-launch': {
      background: '#070b14',
      fonts: [{ family: 'Archivo Black', gfont: true }, { family: 'Inter', gfont: true }],
      fx: { vignette: .35 },
      tracks: [
        { type: 'shape', shape: 'ring', start: 0, end: 6, z: 5, style: { x: .5, y: .5, w: .42, color: 'rgba(124,92,255,0.28)', glow: '#7c5cff' } },
        { type: 'sticker', preset: 'pill-tag', text: 'JUST LAUNCHED · V8', start: .2, end: 5.8, z: 25, style: { x: .5, y: .22, w: .28, accent: '#22d3a7' }, enter: { type: 'popIn', dur: .35 } },
        { type: 'text', text: 'CREATE IN SECONDS', start: .4, end: 3.2, z: 20, kinetic: 'popWords', stagger: .08, emphasis: ['SECONDS'], style: { size: 8.5, color: '#fff', emphColor: '#22d3a7', family: 'Archivo Black', y: .45 } },
        { type: 'sticker', preset: 'callout', text: '10× FASTER WORKFLOW', sub: 'Drag, keyframe & publish from any browser', start: 2.2, end: 5.8, z: 30, style: { x: .5, y: .68, w: .48, accent: '#7c5cff' }, enter: { type: 'slideUp', dur: .4 } },
        { type: 'bgm', src: 'bgm:lofi', start: 0, volume: .28 },
        { type: 'audio', src: 'sfx:ding', at: .3, volume: .6 },
        { type: 'audio', src: 'sfx:whoosh', at: 2.2, volume: .7 }
      ],
      transitions: [{ at: 2.2, type: 'rgbSplit', dur: .3 }]
    },
    'news-bar': {
      background: '#0a0a12',
      fonts: [{ family: 'Archivo Black', gfont: true }, { family: 'Inter', gfont: true }],
      fx: { vignette: .3 },
      tracks: [
        { type: 'shape', shape: 'bar', start: 0, end: 6, style: { color: '#b00202', x: .5, y: .12, w: 1, h: .09 } },
        { type: 'text', text: 'breaking', start: .2, end: 6, kinetic: 'none', style: { size: 4.4, color: '#fff', family: 'Archivo Black', y: .12, weight: 900 } },
        { type: 'shape', shape: 'bar', start: 0, end: 6, style: { color: 'rgba(255,255,255,.08)', x: .5, y: .5, w: 1, h: .55 } },
        { type: 'text', text: 'fed raises rates again', start: .4, end: 5.8, kinetic: 'charSlide', stagger: .04, style: { size: 7, color: '#fff', family: 'Archivo Black', y: .45 } },
        { type: 'counter', from: 0, to: 5.5, start: .4, end: 5.8, decimals: 2, suffix: '%', style: { size: 12, color: '#ffd54a', y: .68 } },
        { type: 'audio', src: 'sfx:alarm', at: .1, volume: .5 },
        { type: 'bgm', src: 'bgm:tense', start: 0, volume: .24 },
        { type: 'audio', src: 'sfx:ding', at: 4.0, volume: .6 }
      ],
      transitions: [{ at: .25, type: 'wipe', dur: .4, accent: '#b00202' }]
    }
  };

  /* ---------------- preview (mini virtual-clock player) ---------------- */
  let pvJob = null, pvState = { t: 0, playing: false, dur: 6, lastRAF: 0 };
  let pvBridge2 = null; // v12.4: sandbox bridge for pvFrame2 (nonce per load)

  function buildDoc(job) {
    // resolve search/gen to browser-friendly URLs for preview only
    const j = JSON.parse(JSON.stringify(job));
    (j.timeline.tracks || []).forEach((tr) => {
      if (tr.type === 'image' && tr.search) {
        if (tr.search.source === 'pollinations') {
          tr.src = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(tr.search.query) + '?width=1280&height=720&nologo=true';
        } else {
          tr.src = 'https://picsum.photos/seed/' + encodeURIComponent(String(tr.search.query).replace(/\W+/g, '-').slice(0, 40)) + '/1280/720';
        }
      } else if (tr.type === 'image' && tr.gen) {
        tr.src = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(tr.gen.prompt) + '?width=' + (tr.gen.w || 1280) + '&height=' + (tr.gen.h || 720) + '&seed=' + (tr.gen.seed || 42) + '&nologo=true';
      } else if (tr.type === 'image' && tr.src && !/^(https?:|data:)/.test(tr.src)) {
        // repo-relative path -> raw URL for preview
        tr.src = 'https://raw.githubusercontent.com/' + window.RK_GUI_REPO + '/main/' + String(tr.src).replace(/^\/+/, '');
      }
    });
    const html = window.RKTimeline.compileTimeline(j, { media: {} });
    const runtime = window.__RK_RUNTIME_SRC__ || '';
    const boot = '<script>' + runtime + '</scr' + 'ipt>' +
      (pvBridge2 ? pvBridge2.hostSnippet() : ''); // v12.4: sandbox control channel
    let doc = html;
    if (/<head[^>]*>/i.test(doc)) doc = doc.replace(/<head([^>]*)>/i, '<head$1>' + boot);
    else doc = boot + doc;
    return doc;
  }

  function loadPreview(job) {
    if (!window.RKTimeline) return 'compiler not loaded';
    const frame = document.getElementById('pvFrame2');
    let html;
    try { html = buildDoc(job); }
    catch (e) { return 'compile error: ' + e.message; }
    pvJob = job;
    pvState.dur = Math.max(0.5, Number(job.duration) || 6);
    const keepT = pvState.preserveTime ? Math.max(0, Math.min(pvState.dur, pvState.t || 0)) : 0;
    pvState.preserveTime = false;
    pvState.t = keepT; pvState.playing = false;
    // v12.4: fresh bridge per load (new nonce; old host dies with the document)
    if (pvBridge2) { try { pvBridge2.destroy(); } catch (e) {} }
    pvBridge2 = window.RKBridge ? window.RKBridge.mount(frame, { settleMs: 180 }) : null;
    frame.srcdoc = html;
    if (pvBridge2) {
      let armed = false;
      const go = () => { if (armed) return; armed = true; seek(keepT); layout(); };
      pvBridge2.ready(go);
      setTimeout(go, 1600); // bridge silent — fall back to the old timing hack
    } else {
      setTimeout(() => { seek(keepT); layout(); }, 180);
    }
    return null;
  }

  function layout() {
    const wrap = document.getElementById('pvStageWrap2');
    const frame = document.getElementById('pvFrame2');
    const job = pvJob || {};
    const aspect = (job.output && job.output.aspect) || '16:9';
    if (window.RK_STUDIO_LAYOUT) { try { window.RK_STUDIO_LAYOUT(aspect); } catch (e) {} }
    const VPS = { '16:9': [16, 9], '9:16': [9, 16], '1:1': [1, 1], '4:5': [4, 5], '3:4': [3, 4], '21:9': [21, 9], '2:1': [2, 1] };
    const [aw, ah] = VPS[aspect] || VPS['16:9'];
    const ar = aw / ah;
    const availW = (wrap.parentElement && wrap.parentElement.clientWidth) || 560;
    const maxH = Math.min(Math.max(380, window.innerHeight * 0.55), 640);
    let w = Math.min(availW, maxH * ar), h = w / ar;
    if (h > maxH) { h = maxH; w = h * ar; }
    wrap.style.width = Math.round(w) + 'px';
    wrap.style.height = Math.round(h) + 'px';
    const BASE = { '16:9': [960, 540], '9:16': [540, 960], '1:1': [540, 540], '4:5': [540, 675], '3:4': [540, 720], '21:9': [1280, 540], '2:1': [1080, 540] };
    const [bw, bh] = BASE[aspect] || BASE['16:9'];
    frame.style.width = bw + 'px';
    frame.style.height = bh + 'px';
    frame.style.transformOrigin = '0 0';
    frame.style.transform = 'scale(' + (w / bw) + ')';
  }

  function applyT(t) {
    // v12.4: the frame is sandboxed (allow-scripts) — setTime goes through the
    // nonce-validated postMessage bridge. Same coalescing guard as v8, with the
    // ack arriving as a bridge reply.
    if (pvBridge2) {
      if (pvState.applying) {
        pvState.pendingT = t;
      } else {
        pvState.applying = true;
        let guard = setTimeout(() => {
          pvState.applying = false;
          if (pvState.pendingT != null) { const nx = pvState.pendingT; pvState.pendingT = null; applyT(nx); }
        }, 600);
        pvBridge2.setTime(t, (ack) => {
          clearTimeout(guard);
          pvState.applying = false;
          if (ack && ack.ok && pvState.pendingT != null) { const nx = pvState.pendingT; pvState.pendingT = null; applyT(nx); }
        });
      }
    }
    if (window.RK_STUDIO_TIME_CHANGE) { try { window.RK_STUDIO_TIME_CHANGE(t, pvState.dur); } catch (e) {} }
  }
  function seek(t) { pvState.t = Math.max(0, Math.min(t, pvState.dur)); applyT(pvState.t); paint(); }
  function paint() {
    const f = document.getElementById('tlFill');
    if (f) f.style.width = (pvState.t / pvState.dur * 100) + '%';
    const tt = document.getElementById('tlTime');
    if (tt) tt.textContent = fmt(pvState.t) + ' / ' + fmt(pvState.dur);
    const sk = document.getElementById('tlSeek');
    if (sk) sk.value = Math.round(pvState.t * 1000);
  }
  function fmt(t) { const m = Math.floor(t / 60); const s = t - m * 60; return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1); }

  function tick(now) {
    const dt = pvState.lastRAF ? Math.min(0.1, Math.max(0, (now - pvState.lastRAF) / 1000)) : 0;
    pvState.lastRAF = now;
    if (pvState.playing) {
      pvState.t = Math.min(pvState.dur, pvState.t + dt);
      applyT(pvState.t);
      paint();
      // fire timeline audio via WebAudio synth (names only)
      if (pvJob && pvJob.timeline) {
        (pvJob.timeline.tracks || []).forEach((tr) => {
          if (tr.type === 'audio' && window.RKSfx && window.RKSfx.isSynth(tr.src)) {
            const at = Number(tr.at != null ? tr.at : tr.start) || 0;
            if (at > (pvState.lastT || -1) && at <= pvState.t) {
              window.RKSfx.fire(tr.src, tr.volume != null ? tr.volume : .8);
            }
          }
        });
        const bgm = (pvJob.timeline.tracks || []).find((tr) => tr.type === 'bgm' && window.RKSfx && window.RKSfx.isSynth(tr.src));
        if (bgm && pvState.t >= (bgm.start || 0) && !pvState.bgmOn) {
          pvState.bgmOn = true; window.RKSfx.fire(bgm.src, bgm.volume != null ? bgm.volume : .3);
        }
      }
      pvState.lastT = pvState.t;
      if (pvState.t >= pvState.dur) { pvState.playing = false; pvState.bgmOn = false; window.RKSfx && window.RKSfx.stopAll(); }
    }
    requestAnimationFrame(tick);
  }

  /* ---------------- v6: editor sync hooks ---------------- */
  function editorRefresh() {
    if (window.RKTimelineEditor && window.RKTimelineEditor.refresh) {
      try { window.RKTimelineEditor.refresh(true); } catch (e) {}
    }
  }
  // any change to the JSON textarea reflects in the visual editor
  const taHook = document.getElementById('tlJson');
  if (taHook) {
    let edT = null;
    taHook.addEventListener('input', () => {
      clearTimeout(edT);
      edT = setTimeout(editorRefresh, 500);
    });
  }
  window.RK_STUDIO_EDITOR_CHANGED = function () {
    // visual editor changed the JSON — validate lightly + refresh preview meta
    const obj = safeParse(document.getElementById('tlJson').value);
    if (obj) msg('✓ visual editor: ' + (obj.tracks || []).length + ' track(s) — JSON synced (both directions)');
  };

  /* ---------------- init ---------------- */
  function init() {
    // template chips
    const holder = document.getElementById('tlTemplates');
    if (holder) {
      Object.keys(TRACK_TEMPLATES).forEach((k) => {
        const b = document.createElement('button');
        b.className = 'btn tiny';
        b.textContent = k;
        b.title = JSON.stringify(TRACK_TEMPLATES[k]);
        b.addEventListener('click', () => {
          const ta = document.getElementById('tlJson');
          let obj = safeParse(ta.value) || { tracks: [] };
          obj.tracks = obj.tracks || [];
          const t = TRACK_TEMPLATES[k];
          if (t._transition) { obj.transitions = obj.transitions || []; obj.transitions.push(t); }
          else if (t._camera) { obj.camera = { keyframes: t.keyframes }; }
          else obj.tracks.push(JSON.parse(JSON.stringify(t)));
          ta.value = JSON.stringify(obj, null, 2);
          editorRefresh();
        });
        holder.appendChild(b);
      });
    }
    // preset buttons
    document.querySelectorAll('[data-tlpreset]').forEach((b) => {
      b.addEventListener('click', () => {
        const p = PRESETS[b.dataset.tlpreset];
        if (!p) return;
        const ta = document.getElementById('tlJson');
        ta.value = JSON.stringify(p, null, 2);
        editorRefresh();
        const asp = (b.dataset.tlpreset === 'reel-hook' || b.dataset.tlpreset === 'viral-hormozi') ? '9:16' : '16:9';
        loadPreview({ timeline: JSON.parse(JSON.stringify(p)), output: { aspect: asp, fps: 30 }, duration: 6 });
        msg('preset "' + b.dataset.tlpreset + '" loaded — edit visually or as JSON, then "→ Use in Render tab"');
      });
    });
    // actions
    document.getElementById('btnTlValidate') && document.getElementById('btnTlValidate').addEventListener('click', () => {
      const obj = safeParse(document.getElementById('tlJson').value);
      if (!obj) return msg('✗ invalid JSON', true);
      const errs = validateTimeline(obj);
      msg(errs.length ? '✗ ' + errs.length + ' issue(s): ' + errs.join(' · ') : '✓ timeline valid — ' + (obj.tracks || []).length + ' track(s), ' + (obj.transitions || []).length + ' transition(s)');
    });
    document.getElementById('btnTlApply') && document.getElementById('btnTlApply').addEventListener('click', () => {
      const obj = safeParse(document.getElementById('tlJson').value);
      if (!obj) return msg('✗ invalid JSON', true);
      const errs = validateTimeline(obj);
      if (errs.length) return msg('✗ fix first: ' + errs.join(' · '), true);
      if (window.RK_GUI_USE_TIMELINE) window.RK_GUI_USE_TIMELINE(obj);
    });
    document.getElementById('btnTlFromRender') && document.getElementById('btnTlFromRender').addEventListener('click', () => {
      const j = window.RK_GUI_COLLECT && window.RK_GUI_COLLECT();
      if (j && j.timeline) { document.getElementById('tlJson').value = JSON.stringify(j.timeline, null, 2); editorRefresh(); msg('loaded the Render tab job timeline'); }
      else msg('no timeline in the current Render job yet');
    });
    document.getElementById('btnTlPreview') && document.getElementById('btnTlPreview').addEventListener('click', () => {
      const obj = safeParse(document.getElementById('tlJson').value);
      if (!obj) return msg('✗ invalid JSON', true);
      const aspect = (window.RK_GUI_COLLECT && window.RK_GUI_COLLECT().output.aspect) || '16:9';
      const dur = (window.RK_GUI_COLLECT && window.RK_GUI_COLLECT().duration) || 6;
      const err = loadPreview({ timeline: obj, output: { aspect, fps: 30 }, duration: dur });
      msg(err ? '✗ ' + err : '▶ previewing — press play on the mini bar');
    });
    const play = document.getElementById('tlPlay');
    play && play.addEventListener('click', () => {
      pvState.playing = !pvState.playing;
      if (pvState.playing && pvState.t >= pvState.dur) { pvState.t = 0; pvState.bgmOn = false; window.RKSfx && window.RKSfx.stopAll(); }
      play.textContent = pvState.playing ? '⏸' : '▶';
    });
    const sk = document.getElementById('tlSeek');
    sk && sk.addEventListener('input', (e) => {
      pvState.playing = false; window.RKSfx && window.RKSfx.stopAll(); pvState.bgmOn = false;
      seek(Number(e.target.value) / 1000);
    });
    requestAnimationFrame(tick);
    window.addEventListener('resize', layout);
  }

  function safeParse(s) { try { const o = JSON.parse(s); return o && typeof o === 'object' ? o : null; } catch (e) { return null; } }
  function msg(m, isErr) {
    const el = document.getElementById('tlMsg');
    if (el) el.textContent = m;
    if (isErr && window.toast) window.toast(m, 'err');
  }

  function validateTimeline(tl) {
    const errs = [];
    if (!tl || typeof tl !== 'object') { errs.push('timeline must be an object'); return errs; }
    if (!Array.isArray(tl.tracks) || !tl.tracks.length) errs.push('tracks[] required (empty timeline)');
    (tl.tracks || []).forEach((tr, i) => {
      if (!tr.type) errs.push('track ' + i + ': type required');
      if (['image', 'video', 'audio', 'bgm', 'vo'].includes(tr.type) && !tr.src && !(tr.type === 'image' && (tr.search || tr.gen))) errs.push('track ' + i + ' (' + tr.type + '): src (or search/gen) required');
      if (tr.type === 'image' && tr.search && !tr.search.query) errs.push('track ' + i + ': search.query required');
      if (tr.type === 'image' && tr.gen && !tr.gen.prompt) errs.push('track ' + i + ': gen.prompt required');
      if (tr.type === 'text' && !tr.text) errs.push('track ' + i + ' (text): text required');
      if (tr.type === 'counter' && tr.to == null) errs.push('track ' + i + ' (counter): to required');
      // v11 (H12): resolve string anchors ('end'/'auto' = timeline duration) before
      // comparing — v10 rejected the engine's own `end: 'end'` anchors.
      const __rEnd = (tr.end === 'end' || tr.end === 'auto') ? Number.POSITIVE_INFINITY : Number(tr.end);
      const __rStart = (tr.start === 'auto' || tr.start === 'after') ? 0 : Number(tr.start);
      if (tr.end != null && tr.start != null && (Number.isFinite(__rEnd) || __rEnd === Number.POSITIVE_INFINITY) && (Number.isFinite(__rStart) || __rEnd === Number.POSITIVE_INFINITY) && !(__rEnd > __rStart)) errs.push('track ' + i + ': end must be > start');
    });
    (tl.transitions || []).forEach((t, i) => {
      if (t.at == null) errs.push('transition ' + i + ': at required');
      if (!t.type) errs.push('transition ' + i + ': type required');
    });
    if (tl.camera && tl.camera.keyframes && !tl.camera.keyframes.length) errs.push('camera.keyframes empty');
    return errs;
  }

  function previewCurrent(preserveTime) {
    const obj = safeParse((document.getElementById('tlJson') || {}).value);
    if (!obj) return 'invalid JSON';
    const collected = (window.RK_GUI_COLLECT && window.RK_GUI_COLLECT()) || {};
    const aspect = (pvJob && pvJob.output && pvJob.output.aspect) || (collected.output && collected.output.aspect) || '16:9';
    const dur = Math.max(Number(collected.duration) || 0, (obj.tracks || []).reduce((m, t) => Math.max(m, Number(t.end) || 0), 0), 6);
    pvState.preserveTime = !!preserveTime;
    return loadPreview({ timeline: obj, output: { aspect, fps: 30 }, duration: dur });
  }
  return { init, PRESETS, TRACK_TEMPLATES, validateTimeline, loadPreview, previewCurrent, seek, getTime: () => pvState.t, getDuration: () => pvState.dur, layout, setAspect: (asp) => { if (!pvJob) pvJob = { output: { aspect: asp } }; else pvJob.output.aspect = asp; previewCurrent(true); }, bridge: () => pvBridge2 };
})();
