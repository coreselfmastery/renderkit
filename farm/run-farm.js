'use strict';

/**
 * run-farm.js — RenderKit v10.1 Kaggle GPU Farm orchestrator.
 *
 * Modalities on Kaggle T4 x2 GPU (max 2 concurrent GPU sessions default):
 *   - image (SDXL Karras 24-step / Z-Image-Turbo opt-in)
 *   - sfx   (MMAudio large_44k_v2)
 *   - bgm   (ACE-Step v1.5 turbo)
 *
 * Premade Voices Only: Voice cloning (ZONOS3 / clone:) is disabled. Legacy
 * clone: syntax is transparently upgraded to premade Kokoro-82M voices
 * (baked CPU synth — instant, 54+ voices, blends, multi-speaker).
 */

const fs = require('fs');
const path = require('path');
const { farmAvailable, ensureKaggle, kaggleConfig, resolveUsername, buildSlug, kernelStatus, pushKernel, pullOutput, kernelUrl, cancelKernel, restListKernels } = require('./kaggle');
const { buildKernel } = require('./notebooks');
const { DEFAULT_MODEL, getModel, SFX_KEYWORD_MAP, BGM_MOOD_MAP } = require('./models');

const { taskCacheKey, defaultCacheDir, lookupLocalCache, saveLocalCache, lookupReleaseCache, publishFarmCacheAssets } = require('./cache');

const POLL_INTERVAL_MS = 6000;
const SESSION_BACKOFF_MS = [12000, 20000, 30000, 45000, 60000];
const CANCEL_BACKOFF_MS = [15000, 30000, 45000, 60000];
const MAX_SESSION_WAIT_MS = 4 * 60000;
const MAX_QUEUED_MS = 20 * 60000;
const NF_PROBE_INTERVAL_MS = 12000;
const NF_PROBE_MAX = 8;
const SHARD_SIZE = { image: 6, sfx: 8, bgm: 1 };
const TIMEOUT_MINUTES = { image: 60, sfx: 45, bgm: 90 };

const ASPECT_DIMS = {
  '16:9': { w: 1920, h: 1080 },
  '9:16': { w: 1080, h: 1920 },
  '1:1':  { w: 1080, h: 1080 },
  '4:5':  { w: 1080, h: 1350 },
  '3:4':  { w: 1080, h: 1440 },
  '21:9': { w: 2560, h: 1080 },
  '2:1':  { w: 2160, h: 1080 }
};

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function slugId(n) { return 'f' + n.toString(36); }

function defaultImageDims(job) {
  const out = (job && job.output) || {};
  if (Number(out.width) > 0 && Number(out.height) > 0) {
    return { w: Number(out.width), h: Number(out.height) };
  }
  return ASPECT_DIMS[String(out.aspect || '16:9')] || ASPECT_DIMS['16:9'];
}

/* ------------------------------------------------------------------ */
/* scanning                                                            */
/* ------------------------------------------------------------------ */

function parseAIPrompt(src) {
  const m = /^ai:\s*(.+)$/is.exec(String(src).trim());
  return m ? m[1].trim() : null;
}

function parseGenPrompt(src) {
  const m = /^gen:\s*(.+)$/is.exec(String(src).trim());
  return m ? m[1].trim() : null;
}

function parseCloneSrc(src, extraRef) {
  const s = String(src || '').trim();
  if (!/^clone:/i.test(s)) return null;
  const body = s.replace(/^clone:\s*/i, '');
  const at = /^(.*?)(?:\s*)@(https?:\/\/\S+)$/s.exec(body);
  const text = (at ? at[1] : body).trim();
  const ref = (at ? at[2] : '').trim() || String(extraRef || '').trim();
  if (!text || !ref) return { bad: true, text, ref };
  return { text, ref };
}

function toKokoroPremade(text, voiceHint) {
  const v = String(voiceHint || 'af_heart').trim() || 'af_heart';
  return 'kokoro:' + v + ':' + String(text || 'voiceover').slice(0, 1800);
}

/**
 * Walk every job surface and produce the farm task plan.
 * Any legacy clone: voice source is converted directly to premade Kokoro.
 */
