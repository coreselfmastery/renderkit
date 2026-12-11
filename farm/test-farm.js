'use strict';

/**
 * test-farm.js — RenderKit v10 Kaggle GPU Farm unit tests. (v10)
 *
 * Zero-network, zero-credential suite: validates the model catalog, the
 * kaggle CLI wrapper, all four generated notebooks (valid .ipynb JSON +
 * kernel-metadata + real python ast.parse syntax checks + TASKS json
 * round-trips), and the orchestrator scanner/fallback behavior.
 *
 *   node farm/test-farm.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawnSync } = require('child_process');

const { CATALOG, DEFAULT_MODEL, getModel, SFX_KEYWORD_MAP, BGM_MOOD_MAP } = require('./models');
const { buildSlug, parseStatus, kaggleConfig, readFarmCreds, parsePushedRef } = require('./kaggle');
const {
  buildKernel, buildImageRunnerSource, buildSfxRunnerSource, buildVoiceRunnerSource, buildBgmRunnerSource, taskHash
} = require('./notebooks');
const {
  scanFarmTasks, applyFallbacks, applyFarmOutputs, parseCloneSrc, pollinationsUrl, synthSfxFor, synthBgmFor, SHARD_SIZE
} = require('./run-farm');
const fsx = require('fs');
const tmp = require('os').tmpdir();

let passed = 0;
const failures = [];
function t(name, fn) {
  try { fn(); passed++; console.log('  ok - ' + name); }
  catch (e) { failures.push({ name, error: e }); console.error('  FAIL - ' + name + '\n    ' + (e && e.message)); }
}

/** python ast.parse a source string — the notebooks must be real python. */
function pyOk(code, label) {
  const r = spawnSync('python3', ['-c', 'import ast,sys; ast.parse(sys.stdin.read())'], { input: code, encoding: 'utf8' });
  assert.ok(r.status === 0, label + ' python syntax: ' + String(r.stderr || '').split('\n').slice(-3).join(' | '));
}

console.log('[farm tests] RenderKit v10 — Kaggle GPU Farm suite\n');

/* ------------------------------- models --------------------------------- */
t('catalog: all four modalities with permissive default models', () => {
  for (const m of ['image', 'sfx', 'bgm', 'voice']) assert.ok(CATALOG[m], 'missing modality ' + m);
  // v10: SDXL (Open RAIL++-M) is the verified T4 farm image default —
  // commercial use OK; Z-Image-Turbo (Apache-2.0) is the opt-in.
  assert.strictEqual(getModel('image', DEFAULT_MODEL.image).license, 'CreativeML Open RAIL++-M');
  assert.strictEqual(getModel('image', 'zimage-turbo').license, 'Apache-2.0');
  assert.strictEqual(getModel('sfx', DEFAULT_MODEL.sfx).license, 'MIT (code + weights)');
  assert.strictEqual(getModel('bgm', DEFAULT_MODEL.bgm).license, 'MIT (code) + open weights');
  assert.strictEqual(getModel('voice', DEFAULT_MODEL.voice).license, 'Apache-2.0');
  assert.ok(getModel('image', 'sdxl'), 'sdxl fallback missing');
  assert.strictEqual(getModel('image', 'flux'), null, 'unknown models must not resolve');
});

t('catalog: every default model fits a 16 GB T4 and is commercial-use OK', () => {
  for (const mod of ['image', 'sfx', 'bgm', 'voice']) {
    const m = CATALOG[mod][DEFAULT_MODEL[mod]];
    assert.ok(m.commercial === true, m.name + ' must be commercial-use');
    assert.ok(/16 GB|6 GB|4 GB|2 GB/.test(m.vram), m.name + ' vram spec: ' + m.vram);
  }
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
  process.env.RK_KAGGLE_JSON = '0'; // ignore the committed farm/kaggle.json for env tests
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
    if (file) { // farm/kaggle.json is committed in-repo — it must arm the farm
      assert.ok(c, 'committed farm/kaggle.json must arm the farm');
      assert.ok(c.token || (c.username && c.key), 'file carries token or username+key');
      assert.ok(/farm\/kaggle\.json/.test(c.source), 'source reported: ' + c.source);
    }
  } finally { Object.assign(process.env, saved); }
});

t('parseStatus: "Cannot access kernel / permission denied" maps to notfound (v10 title-slug regression)', () => {
  assert.strictEqual(parseStatus("Cannot access kernel 'x/y' (Permission 'kernels.get' was denied)", '', 1), 'notfound');
  assert.strictEqual(parseStatus('The most likely cause is a wrong kernel slug', '', 1), 'notfound');
});

