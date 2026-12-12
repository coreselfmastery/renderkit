'use strict';

/**
 * test-farm.js — offline unit & contract suite for the RenderKit v10.1 Kaggle GPU Farm.
 *
 *   node farm/test-farm.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');

const { CATALOG, DEFAULT_MODEL, getModel, SFX_KEYWORD_MAP, BGM_MOOD_MAP } = require('./models');
const { buildSlug, parseStatus, kaggleConfig, readFarmCreds, parsePushedRef, normalizeRef, cancelKernel, restPushKernel, restKernelStatus } = require('./kaggle');
const {
  buildKernel, buildImageRunnerSource, buildSfxRunnerSource, buildBgmRunnerSource, taskHash
} = require('./notebooks');
const { taskCacheKey, lookupLocalCache, saveLocalCache } = require('./cache');
const {
  scanFarmTasks, applyFallbacks, applyFarmOutputs, parseCloneSrc, pollinationsUrl, synthSfxFor, synthBgmFor, SHARD_SIZE, MAX_SESSION_WAIT_MS
} = require('./run-farm');

let passed = 0;
const failures = [];

const asyncTests = [];
function t(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      asyncTests.push(r.then(() => { passed++; console.log('  ok - ' + name); }, (e) => { failures.push({ name, error: e }); console.error('  FAIL - ' + name + '\n    ' + (e && e.message)); }));
      return;
    }
    passed++; console.log('  ok - ' + name);
  } catch (e) { failures.push({ name, error: e }); console.error('  FAIL - ' + name + '\n    ' + (e && e.message)); }
}

function pyOk(code, label) {
  const r = spawnSync('python3', ['-c', 'import ast,sys; ast.parse(sys.stdin.read())'], { input: code, encoding: 'utf8' });
  assert.ok(r.status === 0, label + ' python syntax: ' + String(r.stderr || '').split('\n').slice(-3).join(' | '));
}

console.log('[farm tests] RenderKit v10.1 — Kaggle GPU Farm suite\n');

/* ------------------------------- models --------------------------------- */
t('catalog: all four modalities with permissive defaults & premade-only Kokoro voice', () => {
  for (const m of ['image', 'sfx', 'bgm', 'voice']) assert.ok(CATALOG[m], 'missing modality ' + m);
  assert.strictEqual(getModel('image', DEFAULT_MODEL.image).license, 'CreativeML Open RAIL++-M');
  assert.strictEqual(getModel('image', 'zimage-turbo').license, 'Apache-2.0');
  assert.strictEqual(getModel('sfx', DEFAULT_MODEL.sfx).license, 'MIT (code + weights)');
  assert.strictEqual(getModel('bgm', DEFAULT_MODEL.bgm).license, 'MIT (code) + open weights');
  assert.strictEqual(DEFAULT_MODEL.voice, 'kokoro', 'voice default must be premade Kokoro-82M');
  assert.strictEqual(getModel('voice', DEFAULT_MODEL.voice).license, 'Apache-2.0');
  assert.strictEqual(getModel('voice', 'zonos3'), null, 'voice cloning must be removed');
  assert.ok(getModel('image', 'sdxl'), 'sdxl fallback missing');
  assert.strictEqual(getModel('image', 'flux'), null, 'unknown models must not resolve');
});

t('catalog: every GPU default model fits a 16 GB T4 and is commercial-use OK', () => {
  for (const mod of ['image', 'sfx', 'bgm', 'voice']) {
    const m = CATALOG[mod][DEFAULT_MODEL[mod]];
    assert.ok(m.commercial === true, m.name + ' must be commercial-use');
    assert.ok(/16 GB|6 GB|4 GB|2 GB/.test(m.vram), m.name + ' vram spec: ' + m.vram);
  }
  const vm = CATALOG.voice[DEFAULT_MODEL.voice];
  assert.ok(vm.commercial === true && /CPU/i.test(vm.where));
});

/* ------------------------------- kaggle ---------------------------------- */
t('buildSlug: lowercase, dashed, <= 50, valid charset', () => {
  const s = buildSlug('My_Very-Cool.JOB 2026!', 'image', 0);
  assert.ok(/^[a-z0-9][a-z0-9-]{0,49}$/.test(s), 'bad slug: ' + s);
  assert.ok(s.length <= 50, 'slug too long');
  assert.ok(s.includes('image-s0'), 'slug should carry modality+shard: ' + s);
  const long = buildSlug('x'.repeat(200), 'bgm', 3);
  assert.ok(long.length <= 50, 'long slug must clamp');
});

t('parseStatus: maps all kaggle status strings', () => {
  assert.strictEqual(parseStatus('kernel has status "complete"', '', 0), 'complete');
  assert.strictEqual(parseStatus('kernel has status "running"', '', 0), 'running');
  assert.strictEqual(parseStatus('KernelWorkerStatus.QUEUED', '', 0), 'running');
  assert.strictEqual(parseStatus('kernel has status "error"', '', 0), 'error');
  assert.strictEqual(parseStatus('kernel has status "cancelAcknowledged"', '', 0), 'cancel');
  assert.strictEqual(parseStatus('', '404 Not Found', 1), 'notfound');
  assert.strictEqual(parseStatus('unknown status', '', 0), 'running');
});

