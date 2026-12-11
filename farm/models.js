'use strict';

/**
 * models.js — RenderKit v10 Farm model catalog. (v10)
 *
 * The definitive "best model for Kaggle T4 x2" picks, researched 2026-12
 * (verified against model cards + leaderboards — see README "The Farm models"
 * table). Every default model is permissively licensed (Apache-2.0 / MIT /
 * Open RAIL) so rendered videos are commercially usable, and every pick fits
 * a 16 GB T4 with headroom, uses fp16 (T4 has no fast bf16/fp8 path) and is
 * driven with both GPUs through the generated notebooks (device_map /
 * one-process-per-GPU sharding).
 *
 * Non-commercial heavyweights (FLUX.1-dev, MusicGen weights, F5-TTS/XTTS
 * weights) are deliberately NOT defaults — they are documented as
 * alternates so agents can consciously opt in.
 */

const IMAGE_MODELS = {
  'zimage-turbo': {
    modality: 'image',
    name: 'Z-Image-Turbo',
    vendor: 'Alibaba Tongyi-MAI',
    repo: 'Tongyi-MAI/Z-Image-Turbo',
    license: 'Apache-2.0',
    commercial: true,
    params: '6B S3-DiT',
    vram: 'fits 16 GB (T4 fp16 + cpu-offload / dual-GPU device_map)',
    defaultSteps: 9,          // 8 DiT forwards (distilled turbo)
    defaultGuidance: 0.0,     // turbo bakes guidance in
    minArea: 512 * 512,
    maxArea: 2048 * 2048,
    why: 'Top-ranked open Apache-2.0 image model of 2026: photoreal quality, '
      + '8-step distilled inference (fast even on T4), accurate EN/CN text-in-image '
      + 'and best-in-class prompt adherence — fits a T4 and out-classes SDXL.'
  },
  sdxl: {
    modality: 'image',
    name: 'SDXL Base 1.0',
    vendor: 'Stability AI',
    repo: 'stabilityai/stable-diffusion-xl-base-1.0',
    license: 'CreativeML Open RAIL++-M',
    commercial: true,
    params: '3.5B UNet',
    vram: '~7 GB fp16 · 16 GB T4 proven',
    defaultSteps: 35,
    defaultGuidance: 6.5,
    minArea: 512 * 512,
    maxArea: 1024 * 2048,
    why: 'Battle-tested T4 fallback: runs fp16 with zero fuss at 1024-native '
      + 'and is the most reliable image model ever shipped. The farm auto-drops '
      + 'here if the Z-Image pipeline fails to load on the runner.'
  }
};

const SFX_MODELS = {
  mmaudio: {
    modality: 'sfx',
    name: 'MMAudio (large_44k_v2)',
    vendor: 'HK Chengrex (CVPR 2025)',
    repo: 'hkchengrex/MMAudio',
    weights: 'https://huggingface.co/hkchengrex/MMAudio',
    license: 'MIT (code + weights)',
    commercial: true,
    vram: '~6 GB fp16',
    sampleRate: 44100,
    defaultSteps: 25,
    defaultCfg: 4.5,
    maxSeconds: 20,
    why: 'Best open text-to-audio SFX model: CVPR-2025 multimodally-trained '
      + '44.1 kHz synthesis, ~2 GB weights, sub-10 s per effect on a T4, and it '
      + 'also powers video-synced SFX. Beats AudioLDM2/AudioGen in quality and '
      + 'Stable Audio Open is license-restricted by comparison (and heavier).'
  }
};

const BGM_MODELS = {
  acestep: {
    modality: 'bgm',
    name: 'ACE-Step v1.5 turbo',
    vendor: 'ACE Studio + StepFun',
    repo: 'https://github.com/ACE-Step/ACE-Step-1.5',
    weights: 'ACE-Music/acestep-v15-turbo + acestep-5Hz-lm-0.6B',
    license: 'MIT (code) + open weights',
    commercial: true,
    vram: '<4 GB (turbo DiT, offload-capable)',
    defaultSteps: 8,
    maxSeconds: 600,
    sampleRate: 48000,
    why: 'The strongest open BGM/song generator of 2026 (leading open music '
      + 'leaderboard): 2B turbo DiT (8 steps, no CFG) + 0.6B LM for structure, '
      + 'minutes-long tracks, instrumental or full vocals, 48 kHz — and it is '
      + 'explicitly built for consumer GPUs. MusicGen was rejected as default '
      + '(CC-BY-NC weights, 30 s cap, 16 GB fp32) but stays documented as a '
      + 'conscious non-commercial alternate.'
  }
};

const VOICE_MODELS = {
  kokoro: {
    modality: 'voice',
    name: 'Kokoro-82M',
    vendor: 'hexgrad',
    repo: 'hexgrad/Kokoro-82M',
    license: 'Apache-2.0',
    commercial: true,
    where: 'render runner (CPU, baked) — no Kaggle needed',
    why: 'Top-ranked permissive TTS (Artificial Analysis voice leaderboard, '
      + '1064 / Nov 2026): 54 neural voices across 9 languages, dual-voice '
      + 'blending, speed control. Runs baked on the CPU render runner — the '
      + 'Kaggle GPU farm is only needed for clone-grade voice tasks.'
  },
  zonos3: {
    modality: 'voice',
    name: 'ZONOS3-Mini',
    vendor: 'Zyphra',
    repo: 'Zyphra/ZONOS3-Mini',
    install: 'git+https://github.com/Zyphra/Zonos.git',
    license: 'Apache-2.0',
    commercial: true,
    vram: '~2 GB fp16 (0.9B MoE, ~100M active/token)',
    why: 'Best permissive voice CLONING model: high-fidelity zero-shot clone '
      + 'from a 5-10 s reference clip, expressiveness on par with hosted TTS '
      + 'providers, Apache-2.0, real-time capable — perfect for a T4 farm '
      + 'kernel. F5-TTS/XTTS clone well but ship non-commercial weights, so '
      + 'they are not defaults.'
  }
};

