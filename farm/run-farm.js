'use strict';

/**
 * run-farm.js — RenderKit v10 Kaggle GPU Farm orchestrator. (v10)
 *
 * The bridge between a job JSON and a fleet of freshly GENERATED Kaggle T4 x2
 * kernels. Runs as a new engine stage BEFORE synth/speech/timeline prep:
 *
 *   scanFarmTasks()   — find every farm surface in the job:
 *       assets[].url "ai:<prompt>"            -> Z-Image-Turbo image
 *       layers[].src "ai:<prompt>"            -> Z-Image-Turbo image
 *       timeline image track gen.engine=kaggle -> Z-Image-Turbo image
 *       audio.sfx[].src "gen:<prompt>"        -> MMAudio SFX
 *       audio.bgm[].src "gen:<prompt>"        -> ACE-Step v1.5 music bed
 *       audio.vo[].src  "clone:<text>@<ref>"   -> ZONOS3-Mini voice clone
 *       job.farm.images/sfx/bgm/voice[]        -> explicit task lists
 *       any src "farm:<id>"                    -> registry lookup
 *   shard + buildKernel() per modality -> push (unlimited notebooks through a
 *   parallel pool, default 3 concurrent kernels) -> poll -> pull outputs ->
 *   map generated files straight back into the job -> normal render proceeds.
 *
 * Chunked long-form jobs dedupe automatically: kernel refs derive from the
 * task hash, so slice 1..N find slice 0's kernel (status probe) and simply
 * wait + reuse its outputs — no duplicate GPU burn.
 *
 * WITHOUT credentials (or when a kernel fails) NOTHING breaks: every task
 * degrades to the proven keyless path (pollinations images / baked synth
 * SFX / BGM beds / Kokoro default voice) with a clear warning, so jobs
 * always render — the farm only ever *upgrades* quality.
 */

const fs = require('fs');
const path = require('path');
const { farmAvailable, ensureKaggle, kaggleConfig, resolveUsername, buildSlug, kernelStatus, pushKernel, pullOutput, kernelUrl } = require('./kaggle');
const { buildKernel } = require('./notebooks');
const { DEFAULT_MODEL, getModel, SFX_KEYWORD_MAP, BGM_MOOD_MAP } = require('./models');

const POLL_INTERVAL_MS = 20000;
// v10: one notebook per modality by default — image≤6 / sfx≤8 / bgm=1 / voice≤3
// tasks per kernel, so a typical ai:+gen:+clone: job pushes exactly up to 4
// separate Kaggle notebooks (image / sfx / bgm / voice), all running in parallel.
const SHARD_SIZE = { image: 6, sfx: 8, bgm: 1, voice: 3 };
const TIMEOUT_MINUTES = { image: 75, sfx: 60, bgm: 150, voice: 45 };

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function slugId(n) { return 'f' + n.toString(36); }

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

/**
 * Walk every job surface and produce the farm task plan.
 * Returns { image, sfx, bgm, voice, targets, registry, farmExplicit }
 *  - targets: [{ modality, id, obj, key, kind, prompt, timelineGen? }]
 *  - registry: id -> { modality } (explicit job.farm.* entries)
 */