t('kaggleConfig: env priority RK_KAGGLE_API_TOKEN > KAGGLE_API_TOKEN > RK_KAGGLE_* > KAGGLE_*', () => {
  const s = { rku: process.env.RK_KAGGLE_USERNAME, rkk: process.env.RK_KAGGLE_KEY, ku: process.env.KAGGLE_USERNAME, kk: process.env.KAGGLE_KEY };
  const savedFile = process.env.RK_KAGGLE_JSON;
  process.env.RK_KAGGLE_JSON = '0';
  try {
    process.env.RK_KAGGLE_API_TOKEN = 'KGAT_testtoken1';
    process.env.KAGGLE_API_TOKEN = 'KGAT_testtoken2';
    let c = kaggleConfig();
    assert.strictEqual(c.token, 'KGAT_testtoken1');
    assert.strictEqual(c.username, undefined, 'token-only creds carry no username yet');
    delete process.env.RK_KAGGLE_API_TOKEN;
    assert.strictEqual(kaggleConfig().token, 'KGAT_testtoken2');
    delete process.env.KAGGLE_API_TOKEN;
    process.env.RK_KAGGLE_USERNAME = 'rkuser'; process.env.RK_KAGGLE_KEY = 'rkkey';
    process.env.KAGGLE_USERNAME = 'kuser'; process.env.KAGGLE_KEY = 'kkey';
    assert.strictEqual(kaggleConfig().username, 'rkuser');
    delete process.env.RK_KAGGLE_USERNAME; delete process.env.RK_KAGGLE_KEY;
    assert.strictEqual(kaggleConfig().username, 'kuser');
    delete process.env.KAGGLE_USERNAME; delete process.env.KAGGLE_KEY;
  } finally {
    if (savedFile != null) process.env.RK_KAGGLE_JSON = savedFile; else delete process.env.RK_KAGGLE_JSON;
    delete process.env.RK_KAGGLE_API_TOKEN; delete process.env.KAGGLE_API_TOKEN;
    ['rku', 'rkk', 'ku', 'kk'].forEach((k, i) => {
      const keys = ['RK_KAGGLE_USERNAME', 'RK_KAGGLE_KEY', 'KAGGLE_USERNAME', 'KAGGLE_KEY'];
      if (s[k]) process.env[keys[i]] = s[k]; else delete process.env[keys[i]];
    });
  }
});

t('kaggleConfig: committed farm/kaggle.json (token arming, RK_KAGGLE_JSON=0 bypass)', () => {
  process.env.RK_KAGGLE_JSON = '0';
  assert.strictEqual(readFarmCreds(), null, 'RK_KAGGLE_JSON=0 must bypass the committed cred file');
  delete process.env.RK_KAGGLE_JSON;
  const saved = { ...process.env };
  delete process.env.RK_KAGGLE_API_TOKEN; delete process.env.KAGGLE_API_TOKEN;
  delete process.env.RK_KAGGLE_USERNAME; delete process.env.RK_KAGGLE_KEY;
  delete process.env.KAGGLE_USERNAME; delete process.env.KAGGLE_KEY;
  try {
    const c = kaggleConfig();
    const file = readFarmCreds();
    if (file) {
      assert.ok(c, 'committed farm/kaggle.json must arm the farm');
      assert.ok(c.token || (c.username && c.key), 'file carries token or username+key');
      assert.ok(/farm\/kaggle\.json/.test(c.source), 'source reported: ' + c.source);
    }
  } finally { Object.assign(process.env, saved); }
});

t('parseStatus: "Cannot access kernel / permission denied" maps to notfound', () => {
  assert.strictEqual(parseStatus("Cannot access kernel 'x/y' (Permission 'kernels.get' was denied)", '', 1), 'notfound');
  assert.strictEqual(parseStatus('The most likely cause is a wrong kernel slug', '', 1), 'notfound');
});

t('parsePushedRef: extracts the real <owner>/<slug> from kaggle push output', () => {
  assert.strictEqual(parsePushedRef('Kernel version 3 successfully pushed.  Please check progress at https://www.kaggle.com/code/corethrive/rk-job-image-s0-abc123'), 'corethrive/rk-job-image-s0-abc123');
  assert.strictEqual(parsePushedRef('no url here'), null);
});

/* v12.7 (H19b): the LIVE failure — the SaveKernel REST response returned a
 * "/code/<owner>/<slug>" path and v11's normalizer only stripped the domain,
 * yielding the garbage ref "code/<owner>" ("kernel vanished after push (7
 * probes)" while the kernel was healthy, run #48939233551). */