t('parsePushedRef: extracts the real <owner>/<slug> from kaggle push output', () => {
  assert.strictEqual(parsePushedRef('Kernel version 3 successfully pushed.  Please check progress at https://www.kaggle.com/code/corethrive/rk-job-image-s0-abc123'), 'corethrive/rk-job-image-s0-abc123');
  assert.strictEqual(parsePushedRef('no url here'), null);
});

/* ------------------------------ notebooks -------------------------------- */
const SAMPLE = {
  image: [{ id: 'fimg1', prompt: 'neon city "quotes" and \'apostrophes\' — plus ünïcode 😀', negative_prompt: 'blurry', w: 1920, h: 1080, count: 2, seed: 7, model: 'zimage-turbo' }],
  sfx: [{ id: 'fsfx1', prompt: 'thunder rumble', seconds: 8, seed: 7 }],
  bgm: [{ id: 'fbgm1', prompt: 'dark synthwave retrowave', instrumental: true, seconds: 60, seed: 7 }],
  voice: [{ id: 'fvo1', text: 'Welcome to RenderKit. This farm rocks!', ref: 'https://example.com/ref.wav', lang: 'en-us' }]
};

const kernels = {};
for (const mod of ['image', 'sfx', 'bgm', 'voice']) {
  kernels[mod] = buildKernel({ jobId: 'testjob', modality: modality_of(mod), shard: 0, tasks: SAMPLE[mod], username: 'tester' });
}
function modality_of(m) { return m; }