function scanFarmTasks(job) {
  const farmCfg = job.farm || {};
  const creds = farmAvailable();
  const jobSeed = Number.isFinite(Number(job.seed)) ? Number(job.seed) : 42;
  const plan = {
    image: [], sfx: [], bgm: [], voice: [],
    targets: [], registry: {}, farmExplicit: false,
    usesFarm: false
  };
  let n = 0;
  const nextId = (p) => p + slugId(++n);

  const wantsFarm = (gen) => {
    const e = String((gen && gen.engine) || '').toLowerCase();
    if (e === 'kaggle' || e === 'farm') return true;
    if (!e || e === 'auto') return !!(farmCfg.engine === 'kaggle' || (farmCfg.engine === undefined && creds));
    return false;
  };

  const addImage = ({ prompt, id, w, h, count, seed, model, neg, obj, key, kind, timelineGen, targetId }) => {
    const tid = targetId || id || nextId('img');
    plan.image.push({
      id: tid, prompt: String(prompt), negative_prompt: neg || undefined,
      w: Number(w) || 1920, h: Number(h) || 1080,
      count: Math.max(1, Number(count) || 1),
      seed: Number.isFinite(Number(seed)) ? Number(seed) : jobSeed,
      model: model || DEFAULT_MODEL.image
    });
    if (obj) plan.targets.push({ modality: 'image', id: tid, obj, key, kind, prompt, timelineGen });
    plan.registry[tid] = { modality: 'image' };
    plan.usesFarm = true;
    return tid;
  };

  const addSfx = ({ prompt, id, seconds, seed, model, neg, obj, key, kind, targetId }) => {
    const tid = targetId || id || nextId('sfx');
    plan.sfx.push({
      id: tid, prompt: String(prompt), negative_prompt: neg || undefined,
      seconds: Math.min(20, Math.max(1, Number(seconds) || 6)),
      seed: Number.isFinite(Number(seed)) ? Number(seed) : jobSeed,
      model: model || DEFAULT_MODEL.sfx
    });
    if (obj) plan.targets.push({ modality: 'sfx', id: tid, obj, key, kind, prompt });
    plan.registry[tid] = { modality: 'sfx' };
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

  const addVoice = ({ text, ref, id, lang, seed, obj, key, kind, targetId }) => {
    const tid = targetId || id || nextId('vo');
    plan.voice.push({
      id: tid, text: String(text), ref: String(ref),
      lang: lang || 'en-us',
      seed: Number.isFinite(Number(seed)) ? Number(seed) : jobSeed,
      model: DEFAULT_MODEL.voice
    });
    if (obj) plan.targets.push({ modality: 'voice', id: tid, obj, key, kind, text });
    plan.registry[tid] = { modality: 'voice' };
    plan.usesFarm = true;
    return tid;
  };

  // ---- assets[].url "ai:<prompt>" ------------------------------------
  (job.assets || []).forEach((a) => {
    if (!a || typeof a.url !== 'string') return;
    const p = parseAIPrompt(a.url);
    if (p) addImage({ prompt: p, id: a.id, w: a.w, h: a.h, count: a.count, seed: a.seed, model: a.model, neg: a.negative_prompt, obj: a, key: 'url', kind: 'asset' });
  });

  // ---- layers[].src "ai:<prompt>" ------------------------------------
  (job.layers || []).forEach((l) => {
    if (!l || typeof l.src !== 'string') return;
    const p = parseAIPrompt(l.src);
    if (p && !(job.assets || []).some((a) => a && a.id === l.src)) {
      addImage({ prompt: p, w: l.w, h: l.h, count: l.count, seed: l.seed, obj: l, key: 'src', kind: 'layer' });
    }
  });

  // ---- timeline tracks -------------------------------------------------
  ((job.timeline || {}).tracks || []).forEach((tr, i) => {
    if (!tr) return;
    if (tr.type === 'image' && tr.gen && !tr.src && wantsFarm(tr.gen)) {
      addImage({
        prompt: tr.gen.prompt || tr.gen.text, w: tr.gen.w, h: tr.gen.h,
        count: tr.gen.count, seed: tr.gen.seed, model: tr.gen.model,
        obj: tr, key: 'src', kind: 'timeline', timelineGen: tr.gen
      });
    } else if ((tr.type === 'audio' || tr.type === 'sfx') && typeof tr.src === 'string') {
      const p = parseGenPrompt(tr.src);
      if (p) addSfx({ prompt: p, seconds: tr.seconds, seed: tr.seed, neg: tr.negative_prompt, obj: tr, key: 'src', kind: 'timeline' });
    } else if (tr.type === 'bgm' && typeof tr.src === 'string') {
      const p = parseGenPrompt(tr.src);
      if (p) addBgm({ prompt: p, seconds: tr.seconds, seed: tr.seed, instrumental: tr.instrumental, bpm: tr.bpm, lyrics: tr.lyrics, obj: tr, key: 'src', kind: 'timeline' });
    } else if (tr.type === 'vo' && typeof tr.src === 'string') {
      const c = parseCloneSrc(tr.src, tr.ref);
      if (c && !c.bad) addVoice({ text: c.text, ref: c.ref, lang: tr.lang, seed: tr.seed, obj: tr, key: 'src', kind: 'timeline' });
      else if (c && c.bad) { plan.targets.push({ modality: 'voice', id: null, obj: tr, key: 'src', kind: 'bad-clone', text: c.text, bad: true }); plan.usesFarm = true; }
    }
  });

  // ---- job.audio -------------------------------------------------------
  const a = job.audio || {};
  (a.sfx || []).forEach((t, i) => {
    const p = t && typeof t.src === 'string' ? parseGenPrompt(t.src) : null;
    if (p) addSfx({ prompt: p, seconds: t.seconds, seed: t.seed, neg: t.negative_prompt, obj: t, key: 'src', kind: 'audio.sfx.' + i });
  });
  if (a.autoSfx && typeof a.autoSfx.src === 'string') {
    const p = parseGenPrompt(a.autoSfx.src);
    if (p) addSfx({ prompt: p, seconds: a.autoSfx.seconds, seed: a.autoSfx.seed, obj: a.autoSfx, key: 'src', kind: 'audio.autoSfx' });
  }
  (a.bgm || []).forEach((t, i) => {
    const p = t && typeof t.src === 'string' ? parseGenPrompt(t.src) : null;
    if (p) addBgm({ prompt: p, seconds: t.seconds, seed: t.seed, instrumental: t.instrumental !== false, bpm: t.bpm, lyrics: t.lyrics, obj: t, key: 'src', kind: 'audio.bgm.' + i });
  });
  (a.vo || []).forEach((t, i) => {
    if (!t || typeof t.src !== 'string') return;
    const c = parseCloneSrc(t.src, t.ref);
    if (c && !c.bad) addVoice({ text: c.text, ref: c.ref, lang: t.lang, seed: t.seed, obj: t, key: 'src', kind: 'audio.vo.' + i });
    else if (c && c.bad) { plan.targets.push({ modality: 'voice', id: null, obj: t, key: 'src', kind: 'bad-clone', text: c.text, bad: true }); plan.usesFarm = true; }
  });

  // ---- explicit job.farm.* task lists -----------------------------------
  (farmCfg.images || []).forEach((t) => {
    if (t && t.prompt) {
      const tid = addImage({ prompt: t.prompt, id: t.id, w: t.w, h: t.h, count: t.count, seed: t.seed, model: t.model, neg: t.negative_prompt });
      plan.farmExplicit = true;
    }
  });
  (farmCfg.sfx || []).forEach((t) => { if (t && t.prompt) { addSfx({ prompt: t.prompt, id: t.id, seconds: t.seconds, seed: t.seed, neg: t.negative_prompt }); plan.farmExplicit = true; } });
  (farmCfg.bgm || []).forEach((t) => { if (t && t.prompt) { addBgm({ prompt: t.prompt, id: t.id, seconds: t.seconds, seed: t.seed, instrumental: t.instrumental, bpm: t.bpm, lyrics: t.lyrics, lang: t.lang }); plan.farmExplicit = true; } });
  (farmCfg.voice || []).forEach((t) => { if (t && t.text && t.ref) { addVoice({ text: t.text, ref: t.ref, id: t.id, lang: t.lang, seed: t.seed }); plan.farmExplicit = true; } });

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

/** Register keyless fallback assets for explicit image tasks (farm.images[]) so
 *  plain-id references (e.g. timeline {src:'<id>'}) resolve exactly like the
 *  Kaggle success path — outputs always register as job assets. */
function registerImageAssets(job, plan, idToFile, log) {
  for (const task of plan.image || []) {
    if (idToFile && idToFile.has(task.id)) continue;          // success path registers these
    if ((plan.targets || []).some((t) => t.id === task.id && t.obj)) continue; // inline target already rewritten
    if ((plan.registryRefs || []).some((r) => r.id === task.id && r.obj)) continue; // farm:<id> ref already rewritten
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

/** Replace every farm target with its keyless fallback. Job ALWAYS renders. */
function applyFallbacks(job, plan, log) {
  const applied = [];
  const warn = (t, to) => {
    const msg = 'farm fallback (' + t.kind + ') -> ' + to;
    applied.push({ id: t.id, modality: t.modality, kind: t.kind, fallback: to });
    log('WARNING farm: ' + msg);
  };
  for (const t of plan.targets || []) {
    if (!t.obj) continue;
    if (t.bad) {
      t.obj[t.key] = 'kokoro:af_heart:' + String(t.text || 'voiceover').slice(0, 800);
      warn(t, 'kokoro (clone src was malformed — ref missing)');
      continue;
    }
    if (t.modality === 'image') {
      if (t.timelineGen) {
        // hand back to the native keyless gen path (timeline-prep -> pollinations)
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
    } else if (t.modality === 'voice') {
      t.obj[t.key] = 'kokoro:af_heart:' + String(t.text || 'voiceover').slice(0, 800);
      warn(t, 'kokoro:af_heart');
    }
  }
  for (const r of plan.registryRefs || []) {
    if (!r.obj) continue;
    const task = (plan[r.modality] || []).find((x) => x.id === r.id) || {};
    if (r.modality === 'image') { r.obj[r.key] = pollinationsUrl(task.prompt || r.id, task.w, task.h, task.seed); applied.push({ id: r.id, modality: 'image', kind: r.kind, fallback: 'pollinations' }); }
    else if (r.modality === 'sfx') { r.obj[r.key] = synthSfxFor(task.prompt || ''); applied.push({ id: r.id, modality: 'sfx', kind: r.kind, fallback: r.obj[r.key] }); }
    else if (r.modality === 'bgm') { r.obj[r.key] = synthBgmFor(task.prompt || ''); applied.push({ id: r.id, modality: 'bgm', kind: r.kind, fallback: r.obj[r.key] }); }
    else if (r.modality === 'voice') { r.obj[r.key] = 'kokoro:af_heart:' + String(task.text || 'voiceover').slice(0, 800); applied.push({ id: r.id, modality: 'voice', kind: r.kind, fallback: 'kokoro' }); }
    log('WARNING farm: registry ref ' + r.id + ' fell back to ' + r.obj[r.key]);
  }
  registerImageAssets(job, plan, null, log);
  return applied;
}

/* ------------------------------------------------------------------ */
/* kernel execution                                                    */
/* ------------------------------------------------------------------ */

/** Push a kernel dir, waiting out Kaggle concurrent-session limits. */
async function pushWithSessionRetry(kdir, ref, timeoutMs, log, token) {
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  for (;;) {
    attempt++;
    try {
      return await pushKernel(kdir, { ref, token });
    } catch (e) {
      const msg = String(e.message || e);
      if (/quota|exceed|limit|session|concurrent/i.test(msg) && Date.now() < deadline && attempt < 40) {
        log('farm: Kaggle session limit hit — waiting 120s before retry (attempt ' + attempt + ')');
        await sleep(120000);
        continue;
      }
      throw e;
    }
  }
}

/** Ensure the kernel exists (push if missing), then poll to completion.
 * v10: after every push, reconcile the ref with the /code/<owner>/<slug> URL
 * Kaggle returned (title-slug vs metadata-id safety net) and poll the REAL ref. */
async function runKernel(k, log) {
  const t0 = Date.now();
  const kOpts = k.token ? { token: k.token } : {};
  let ref = k.ref;
  let st = await kernelStatus(ref, kOpts).catch(() => ({ status: 'notfound' }));
  if (st.status === 'notfound') {
    // chunk-dedup grace: another worker of the same job may be pushing it right now
    await sleep(12000);
    st = await kernelStatus(ref, kOpts).catch(() => ({ status: 'notfound' }));
  }
  let pushed = false;
  let retried = false;
  let cancels = 0;
  let nfProbes = 0; // v11 (H19): bounded notfound re-probe counter
  const deadline = Date.now() + k.timeoutMs;
  while (Date.now() < deadline) {
    if (st.status === 'complete') {
      const files = await pullOutput(ref, k.outDir, kOpts);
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
      const push2 = await pushWithSessionRetry(k.dir, ref, deadline - Date.now(), log, k.token);
      if (push2 && push2.actualRef && push2.actualRef !== ref) { ref = push2.actualRef; log('farm: kernel re-titled — polling actual ref ' + ref); }
      pushed = true;
    } else if (st.status === 'cancel') {
      // v10: Kaggle PREEMPTS kernels when the account's 2 GPU session slots
      // are contended (a new push cancels a queued/running kernel). A cancel
      // is NOT terminal — wait out the session storm and re-push (max 4 tries).
      cancels = (cancels || 0) + 1;
      if (cancels > 4 || Date.now() > deadline) return { ok: false, error: 'kernel canceled repeatedly (GPU session contention)', ref };
      log('farm: kernel ' + ref + ' canceled (GPU session contention) — waiting 90s, then re-push (' + cancels + '/4)');
      await sleep(90000);
      const push3 = await pushWithSessionRetry(k.dir, ref, Math.max(deadline - Date.now(), 20 * 60000), log, k.token);
      if (push3 && push3.actualRef && push3.actualRef !== ref) { ref = push3.actualRef; log('farm: kernel re-titled — polling actual ref ' + ref); }
      pushed = true;
    } else if (st.status === 'notfound') {
      if (pushed) {
        // v11 (H19): Kaggle's status API can lag a just-created version. v10
        // declared 'kernel vanished' TERMINALLY on the first notfound after a
        // push. Now: bounded re-probe window (max 6 x 30s) before giving up.
        nfProbes = (nfProbes || 0) + 1;
        if (nfProbes <= 6 && Date.now() < deadline) {
          log('farm: kernel not found right after push (status API lag) — re-probe ' + nfProbes + '/6 in 30s');
          await sleep(30000);
          st = await kernelStatus(ref, kOpts).catch(() => ({ status: 'notfound' }));
          continue;
        }
        return { ok: false, error: 'kernel vanished after push (' + nfProbes + ' probes)', ref };
      }
      const push1 = await pushWithSessionRetry(k.dir, ref, Math.min(deadline - Date.now(), 20 * 60000), log, k.token);
      if (push1 && push1.actualRef && push1.actualRef !== ref) { ref = push1.actualRef; log('farm: kernel re-titled — polling actual ref ' + ref); }
      pushed = true;
    }
    await sleep(POLL_INTERVAL_MS);
    st = await kernelStatus(ref, kOpts).catch(() => ({ status: 'running' }));
  }
  return { ok: false, error: 'timeout after ' + Math.round(k.timeoutMs / 60000) + ' min', ref };
}

/** Map successful kernel outputs back into the job (targets, farm: refs,
 *  asset registration). Returns { appliedCount, missing } — everything that
 *  produced no output lands in `missing` (per modality) for keyless fallback. */
function applyFarmOutputs(job, plan, idToFile, log) {
  let appliedCount = 0;
  const missing = { image: [], sfx: [], bgm: [], voice: [] };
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
      if (t.modality === 'voice') {
        t.obj.__script = t.text;
        t.obj.__speechLang = (t.obj && t.obj.lang) || 'en';
        t.obj.__clone = { model: 'zonos3' };
        try {
          const { probe: avprobe } = require('../engine/src/assets');
          t.obj.__duration = (avprobe(f) || {}).duration || 0;
        } catch (e) { /* alignment optional */ }
      }
      if (t.timelineGen) {
        // farm output applied — drop the gen block so timeline-prep consumes the
        // generated file instead of re-generating keyless (gen beats src there)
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
  // register successful farm.images outputs as job assets (referenced by id)
  for (const t of plan.image) {
    const f = idToFile.get(t.id);
    if (f) {
      job.assets = job.assets || [];
      if (!job.assets.some((a) => a && a.id === t.id)) {
        job.assets.push({ id: t.id, url: f, kind: 'image', __farm: true });
      }
    }
  }
  // any image task that never produced output -> register the keyless fallback asset
  registerImageAssets(job, plan, idToFile, log);
  return { appliedCount, missing };
}

/* ------------------------------------------------------------------ */
/* main entry                                                          */
/* ------------------------------------------------------------------ */

/**
 * @param {object} opts { job, tmpDir, jobDir, log, onProgress }
 * @returns {object} { ran, usedKaggle, kernels, outputs, fallbacks, seconds }
 */
async function runFarm(opts) {
  const { job, tmpDir, log, onProgress } = opts;
  const report = (note) => { try { onProgress && onProgress(note); } catch (e) {} };
  const t0 = Date.now();
  const plan = scanFarmTasks(job);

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
      (plan.image.length + plan.sfx.length + plan.bgm.length + plan.voice.length) + ' task(s)');
    const fb = applyFallbacks(job, plan, log);
    return { ran: false, reason: 'no credentials', fallbacks: fb };
  }

  // v10: token-only credentials (KGAT_) — resolve the account username once
  // (kernel refs need <username>/<slug>). Falls back to keyless when the CLI
  // can't tell us who we are.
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
    plan.image.length + ' image / ' + plan.sfx.length + ' sfx / ' + plan.bgm.length + ' bgm / ' + plan.voice.length + ' voice task(s)');
  report('Kaggle farm armed: ' + credNote);
  if (!(await ensureKaggle(log))) {
    const fb = applyFallbacks(job, plan, log);
    return { ran: false, reason: 'kaggle CLI unavailable', fallbacks: fb };
  }

  // ---- build kernels (v10: one per modality -> up to 4 separate ----------
  // notebooks per job, image/sfx/bgm/voice) -------------------------------
  // Kaggle free tier allows MAX 2 CONCURRENT GPU SESSIONS per account — the
  // default pool is 2 (all 4 notebooks still exist; 2 push at a time, the
  // rest queue behind the pool + pushWithSessionRetry waits out limits).
  const farmCfg = job.farm || {};
  const parallel = Math.max(1, Math.min(16, Number(farmCfg.parallel) || 2));
  const timeoutOverride = Number(farmCfg.timeoutMinutes);
  const farmRoot = path.join(tmpDir, 'farm');
  fs.mkdirSync(farmRoot, { recursive: true });
  const kernels = [];
  for (const modality of ['image', 'sfx', 'bgm', 'voice']) {
    const tasks = plan[modality];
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
        token: creds.token || null,
        outDir: path.join(farmRoot, 'out-' + kernel.slug),
        timeoutMs: (Number.isFinite(timeoutOverride) ? Math.max(5, timeoutOverride) : TIMEOUT_MINUTES[modality]) * 60000
      });
    });
  }
  log('farm: ' + kernels.length + ' notebook(s) queued (one per modality — up to 4 separate Kaggle notebooks) — ' + parallel + ' concurrent sessions max, shards: image≤' +
    SHARD_SIZE.image + ' sfx≤' + SHARD_SIZE.sfx + ' bgm≤' + SHARD_SIZE.bgm + ' voice≤' + SHARD_SIZE.voice);
  report('pushing ' + kernels.length + ' separate Kaggle notebook(s) — T4 x2');

  // ---- parallel pool ---------------------------------------------------
  const results = [];
  let done = 0;
  const queue = kernels.slice();
  const active = new Set();
  const tFarm = Date.now();
  await new Promise((resolveAll) => {
    const launch = () => {
      while (active.size < parallel && queue.length) {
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
  const farmSeconds = Math.round((Date.now() - tFarm) / 1000);
  log('farm: all kernels settled in ' + farmSeconds + 's — ' + results.filter((r) => r.ok).length + '/' + results.length + ' ok');

  // ---- map outputs back into the job ------------------------------------
  const idToFile = new Map();
  const kernelNotes = [];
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
          if (!r.ok) salvaged++;
        }
      }
      if (salvaged > 0) log('farm: salvaged ' + salvaged + ' partial output(s) from failed kernel ' + r.ref);
      if ((manifest.errors || []).length) log('farm: kernel ' + r.ref + ' reported ' + (manifest.errors || []).length + ' in-kernel error(s): ' + JSON.stringify(manifest.errors).slice(0, 300));
    } catch (e) {
      log('farm: manifest parse failed for ' + r.ref + ' — ' + e.message);
    }
  }

  // apply successful outputs to targets
  const { appliedCount, missing } = applyFarmOutputs(job, plan, idToFile, log);
  const totalRefs = plan.targets.filter((t) => t.obj && !t.bad).length + (plan.registryRefs || []).length;

  // fallback for whatever failed
  const fallbacks = [];
  if (missing.image && missing.image.length || (missing.sfx || []).length || (missing.bgm || []).length || (missing.voice || []).length) {
    const missPlan = { targets: [].concat(missing.image || [], missing.sfx || [], missing.bgm || [], missing.voice || []), image: plan.image, sfx: plan.sfx, bgm: plan.bgm, voice: plan.voice };
    const fb = applyFallbacks(job, missPlan, log);
    fallbacks.push(...fb);
    for (const t of missPlan.targets) {
      if (t.modality === 'voice' && t.obj) { t.obj.__clone = null; }
    }
  }

  const okKernels = results.filter((r) => r.ok).length;
  log('farm: DONE — ' + appliedCount + '/' + totalRefs + ' farm refs applied, ' +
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

  return {
    ran: true,
    usedKaggle: okKernels > 0,
    kernels: kernelNotes,
    outputs: Array.from(idToFile.entries()).map(([id, f]) => ({ id, file: path.basename(f) })),
    fallbacks,
    degraded: fallbacks.length > 0, // v11 (M30): loud marker, checked by run-job + the QA report
    parallel,
    seconds: Math.round((Date.now() - t0) / 1000)
  };
}

module.exports = { runFarm, scanFarmTasks, applyFallbacks, applyFarmOutputs, registerImageAssets, pollinationsUrl, synthSfxFor, synthBgmFor, parseCloneSrc, SHARD_SIZE, TIMEOUT_MINUTES };