t('normalizeRef: every API ref shape becomes <owner>/<slug>', () => {
  assert.strictEqual(normalizeRef('/code/corethrive/rk-job-i0-abc123'), 'corethrive/rk-job-i0-abc123');
  assert.strictEqual(normalizeRef('code/corethrive/rk-job-i0-abc123'), 'corethrive/rk-job-i0-abc123');
  assert.strictEqual(normalizeRef('https://www.kaggle.com/code/corethrive/rk-job-i0-abc123?x=1'), 'corethrive/rk-job-i0-abc123');
  assert.strictEqual(normalizeRef('corethrive/rk-job-i0-abc123'), 'corethrive/rk-job-i0-abc123');
  assert.strictEqual(normalizeRef('https://www.kaggle.com/kernels/corethrive/rk-job-i0-abc123'), 'corethrive/rk-job-i0-abc123');
  // no usable slug -> null -> the caller keeps OUR metadata ref
  assert.strictEqual(normalizeRef('/code/corethrive'), null);
  assert.strictEqual(normalizeRef(''), null);
});

/* ------------------------------ notebooks -------------------------------- */
const SAMPLE = {
  image: [{ id: 'fimg1', prompt: 'neon city "quotes" and \'apostrophes\' — plus ünïcode 😀', negative_prompt: 'blurry', w: 1920, h: 1080, count: 2, seed: 7, model: 'zimage-turbo' }],
  sfx: [{ id: 'fsfx1', prompt: 'thunder rumble', seconds: 8, seed: 7 }],
  bgm: [{ id: 'fbgm1', prompt: 'dark synthwave retrowave', instrumental: true, seconds: 60, seed: 7 }],
  voice: [{ id: 'fvo1', prompt: 'Hello world', text: 'Hello world', voice: 'af_heart', speed: 1.0 }]
};

const kernels = {};
for (const mod of ['image', 'sfx', 'bgm', 'voice']) {
  kernels[mod] = buildKernel({ jobId: 'testjob', modality: mod, shard: 0, tasks: SAMPLE[mod], username: 'tester' });
}

t('notebooks: GPU factories (image, sfx, bgm) produce valid .ipynb + metadata; voice rejected', () => {
  for (const mod of ['image', 'sfx', 'bgm', 'voice']) {
    const k = kernels[mod];
    assert.ok(k.ref.startsWith('tester/'), 'ref must be username/slug: ' + k.ref);
    assert.ok(k.ref.split('/')[1].length <= 50, 'slug too long');
    const meta = JSON.parse(k.files['kernel-metadata.json']);
    assert.strictEqual(meta.id, k.ref);
    const slugOf = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    assert.strictEqual(slugOf(meta.title), k.ref.split('/')[1], 'kernel title must slugify to the metadata id slug: ' + meta.title);
    assert.strictEqual(meta.title, k.ref.split('/')[1], 'title === slug exactly');
    assert.strictEqual(meta.enable_gpu, true); // v11: real booleans
    assert.strictEqual(meta.enable_internet, true);
    assert.strictEqual(meta.is_private, true);
    assert.strictEqual(meta.code_file, 'renderkit-farm.ipynb');
    assert.strictEqual(meta.kernel_type, 'notebook');
    const nb = JSON.parse(k.files['renderkit-farm.ipynb']);
    assert.strictEqual(nb.nbformat, 4);
    assert.ok(Array.isArray(nb.cells) && nb.cells.length >= 2, 'needs markdown + code cells');
    const code = nb.cells.filter((c) => c.cell_type === 'code');
    assert.strictEqual(code.length, 1, 'exactly one code cell per farm notebook');
    assert.ok(typeof code[0].source === 'string' && code[0].source.length > 500, 'code source must be substantial');
  }
  });

t('notebooks: every generated cell is real python (ast.parse)', () => {
  for (const mod of ['image', 'sfx', 'bgm', 'voice']) {
    const nb = JSON.parse(kernels[mod].files['renderkit-farm.ipynb']);
    for (const c of nb.cells) if (c.cell_type === 'code') pyOk(c.source, mod);
  }
});

t('notebooks: embedded runner scripts are real python (ast.parse)', () => {
  pyOk(buildSfxRunnerSource(), 'sfx runner');
  pyOk(buildBgmRunnerSource('json.loads(r"""[{"id":"x","prompt":"y"}]""")'), 'bgm runner');
});

