"use strict";
/**
 * models.js — RenderKit Kaggle GPU Farm best-model registry. (v10.1)
 *
 * Premade Voices Only Policy: Voice cloning (ZONOS3 / zero-shot refs) has been
 * removed. Voiceover runs baked on CPU via Kokoro-82M (54+ premade neural
 * voices, blends, speed, multi-speaker) — zero GPU wait, instant alignment.
 */

const IMAGE_MODELS = {
  "zimage-turbo": {
    modality: "image",
    name: "Z-Image-Turbo",
    vendor: "Alibaba Tongyi-MAI",
    repo: "Tongyi-MAI/Z-Image-Turbo",
    license: "Apache-2.0",
    commercial: true,
    params: "6B S3-DiT",
    vram: "fits 16 GB (T4 bf16 + cpu-offload)",
    defaultSteps: 8,
    defaultGuidance: 0.0,
    minArea: 512 * 512,
    maxArea: 2048 * 2048,
    why: "Fast 8-step distilled Apache-2.0 image model with strong prompt adherence and text-in-image."
  },
  "sdxl-fast": {
    modality: "image",
    name: "SDXL Base 1.0 (Fast 14-step)",
    vendor: "Stability AI",
    repo: "stabilityai/stable-diffusion-xl-base-1.0",
    license: "CreativeML Open RAIL++-M",
    commercial: true,
    params: "3.5B UNet",
    vram: "~7 GB fp16 · 16 GB T4 proven",
    scheduler: "dpmpp_2m_karras",
    defaultSteps: 14,
    defaultGuidance: 5.5,
    minArea: 512 * 512,
    maxArea: 1024 * 2048,
    why: "Fast 14-step DPMSolver++ Karras preset on Kaggle-mounted SDXL (~40% faster inference than 24-step)."
  },
  sdxl: {
    modality: "image",
    name: "SDXL Base 1.0",
    vendor: "Stability AI",
    repo: "stabilityai/stable-diffusion-xl-base-1.0",
    license: "CreativeML Open RAIL++-M",
    commercial: true,
    params: "3.5B UNet",
    vram: "~7 GB fp16 · 16 GB T4 proven",
    scheduler: "dpmpp_2m_karras",
    defaultSteps: 24,
    defaultGuidance: 6.0,
    minArea: 512 * 512,
    maxArea: 1024 * 2048,
    why: "Battle-tested T4 default with DPMSolver++ Karras 24-step schedule, parent-cached HF weights (eliminates dual-GPU OOM), and automatic anti-watermark negative prompts."
  }
};

const SFX_MODELS = {
  mmaudio: {
    modality: "sfx",
    name: "MMAudio (large_44k_v2)",
    vendor: "HK Chengrex (CVPR 2025)",
    repo: "hkchengrex/MMAudio",
    weights: "https://huggingface.co/hkchengrex/MMAudio",
    license: "MIT (code + weights)",
    commercial: true,
    vram: "~6 GB fp16",
    sampleRate: 44100,
    defaultSteps: 18,
    defaultCfg: 4.5,
    maxSeconds: 20,
    why: "CVPR-2025 44.1 kHz multimodal SFX synthesis (~2 GB weights), parent pre-cached across both T4 GPUs."
  }
};

const BGM_MODELS = {
  acestep: {
    modality: "bgm",
    name: "ACE-Step v1.5 turbo",
    vendor: "ACE Studio + StepFun",
    repo: "https://github.com/ACE-Step/ACE-Step-1.5",
    weights: "ACE-Music/acestep-v15-turbo + acestep-5Hz-lm-0.6B",
    license: "MIT (code) + open weights",
    commercial: true,
    vram: "<4 GB (turbo DiT, offload-capable)",
    defaultSteps: 8,
    maxSeconds: 600,
    sampleRate: 48000,
    why: "8-step turbo music DiT + 0.6B LM for full-length custom instrumental or vocal BGM beds at 48 kHz."
  }
};

const VOICE_MODELS = {
  kokoro: {
    modality: "voice",
    name: "Kokoro-82M",
    vendor: "hexgrad",
    repo: "hexgrad/Kokoro-82M",
    license: "Apache-2.0",
    commercial: true,
    vram: "<2 GB CPU / GPU",
    where: "render runner (CPU, baked) — instant, zero GPU farm wait",
    why: "54+ premade neural voices across 9 languages, dual-voice blending, speed control, and multi-speaker dialogue. Runs baked on CPU with WhisperX word alignment — no voice cloning or Kaggle GPU wait."
  }
};