/** Alternates we evaluated and deliberately did NOT default to (agents can read this). */
const REJECTED_ALTERNATES = [
  { model: 'FLUX.1 [dev]', rejected: 'Non-commercial license (weights)', note: 'higher Arena rank but unusable for commercial renders' },
  { model: 'Qwen-Image-2.1', rejected: 'Qwen Research License', note: 'research-only for most teams' },
  { model: 'MusicGen large/medium/small', rejected: 'CC-BY-NC 4.0 weights', note: 'non-commercial; also 30 s cap + 16 GB fp32' },
  { model: 'F5-TTS / XTTS-v2 / Breeze TTS 2', rejected: 'non-commercial weights', note: 'Breeze scores highest open-weights but is research-licensed' },
  { model: 'Stable Audio Open', rejected: 'Stability Community License + 47 s cap', note: 'solid SFX but MMAudio is MIT, lighter and higher quality' },
  { model: 'YuE / DiffRhythm', rejected: 'YuE needs >16 GB; DiffRhythm is weaker than ACE-Step on the open leaderboard', note: 'ACE-Step v1.5 wins quality-per-VRAM' }
];

const CATALOG = { image: IMAGE_MODELS, sfx: SFX_MODELS, bgm: BGM_MODELS, voice: VOICE_MODELS };

/** Resolve a model id for a modality; returns the catalog entry or null. */
function getModel(modality, id) {
  const m = CATALOG[modality];
  if (!m) return null;
  return m[String(id).toLowerCase()] || null;
}

/** Default model ids per modality (used when a task omits `model`). */
// v10: SDXL is the farm image default — verified T4-stable at 14.6GB with vae
// tiling (the 6B Z-Image DiT needs 16-20GB for full-size inference; it stays
// available as an explicit opt-in where it runs capped-canvas + offload).
const DEFAULT_MODEL = { image: 'sdxl', sfx: 'mmaudio', bgm: 'acestep', voice: 'zonos3' };

/** Farm behavior when the Kaggle GPU farm is unavailable (no creds / failure). */
const FALLBACKS = {
  image: 'pollinations keyless AI (image.pollinations.ai — always works, lower quality)',
  sfx: 'baked synth SFX pack — prompts are keyword-mapped to the 31-recipe DSP library',
  bgm: 'synthesized loopable BGM beds (bgm:dark / bgm:tense / bgm:lofi)',
  voice: 'Kokoro-82M default voice (af_heart)'
};

/** Keyword map used by the synth-SFX fallback (prompt -> sfx: recipe). */
const SFX_KEYWORD_MAP = {
  boom: 'boom', explosion: 'boom', blast: 'boom', impact: 'impact', hit: 'impact', slam: 'impact',
  crash: 'impact', thud: 'impact', sub: 'subdrop', drop: 'subdrop', bass: 'bass', 808: 'bass',
  whoosh: 'whoosh', wind: 'whoosh', swoosh: 'swoosh', swing: 'swoosh',
  riser: 'riser', rise: 'riser', build: 'riser', downer: 'downer', fall: 'downer',
  tick: 'tick', clock: 'tick', click: 'click', tap: 'click', pop: 'pop', bubble: 'pop',
  snap: 'snap', blip: 'blip', beep: 'blip', type: 'typewriter', keyboard: 'typewriter',
  hat: 'hat', hihat: 'hat', kick: 'kick', drum: 'drumhit', snare: 'drumhit', punch: 'punch',
  coin: 'coin', money: 'cash', cash: 'cash', register: 'cash', ding: 'ding', alert: 'ding',
  bell: 'bell', chime: 'bell', sparkle: 'sparkle', magic: 'sparkle', shimmer: 'sparkle',
  alarm: 'alarm', siren: 'alarm', shutter: 'shutter', camera: 'shutter', photo: 'shutter',
  glitch: 'glitch', error: 'glitch', static: 'glitch', zap: 'zap', electric: 'zap',
  laser: 'laser', heart: 'heartbeat', pulse: 'heartbeat', horn: 'airhorn', airhorn: 'airhorn',
  swish: 'whoosh'
};

/** Mood map used by the synth-BGM fallback (prompt -> bgm: bed). */
const BGM_MOOD_MAP = {
  dark: 'dark', trap: 'dark', hip: 'dark', ominous: 'dark', tense: 'tense', cinematic: 'tense',
  epic: 'tense', thriller: 'tense', lofi: 'lofi', chill: 'lofi', study: 'lofi', calm: 'lofi',
  cozy: 'lofi', happy: 'lofi'
};

module.exports = {
  CATALOG, DEFAULT_MODEL, FALLBACKS, REJECTED_ALTERNATES,
  SFX_KEYWORD_MAP, BGM_MOOD_MAP,
  getModel
};