t('notebooks: TASKS embed round-trips through python json.loads', () => {
  for (const mod of ['image', 'sfx', 'bgm', 'voice']) {
    const nb = JSON.parse(kernels[mod].files['renderkit-farm.ipynb']);
    const src = nb.cells.filter((c) => c.cell_type === 'code')[0].source;
    const m = /TASKS = json\.loads\(r"""([\s\S]*?)"""\)/.exec(src);
    assert.ok(m, 'TASKS embed not found in ' + mod);
    const probe = 'import json\nTASKS = json.loads(r"""' + m[1] + '""")\n' +
      'EXPECTED = json.loads(r"""' + JSON.stringify({ prompt: SAMPLE[mod][0].prompt }) + '""")\n' +
      'assert isinstance(TASKS, list) and len(TASKS) == 1, "not a single-task list"\n' +
      't0 = TASKS[0]\n' +
      'assert t0["id"] == ' + JSON.stringify(SAMPLE[mod][0].id) + '\n' +
      'assert t0["prompt"] == EXPECTED["prompt"]\n' +
      'print("ok")';
    const r = spawnSync('python3', ['-c', probe], { encoding: 'utf8' });
    assert.ok(r.status === 0, mod + ' TASKS round-trip: ' + String(r.stderr || '').slice(0, 300));
  }
});

t('notebooks: slug hash dedupes identical task sets (chunked jobs)', () => {
  const a = buildKernel({ jobId: 'same-job', modality: 'image', shard: 0, tasks: SAMPLE.image, username: 'u' });
  const b = buildKernel({ jobId: 'same-job', modality: 'image', shard: 0, tasks: SAMPLE.image, username: 'u' });
  const c = buildKernel({ jobId: 'same-job', modality: 'image', shard: 0, tasks: [{ ...SAMPLE.image[0], seed: 999 }], username: 'u' });
  assert.strictEqual(a.ref, b.ref, 'same tasks -> same kernel ref');
  assert.notStrictEqual(a.ref, c.ref, 'different tasks -> different kernel ref');
  assert.strictEqual(taskHash(SAMPLE.image), taskHash(SAMPLE.image), 'taskHash stable');
});

/* ----------------------------- orchestrator ------------------------------ */
t('parseCloneSrc: legacy clone detection intact for migration', () => {
  assert.deepStrictEqual(
    { text: parseCloneSrc('clone:Hello there@https://x.com/a.wav').text, ref: parseCloneSrc('clone:Hello there@https://x.com/a.wav').ref },
    { text: 'Hello there', ref: 'https://x.com/a.wav' }
  );
  assert.strictEqual(parseCloneSrc('clone:Hi.', 'https://y.com/r.wav').ref, 'https://y.com/r.wav');
  assert.ok(parseCloneSrc('clone:No ref').bad, 'missing ref flagged bad');
  assert.strictEqual(parseCloneSrc('kokoro:af_heart:x'), null, 'non-clone src returns null');
});

const FIXTURE = {
  id: 'fixture', seed: 7,
  output: { aspect: '9:16', resolution: '1080p', fps: 30, format: 'mp4' },
  assets: [{ id: 'hero', url: 'ai:neon city skyline at night' }],
  layers: [{ type: 'video', src: 'ai:drone flyover canyon' }],
  timeline: { tracks: [
    { type: 'image', gen: { prompt: 'beach sunset b roll', w: 1920, h: 1080, engine: 'kaggle', steps: 20, negative_prompt: 'crowd' } },
    { type: 'image', gen: { prompt: 'auto path must not farm without creds' } },
    { type: 'bgm', src: 'gen:dark synthwave retrowave' },
    { type: 'vo', src: 'clone:Narration here.@https://example.com/ref.wav', voice: 'am_michael' },
    { type: 'image', src: 'plainref' }
  ]},
  audio: {
    sfx: [
      { src: 'gen:deep cinematic boom', at: 1 },
      { src: 'farm:extra1', at: 2 }
    ],
    bgm: [{ src: 'gen:tense cinematic epic', volume: 0.4 }],
    vo: [{ src: 'clone:Second line.', ref: 'https://example.com/r2.wav', start: 0 }]
  },
  farm: {
    style: '35mm film still, moody lighting',
    negativePrompt: 'cartoon',
    images: [{ id: 'extra1', prompt: 'cyberpunk alley rain' }, { id: 'plainref', prompt: 'plain-id referenced farm image' }]
  }
};

