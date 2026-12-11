/* farm.js — RenderKit v10 Kaggle GPU Farm tab (browser).
 *
 * The static mirror of farm/models.js + the farm section of llms.txt: shows
 * the best-model catalog for Kaggle T4 x2, how the auto-notebook pipeline
 * runs, credential setup, and copy-paste job snippets for every modality.
 * Pure vanilla JS — no build step, no keys, no installs.
 */
'use strict';

/* eslint-disable no-unused-vars */
const RK_FARM_MODELS = {
  image: [
    { id: 'sdxl', name: 'SDXL Base 1.0', vendor: 'Stability AI', license: 'Open RAIL++-M',
      vram: '3.5B · ~7 GB fp16 · 16 GB T4 proven', flag: 'DEFAULT (v10)',
      why: 'The most reliable T4 image model ever shipped — v10 verified END-TO-END on Kaggle T4 x2: real 1920x1080 frames in ~78s with vae tiling, zero failures. Farm default since the 6B Z-Image DiT proved to need 16-20 GB for full-size inference (a T4 offers 14.6).' },
    { id: 'zimage-turbo', name: 'Z-Image-Turbo', vendor: 'Alibaba Tongyi-MAI', license: 'Apache-2.0',
      vram: '6B DiT · 16-20 GB full-size · OPT-IN', flag: 'OPT-IN (capped)',
      why: 'Top-ranked open image model of 2026 — photoreal, EN/CN text-in-image, 8 NFEs. On a 14.6 GB T4 it runs as an explicit opt-in (model: "zimage-turbo") with bf16 + cpu-offload at a capped canvas, then upscales to your exact WxH. Shines on bigger GPUs.' }
  ],
  sfx: [
    { id: 'mmaudio', name: 'MMAudio large_44k_v2', vendor: 'HK Chengrex · CVPR 2025', license: 'MIT (code + weights)',
      vram: '~6 GB fp16 · 44.1 kHz', flag: 'DEFAULT',
      why: 'Best open text-to-audio SFX model — CVPR-2025 multimodal joint training, ~2 GB weights, seconds per effect. Runs one process per GPU for parallel generation; fp32 relaunch guard on fp16 hiccups.' }
  ],
  bgm: [
    { id: 'acestep', name: 'ACE-Step v1.5 turbo', vendor: 'ACE Studio + StepFun', license: 'MIT + open weights',
      vram: '2B turbo DiT + 0.6B LM · <4 GB', flag: 'DEFAULT',
      why: 'Strongest open music generator of 2026 — minutes-long instrumental beds or full vocal songs at 8 diffusion steps, isolated uv env (own torch cu128 + python 3.11), safe "pt" LM backend.' }
  ],
  voice: [
    { id: 'kokoro', name: 'Kokoro-82M', vendor: 'hexgrad', license: 'Apache-2.0',
      vram: 'CPU · baked on every runner', flag: 'ALWAYS ON',
      why: 'Top-ranked permissive TTS (54 neural voices, 9 languages, blending, speed) — runs on the CPU render runner, zero farm needed. Use "kokoro:af_heart:text" anywhere.' },
    { id: 'zonos3', name: 'ZONOS3-Mini', vendor: 'Zyphra', license: 'Apache-2.0',
      vram: '0.9B MoE · ~2 GB fp16', flag: 'CLONE ENGINE',
      why: 'Best permissive voice cloning — zero-shot from a 5-10s reference clip, sentence-chunked long scripts, WhisperX re-aligns every clone for word-perfect captions.' }
  ]
};

const RK_FARM_REJECTED = [
  ['FLUX.1 [dev]', 'non-commercial weights — unusable for commercial renders'],
  ['Qwen-Image-2.1', 'Qwen Research License (research-only for most teams)'],
  ['MusicGen', 'CC-BY-NC weights + 30 s cap + 16 GB fp32'],
  ['F5-TTS / XTTS-v2 / Breeze TTS 2', 'non-commercial weights (Breeze scores highest open-weights but is research-licensed)'],
  ['Stable Audio Open', 'Community License + 47 s cap — MMAudio is MIT, lighter, better'],
  ['YuE / DiffRhythm', 'YuE needs >16 GB; ACE-Step v1.5 wins the open music leaderboard']
];