t('notebooks: all four factories produce valid .ipynb + metadata', () => {
  for (const mod of ['image', 'sfx', 'bgm', 'voice']) {
    const k = kernels[mod];
    assert.ok(k.ref.startsWith('tester/'), 'ref must be username/slug: ' + k.ref);
    assert.ok(k.ref.split('/')[1].length <= 50, 'slug too long');
    const meta = JSON.parse(k.files['kernel-metadata.json']);
    assert.strictEqual(meta.id, k.ref);
    // v10 CRITICAL regression: Kaggle derives the public slug from the TITLE —
    // title must resolve to exactly the metadata id slug or status polling 404s
    const slugOf = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    assert.strictEqual(slugOf(meta.title), k.ref.split('/')[1], 'kernel title must slugify to the metadata id slug: ' + meta.title);
    assert.strictEqual(meta.title, k.ref.split('/')[1], 'v10: title === slug exactly');
    assert.strictEqual(meta.enable_gpu, true); // v11 L10: real booleans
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
  pyOk(buildVoiceRunnerSource(), 'voice runner');
  pyOk(buildBgmRunnerSource('json.loads(r"""[{"id":"x","prompt":"y"}]""")'), 'bgm runner');
});

t('notebooks: TASKS embed round-trips through python json.loads', () => {
  for (const mod of ['image', 'sfx', 'bgm', 'voice']) {
    const nb = JSON.parse(kernels[mod].files['renderkit-farm.ipynb']);
    const src = nb.cells.filter((c) => c.cell_type === 'code')[0].source;
    const m = /TASKS = json\.loads\(r"""([\s\S]*?)"""\)/.exec(src);
    assert.ok(m, 'TASKS embed not found in ' + mod);
    const probe = 'import json\nTASKS = json.loads(r"""' + m[1] + '""")\n' +
      'EXPECTED = json.loads(r"""' + JSON.stringify(mod === 'voice' ? { text: SAMPLE[mod][0].text, ref: SAMPLE[mod][0].ref } : { prompt: SAMPLE[mod][0].prompt }) + '""")\n' +
      'assert isinstance(TASKS, list) and len(TASKS) == 1, "not a single-task list"\n' +
      't0 = TASKS[0]\n' +
      'assert t0["id"] == ' + JSON.stringify(SAMPLE[mod][0].id) + ', "id mismatch: " + t0["id"]\n' +
      (mod === 'voice'
        ? 'assert t0["text"] == EXPECTED["text"] and t0["ref"] == EXPECTED["ref"], "text/ref mismatch"\n'
        : 'assert t0["prompt"] == EXPECTED["prompt"], "prompt mismatch: " + t0["prompt"][:40]\n') +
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
t('parseCloneSrc: @-syntax, vo.ref fallback, bad detection', () => {
  assert.deepStrictEqual(
    { text: parseCloneSrc('clone:Hello there@https://x.com/a.wav').text, ref: parseCloneSrc('clone:Hello there@https://x.com/a.wav').ref },
    { text: 'Hello there', ref: 'https://x.com/a.wav' }
  );
  assert.strictEqual(parseCloneSrc('clone:Hi.', 'https://y.com/r.wav').ref, 'https://y.com/r.wav');
  assert.ok(parseCloneSrc('clone:No ref').bad, 'missing ref must be flagged bad');
  assert.strictEqual(parseCloneSrc('kokoro:af_heart:x'), null, 'non-clone src returns null');
});

const FIXTURE = {
  id: 'fixture', seed: 7,
  assets: [{ id: 'hero', url: 'ai:neon city skyline at night' }],
  layers: [{ type: 'video', src: 'ai:drone flyover canyon' }],
  timeline: { tracks: [
    { type: 'image', gen: { prompt: 'beach sunset b roll', w: 1920, h: 1080, engine: 'kaggle' } },
    { type: 'image', gen: { prompt: 'auto path must not farm without creds' } },
    { type: 'bgm', src: 'gen:dark synthwave retrowave' },
    { type: 'vo', src: 'clone:Narration here.@https://example.com/ref.wav' },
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
  farm: { images: [{ id: 'extra1', prompt: 'cyberpunk alley rain' }, { id: 'plainref', prompt: 'plain-id referenced farm image' }] }
};

let plan;
t('scanFarmTasks: finds every farm surface (assets/layers/timeline/audio/farm)', () => {
  const saved = { ...process.env };
  delete process.env.RK_KAGGLE_USERNAME; delete process.env.RK_KAGGLE_KEY;
  delete process.env.KAGGLE_USERNAME; delete process.env.KAGGLE_KEY;
  process.env.RK_KAGGLE_JSON = '0'; // committed farm/kaggle.json would arm the farm — test the UNARMED path here
  try {
    plan = scanFarmTasks(JSON.parse(JSON.stringify(FIXTURE)));
    // hero asset + layer + kaggle timeline track + 2 farm.images entries = 5 image tasks
    assert.strictEqual(plan.image.length, 5, 'image tasks: ' + plan.image.map((x) => x.id).join(','));
    // timeline bgm + audio.bgm = 2 bgm tasks
    assert.strictEqual(plan.bgm.length, 2, 'bgm tasks');
    // audio.sfx gen: = 1 sfx task (the farm: ref is a registry ref, not a task)
    assert.strictEqual(plan.sfx.length, 1, 'sfx tasks');
    // timeline vo + audio vo = 2 voice tasks
    assert.strictEqual(plan.voice.length, 2, 'voice tasks');
    assert.strictEqual(plan.registryRefs.length, 1, 'registryRefs');
    assert.strictEqual(plan.registryRefs[0].id, 'extra1');
    assert.ok(plan.image.some((x) => x.id === 'hero' && x.seed === 7), 'asset ai: task carries job seed');
    assert.ok(plan.image.some((x) => x.id === 'extra1'), 'explicit farm.images entry scanned');
    assert.ok(plan.image.some((x) => x.id === 'plainref'), 'second farm.images entry scanned');
    const tl = plan.targets.filter((x) => x.kind === 'timeline' && x.modality === 'image');
    assert.strictEqual(tl.length, 1, 'auto-gen track excluded without creds, kaggle-gen track included');
  } finally { delete process.env.RK_KAGGLE_JSON; Object.assign(process.env, saved); }
});

t('scanFarmTasks: farm/kaggle.json in-repo auto-arms even auto-gen tracks (v10 default armed)', () => {
  if (!readFarmCreds()) return; // no committed cred file in this checkout — skip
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

t('applyFallbacks: every surface degrades to working keyless paths', () => {
  const saved = { ...process.env };
  process.env.RK_KAGGLE_JSON = '0'; // committed farm/kaggle.json arms the farm — test the keyless fallback path
  try {
  const job = JSON.parse(JSON.stringify(FIXTURE));
  const p = scanFarmTasks(job);
  const applied = applyFallbacks(job, p, () => {});
  // image -> pollinations
  assert.ok(job.assets[0].url.startsWith('https://image.pollinations.ai/prompt/neon%20city'), 'asset fallback: ' + job.assets[0].url);
  assert.ok(job.layers[0].src.includes('image.pollinations.ai'), 'layer fallback');
  const tlImg = job.timeline.tracks[0];
  assert.strictEqual(tlImg.gen.engine, 'pollinations', 'timeline gen handed to native path');
  assert.ok(tlImg.src === undefined, 'timeline src must stay unset for native gen');
  // auto track untouched (it was never scanned)
  assert.strictEqual(job.timeline.tracks[1].gen.engine, undefined);
  // sfx keyword map
  assert.strictEqual(job.audio.sfx[0].src, 'sfx:boom');
  // registry ref image fallback -> pollinations
  assert.ok(job.audio.sfx[1].src.includes('image.pollinations.ai'), 'registry ref fallback');
  // bgm mood map (audio bgm prompt is tense…, timeline bgm prompt is dark…)
  assert.strictEqual(job.audio.bgm[0].src, 'bgm:tense');
  assert.strictEqual(job.timeline.tracks[2].src, 'bgm:dark');
  // voice -> kokoro default
  assert.strictEqual(job.audio.vo[0].src, 'kokoro:af_heart:Second line.');
  assert.strictEqual(job.timeline.tracks[3].src, 'kokoro:af_heart:Narration here.');
  // explicit farm.images entries register as keyless fallback ASSETS so plain-id
  // references (timeline {src:'plainref'}) resolve like the Kaggle success path
  const fh = (job.assets || []).find((a) => a.id === 'plainref');
  assert.ok(fh, 'farm.images output must be registered as an asset on fallback');
  assert.ok(fh.url.includes('image.pollinations.ai'), 'registered asset must be a pollinations URL');
  assert.ok(job.timeline.tracks[4].src === 'plainref', 'plain-id timeline src unchanged');
  assert.ok(applied.length >= 8, 'fallbacks recorded: ' + applied.length);
  } finally { delete process.env.RK_KAGGLE_JSON; Object.assign(process.env, saved); }
});

t('fallbacks: keyword maps + pollinations URL formats', () => {
  assert.strictEqual(synthSfxFor('huge explosion boom'), 'sfx:boom');
  assert.strictEqual(synthSfxFor('whoosh fast'), 'sfx:whoosh');
  assert.strictEqual(synthSfxFor('something unknown entirely'), 'sfx:whoosh');
  assert.strictEqual(synthBgmFor('lofi chill study'), 'bgm:lofi');
  assert.strictEqual(synthBgmFor('whatever'), 'bgm:dark');
  const u = pollinationsUrl('a b c', 1280, 720, 9);
  assert.ok(u === 'https://image.pollinations.ai/prompt/a%20b%20c?width=1280&height=720&seed=9&nologo=true&model=flux', u);
  assert.ok(Object.keys(SFX_KEYWORD_MAP).length > 30, 'sfx keyword map coverage');
  assert.ok(Object.keys(BGM_MOOD_MAP).length >= 10, 'bgm mood map coverage');
});

t('applyFarmOutputs: kaggle success maps outputs + DELETES gen (regression: timeline-prep prefers gen over src)', () => {
  const fsp = require('fs');
  const dir = fsp.mkdtempSync(require('path').join(require('os').tmpdir(), 'rk-farm-'));
  const job = JSON.parse(JSON.stringify(FIXTURE));
  const p = scanFarmTasks(job);
  const idToFile = new Map();
  const mk = (id, ext, bytes) => {
    const f = require('path').join(dir, id + ext);
    fsp.writeFileSync(f, Buffer.from(bytes));
    idToFile.set(id, f);
  };
  // real wav so ffprobe reports a duration for the cloned VO
  fsp.copyFileSync(require('path').join(__dirname, '..', 'sfx-pack', 'tick.wav'), require('path').join(dir, 'realwav'));
  for (const t of p.image) mk(t.id, '.png', [0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5]);
  for (const t of p.sfx) mk(t.id, '.flac', [0x66, 0x4c, 0x61, 0x43, 1, 2, 3]);
  for (const t of p.bgm) mk(t.id, '.flac', [0x66, 0x4c, 0x61, 0x43, 1, 2, 3]);
  for (const t of p.voice) idToFile.set(t.id, require('path').join(dir, 'realwav'));
  const { appliedCount, missing } = applyFarmOutputs(job, p, idToFile, () => {});
  // REGRESSION: the kaggle-gen timeline track must lose .gen so timeline-prep
  // consumes the downloaded file instead of re-generating keyless
  const tlTrack = job.timeline.tracks[0];
  assert.ok(typeof tlTrack.src === 'string' && tlTrack.src.includes('img'), 'timeline track src must be the farm file');
  assert.strictEqual(tlTrack.gen, undefined, 'CRITICAL: gen must be deleted after farm output applied');
  assert.ok(tlTrack.__farm && tlTrack.__farm.file, 'farm provenance recorded on the track');
  assert.strictEqual(job.assets[0].url, idToFile.get('hero'), 'asset ai: target rewritten');
  assert.strictEqual(job.layers[0].src, idToFile.get(p.image.find((x) => x.kind === undefined && x.id.startsWith('img')).id), 'layer ai: target rewritten');
  assert.strictEqual(job.audio.sfx[1].src, idToFile.get('extra1'), 'farm:<id> registry ref rewritten');
  assert.strictEqual(job.timeline.tracks[2].src, idToFile.get(p.bgm.find((x) => x.id.startsWith('bgm')).id), 'timeline gen: bgm rewritten');
  assert.strictEqual(job.timeline.tracks[3].src, idToFile.get(p.voice.find((x) => x.id.startsWith('vo')).id), 'timeline clone: vo rewritten');
  const vo = job.audio.vo[0];
  assert.ok(vo.src.endsWith('realwav'), 'clone vo rewritten to file');
  assert.strictEqual(vo.__script, 'Second line.', 'clone vo exposes script for WhisperX');
  assert.strictEqual(vo.__clone.model, 'zonos3', 'clone provenance');
  assert.ok(vo.__duration > 0, 'clone vo duration probed');
  // farm.images outputs register as assets
  assert.ok(job.assets.some((a) => a.id === 'extra1' && a.url.endsWith('.png')), 'extra1 registered as farm asset');
  assert.ok(appliedCount >= 9, 'outputs applied: ' + appliedCount);
});

t('runFarm: no farm syntax -> zero-cost fast path', async () => {
  // synchronous piece: scanner must not flag plain jobs
  const plain = { id: 'plain', duration: 5, html: '<html>ok</html>', audio: { vo: [{ src: 'kokoro:af_heart:hi' }] } };
  const p = scanFarmTasks(plain);
  assert.strictEqual(p.usesFarm, false, 'plain job must not touch the farm');
  assert.strictEqual(p.image.length + p.sfx.length + p.bgm.length + p.voice.length, 0);
});

t('shard sizes: v10 one notebook per modality (image<=6, sfx<=8, bgm=1, voice<=3)', () => {
  assert.strictEqual(SHARD_SIZE.image, 6);
  assert.strictEqual(SHARD_SIZE.sfx, 8);
  assert.strictEqual(SHARD_SIZE.bgm, 1);
  assert.strictEqual(SHARD_SIZE.voice, 3);
});


t('buildImageRunnerSource: valid Python AST, multi-GPU sharding, VRAM opts & safe manifest finally', () => {
  const runner = buildImageRunnerSource();
  pyOk(runner, 'image runner');
  assert.ok(runner.includes('PYTORCH_CUDA_ALLOC_CONF'), 'alloc conf missing');
  assert.ok(runner.includes('enable_attention_slicing'), 'attention slicing missing');
  assert.ok(runner.includes('err_retry = str(e2)') && !runner.includes('"error": str(e2)'), 'NameError e2 pattern must not exist');
  assert.ok(runner.includes('finally:'), 'shard manifest finally guard missing');
  const k = buildKernel({ jobId: 'img-test', modality: 'image', shard: 0, tasks: [{ id: 'i1', prompt: 'test', w: 1920, h: 1080 }, { id: 'i2', prompt: 'test2', w: 1920, h: 1080 }], username: 'u' });
  const nb = JSON.parse(k.files['renderkit-farm.ipynb']);
  pyOk(nb.cells[1].source, 'image parent notebook');
  assert.ok(nb.cells[1].source.includes('CUDA_VISIBLE_DEVICES'), 'dual-GPU image sharding missing');
  assert.ok(nb.cells[1].source.includes('farm-manifest.json'), 'farm-manifest write missing');
});

/* ------------------------------- verdict --------------------------------- */
console.log('\n[farm tests] ' + passed + ' passed, ' + failures.length + ' failed');
if (failures.length) {
  failures.forEach((f) => console.error('FAILED: ' + f.name + ' -> ' + f.error.message));
  process.exit(1);
}
console.log('[farm tests] ALL PASS — farm ready');