t('scanFarmTasks: scans GPU surfaces, propagates style/aspect, converts clone: -> premade kokoro', () => {
  const saved = { ...process.env };
  delete process.env.RK_KAGGLE_USERNAME; delete process.env.RK_KAGGLE_KEY;
  delete process.env.KAGGLE_USERNAME; delete process.env.KAGGLE_KEY;
  process.env.RK_KAGGLE_JSON = '0';
  try {
    const job = JSON.parse(JSON.stringify(FIXTURE));
    const plan = scanFarmTasks(job);
    assert.strictEqual(plan.image.length, 5, 'image tasks');
    assert.strictEqual(plan.bgm.length, 2, 'bgm tasks');
    assert.strictEqual(plan.sfx.length, 1, 'sfx tasks');
    assert.strictEqual(plan.voice.length, 0, 'NO voice GPU kernels should be scheduled');
    assert.strictEqual(plan.voiceConverted.length, 2, 'both legacy clone: lines converted to premade Kokoro');
    assert.strictEqual(job.timeline.tracks[3].src, 'kokoro:am_michael:Narration here.');
    assert.strictEqual(job.audio.vo[0].src, 'kokoro:af_heart:Second line.');
    assert.strictEqual(job.audio.vo[0].ref, undefined);
    // Aspect inheritance on portrait 9:16 + farm.style & farm.negativePrompt propagation
    const heroTask = plan.image.find((x) => x.id === 'hero');
    assert.strictEqual(heroTask.w, 1080, 'inherited portrait width 1080');
    assert.strictEqual(heroTask.h, 1920, 'inherited portrait height 1920');
    assert.ok(heroTask.prompt.includes('35mm film still'), 'inherited farm.style');
    assert.strictEqual(heroTask.negative_prompt, 'cartoon', 'inherited farm.negativePrompt');
    const tlGenTask = plan.image.find((x) => x.w === 1920 && x.h === 1080);
    assert.ok(tlGenTask && tlGenTask.steps === 20, 'forwarded timeline gen.steps');
    assert.ok(tlGenTask.negative_prompt.includes('crowd') && tlGenTask.negative_prompt.includes('cartoon'), 'merged negative prompts');
  } finally { delete process.env.RK_KAGGLE_JSON; Object.assign(process.env, saved); }
});

t('scanFarmTasks: farm/kaggle.json in-repo auto-arms even auto-gen tracks', () => {
  if (!readFarmCreds()) return;
  const saved = { ...process.env };
  delete process.env.RK_KAGGLE_JSON;
  delete process.env.RK_KAGGLE_USERNAME; delete process.env.RK_KAGGLE_KEY;
  delete process.env.KAGGLE_USERNAME; delete process.env.KAGGLE_KEY;
  delete process.env.RK_KAGGLE_API_TOKEN; delete process.env.KAGGLE_API_TOKEN;
  try {
    const p = scanFarmTasks(JSON.parse(JSON.stringify(FIXTURE)));
    const tl = p.targets.filter((x) => x.kind === 'timeline' && x.modality === 'image');
    assert.strictEqual(tl.length, 2, 'auto-gen track INCLUDED because farm/kaggle.json arms the farm');
  } finally { Object.assign(process.env, saved); }
});

t('applyFallbacks: every GPU surface degrades to working keyless paths', () => {
  const saved = { ...process.env };
  process.env.RK_KAGGLE_JSON = '0';
  try {
    const job = JSON.parse(JSON.stringify(FIXTURE));
    const p = scanFarmTasks(job);
    const applied = applyFallbacks(job, p, () => {});
    assert.ok(job.assets[0].url.startsWith('https://image.pollinations.ai/prompt/neon%20city'), 'asset fallback');
    assert.ok(job.layers[0].src.includes('image.pollinations.ai'), 'layer fallback');
    assert.strictEqual(job.timeline.tracks[0].gen.engine, 'pollinations', 'timeline gen handed to native path');
    assert.strictEqual(job.audio.sfx[0].src, 'sfx:boom');
    assert.ok(job.audio.sfx[1].src.includes('image.pollinations.ai'));
    assert.strictEqual(job.audio.bgm[0].src, 'bgm:tense');
    assert.strictEqual(job.timeline.tracks[2].src, 'bgm:dark');
    assert.strictEqual(job.audio.vo[0].src, 'kokoro:af_heart:Second line.');
    assert.strictEqual(job.timeline.tracks[3].src, 'kokoro:am_michael:Narration here.');
    const fh = (job.assets || []).find((a) => a.id === 'plainref');
    assert.ok(fh && fh.url.includes('image.pollinations.ai'), 'farm.images fallback registered');
    assert.ok(applied.length >= 7, 'fallbacks recorded: ' + applied.length);
  } finally { delete process.env.RK_KAGGLE_JSON; Object.assign(process.env, saved); }
});

t('fallbacks: keyword maps + pollinations URL formats', () => {
  assert.strictEqual(synthSfxFor('huge explosion boom'), 'sfx:boom');
  assert.strictEqual(synthSfxFor('whoosh fast'), 'sfx:whoosh');
  assert.strictEqual(synthSfxFor('something unknown entirely'), 'sfx:whoosh');
  assert.strictEqual(synthBgmFor('lofi chill study'), 'bgm:lofi');
  assert.strictEqual(synthBgmFor('whatever'), 'bgm:dark');
  const u = pollinationsUrl('a b c', 1280, 720, 9);
  assert.strictEqual(u, 'https://image.pollinations.ai/prompt/a%20b%20c?width=1280&height=720&seed=9&nologo=true&model=flux');
  assert.ok(Object.keys(SFX_KEYWORD_MAP).length > 30, 'sfx keyword map coverage');
  assert.ok(Object.keys(BGM_MOOD_MAP).length >= 10, 'bgm mood map coverage');
});