function scanFarmTasks(job, window) {
  const farmCfg = job.farm || {};
  const creds = farmAvailable();
  const jobSeed = Number.isFinite(Number(job.seed)) ? Number(job.seed) : 42;
  const defDims = defaultImageDims(job);
  const globalStyle = String(farmCfg.style || '').trim();
  const globalNeg = String(farmCfg.negativePrompt || farmCfg.negative_prompt || '').trim();
  const defaultVoice = String(farmCfg.defaultVoice || farmCfg.voice || 'af_heart').trim();
  // v12.4 slice-aware: a chunk worker rendering [t0,t1) of the job timeline
  // only needs the images whose track [start,end] intersects its window.
  // farm.voice/bgm/sfx tasks stay fleet-wide (their outputs feed the audio mix
  // + DSP in every worker; they are deterministic and identical anyway).
  const trackInWindow = (tr) => {
    if (!window) return true;
    const t0 = Number(window.t0) || 0;
    const t1 = Number(window.t1) || 0;
    const s = Number(tr && tr.start) || 0;
    const e = Number(tr && tr.end);
    if (Number.isFinite(e) && e > 0) return s < t1 + 1 && e > t0 - 1;
    if (tr && tr.start == null && tr.end == null) return true; // full-length overlay — needed everywhere
    return s < t1 + 1; // startless tracks default to 0 → intersects
  };

  const plan = {
    image: [], sfx: [], bgm: [], voice: [],
    targets: [], registry: {}, voiceConverted: [],
    farmExplicit: false, usesFarm: false
  };

  let n = 0;
  const nextId = (p) => p + slugId(++n);

  const wantsFarm = (gen) => {
    const e = String((gen && gen.engine) || '').toLowerCase();
    if (e === 'kaggle' || e === 'farm') return true;
    if (!e || e === 'auto') return !!(farmCfg.engine === 'kaggle' || (farmCfg.engine === undefined && creds));
    return false;
  };

  const composePrompt = (raw, style) => {
    const p = String(raw || '').trim();
    const st = String(style || globalStyle || '').trim();
    if (!st) return p;
    return p.toLowerCase().includes(st.toLowerCase()) ? p : (p + ', ' + st);
  };

  const composeNeg = (neg) => {
    const n1 = String(neg || '').trim();
    if (n1 && globalNeg) return n1 + ', ' + globalNeg;
    return n1 || globalNeg || undefined;
  };

  const addImage = ({ prompt, style, id, w, h, count, seed, model, neg, steps, guidance, noDefaultNeg, obj, key, kind, timelineGen, targetId }) => {
    const tid = targetId || id || nextId('img');
    const finalPrompt = composePrompt(prompt, style);
    plan.image.push({
      id: tid,
      prompt: finalPrompt,
      negative_prompt: composeNeg(neg),
      no_default_neg: noDefaultNeg ? true : undefined,
      w: Number(w) || defDims.w,
      h: Number(h) || defDims.h,
      count: Math.max(1, Number(count) || 1),
      seed: Number.isFinite(Number(seed)) ? Number(seed) : jobSeed,
      steps: Number.isFinite(Number(steps)) ? Number(steps) : undefined,
      guidance: Number.isFinite(Number(guidance)) ? Number(guidance) : undefined,
      model: model || farmCfg.imageModel || DEFAULT_MODEL.image
    });
    if (obj) plan.targets.push({ modality: 'image', id: tid, obj, key, kind, prompt: finalPrompt, timelineGen });
    plan.registry[tid] = { modality: 'image' };
    plan.usesFarm = true;
    return tid;
  };

  const addSfx = ({ prompt, id, seconds, seed, model, neg, steps, obj, key, kind, targetId }) => {
    const tid = targetId || id || nextId('sfx');
    plan.sfx.push({
      id: tid, prompt: String(prompt), negative_prompt: neg || undefined,
      seconds: Math.min(20, Math.max(1, Number(seconds) || 6)),
      seed: Number.isFinite(Number(seed)) ? Number(seed) : jobSeed,
      steps: Number.isFinite(Number(steps)) ? Number(steps) : undefined,
      model: model || DEFAULT_MODEL.sfx
    });
    if (obj) plan.targets.push({ modality: 'sfx', id: tid, obj, key, kind, prompt });
    plan.registry[tid] = { modality: 'sfx' };
    plan.usesFarm = true;
    return tid;
  };

  
  const addVoice = ({ text, id, voice, speed, obj, key, kind, targetId }) => {
    const tid = targetId || id || nextId('voice');
    const v = String(voice || defaultVoice).trim() || 'af_heart';
    const s = Number.isFinite(Number(speed)) ? Number(speed) : 1.0;
    plan.voice.push({
      id: tid,
      text: String(text || '').slice(0, 1800),
      voice: v,
      speed: s,
      model: 'kokoro'
    });
    if (obj) {
      obj[key] = 'farm:' + tid;
      if (obj.ref) delete obj.ref;
      plan.targets.push({ modality: 'voice', id: tid, obj, key, kind, prompt: text });
    }
    plan.registry[tid] = { modality: 'voice' };
    plan.usesFarm = true;
    return tid;
  };

  const addBgm = ({ prompt, id, seconds, seed, model, instrumental, bpm, lyrics, lang, obj, key, kind, targetId }) => {
    const tid = targetId || id || nextId('bgm');
    plan.bgm.push({
      id: tid, prompt: String(prompt),
      seconds: Math.min(600, Math.max(10, Number(seconds) || 60)),
      seed: Number.isFinite(Number(seed)) ? Number(seed) : jobSeed,
      instrumental: instrumental !== false,
      bpm: Number.isFinite(Number(bpm)) ? Number(bpm) : undefined,
      lyrics: lyrics || undefined, lang: lang || undefined,
      model: model || DEFAULT_MODEL.bgm
    });
    if (obj) plan.targets.push({ modality: 'bgm', id: tid, obj, key, kind, prompt });
    plan.registry[tid] = { modality: 'bgm' };
    plan.usesFarm = true;
    return tid;
  };

  const convertVoiceToPremade = (obj, key, kind, src, voiceHint) => {
    const c = parseCloneSrc(src, obj && obj.ref);
    if (!c) return false;
    const nextSrc = toKokoroPremade(c.text, voiceHint || (obj && obj.voice) || defaultVoice);
    obj[key] = nextSrc;
    if (obj && obj.ref) delete obj.ref;
    plan.voiceConverted.push({ kind, to: nextSrc });
    return true;
  };

  // ---- assets[].url "ai:<prompt>" ------------------------------------
  (job.assets || []).forEach((a) => {
    if (!a || typeof a.url !== 'string') return;
    const p = parseAIPrompt(a.url);
    if (p) addImage({
      prompt: p, style: a.style, id: a.id, w: a.w, h: a.h, count: a.count, seed: a.seed,
      model: a.model, neg: a.negative_prompt || a.negativePrompt, steps: a.steps,
      guidance: a.guidance, noDefaultNeg: a.no_default_neg, obj: a, key: 'url', kind: 'asset'
    });
  });

  // ---- layers[].src "ai:<prompt>" ------------------------------------
  (job.layers || []).forEach((l) => {
    if (!l || typeof l.src !== 'string') return;
    const p = parseAIPrompt(l.src);
    if (p && !(job.assets || []).some((a) => a && a.id === l.src)) {
      addImage({
        prompt: p, style: l.style, w: l.w, h: l.h, count: l.count, seed: l.seed,
        model: l.model, neg: l.negative_prompt || l.negativePrompt, steps: l.steps,
        guidance: l.guidance, noDefaultNeg: l.no_default_neg, obj: l, key: 'src', kind: 'layer'
      });
    }
  });

  // ---- timeline tracks -------------------------------------------------
  ((job.timeline || {}).tracks || []).forEach((tr) => {
    if (!tr) return;
    if (tr.type === 'image' && tr.gen && !tr.src && wantsFarm(tr.gen)) {
      if (!trackInWindow(tr)) {
        plan.outOfWindow = (plan.outOfWindow || 0) + 1; // another chunk worker renders this image
        return;
      }
      addImage({
        prompt: tr.gen.prompt || tr.gen.text,
        style: tr.gen.style,
        w: tr.gen.w, h: tr.gen.h,
        count: tr.gen.count, seed: tr.gen.seed, model: tr.gen.model,
        neg: tr.gen.negative_prompt || tr.gen.negativePrompt,
        steps: tr.gen.steps, guidance: tr.gen.guidance,
        noDefaultNeg: tr.gen.no_default_neg,
        obj: tr, key: 'src', kind: 'timeline', timelineGen: tr.gen
      });
    } else if ((tr.type === 'audio' || tr.type === 'sfx') && typeof tr.src === 'string') {
      const p = parseGenPrompt(tr.src);
      if (p) addSfx({ prompt: p, seconds: tr.seconds, seed: tr.seed, steps: tr.steps, neg: tr.negative_prompt, obj: tr, key: 'src', kind: 'timeline' });
    } else if (tr.type === 'bgm' && typeof tr.src === 'string') {
      const p = parseGenPrompt(tr.src);
      if (p) addBgm({ prompt: p, seconds: tr.seconds, seed: tr.seed, instrumental: tr.instrumental, bpm: tr.bpm, lyrics: tr.lyrics, obj: tr, key: 'src', kind: 'timeline' });
    } else if (tr.type === 'vo' && typeof tr.src === 'string') {
      const c = parseCloneSrc(tr.src, tr.ref);
      if (c && wantsFarm(tr.gen)) {
        addVoice({ text: c.text, voice: tr.voice || defaultVoice, obj: tr, key: 'src', kind: 'timeline' });
      } else {
        convertVoiceToPremade(tr, 'src', 'timeline', tr.src, tr.voice);
      }
    }
  });

  // ---- job.audio -------------------------------------------------------
  const a = job.audio || {};
  (a.sfx || []).forEach((t, i) => {
    const p = t && typeof t.src === 'string' ? parseGenPrompt(t.src) : null;
    if (p) addSfx({ prompt: p, seconds: t.seconds, seed: t.seed, steps: t.steps, neg: t.negative_prompt, obj: t, key: 'src', kind: 'audio.sfx.' + i });
  });
  if (a.autoSfx && typeof a.autoSfx.src === 'string') {
    const p = parseGenPrompt(a.autoSfx.src);
    if (p) addSfx({ prompt: p, seconds: a.autoSfx.seconds, seed: a.autoSfx.seed, steps: a.autoSfx.steps, obj: a.autoSfx, key: 'src', kind: 'audio.autoSfx' });
  }
  (a.bgm || []).forEach((t, i) => {
    const p = t && typeof t.src === 'string' ? parseGenPrompt(t.src) : null;
    if (p) addBgm({ prompt: p, seconds: t.seconds, seed: t.seed, instrumental: t.instrumental !== false, bpm: t.bpm, lyrics: t.lyrics, obj: t, key: 'src', kind: 'audio.bgm.' + i });
  });
  (a.vo || []).forEach((t, i) => {
    if (!t || typeof t.src !== 'string') return;
    convertVoiceToPremade(t, 'src', 'audio.vo.' + i, t.src, t.voice);
  });

  // ---- explicit job.farm.* task lists -----------------------------------
  (farmCfg.images || []).forEach((t) => {
    if (t && t.prompt) {
      addImage({
        prompt: t.prompt, style: t.style, id: t.id, w: t.w, h: t.h, count: t.count,
        seed: t.seed, model: t.model, neg: t.negative_prompt || t.negativePrompt,
        steps: t.steps, guidance: t.guidance, noDefaultNeg: t.no_default_neg
      });
      plan.farmExplicit = true;
    }
  });
  (farmCfg.sfx || []).forEach((t) => { if (t && t.prompt) { addSfx({ prompt: t.prompt, id: t.id, seconds: t.seconds, seed: t.seed, steps: t.steps, neg: t.negative_prompt }); plan.farmExplicit = true; } });
  (farmCfg.bgm || []).forEach((t) => { if (t && t.prompt) { addBgm({ prompt: t.prompt, id: t.id, seconds: t.seconds, seed: t.seed, instrumental: t.instrumental, bpm: t.bpm, lyrics: t.lyrics, lang: t.lang }); plan.farmExplicit = true; } });
  (farmCfg.voice || []).forEach((t) => {
    if (t && t.text) {
      plan.voiceConverted.push({ kind: 'farm.voice', id: t.id, to: toKokoroPremade(t.text, t.voice || defaultVoice) });
    }
  });

  // ---- "farm:<id>" registry references -----------------------------------
  const registryRefs = [];
  const walk = (obj, key, val, kind) => {
    const m = /^farm:([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/.exec(String(val).trim());
    if (m && plan.registry[m[1]]) {
      registryRefs.push({ id: m[1], obj, key, kind, modality: plan.registry[m[1]].modality });
    }
  };
  (job.assets || []).forEach((t) => walk(t, 'url', t && t.url, 'asset'));
  (job.layers || []).forEach((t) => walk(t, 'src', t && t.src, 'layer'));
  (job.audio ? [job.audio.sfx, job.audio.bgm, job.audio.vo, job.audio.autoSfx ? [job.audio.autoSfx] : []] : []).flat().forEach((t) => { if (t) walk(t, 'src', t.src, 'audio'); });
  ((job.timeline || {}).tracks || []).forEach((t) => walk(t, 'src', t && t.src, 'timeline'));
  plan.registryRefs = registryRefs;
  if (registryRefs.length) plan.usesFarm = true;

  return plan;
}

/* ------------------------------------------------------------------ */
/* keyless fallbacks (no creds / kernel failure)                        */
/* ------------------------------------------------------------------ */

function pollinationsUrl(prompt, w, h, seed) {
  return 'https://image.pollinations.ai/prompt/' + encodeURIComponent(String(prompt).slice(0, 700)) +
    '?width=' + (Number(w) || 1920) + '&height=' + (Number(h) || 1080) +
    '&seed=' + (Number.isFinite(Number(seed)) ? Number(seed) : 42) + '&nologo=true&model=flux';
}

function synthSfxFor(prompt) {
  const p = String(prompt).toLowerCase();
  for (const [k, v] of Object.entries(SFX_KEYWORD_MAP)) if (p.includes(k)) return 'sfx:' + v;
  return 'sfx:whoosh';
}

function synthBgmFor(prompt) {
  const p = String(prompt).toLowerCase();
  for (const [k, v] of Object.entries(BGM_MOOD_MAP)) if (p.includes(k)) return 'bgm:' + v;
  return 'bgm:dark';
}

function registerImageAssets(job, plan, idToFile, log) {
  for (const task of plan.image || []) {
    if (idToFile && idToFile.has(task.id)) continue;
    if ((plan.targets || []).some((t) => t.id === task.id && t.obj)) continue;
    if ((plan.registryRefs || []).some((r) => r.id === task.id && r.obj)) continue;
    job.assets = job.assets || [];
    if (!job.assets.some((a) => a && a.id === task.id)) {
      job.assets.push({
        id: task.id,
        url: pollinationsUrl(task.prompt, task.w, task.h, task.seed),
        kind: 'image', __farmFallback: true
      });
      (log || (() => {}))('WARNING farm: image task "' + task.id + '" registered as keyless fallback asset (pollinations)');
    }
  }
}

function applyFallbacks(job, plan, log) {
  const applied = [];
  const warn = (t, to) => {
    const msg = 'farm fallback (' + t.kind + ') -> ' + to;
    applied.push({ id: t.id, modality: t.modality, kind: t.kind, fallback: to });
    log('WARNING farm: ' + msg);
  };
  for (const t of plan.targets || []) {
    if (!t.obj) continue;
    if (t.modality === 'image') {
      if (t.timelineGen) {
        t.timelineGen.engine = 'pollinations';
        delete t.obj.src;
        warn(t, 'pollinations keyless AI');
      } else {
        const task = (plan.image || []).find((x) => x.id === t.id) || {};
        t.obj[t.key] = pollinationsUrl(t.prompt, task.w, task.h, task.seed);
        warn(t, 'pollinations keyless AI');
      }
    } else if (t.modality === 'sfx') {
      t.obj[t.key] = synthSfxFor(t.prompt || '');
      warn(t, t.obj[t.key]);
    } else if (t.modality === 'bgm') {
      t.obj[t.key] = synthBgmFor(t.prompt || '');
      warn(t, t.obj[t.key]);
    }
  }
  for (const r of plan.registryRefs || []) {
    if (!r.obj) continue;
    const task = (plan[r.modality] || []).find((x) => x.id === r.id) || {};
    if (r.modality === 'image') { r.obj[r.key] = pollinationsUrl(task.prompt || r.id, task.w, task.h, task.seed); applied.push({ id: r.id, modality: 'image', kind: r.kind, fallback: 'pollinations' }); }
    else if (r.modality === 'sfx') { r.obj[r.key] = synthSfxFor(task.prompt || ''); applied.push({ id: r.id, modality: 'sfx', kind: r.kind, fallback: r.obj[r.key] }); }
    else if (r.modality === 'bgm') { r.obj[r.key] = synthBgmFor(task.prompt || ''); applied.push({ id: r.id, modality: 'bgm', kind: r.kind, fallback: r.obj[r.key] }); }
    log('WARNING farm: registry ref ' + r.id + ' fell back to ' + r.obj[r.key]);
  }
  registerImageAssets(job, plan, null, log);
  return applied;
}

/* ------------------------------------------------------------------ */
/* kernel execution                                                    */
/* ------------------------------------------------------------------ */

function collectStaleJobKernelRefs(activeRefs, maxAgeMs = 30 * 60000) {
  const candidates = new Set();
  const activeJobIds = new Set();
  const now = Date.now();
  const root = process.cwd();
  try {
    const pDir = path.join(root, 'progress');
    if (fs.existsSync(pDir)) {
      for (const f of fs.readdirSync(pDir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const j = JSON.parse(fs.readFileSync(path.join(pDir, f), 'utf8'));
          const ts = Date.parse(j.updatedAt || j.claimedAt || '');
          const id = j.id || f.replace(/\.json$/, '');
          if (Number.isFinite(ts) && (now - ts) < maxAgeMs) {
            activeJobIds.add(String(id).toLowerCase());
          }
          for (const k of ((j.__farm && j.__farm.kernels) || [])) {
            if (k && k.ref && !activeRefs.has(k.ref) && (!Number.isFinite(ts) || (now - ts) >= maxAgeMs)) {
              candidates.add(k.ref);
            }
          }
        } catch (e) {}
      }
    }
  } catch (e) {}
  for (const dirName of ['done', 'failed']) {
    try {
      const dDir = path.join(root, dirName);
      if (!fs.existsSync(dDir)) continue;
      for (const f of fs.readdirSync(dDir).slice(-40)) {
        if (!f.endsWith('.json')) continue;
        try {
          const j = JSON.parse(fs.readFileSync(path.join(dDir, f), 'utf8'));
          for (const k of ((j.__farm && j.__farm.kernels) || [])) {
            if (k && k.ref && !activeRefs.has(k.ref)) candidates.add(k.ref);
          }
        } catch (e) {}
      }
    } catch (e) {}
  }
  return { candidates: Array.from(candidates), activeJobIds };
}

async function reapOrphanFarmKernels(creds, activeRefs, log) {
  if (!creds || !(creds.token || (creds.username && creds.key))) return 0;
  const active = activeRefs instanceof Set ? activeRefs : new Set(activeRefs || []);
  const { candidates, activeJobIds } = collectStaleJobKernelRefs(active);
  const candidateSet = new Set(candidates);
  const now = Date.now();
  const minAgeMs = 30 * 60000;
  try {
    const listed = await restListKernels(creds, { pageSize: 50 });
    for (const k of (listed.kernels || [])) {
      const ref = k && (k.ref || (creds.username && k.title && /^rk-/i.test(k.title) ? (creds.username + '/' + k.title) : null));
      if (!ref || active.has(ref)) continue;
      const slug = ref.split('/')[1] || '';
      if (!/^rk-/i.test(slug)) continue;
      const isActiveOtherJob = Array.from(activeJobIds).some((jid) => slug.toLowerCase().startsWith(('rk-' + jid + '-').replace(/[^a-z0-9-]+/g, '-')));
      if (isActiveOtherJob) continue;
      const lastRun = Date.parse(k.lastRunTime || '');
      if (!Number.isFinite(lastRun) || (now - lastRun) >= minAgeMs || lastRun < Date.UTC(2020, 0, 1)) {
        candidateSet.add(ref);
      }
    }
  } catch (e) {}

  let reaped = 0;
  const toCheck = Array.from(candidateSet).slice(0, 24);
  for (const ref of toCheck) {
    try {
      const st = await kernelStatus(ref, { creds });
      if (st.status === 'running') {
        const res = await cancelKernel(creds, ref);
        if (res.ok) {
          reaped++;
          if (log) log('farm: auto-reaped orphan GPU kernel ' + ref + ' (' + (res.method || 'delete') + ')');
        }
      }
    } catch (e) {}
    await sleep(320);
  }
  return reaped;
}

async function pushWithSessionRetry(kdir, ref, waitBudgetMs, log, token, pushTimeoutMs, onSessionLimit) {
  const deadline = Date.now() + Math.max(0, waitBudgetMs);
  let attempt = 0;
  for (;;) {
    attempt++;
    try {
      return await pushKernel(kdir, { ref, token, timeoutMs: pushTimeoutMs });
    } catch (e) {
      const msg = String(e.message || e);
      if (/quota|exceed|limit|session|concurrent/i.test(msg)) {
        if (onSessionLimit) {
          try { await onSessionLimit(); } catch (_) {}
        }
        if (Date.now() < deadline && attempt < 40) {
          const baseWait = SESSION_BACKOFF_MS[Math.min(attempt - 1, SESSION_BACKOFF_MS.length - 1)];
          const waitMs = Math.min(Math.max(1000, deadline - Date.now()), baseWait + Math.floor(Math.random() * 4000));
          log('farm: Kaggle session limit hit — waiting ' + Math.round(waitMs / 1000) + 's before retry (attempt ' + attempt + ')');
          await sleep(waitMs);
          continue;
        }
      }
      throw e;
    }
  }
}

async function runKernel(k, log) {
  const t0 = Date.now();
  const kOpts = k.token ? { token: k.token } : {};
  let ref = k.ref;
  let pushed = false;
  let completed = false;
  let retried = false;
  let cancels = 0;
  let nfProbes = 0;
  let queuedSince = null;
  let queuedRetries = 0;
  const deadline = Date.now() + k.timeoutMs;
  let st = k.reuseExisting
    ? await kernelStatus(ref, kOpts).catch(() => ({ status: 'notfound' }))
    : { status: 'notfound' };
  try {
    while (Date.now() < deadline) {
      if (st.status === 'complete') {
        const files = await pullOutput(ref, k.outDir, kOpts);
        completed = true;
        return { ok: true, files, seconds: Math.round((Date.now() - t0) / 1000), pushed, ref };
      }
      if (st.status === 'error') {
        if (retried) {
          const errFiles = await pullOutput(ref, k.outDir, kOpts).catch(() => []);
          const logFile = errFiles.find((f) => path.basename(f) === 'farm-log.txt');
          if (logFile && fs.existsSync(logFile)) {
            const tail = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).slice(-14).join(' | ');
            if (tail) log('farm: ' + ref + ' log tail: ' + tail.slice(0, 600));
          }
          return { ok: false, error: 'kernel error (after retry)', files: errFiles, ref };
        }
        retried = true;
        log('farm: kernel ' + ref + ' error — re-pushing once (fresh version)');
        const push2 = await pushWithSessionRetry(k.dir, ref, Math.min(Math.max(0, deadline - Date.now()), MAX_SESSION_WAIT_MS), log, k.token, k.timeoutMs, k.onSessionLimit);
        if (push2 && push2.actualRef && push2.actualRef !== ref) { ref = push2.actualRef; log('farm: kernel re-titled — polling actual ref ' + ref); }
        pushed = true;
      } else if (st.status === 'cancel') {
        cancels = (cancels || 0) + 1;
        if (cancels > 4 || Date.now() >= deadline) return { ok: false, error: 'kernel canceled repeatedly (GPU session contention)', ref };
        const cWait = CANCEL_BACKOFF_MS[Math.min(cancels - 1, CANCEL_BACKOFF_MS.length - 1)];
        log('farm: kernel ' + ref + ' canceled (GPU session contention) — waiting ' + Math.round(cWait / 1000) + 's, then re-push (' + cancels + '/4)');
        await sleep(cWait);
        const push3 = await pushWithSessionRetry(k.dir, ref, Math.min(Math.max(0, deadline - Date.now()), MAX_SESSION_WAIT_MS), log, k.token, k.timeoutMs, k.onSessionLimit);
        if (push3 && push3.actualRef && push3.actualRef !== ref) { ref = push3.actualRef; log('farm: kernel re-titled — polling actual ref ' + ref); }
        pushed = true;
      } else if (st.status === 'notfound') {
        if (pushed) {
          nfProbes = (nfProbes || 0) + 1;
          if (nfProbes <= NF_PROBE_MAX && Date.now() < deadline) {
            log('farm: kernel not found right after push (status API lag) — re-probe ' + nfProbes + '/' + NF_PROBE_MAX + ' in ' + Math.round(NF_PROBE_INTERVAL_MS / 1000) + 's');
            await sleep(NF_PROBE_INTERVAL_MS);
            st = await kernelStatus(ref, kOpts).catch(() => ({ status: 'notfound' }));
            continue;
          }
          if (ref !== k.ref) {
            log('farm: actual ref ' + ref + ' never appeared — polling the original ref ' + k.ref);
            ref = k.ref;
            st = await kernelStatus(ref, kOpts).catch(() => ({ status: 'notfound' }));
            if (st.status !== 'notfound') continue;
          }
          return { ok: false, error: 'kernel vanished after push (' + nfProbes + ' probes)', ref };
        }
        const push1 = await pushWithSessionRetry(k.dir, ref, Math.min(Math.max(0, deadline - Date.now()), MAX_SESSION_WAIT_MS), log, k.token, k.timeoutMs, k.onSessionLimit);
        if (push1 && push1.actualRef && push1.actualRef !== ref) { ref = push1.actualRef; log('farm: kernel re-titled — polling actual ref ' + ref); }
        pushed = true;
      }
      if (st.status === 'running' && st.state === 'QUEUED') {
        if (!queuedSince) queuedSince = Date.now();
        else if ((Date.now() - queuedSince) >= MAX_QUEUED_MS && queuedRetries < 1 && Date.now() < deadline) {
          queuedRetries++;
          queuedSince = null;
          log('farm: kernel ' + ref + ' stuck in QUEUED > ' + Math.round(MAX_QUEUED_MS / 60000) + 'm — deleting & re-pushing');
          const creds = k.creds || (k.token ? { token: k.token } : kaggleConfig());
          if (creds) { try { await cancelKernel(creds, ref); } catch (e) {} }
          pushed = false;
          st = { status: 'notfound' };
          continue;
        }
      } else if (st.state && st.state !== 'QUEUED') {
        queuedSince = null;
      }
      await sleep(POLL_INTERVAL_MS + Math.floor(Math.random() * 1500));
      st = await kernelStatus(ref, kOpts).catch(() => ({ status: 'transient' }));
      if (st.status === 'transient') await sleep(5000);
    }
    return { ok: false, error: 'timeout after ' + Math.round(k.timeoutMs / 60000) + ' min', ref };
  } finally {
    if (pushed && !completed) {
      const creds = k.creds || (k.token ? { token: k.token } : kaggleConfig());
      if (creds) {
        try { await cancelKernel(creds, ref); } catch (e) {}
        if (ref !== k.ref) {
          try { await cancelKernel(creds, k.ref); } catch (e) {}
        }
      }
    }
  }
}

function applyFarmOutputs(job, plan, idToFile, log) {
  let appliedCount = 0;
  const missing = { image: [], sfx: [], bgm: [] };
  const probe = (f) => { try { return fs.statSync(f).size; } catch (e) { return 0; } };

  for (const t of plan.targets) {
    if (!t.obj || t.bad) continue;
    let f = idToFile.get(t.id);
    // v11 (H20): count>1 image variants all share one manifest id in v10 —
    // only the LAST one was ever mapped back. Variants now register under
    // id, id-1, id-2… and land on the job as tr.__variants for agent picking.
    if (!f) {
      const v0 = idToFile.get(t.id + '-1') || idToFile.get(t.id + '-0');
      if (v0) f = v0;
    }
    if (f && probe(f) > 0) {
      t.obj[t.key] = f;
      // v11 (H20): count>1 image variants register under id, id-1, id-2 ... —
      // they land on the job as tr.__variants for agent picking (kept from the v11
      // merge; the v10.1 premade-voice policy dropped the clone metadata block).
      if (t.modality === 'image') {
        const variants = [f];
        for (let v = 1; v <= 8; v++) {
          const vf = idToFile.get(t.id + '-' + v);
          if (vf && probe(vf) > 0) variants.push(vf); else break;
        }
        if (variants.length > 1) {
          t.obj.__variants = variants.map((x) => path.resolve(x));
          log('farm: ' + t.id + ' -> ' + variants.length + ' variant(s) registered on __variants');
        }
      }
      if (t.timelineGen) {
        delete t.obj.gen;
        t.obj.__farm = { file: path.basename(f) };
      }
      appliedCount++;
      log('farm: ' + t.modality + ' "' + t.id + '" -> ' + path.basename(f) + ' (' + (probe(f) / 1024).toFixed(0) + ' KB)');
    } else {
      (missing[t.modality] || []).push(t);
    }
  }

  for (const r of plan.registryRefs || []) {
    if (!r.obj) continue;
    const f = idToFile.get(r.id);
    if (f && probe(f) > 0) {
      r.obj[r.key] = f;
      appliedCount++;
      log('farm: registry ' + r.id + ' -> ' + path.basename(f));
    } else {
      (missing[r.modality] || []).push({ id: r.id, obj: r.obj, key: r.key, modality: r.modality, kind: r.kind, prompt: (plan[r.modality] || []).find((x) => x.id === r.id) || {} });
    }
  }

  for (const t of plan.image) {
    const f = idToFile.get(t.id);
    if (f) {
      job.assets = job.assets || [];
      if (!job.assets.some((a) => a && a.id === t.id)) {
        job.assets.push({ id: t.id, url: f, kind: 'image', __farm: true });
      }
    }
  }

  registerImageAssets(job, plan, idToFile, log);
  return { appliedCount, missing };
}

/* ------------------------------------------------------------------ */
/* main entry                                                          */
/* ------------------------------------------------------------------ */

async function runFarm(opts) {
  const { job, tmpDir, log, onProgress, window } = opts;
  const report = (note) => { try { onProgress && onProgress(note); } catch (e) {} };
  const t0 = Date.now();

  const plan = scanFarmTasks(job, window);
  if (plan.outOfWindow) {
    log('farm: slice-aware — ' + plan.outOfWindow + ' image track(s) outside this runner\u2019s window, skipped (another chunk renders them)');
  }
  if (plan.voiceConverted.length) {
    log('farm: premade-voice policy converted ' + plan.voiceConverted.length + ' legacy clone: source(s) to Kokoro-82M CPU voices');
  }
  if (!plan.usesFarm) return { ran: false, reason: 'no farm tasks in job', seconds: 0 };

  if (job.farm && job.farm.enabled === false) {
    const fb = applyFallbacks(job, plan, log);
    return { ran: false, reason: 'farm disabled (job.farm.enabled=false)', fallbacks: fb };
  }
  if (process.env.RK_FARM === '0') {
    const fb = applyFallbacks(job, plan, log);
    log('farm: disabled via RK_FARM=0 — keyless fallbacks applied');
    return { ran: false, reason: 'RK_FARM=0', fallbacks: fb };
  }

  const creds = kaggleConfig();
  if (!creds) {
    log('farm: no Kaggle credentials (set KAGGLE_API_TOKEN / KAGGLE_USERNAME + KAGGLE_KEY env or secrets, or farm/kaggle.json) — using keyless fallbacks for ' +
      (plan.image.length + plan.sfx.length + plan.bgm.length) + ' task(s)');
    const fb = applyFallbacks(job, plan, log);
    return { ran: false, reason: 'no credentials', fallbacks: fb };
  }

  if (!creds.username && creds.token) {
    log('farm: KAGGLE_API_TOKEN detected — resolving account username via kaggle CLI…');
    const uname = await resolveUsername(creds);
    if (!uname) {
      log('farm: could not resolve the Kaggle username for the API token — using keyless fallbacks');
      const fb = applyFallbacks(job, plan, log);
      return { ran: false, reason: 'username unresolvable', fallbacks: fb };
    }
    creds.username = uname;
  }

  // v11 (M33): the token PREFIX (first 10 chars) used to land in public
  // progress/<id>.json notes — partial secret disclosure in a public artifact.
  const credNote = creds.token ? 'API token (hidden)' : creds.username;
  log('farm: Kaggle GPU Farm armed (' + creds.username + ', creds via ' + creds.source + ') — ' +
    plan.image.length + ' image / ' + plan.sfx.length + ' sfx / ' + plan.bgm.length + ' bgm task(s)');
  report('Kaggle farm armed: ' + credNote);

  const hasRestCreds = !!(creds.token || (creds.username && creds.key));
  if (!hasRestCreds) {
    if (!(await ensureKaggle(log))) {
      const fb = applyFallbacks(job, plan, log);
      return { ran: false, reason: 'kaggle CLI unavailable', fallbacks: fb };
    }
  } else {
    log('farm: REST credentials present — skipping CLI bootstrap');
  }

  const farmCfg = job.farm || {};
  const parallel = Math.max(1, Math.min(16, Number(farmCfg.parallel) || 2));
  const timeoutOverride = Number(farmCfg.timeoutMinutes);
  const farmRoot = path.join(tmpDir, 'farm');
  const cacheDir = defaultCacheDir(tmpDir);
  const cacheOutDir = path.join(farmRoot, 'cached');
  const cacheRepo = process.env.RK_PUBLISH_REPO || process.env.GITHUB_REPOSITORY || 'coreselfmastery/renderkit';
  fs.mkdirSync(farmRoot, { recursive: true });

  // v12.8: content-addressed cross-job cache lookup (local .rk-cache + parallel rk-farm-cache release)
  const idToFile = new Map();
  const taskKeys = new Map();
  let cacheHits = 0;
  const uncachedByModality = { image: [], sfx: [], bgm: [] };
  const pendingChecks = [];
  for (const modality of ['image', 'sfx', 'bgm']) {
    for (const task of plan[modality]) {
      const count = modality === 'image' ? Math.max(1, Number(task.count) || 1) : 1;
      const baseKey = taskCacheKey(modality, task);
      const variants = [];
      if (count === 1) {
        taskKeys.set(task.id, baseKey);
        variants.push({ outId: task.id, key: baseKey, local: lookupLocalCache(cacheDir, baseKey, modality) });
      } else {
        for (let vi = 0; vi < count; vi++) {
          const outId = vi === 0 ? task.id : task.id + '-' + vi;
          const vKey = taskCacheKey(modality, Object.assign({}, task, { count: 1, seed: (Number(task.seed) || 42) + vi }));
          taskKeys.set(outId, vKey);
          variants.push({ outId, key: vKey, local: lookupLocalCache(cacheDir, vKey, modality) });
        }
      }
      pendingChecks.push({ modality, task, variants });
    }
  }
  const remoteMissQueue = [];
  for (const item of pendingChecks) {
    for (const v of item.variants) {
      if (!v.local) remoteMissQueue.push({ modality: item.modality, v });
    }
  }
  if (remoteMissQueue.length) {
    const BATCH = 8;
    for (let i = 0; i < remoteMissQueue.length; i += BATCH) {
      const slice = remoteMissQueue.slice(i, i + BATCH);
      await Promise.all(slice.map(async ({ modality, v }) => {
        v.remote = await lookupReleaseCache(cacheRepo, v.key, modality, cacheOutDir, cacheDir).catch(() => null);
      }));
    }
  }
  for (const item of pendingChecks) {
    const resolved = item.variants.map((v) => ({ outId: v.outId, hit: v.local || v.remote || null }));
    if (resolved.every((x) => x.hit)) {
      for (const h of resolved) idToFile.set(h.outId, h.hit);
      cacheHits += resolved.length;
    } else {
      uncachedByModality[item.modality].push(item.task);
    }
  }
  if (cacheHits > 0) {
    log('farm: cache HIT for ' + cacheHits + ' asset(s) (0s GPU wait)');
    report('farm cache hit: ' + cacheHits + ' asset(s)');
  }

  const kernels = [];
  // v13 (B8): anonymous-tier farm jobs (auto-tagged cacheFirst by the relay)
  // get a SINGLE kernel lane — the per-IP daily budget (relay KV) plus one
  // concurrent kernel keeps free-tier GPU spend bounded while cache hits
  // still serve unlimited repeats.
  if (farmCfg.cacheFirst && parallel > 1) {
    log('farm: cacheFirst (anonymous tier) — clamped to 1 concurrent kernel lane');
  }
  const effectiveParallel = farmCfg.cacheFirst ? 1 : parallel;
  for (const modality of ['image', 'sfx', 'bgm']) {
    const tasks = uncachedByModality[modality];
    if (!tasks.length) continue;
    const size = SHARD_SIZE[modality];
    const shards = [];
    for (let i = 0; i < tasks.length; i += size) shards.push(tasks.slice(i, i + size));
    shards.forEach((tasks_shard, i) => {
      const kernel = buildKernel({ jobId: job.id, modality, shard: i, tasks: tasks_shard, username: creds.username });
      const dir = path.join(farmRoot, kernel.slug);
      fs.mkdirSync(dir, { recursive: true });
      for (const [name, content] of Object.entries(kernel.files)) fs.writeFileSync(path.join(dir, name), content);
      kernels.push({
        kernel, dir, modality, shard: i, tasks: tasks_shard,
        ref: kernel.ref,
        creds,
        token: creds.token || null,
        outDir: path.join(farmRoot, 'out-' + kernel.slug),
        timeoutMs: (Number.isFinite(timeoutOverride) ? Math.max(5, timeoutOverride) : TIMEOUT_MINUTES[modality]) * 60000
      });
    });
  }

  const results = [];
  let farmSeconds = 0;
  if (kernels.length > 0) {
    const activeRefs = new Set(kernels.map((k) => k.ref));
    let reapPromise = null;
    const onSessionLimit = () => {
      if (!reapPromise) reapPromise = reapOrphanFarmKernels(creds, activeRefs, log);
      return reapPromise;
    };
    for (const k of kernels) k.onSessionLimit = onSessionLimit;
    log('farm: ' + kernels.length + ' notebook(s) queued (image/sfx/bgm) — ' + effectiveParallel + ' concurrent sessions max, shards: image≤' +
      SHARD_SIZE.image + ' sfx≤' + SHARD_SIZE.sfx + ' bgm≤' + SHARD_SIZE.bgm);
    report('pushing ' + kernels.length + ' Kaggle notebook(s) — T4 x2');
    let done = 0;
    const queue = kernels.slice();
    const active = new Set();
    const tFarm = Date.now();
    await new Promise((resolveAll) => {
      const launch = () => {
        while (active.size < effectiveParallel && queue.length) {
          const k = queue.shift();
          active.add(k);
          report('Kaggle kernels: ' + done + ' done, ' + active.size + ' running, ' + queue.length + ' queued');
          runKernel(k, log)
            .then((r) => { results.push(Object.assign({ modality: k.modality, shard: k.shard, ref: k.ref, url: kernelUrl(r.ref || k.ref) }, r)); })
            .catch((e) => { results.push({ ok: false, modality: k.modality, shard: k.shard, ref: k.ref, url: kernelUrl(k.ref), error: String(e && e.message || e).slice(0, 300) }); })
            .finally(() => {
              active.delete(k); done++;
              log('farm: kernel ' + k.ref + ' ' + (results[results.length - 1].ok ? 'COMPLETE' : 'FAILED') + ' (' + done + '/' + kernels.length + ')');
              report('Kaggle kernels: ' + done + '/' + kernels.length + ' done');
              if (!queue.length && !active.size) resolveAll();
              else launch();
            });
        }
      };
      launch();
    });
    farmSeconds = Math.round((Date.now() - tFarm) / 1000);
    log('farm: all kernels settled in ' + farmSeconds + 's — ' + results.filter((r) => r.ok).length + '/' + results.length + ' ok');
  }

  const kernelNotes = [];
  const freshCacheFiles = [];
  for (const r of results) {
    kernelNotes.push({
      modality: r.modality, ref: r.ref, url: r.url, ok: !!r.ok,
      outputs: (r.files || []).length, seconds: r.seconds || undefined, error: r.error || undefined
    });
    const mf = (r.files || []).find((f) => path.basename(f) === 'farm-manifest.json');
    if (!mf) {
      if (r.ok) log('farm: WARNING no farm-manifest.json in output of ' + r.ref);
      continue;
    }
    try {
      const manifest = JSON.parse(fs.readFileSync(mf, 'utf8'));
      let salvaged = 0;
      for (const out of manifest.outputs || []) {
        const f = (r.files || []).find((x) => path.basename(x) === out.file);
        if (f && fs.existsSync(f) && fs.statSync(f).size > 0) {
          idToFile.set(out.id, f);
          const ck = taskKeys.get(out.id);
          if (ck) {
            saveLocalCache(cacheDir, ck, f);
            freshCacheFiles.push({ key: ck, file: f });
          }
          if (!r.ok) salvaged++;
        }
      }
      if (salvaged > 0) log('farm: salvaged ' + salvaged + ' partial output(s) from failed kernel ' + r.ref);
      if ((manifest.errors || []).length) log('farm: kernel ' + r.ref + ' reported ' + (manifest.errors || []).length + ' in-kernel error(s): ' + JSON.stringify(manifest.errors).slice(0, 300));
    } catch (e) {
      log('farm: manifest parse failed for ' + r.ref + ' — ' + e.message);
    }
  }
  const { appliedCount, missing } = applyFarmOutputs(job, plan, idToFile, log);
  const totalRefs = plan.targets.filter((t) => t.obj && !t.bad).length + (plan.registryRefs || []).length;
  let fallbacks = [];
  if (appliedCount < totalRefs) {
    const missingPlan = {
      image: plan.image, sfx: plan.sfx, bgm: plan.bgm,
      targets: [].concat(missing.image, missing.sfx, missing.bgm),
      registryRefs: []
    };
    fallbacks = applyFallbacks(job, missingPlan, log);
  }

  const okKernels = results.filter((r) => r.ok).length;
  log('farm: stage finished — ' + appliedCount + '/' + totalRefs + ' output(s) applied, ' +
    okKernels + '/' + kernels.length + ' kernel(s) ok' + (fallbacks.length ? ', ' + fallbacks.length + ' keyless fallback(s)' : '') + ' in ' + farmSeconds + 's');

  // v11 (M30): the quality cliff is now VISIBLE everywhere — the rendered video
  // is indistinguishable from a farm success, so agents never knew they got
  // pollinations/synth output instead of SDXL / MMAudio / ACE-Step / ZONOS3.
  if (fallbacks.length) {
    const mods = [...new Set(fallbacks.map((f) => f.modality))].join(', ');
    log('farm: QUALITY CLIFF — ' + fallbacks.length + ' task(s) degraded to keyless quality (' + mods + '): ' +
      fallbacks.slice(0, 6).map((f) => f.id + '->' + f.fallback).join(' | ') + (fallbacks.length > 6 ? ' …' : ''));
    try { report('QUALITY CLIFF: ' + fallbacks.length + ' asset(s) degraded to keyless quality (' + mods + ')'); } catch (e) {}
  }

  if (freshCacheFiles.length && process.env.GITHUB_TOKEN && cacheRepo) {
    await publishFarmCacheAssets({ token: process.env.GITHUB_TOKEN, repo: cacheRepo, files: freshCacheFiles, log }).catch(() => 0);
  }
  return {
    ran: true,
    usedKaggle: okKernels > 0,
    cacheHits,
    kernels: kernelNotes,
    outputs: Array.from(idToFile.entries()).map(([id, f]) => ({ id, file: path.basename(f) })),
    fallbacks,
    degraded: fallbacks.length > 0, // v11 (M30): loud marker, checked by run-job + the QA report
    parallel,
    seconds: Math.round((Date.now() - t0) / 1000)
  };
}

module.exports = { runFarm, scanFarmTasks, applyFallbacks, applyFarmOutputs, registerImageAssets, pollinationsUrl, synthSfxFor, synthBgmFor, parseCloneSrc, reapOrphanFarmKernels, SHARD_SIZE, TIMEOUT_MINUTES, MAX_SESSION_WAIT_MS, MAX_QUEUED_MS };