const REJECTED_ALTERNATES = [
  { model: "ZONOS3-Mini / Voice Cloning", rejected: "Removed by policy", note: "premade Kokoro-82M voices only — zero reference clip needed and zero GPU burn" },
  { model: "FLUX.1 [dev]", rejected: "Non-commercial license (weights)", note: "higher Arena rank but unusable for commercial renders" },
  { model: "Qwen-Image-2.1", rejected: "Qwen Research License", note: "research-only for most teams" },
  { model: "MusicGen large/medium/small", rejected: "CC-BY-NC 4.0 weights", note: "non-commercial; also 30 s cap + 16 GB fp32" },
  { model: "F5-TTS / XTTS-v2 / Breeze TTS 2", rejected: "non-commercial weights", note: "research-licensed and cloning excluded" },
  { model: "Stable Audio Open", rejected: "Stability Community License + 47 s cap", note: "MMAudio is MIT, lighter and higher quality" },
  { model: "YuE / DiffRhythm", rejected: "YuE needs >16 GB; DiffRhythm is weaker than ACE-Step", note: "ACE-Step v1.5 wins quality-per-VRAM" }
];

const CATALOG = { image: IMAGE_MODELS, sfx: SFX_MODELS, bgm: BGM_MODELS, voice: VOICE_MODELS };

function getModel(modality, id) {
  const m = CATALOG[modality];
  if (!m) return null;
  return m[String(id).toLowerCase()] || null;
}

const DEFAULT_MODEL = { image: "sdxl", sfx: "mmaudio", bgm: "acestep", voice: "kokoro" };

const FALLBACKS = {
  image: "pollinations keyless AI (image.pollinations.ai with watermark crop + blank check)",
  sfx: "baked synth SFX pack — prompts are keyword-mapped to the 31-recipe DSP library",
  bgm: "synthesized loopable BGM beds (bgm:dark / bgm:tense / bgm:lofi)",
  voice: "Kokoro-82M premade neural voice library (54+ voices, baked CPU synth)"
};

const SFX_KEYWORD_MAP = {
  boom: "boom", explosion: "boom", blast: "boom", impact: "impact", hit: "impact", slam: "impact",
  crash: "impact", thud: "impact", sub: "subdrop", drop: "subdrop", bass: "bass", 808: "bass",
  whoosh: "whoosh", wind: "whoosh", swoosh: "swoosh", swing: "swoosh",
  riser: "riser", rise: "riser", build: "riser", downer: "downer", fall: "downer",
  tick: "tick", clock: "tick", click: "click", tap: "click", pop: "pop", bubble: "pop",
  snap: "snap", blip: "blip", beep: "blip", type: "typewriter", keyboard: "typewriter",
  hat: "hat", hihat: "hat", kick: "kick", drum: "drumhit", snare: "drumhit", punch: "punch",
  coin: "coin", money: "cash", cash: "cash", register: "cash", ding: "ding", alert: "ding",
  bell: "bell", chime: "bell", sparkle: "sparkle", magic: "sparkle", shimmer: "sparkle",
  alarm: "alarm", siren: "alarm", shutter: "shutter", camera: "shutter", photo: "shutter",
  glitch: "glitch", error: "glitch", static: "glitch", zap: "zap", electric: "zap",
  laser: "laser", heart: "heartbeat", pulse: "heartbeat", horn: "airhorn", airhorn: "airhorn",
  swish: "whoosh"
};

const BGM_MOOD_MAP = {
  dark: "dark", trap: "dark", hip: "dark", ominous: "dark", tense: "tense", cinematic: "tense",
  epic: "tense", thriller: "tense", lofi: "lofi", chill: "lofi", study: "lofi", calm: "lofi",
  cozy: "lofi", happy: "lofi"
};

module.exports = {
  CATALOG, DEFAULT_MODEL, FALLBACKS, REJECTED_ALTERNATES,
  SFX_KEYWORD_MAP, BGM_MOOD_MAP,
  getModel
};