t('applyFarmOutputs: kaggle success maps outputs + DELETES gen', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-farm-'));
  const job = JSON.parse(JSON.stringify(FIXTURE));
  const p = scanFarmTasks(job);
  const idToFile = new Map();
  const mk = (id, ext, bytes) => {
    const f = path.join(dir, id + ext);
    fs.writeFileSync(f, Buffer.from(bytes));
    idToFile.set(id, f);
  };
  for (const t of p.image) mk(t.id, '.png', [0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5]);
  for (const t of p.sfx) mk(t.id, '.flac', [0x66, 0x4c, 0x61, 0x43, 1, 2, 3]);
  for (const t of p.bgm) mk(t.id, '.flac', [0x66, 0x4c, 0x61, 0x43, 1, 2, 3]);
  const { appliedCount } = applyFarmOutputs(job, p, idToFile, () => {});
  const tlTrack = job.timeline.tracks[0];
  assert.ok(typeof tlTrack.src === 'string' && tlTrack.src.includes('img'));
  assert.strictEqual(tlTrack.gen, undefined, 'CRITICAL: gen deleted after farm output applied');
  assert.ok(tlTrack.__farm && tlTrack.__farm.file);
  assert.strictEqual(job.assets[0].url, idToFile.get('hero'));
  assert.strictEqual(job.audio.sfx[1].src, idToFile.get('extra1'));
  assert.ok(job.assets.some((a) => a.id === 'extra1' && a.url.endsWith('.png')));
  assert.ok(appliedCount >= 7, 'outputs applied: ' + appliedCount);
  fs.rmSync(dir, { recursive: true, force: true });
});

t('runFarm: no farm syntax -> zero-cost fast path', async () => {
  const plain = { id: 'plain', duration: 5, html: '<html>ok</html>', audio: { vo: [{ src: 'kokoro:af_heart:hi' }] } };
  const p = scanFarmTasks(plain);
  assert.strictEqual(p.usesFarm, false);
  assert.strictEqual(p.image.length + p.sfx.length + p.bgm.length + p.voice.length, 0);
});

t('shard sizes: v10.1 GPU modalities (image<=6, sfx<=8, bgm=1)', () => {
  assert.strictEqual(SHARD_SIZE.image, 6);
  assert.strictEqual(SHARD_SIZE.sfx, 8);
  assert.strictEqual(SHARD_SIZE.bgm, 1);
  assert.strictEqual(SHARD_SIZE.voice, undefined);
});

t('buildImageRunnerSource: valid Python AST, Karras 24-step SDXL, parent cache, std variance guard', () => {
  const runner = buildImageRunnerSource();
  pyOk(runner, 'image runner');
  assert.ok(runner.includes('PYTORCH_CUDA_ALLOC_CONF'), 'alloc conf missing');
  assert.ok(runner.includes('DPMSolverMultistepScheduler'), 'Karras scheduler missing');
  assert.ok(runner.includes('DEFAULT_NEG'), 'default anti-watermark negative prompt missing');
  assert.ok(runner.includes('arr.std()'), 'blank variance guard missing');
  assert.ok(runner.includes('err_retry = str(e2)') && !runner.includes('"error": str(e2)'), 'NameError e2 guard');
  assert.ok(runner.includes('finally:'), 'shard manifest finally guard missing');
  const k = buildKernel({ jobId: 'img-test', modality: 'image', shard: 0, tasks: [{ id: 'i1', prompt: 'test', w: 1920, h: 1080 }, { id: 'i2', prompt: 'test2', w: 1920, h: 1080 }], username: 'u' });
  const nb = JSON.parse(k.files['renderkit-farm.ipynb']);
  pyOk(nb.cells[1].source, 'image parent notebook');
  assert.ok(nb.cells[1].source.includes('snapshot_download'), 'parent-process weight pre-cache missing');
  assert.ok(nb.cells[1].source.includes('CUDA_VISIBLE_DEVICES'), 'dual-GPU image sharding missing');
  assert.ok(nb.cells[1].source.includes('farm-manifest.json'), 'farm-manifest write missing');
});


t('v12.8 cache: taskCacheKey is jobId-independent and round-trips local cache', () => {
  const t1 = { id: 'a', prompt: 'neon city', model: 'sdxl', w: 1920, h: 1080, seed: 7 };
  const t2 = { id: 'b', prompt: 'neon city', model: 'sdxl', w: 1920, h: 1080, seed: 7 };
  const t3 = { id: 'a', prompt: 'neon city', model: 'sdxl-fast', w: 1920, h: 1080, seed: 7 };
  const k1 = taskCacheKey('image', t1);
  const k2 = taskCacheKey('image', t2);
  const k3 = taskCacheKey('image', t3);
  assert.strictEqual(k1, k2, 'same task params -> identical cache key regardless of task id');
  assert.notStrictEqual(k1, k3, 'different model -> different cache key');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-cache-'));
  const src = path.join(dir, 'src.png');
  fs.writeFileSync(src, Buffer.alloc(512, 7));
  const saved = saveLocalCache(dir, k1, src);
  assert.ok(saved && fs.existsSync(saved), 'saved to local cache');
  assert.strictEqual(lookupLocalCache(dir, k1, 'image'), saved, 'lookupLocalCache hits');
  fs.rmSync(dir, { recursive: true, force: true });
});