(function () {
  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  const SNIPPETS = {
    image: '{\n  "farm": { "images": [\n    { "id": "hero", "prompt": "ultra-photorealistic neon mega-city at night, cinematic", "w": 1920, "h": 1080, "count": 1, "seed": 11 }\n  ]},\n  "timeline": { "tracks": [\n    { "type": "image", "src": "hero", "start": 0, "end": 5, "kenburns": { "from": 1.0, "to": 1.12 } }\n  ]}\n}',
    sfx: '{\n  "audio": { "sfx": [\n    { "src": "gen:deep cinematic boom impact with sub rumble", "at": 0.2, "volume": 0.8, "seconds": 5 },\n    { "src": "gen:futuristic whoosh transition", "at": 5, "volume": 0.7, "seconds": 3 }\n  ]}\n}',
    bgm: '{\n  "audio": { "bgm": [\n    { "src": "gen:dark synthwave retrowave, instrumental", "start": 0, "volume": 0.3, "loop": true, "seconds": 90 }\n  ]}\n}',
    voice: '{\n  "audio": { "vo": [\n    { "src": "clone:Welcome to the farm — every word in my voice.@https://raw.githubusercontent.com/YOU/REPO/main/ref.wav", "start": 0.5 }\n  ]}\n}',
    timeline: '{\n  "timeline": { "tracks": [\n    { "type": "image", "gen": { "prompt": "aerial drone shot of volcanic coast at golden hour", "engine": "kaggle" }, "start": 0, "end": 4 }\n  ]}\n}'
  };

  function modelCard(m) {
    const flagCls = m.flag === 'DEFAULT' || m.flag === 'ALWAYS ON' ? 'tagv3' : 'tagv2';
    return '<div class="card" style="padding:14px 16px">' +
      '<div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;flex-wrap:wrap">' +
      '<b style="font-size:17px">' + esc(m.name) + '</b>' +
      '<span class="' + flagCls + '">' + esc(m.flag) + '</span></div>' +
      '<div class="hint" style="margin:4px 0 8px">' + esc(m.vendor) + ' · <code>' + esc(m.id) + '</code> · ' + esc(m.vram) + '</div>' +
      '<div style="font-size:13px;line-height:1.5">' + esc(m.why) + '</div>' +
      '<div class="hint" style="margin-top:8px">License: <b>' + esc(m.license) + '</b> — commercial renders OK</div>' +
      '</div>';
  }

  function renderFarm() {
    const host = document.getElementById('farmCatalog');
    if (!host) return;
    let html = '';
    const sections = [
      ['image', 'Image generation — assets, layers, timeline b-roll'],
      ['sfx', 'Sound effects — one-shots, risers, impacts'],
      ['bgm', 'Background music — instrumental beds & full songs'],
      ['voice', 'Voice — 54 baked voices + zero-shot cloning']
    ];
    for (const [key, title] of sections) {
      html += '<h3 style="margin:18px 0 8px">' + esc(title) + '</h3><div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(300px,1fr))">';
      for (const m of RK_FARM_MODELS[key]) html += modelCard(m);
      html += '</div>';
    }
    host.innerHTML = html;

    const rej = document.getElementById('farmRejected');
    if (rej) {
      rej.innerHTML = RK_FARM_REJECTED.map((r) =>
        '<tr><td><code>' + esc(r[0]) + '</code></td><td>' + esc(r[1]) + '</td></tr>').join('');
    }
  }

  function copySnippet(id) {
    const txt = SNIPPETS[id];
    const ta = document.getElementById('farmSnippet');
    ta.value = txt;
    try { navigator.clipboard.writeText(txt); } catch (e) {}
    const btns = document.querySelectorAll('[data-farm-snip]');
    btns.forEach((b) => b.classList.remove('primary'));
    const me = document.querySelector('[data-farm-snip="' + id + '"]');
    if (me) me.classList.add('primary');
  }

  window.addEventListener('DOMContentLoaded', () => {
    renderFarm();
    document.querySelectorAll('[data-farm-snip]').forEach((b) => {
      b.addEventListener('click', () => copySnippet(b.dataset.farmSnip));
    });
  });

  window.RK_FARM = { copySnippet, SNIPPETS };
})();