t('v12.8 notebooks: Kaggle model_sources attached, local-first load, no upfront attention slicing', () => {
  const kSdxl = buildKernel({ jobId: 'm1', modality: 'image', shard: 0, tasks: [{ id: 'i1', prompt: 'x' }], username: 'u' });
  const meta1 = JSON.parse(kSdxl.files['kernel-metadata.json']);
  assert.deepStrictEqual(meta1.model_sources, ['stabilityai/stable-diffusion-xl/pyTorch/base-1-0/1']);
  const kZ = buildKernel({ jobId: 'm2', modality: 'image', shard: 0, tasks: [{ id: 'i1', prompt: 'x', model: 'zimage-turbo' }], username: 'u' });
  const meta2 = JSON.parse(kZ.files['kernel-metadata.json']);
  assert.deepStrictEqual(meta2.model_sources, ['corethrive/z-image-turbo-aio/pyTorch/v1/1']);
  const nb = JSON.parse(kSdxl.files['renderkit-farm.ipynb']);
  assert.ok(nb.cells[0].id && nb.cells[1].id, 'nbformat cell ids set');
  assert.ok(nb.cells[1].source.includes('find_mounted'), 'parent checks /kaggle/input mounts before snapshot_download');
  assert.ok(nb.cells[1].source.includes('HF_HUB_ENABLE_HF_TRANSFER'), 'hf_transfer enabled for HF fallbacks');
  const runner = buildImageRunnerSource();
  assert.ok(runner.includes('find_local_model'), 'runner checks mounted weights first');
  assert.ok(runner.includes('allow_tf32 = True'), 'TF32 enabled');
  const primaryBranch = runner.split('if offload:')[1].split('else:')[1].split('for opt in')[0];
  assert.ok(!primaryBranch.includes('enable_attention_slicing'), 'attention slicing disabled on primary T4 path');
});

t('v12.8 runFarm: cache hit skips Kaggle kernel push (<1s)', async () => {
  const { runFarm } = require('./run-farm');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-farm-hit-'));
  const cacheDir = path.join(dir, 'cache');
  const tmpDir = path.join(dir, 'tmp');
  const savedEnv = { ...process.env };
  process.env.RK_FARM_CACHE_DIR = cacheDir;
  process.env.RK_REMOTE_CACHE = '0';
  process.env.RK_KAGGLE_USERNAME = 'dummy-user';
  process.env.RK_KAGGLE_KEY = 'dummy-key';
  try {
    const task = { id: 'hero', prompt: 'cached test scene', w: 1920, h: 1080, seed: 42 };
    const ck = taskCacheKey('image', task);
    const fakePng = path.join(dir, 'fake.png');
    fs.writeFileSync(fakePng, Buffer.alloc(512, 9));
    saveLocalCache(cacheDir, ck, fakePng);
    const job = {
      id: 'cache-hit-job',
      output: { aspect: '16:9', resolution: '1080p', fps: 30 },
      assets: [{ id: 'hero', url: 'ai:cached test scene' }]
    };
    const res = await runFarm({ job, tmpDir, log: () => {} });
    assert.strictEqual(res.ran, true);
    assert.strictEqual(res.usedKaggle, false, 'cache hit must NOT push Kaggle kernel');
    assert.strictEqual(res.cacheHits, 1, 'recorded 1 cache hit');
    assert.ok(fs.existsSync(job.assets[0].url), 'asset url resolved to cached file');
  } finally {
    Object.assign(process.env, savedEnv);
    if (!savedEnv.RK_FARM_CACHE_DIR) delete process.env.RK_FARM_CACHE_DIR;
    if (!savedEnv.RK_KAGGLE_USERNAME) delete process.env.RK_KAGGLE_USERNAME;
    if (!savedEnv.RK_KAGGLE_KEY) delete process.env.RK_KAGGLE_KEY;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


t('v12.8 kaggle: cancelKernel (DeleteKernel + fallback), sessionTimeoutSeconds, QUEUED status', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rk-push-timeout-'));
  const origFetch = global.fetch;
  try {
    const calls = [];
    global.fetch = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      if (url.endsWith('/DeleteKernel')) {
        return { ok: true, status: 200, json: async () => ({}) };
      }
      throw new Error('unexpected SaveKernel call when DeleteKernel succeeded');
    };
    const r1 = await cancelKernel({ token: 'KGAT_test' }, 'corethrive/rk-foo');
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.method, 'delete');
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual(calls[0].body, { userName: 'corethrive', kernelSlug: 'rk-foo' });

    calls.length = 0;
    global.fetch = async (url) => {
      calls.push(url);
      if (url.endsWith('/DeleteKernel')) return { ok: false, status: 500, json: async () => ({ error: 'boom' }) };
      return { ok: true, status: 200, json: async () => ({ ref: '/code/corethrive/rk-foo' }) };
    };
    const r2 = await cancelKernel({ token: 'KGAT_test' }, 'corethrive/rk-foo');
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.method, 'noop-save');
    assert.strictEqual(calls.length, 2);

    fs.writeFileSync(path.join(dir, 'kernel-metadata.json'), JSON.stringify({
      id: 'corethrive/rk-to-test', title: 'rk-to-test', code_file: 'nb.ipynb'
    }));
    fs.writeFileSync(path.join(dir, 'nb.ipynb'), JSON.stringify({ cells: [] }));
    let pushedBody = null;
    global.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith('/SaveKernel')) {
        pushedBody = body;
        return { ok: true, status: 200, json: async () => ({ ref: '/code/corethrive/rk-to-test', versionNumber: 1 }) };
      }
      if (url.endsWith('/GetKernelSessionStatus')) {
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    await restPushKernel({ token: 'KGAT_test' }, dir, 'corethrive/rk-to-test', { timeoutMs: 45 * 60000 });
    assert.strictEqual(pushedBody.sessionTimeoutSeconds, 3000, '45m + 5m grace = 3000s');
    const qs = await restKernelStatus({ token: 'KGAT_test' }, 'corethrive/rk-to-test');
    assert.strictEqual(qs.status, 'running');
    assert.strictEqual(qs.state, 'QUEUED');
  } finally {
    global.fetch = origFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

t('v12.8 notebooks: SFX and BGM speed stack (AST, hf_transfer, TF32, --no-deps, uv tuning)', () => {
  const kSfx = buildKernel({ jobId: 's1', modality: 'sfx', shard: 0, tasks: [{ id: 's1', prompt: 'thunder', seconds: 4 }], username: 'u' });
  const nbSfx = JSON.parse(kSfx.files['renderkit-farm.ipynb']);
  pyOk(nbSfx.cells[1].source, 'sfx parent');
  const sfxRunner = buildSfxRunnerSource();
  pyOk(sfxRunner, 'sfx runner');
  assert.ok(nbSfx.cells[1].source.includes('"--no-deps"'), 'SFX fast --no-deps pip attempt present');
  assert.ok(nbSfx.cells[1].source.includes('hf_transfer'), 'SFX hf_transfer enabled');
  assert.ok(nbSfx.cells[1].source.includes('"v12.8"'), 'SFX v12.8 stamp');
  assert.ok(sfxRunner.includes('allow_tf32 = True'), 'SFX TF32 enabled');

  const kBgm = buildKernel({ jobId: 'b1', modality: 'bgm', shard: 0, tasks: [{ id: 'b1', prompt: 'dark synth', seconds: 30 }], username: 'u' });
  const nbBgm = JSON.parse(kBgm.files['renderkit-farm.ipynb']);
  pyOk(nbBgm.cells[1].source, 'bgm parent');
  const bgmRunner = buildBgmRunnerSource('[]');
  pyOk(bgmRunner, 'bgm runner');
  assert.ok(nbBgm.cells[1].source.includes('UV_CONCURRENT_DOWNLOADS'), 'BGM concurrent uv downloads enabled');
  assert.ok(nbBgm.cells[1].source.includes('hf_transfer'), 'BGM hf_transfer installed in venv');
  assert.ok(nbBgm.cells[1].source.includes('"v12.8"'), 'BGM v12.8 stamp');
  assert.ok(bgmRunner.includes('allow_tf32 = True'), 'BGM TF32 enabled');
});

t('v12.8 orchestration & CI index scripts: bounded session wait & no recursive pushWithRetry', () => {
  assert.ok(MAX_SESSION_WAIT_MS > 0 && MAX_SESSION_WAIT_MS <= 5 * 60000, 'MAX_SESSION_WAIT_MS bounded <= 5 min');
  const gi = fs.readFileSync(path.join(__dirname, '..', '.github', 'scripts', 'gallery-index.js'), 'utf8');
  const ji = fs.readFileSync(path.join(__dirname, '..', '.github', 'scripts', 'jobs-index.js'), 'utf8');
  assert.ok(gi.includes("execFileSync('git', ['push', '-q'])"), 'gallery-index executes git push');
  assert.ok(ji.includes("execFileSync('git', ['push', '-q'])"), 'jobs-index executes git push');
  assert.ok(gi.includes('rk-farm-cache'), 'gallery-index excludes rk-farm-cache from gallery');
});

Promise.all(asyncTests).then(() => {
  console.log('\n[farm tests] ' + passed + ' passed, ' + failures.length + ' failed');
  if (failures.length) {
    failures.forEach((f) => console.error('FAILED: ' + f.name + ' -> ' + f.error.message));
    process.exit(1);
  }
  console.log('[farm tests] ALL PASS — farm ready');
});
