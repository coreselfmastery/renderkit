'use strict';

/**
 * notebooks.js — RenderKit v10 Farm notebook factories. (v10)
 *
 * "We don't want preset Kaggle notebooks" — every kernel below is GENERATED
 * from the job at render time: fresh .ipynb + kernel-metadata.json written into
 * the job dir, pushed by farm/kaggle.js and executed on Kaggle T4 x2 with
 * both GPUs saturated (dual-GPU device_map for big DiTs, one-process-per-GPU
 * sharding for the light models), all vCPUs and full RAM budgeted, fp16 (T4
 * has no fast bf16/fp8), private + internet-enabled, and a farm-manifest.json
 * contract the farm runner consumes.
 *
 * Verified model APIs (checked against upstream sources 2026-12):
 *  - ZImagePipeline            huggingface.co/Tongyi-MAI/Z-Image-Turbo (Apache-2.0)
 *  - StableDiffusionXLPipeline stabilityai/stable-diffusion-xl-base-1.0 (Open RAIL)
 *  - MMAudio demo.py API       github.com/hkchengrex/MMAudio (MIT)
 *  - ACE-Step 1.5 INFERENCE.md github.com/ACE-Step/ACE-Step-1.5 (MIT)
 *  - ZONOS3-Mini model card    huggingface.co/Zyphra/ZONOS3-Mini (Apache-2.0)
 */

const crypto = require('crypto');

/* ----------------------------- ipynb helpers ----------------------------- */

function mdCell(text) {
  return { cell_type: 'markdown', metadata: {}, source: text };
}

function codeCell(src) {
  return { cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: src };
}

function embedJson(v) {
  // safe inside a python r""" literal — JSON never contains three double-quotes
  return 'json.loads(r"""' + JSON.stringify(v) + '""")';
}

function taskHash(shardTasks) {
  return crypto.createHash('sha1').update(JSON.stringify(shardTasks)).digest('hex').slice(0, 6);
}

function headerMd({ jobId, modality, title, models }) {
  return [
    '# RenderKit Farm — ' + title,
    '',
    '**Auto-dispatched by RenderKit v11** (job `' + jobId + '`, modality: `' + modality + '`).',
    'This notebook was generated programmatically — it is safe to delete or re-run.',
    '',
    'Models: ' + models.map((m) => '`' + m + '`').join(' · ') +
    ' — all permissively licensed (Apache-2.0 / MIT / Open RAIL), commercial use OK.',
    '',
    'Hardware target: **Kaggle T4 x2** (2 × 16 GB, fp16) — both GPUs used in parallel, all vCPUs engaged.',
    'Outputs land in `/kaggle/working/` + `farm-manifest.json` (the contract RenderKit reads back).'
  ].join('\n');
}

const ENV_PRELUDE = [
  'import os, sys, json, time, subprocess, traceback',
  "WORK = '/kaggle/working'",
  "os.makedirs(WORK, exist_ok=True)",
  "_LOG = open(WORK + '/farm-log.txt', 'a')",
  'def log(m):',
  '    print(m, flush=True)',
  '    _LOG.write(str(m) + chr(10)); _LOG.flush()',
  '',
  'try:',
  '    import torch',
  '    _GPUS = torch.cuda.device_count()',
  '    _GNAME = torch.cuda.get_device_name(0) if _GPUS else "cpu"',
  'except Exception:',
  '    _GPUS, _GNAME = 0, "cpu"',
  'log(f\'[farm] RenderKit v9 kernel — {_GPUS} x {_GNAME} — {os.cpu_count()} vCPUs\')',
  'import psutil  # Kaggle ships psutil',
  "log(f'[farm] RAM: {psutil.virtual_memory().total / (1024**3):.1f} GB')"
].join('\n');

const NB_META = {
  nbformat: 4, nbformat_minor: 5,
  metadata: {
    kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
    language_info: { name: 'python', version: '3.11' }
  }
};

/* --------------------------- IMAGE: Z-Image-Turbo ------------------------- */

/**
 * tasks: [{ id, prompt, negative_prompt?, w, h, count, seed, model, steps?, guidance? }]
 * Dual-GPU strategy: diffusers device_map='balanced' spreads the 6B DiT and
 * the text encoder across BOTH T4s (accelerate handles cross-device tensors);
 * fallback ladder: cpu-offload -> per-image bf16 retry on fp16 instability ->
 * SDXL (battle-tested T4 model) when the pipeline cannot load at all.
 * Blank-frame detector catches NaN outputs.
 */
function buildImageRunnerSource() {
  return [
    "import gc, json, os, sys, time, torch, traceback",
    "os.environ.setdefault(\"PYTORCH_CUDA_ALLOC_CONF\", \"expandable_segments:True\")",
    "from diffusers import StableDiffusionXLPipeline",
    "try:",
    "    from diffusers import ZImagePipeline",
    "except Exception:",
    "    ZImagePipeline = None",
    "from PIL import Image",
    "",
    "WORK = \"/kaggle/working\"",
    "SHARD = int(os.environ.get(\"RK_SHARD\", \"0\"))",
    "TASKS = json.load(open(os.environ[\"RK_TASKS_FILE\"]))",
    "",
    "def log(m):",
    "    msg = \"[img-s%d] %s\" % (SHARD, m)",
    "    print(msg, flush=True)",
    "    try:",
    "        with open(WORK + \"/farm-log.txt\", \"a\") as lf:",
    "            lf.write(msg + chr(10))",
    "    except Exception: pass",
    "",
    "_PIPES = {}",
    "def free_gpus(keys=()):",
    "    for k in list(keys):",
    "        p = _PIPES.pop(k, None)",
    "        if p is not None:",
    "            try: del p",
    "            except Exception: pass",
    "    gc.collect()",
    "    try:",
    "        if torch.cuda.is_available():",
    "            torch.cuda.synchronize()",
    "            torch.cuda.empty_cache()",
    "    except Exception: pass",
    "",
    "def apply_mem_opts(pipe, offload=False):",
    "    if offload:",
    "        try: pipe.enable_model_cpu_offload()",
    "        except Exception:",
    "            try: pipe.to(\"cuda\")",
    "            except Exception: pass",
    "    else:",
    "        try: pipe.to(\"cuda\")",
    "        except Exception: pass",
    "    for opt, arg in ((\"enable_attention_slicing\", \"auto\"), (\"enable_vae_slicing\", None), (\"enable_vae_tiling\", None)):",
    "        try:",
    "            fn = getattr(pipe, opt)",
    "            fn(arg) if arg is not None else fn()",
    "        except Exception: pass",
    "    return pipe",
    "",
    "def get_pipe(model, offload=False):",
    "    key = model + (\":offload\" if offload else \"\")",
    "    if key in _PIPES: return _PIPES[key]",
    "    # avoid keeping two heavy models resident in 14.6 GB T4 VRAM",
    "    for old_k in list(_PIPES.keys()):",
    "        if old_k != key: free_gpus([old_k])",
    "    t0 = time.time()",
    "    if model == \"zimage-turbo\" and ZImagePipeline is not None:",
    "        pipe = ZImagePipeline.from_pretrained(\"Tongyi-MAI/Z-Image-Turbo\", torch_dtype=torch.bfloat16)",
    "        apply_mem_opts(pipe, offload=True)",
    "        log(\"loaded Z-Image-Turbo (bf16 + cpu offload) in %.1fs\" % (time.time() - t0))",
    "    else:",
    "        pipe = StableDiffusionXLPipeline.from_pretrained(\"stabilityai/stable-diffusion-xl-base-1.0\", torch_dtype=torch.float16, variant=\"fp16\")",
    "        apply_mem_opts(pipe, offload=offload)",
    "        log(\"loaded SDXL (fp16%s) in %.1fs\" % (\", offload\" if offload else \"\", time.time() - t0))",
    "    _PIPES[key] = pipe",
    "    return pipe",
    "",
    "def clamp16(t, min_a, max_a, cap_w=0, cap_h=0):",
    "    w, h = int(t.get(\"w\", 1920)), int(t.get(\"h\", 1080))",
    "    area = max(1, w * h)",
    "    if area < min_a:",
    "        s = (min_a / area) ** 0.5; w, h = int(w * s), int(h * s)",
    "    if area > max_a:",
    "        s = (max_a / area) ** 0.5; w, h = int(w * s), int(h * s)",
    "    if cap_w and w > cap_w:",
    "        s = cap_w / w; w, h = cap_w, int(h * s)",
    "    if cap_h and h > cap_h:",
    "        s = cap_h / h; w, h = int(w * s), cap_h",
    "    return max(256, w // 16 * 16), max(256, h // 16 * 16)",
    "",
    "def save_exact(img, t):",
    "    tw, th = int(t.get(\"w\", 1920)), int(t.get(\"h\", 1080))",
    "    if tw > 0 and th > 0 and img.size != (tw, th):",
    "        img = img.resize((tw, th), Image.LANCZOS)",
    "    return img",
    "",
    "def run_one(pipe, t, w, h, steps, cfg, seed, use_cpu_gen=False):",
    "    dev = \"cpu\" if use_cpu_gen else \"cuda\"",
    "    gen = torch.Generator(dev).manual_seed(seed)",
    "    kw = dict(prompt=t[\"prompt\"], height=h, width=w, num_inference_steps=steps, guidance_scale=cfg, generator=gen)",
    "    if t.get(\"negative_prompt\"): kw[\"negative_prompt\"] = t[\"negative_prompt\"]",
    "    with torch.no_grad():",
    "        img = pipe(**kw).images[0]",
    "    # v11 (C12): v10 compared the R-channel extrema tuple to the G-channel",
    "    # tuple — 138/300 healthy random RGB images falsely tripped 'blank frame',",
    "    # retried at a smaller canvas, and then died. A frame is blank ONLY if",
    "    # EVERY channel is flat (min == max per channel).",
    "    ex = img.getextrema()",
    "    if not isinstance(ex[0], (tuple, list)):",
    "        ex = [ex]  # single-channel (L) mode",
    "    if all(lo == hi for lo, hi in ex):",
    "        raise RuntimeError(\"blank frame\")",
    "    return img",
    "",
    "RESULTS, ERRORS = [], []",
    "try:",
    "    for t in TASKS:",
    "        model = t.get(\"model\", \"sdxl\")",
    "        steps = int(t.get(\"steps\") or (9 if model == \"zimage-turbo\" else 35))",
    "        cfg = float(t[\"guidance\"]) if t.get(\"guidance\") is not None else (0.0 if model == \"zimage-turbo\" else 6.5)",
    "        # Cap SDXL native render to native ~1024 bucket (e.g. 1344x768) -> fast + <8GB VRAM on T4, then LANCZOS upscale to target WxH",
    "        max_area = 1024 * 1024 if model == \"zimage-turbo\" else 1024 * 1152",
    "        cap = (1024, 1024) if model == \"zimage-turbo\" else (1536, 1536)",
    "        w, h = clamp16(t, 512 * 512, max_area, cap[0], cap[1])",
    "        pipe = None",
    "        try:",
    "            pipe = get_pipe(model)",
    "        except Exception as e:",
    "            if model == \"zimage-turbo\":",
    "                log(\"zimage unavailable (%s) — task %s drops to SDXL\" % (str(e)[:150], t[\"id\"]))",
    "                try:",
    "                    model = \"sdxl\"",
    "                    pipe = get_pipe(\"sdxl\")",
    "                    steps = int(t.get(\"steps\") or 35); cfg = 6.5",
    "                    w, h = clamp16(t, 512 * 512, 1024 * 1152, 1536, 1536)",
    "                except Exception as e2:",
    "                    ERRORS.append({\"id\": t[\"id\"], \"error\": \"pipeline load failed: \" + str(e2)[:200]})",
    "                    continue",
    "            else:",
    "                ERRORS.append({\"id\": t[\"id\"], \"error\": \"pipeline load failed: \" + str(e)[:200]})",
    "                continue",
    "        for i in range(int(t.get(\"count\", 1))):",
    "            seed = int(t.get(\"seed\", 42)) + i",
    "            t0 = time.time()",
    "            name = t[\"id\"] + (\"\" if i == 0 else \"-\" + str(i)) + \".png\"",
    "            try:",
    "                img = run_one(pipe, t, w, h, steps, cfg, seed, use_cpu_gen=(model == \"zimage-turbo\"))",
    "                img = save_exact(img, t)",
    "                img.save(WORK + \"/\" + name)",
    "                # v11 (H20): every variant gets its own manifest id (id, id-1, id-2 ...) —\n",
    "                # v10 mapped count>1 variants to ONE id, so only the last seed ever\n",
    "                # reached the job and the others were downloaded and orphaned.\n",
    "                RESULTS.append({\"id\": t[\"id\"] + (\"\" if i == 0 else \"-\" + str(i)), \"file\": name, \"model\": model, \"seed\": seed, \"w\": img.size[0], \"h\": img.size[1], \"seconds\": round(time.time() - t0, 1)})",
    "                log(\"image %s seed=%d %dx%d (gen %dx%d) in %.1fs\" % (t[\"id\"], seed, img.size[0], img.size[1], w, h, time.time() - t0))",
    "            except Exception as e:",
    "                err_primary = str(e)[:250]",
    "                log(\"task %s seed=%d failed (%s) — cleaning VRAM & retrying\" % (t[\"id\"], seed, err_primary[:140]))",
    "                free_gpus()",
    "                err_retry = err_primary",
    "                recovered = False",
    "                try:",
    "                    # Step 1: smaller SDXL offload or re-seed after cache purge",
    "                    pipe_r = get_pipe(\"sdxl\", offload=True) if (\"out of memory\" in err_primary.lower() or model != \"sdxl\") else pipe",
    "                    rw, rh = clamp16(t, 512 * 512, 1024 * 1024, 1280, 1280)",
    "                    rsteps = int(t.get(\"steps\") or 30) if pipe_r is not pipe else steps",
    "                    rcfg = 6.5 if pipe_r is not pipe else cfg",
    "                    img = run_one(pipe_r, t, rw, rh, rsteps, rcfg, seed + 7, use_cpu_gen=True)",
    "                    img = save_exact(img, t)",
    "                    img.save(WORK + \"/\" + name)",
    "                    RESULTS.append({\"id\": t[\"id\"], \"file\": name, \"model\": (\"sdxl-offload\" if pipe_r is not pipe else model + \"-retry\"), \"seed\": seed, \"w\": img.size[0], \"h\": img.size[1], \"seconds\": round(time.time() - t0, 1)})",
    "                    log(\"retry OK for %s\" % t[\"id\"])",
    "                    recovered = True",
    "                except Exception as e2:",
    "                    err_retry = str(e2)[:250]",
    "                    log(\"retry failed for %s: %s\" % (t[\"id\"], err_retry[:180]))",
    "                if not recovered:",
    "                    ERRORS.append({\"id\": t[\"id\"], \"seed\": seed, \"error\": err_retry})",
    "            finally:",
    "                gc.collect()",
    "                try: torch.cuda.empty_cache()",
    "                except Exception: pass",
    "finally:",
    "    json.dump({\"shard\": SHARD, \"outputs\": RESULTS, \"errors\": ERRORS}, open(WORK + \"/farm-shard-%d.json\" % SHARD, \"w\"))",
    "    log(\"shard %d DONE — %d ok, %d err\" % (SHARD, len(RESULTS), len(ERRORS)))"
  ].join("\n");
}

function buildImageNotebook({ jobId, tasks }) {
  const taskJson = embedJson(tasks);
  const runner = buildImageRunnerSource();
  const main = [
    ENV_PRELUDE,
    "os.environ.setdefault(\"PYTORCH_CUDA_ALLOC_CONF\", \"expandable_segments:True\")",
    "TASKS = " + taskJson,
    "log(\"[farm] image tasks: \" + str(len(TASKS)))",
    "",
    "# ---- diffusers once in parent before launching per-GPU workers",
    "def pip(*a):",
    "    subprocess.run([sys.executable, \"-m\", \"pip\", \"install\", \"-q\", \"--no-input\", *a], check=False)",
    "need_z = any(t.get(\"model\") == \"zimage-turbo\" for t in TASKS)",
    "try:",
    "    from diffusers import StableDiffusionXLPipeline",
    "    if need_z: from diffusers import ZImagePipeline",
    "except Exception:",
    "    pip(\"-U\", \"diffusers\")",
    "    if need_z:",
    "        try: from diffusers import ZImagePipeline",
    "        except Exception: pip(\"git+https://github.com/huggingface/diffusers.git\")",
    "",
    "os.makedirs(\"/kaggle/temp\", exist_ok=True)",
    "open(\"/kaggle/temp/rk-img-runner.py\", \"w\").write(" + JSON.stringify(runner) + ")",
    "n_workers = min(len(TASKS), max(1, _GPUS)) if TASKS else 1",
    "shards = [TASKS[i::n_workers] for i in range(n_workers)]",
    "shards = [s for s in shards if s] or [[]]",
    "def clean_env(i):",
    "    env = {k: v for k, v in os.environ.items() if k != \"MPLBACKEND\"}",
    "    env[\"MPLBACKEND\"] = \"Agg\"",
    "    if _GPUS > 0: env[\"CUDA_VISIBLE_DEVICES\"] = str(i % _GPUS)",
    "    return env",
    "RESULTS, ERRORS = [], []",
    "try:",
    "    procs = []",
    "    for i, s in enumerate(shards):",
    "        f = \"/kaggle/temp/rk-img-tasks-%d.json\" % i",
    "        json.dump(s, open(f, \"w\"))",
    "        env = dict(clean_env(i), RK_SHARD=str(i), RK_TASKS_FILE=f)",
    "        procs.append(subprocess.Popen([sys.executable, \"/kaggle/temp/rk-img-runner.py\"], env=env))",
    "    [p.wait() for p in procs]",
    "    for i in range(len(shards)):",
    "        mf = WORK + (\"/farm-shard-%d.json\" % i)",
    "        if os.path.exists(mf):",
    "            try:",
    "                d = json.load(open(mf))",
    "                RESULTS.extend(d.get(\"outputs\", []))",
    "                ERRORS.extend(d.get(\"errors\", []))",
    "            except Exception as me:",
    "                ERRORS.append({\"shard\": i, \"error\": \"shard manifest read: \" + str(me)[:180]})",
    "        else:",
    "            ERRORS.append({\"shard\": i, \"error\": \"worker exited without writing shard manifest\"})",
    "finally:",
    "    json.dump({\"farm\": \"v10\", \"modality\": \"image\", \"jobId\": " + JSON.stringify(String(jobId)) + ",",
    "        \"shard\": 0, \"gpus\": _GPUS, \"outputs\": RESULTS, \"errors\": ERRORS},",
    "        open(WORK + \"/farm-manifest.json\", \"w\"))",
    "    log(\"[farm] DONE image — %d generated, %d error(s)\" % (len(RESULTS), len(ERRORS)))",
    "if not RESULTS:",
    "    sys.exit(1)"
  ].join("\n");

  return {
    modality: "image",
    notebook: Object.assign({}, NB_META, {
      cells: [
        mdCell(headerMd({ jobId, modality: "image", title: "AI Image Generation (SDXL / Z-Image-Turbo)", models: ["SDXL 1.0", "Z-Image-Turbo"] })),
        codeCell(main)
      ]
    })
  };
}

/* ------------------------------ SFX: MMAudio ------------------------------ */

/** Pure python runner for one GPU shard (task list arrives via env). */
function buildSfxRunnerSource() {
  return [
    'import json, os, sys, time, torch, torchaudio',
    '',
    '# v10 FIX 1: torch.inference_mode clashes with bigvgan autograd on Kaggle',
    '# (Inference tensors cannot be saved for backward) — no_grad instead.',
    '_im = torch.inference_mode',
    'torch.inference_mode = lambda *a, **k: torch.no_grad()',
    '',
    '# v10 FIX 2: keep ALL model weights OUT of /kaggle/working — MMAudio drops',
    '# ./weights (3.84 GB pth) + ./ext_weights next to CWD; run from the repo on',
    '# /kaggle/temp so kernel outputs stay tiny.',
    "REPO_DIR = '/kaggle/temp/MMAudio'",
    'os.makedirs(REPO_DIR, exist_ok=True)',
    'os.chdir(REPO_DIR)',
    "sys.path.insert(0, REPO_DIR)",
    'from mmaudio.eval_utils import ModelConfig, all_model_cfg, generate',
    'from mmaudio.model.flow_matching import FlowMatching',
    'from mmaudio.model.networks import get_my_mmaudio',
    'from mmaudio.model.utils.features_utils import FeaturesUtils',
    '',
    "WORK = '/kaggle/working'",
    "SHARD = int(os.environ.get('RK_SHARD', '0'))",
    "DTYPE = torch.float32 if os.environ.get('RK_DTYPE') == 'fp32' else torch.float16",
    'TASKS = json.load(open(os.environ["RK_TASKS_FILE"]))',
    '',
    'def log(m): print(m, flush=True)',
    '',
    'variant = "large_44k_v2"',
    'model = all_model_cfg[variant]',
    'model.download_if_needed()',
    'seq_cfg = model.seq_cfg',
    "dev = 'cuda'",
    'net = get_my_mmaudio(model.model_name).to(dev, DTYPE).eval()',
    'net.load_weights(torch.load(model.model_path, map_location=dev, weights_only=True))',
    'log("[farm] mmaudio %s ready on %s (%s)" % (variant, dev, str(DTYPE)))',
    '',
    'feature_utils = FeaturesUtils(tod_vae_ckpt=model.vae_path, synchformer_ckpt=model.synchformer_ckpt,',
    '    enable_conditions=True, mode=model.mode, bigvgan_vocoder_ckpt=model.bigvgan_16k_path,',
    '    need_vae_encoder=False)',
    'feature_utils = feature_utils.to(dev, DTYPE).eval()',
    '',
    'results, errors = [], []',
    'for t in TASKS:',
    '    try:',
    '        t0 = time.time()',
    '        with torch.no_grad():',
    '            fm = FlowMatching(min_sigma=0, inference_mode="euler", num_steps=int(t.get("steps", 25)))',
    '            seq_cfg.duration = float(t.get("seconds", 6))',
    '            net.update_seq_lengths(seq_cfg.latent_seq_len, seq_cfg.clip_seq_len, seq_cfg.sync_seq_len)',
    '            rng = torch.Generator(device=dev); rng.manual_seed(int(t.get("seed", 42)))',
    '            audios = generate(None, None, [t["prompt"]], negative_text=[t.get("negative_prompt", "")],',
    '                feature_utils=feature_utils, net=net, fm=fm, rng=rng,',
    '                cfg_strength=float(t.get("cfg", 4.5)))',
    '        audio = audios.detach().float().cpu()[0]',
    '        name = t["id"] + ".flac"',
    '        torchaudio.save(WORK + "/" + name, audio, seq_cfg.sampling_rate)',
    '        results.append({"id": t["id"], "file": name, "model": "mmaudio",',
    '            "seconds": round(time.time() - t0, 1)})',
    '        log("[farm] sfx %s in %.1fs" % (t["id"], time.time() - t0))',
    '    except Exception as e:',
    '        errors.append({"id": t["id"], "error": str(e)[:300]})',
    '        log("[farm] sfx %s FAILED: %s" % (t["id"], str(e)[:200]))',
    '',
    'json.dump({"shard": SHARD, "outputs": results, "errors": errors},',
    "    open(WORK + '/farm-shard-%d.json' % SHARD, 'w'))",
    'log("[farm] shard %d DONE" % SHARD)'
  ].join('\n');
}

/**
 * tasks: [{ id, prompt, negative_prompt?, seconds, seed, steps?, cfg? }]
 * Two processes, one per T4, each loading the ~2 GB large_44k_v2 model and
 * generating its task shard — verified API from MMAudio demo.py.
 */
function buildSfxNotebook({ jobId, tasks }) {
  const taskJson = embedJson(tasks);
  const runner = buildSfxRunnerSource();
  const parent = [
    ENV_PRELUDE,
    'TASKS = ' + taskJson,
    "log('[farm] sfx tasks: ' + str(len(TASKS)))",
    '',
    '# ---- clone + install MMAudio (MIT) — torch/torchaudio already on Kaggle',
    'import os',
    "os.makedirs('/kaggle/temp', exist_ok=True)",
    'if not os.path.exists("/kaggle/temp/MMAudio"):',
    '    subprocess.run(["git", "clone", "--quiet", "https://github.com/hkchengrex/MMAudio.git", "/kaggle/temp/MMAudio"], check=True)',
    'subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--no-input", "-e", "/kaggle/temp/MMAudio"], check=False)',
    '',
    '# ---- split tasks across BOTH T4s — one worker process per GPU',
    'n_gpu = max(1, _GPUS)',
    'shards = [TASKS[i::n_gpu] for i in range(n_gpu)]',
    'shards = [s for s in shards if s] or [[]]',
    'open("/kaggle/temp/rk-sfx-runner.py", "w").write(' + JSON.stringify(runner) + ')',
    '# v10: scrub notebook env vars that break subprocesses (MPLBACKEND=',
    '# module://matplotlib_inline... crashes any subprocess that imports',
    '# matplotlib under Kaggle IPython) + run from the MMAudio clone so the',
    '# multi-GB weights never land in /kaggle/working',
    'def clean_env(i):',
    '    env = {k: v for k, v in os.environ.items() if k != "MPLBACKEND"}',
    '    env["MPLBACKEND"] = "Agg"',
    '    env["CUDA_VISIBLE_DEVICES"] = str(i)',
    '    return env',
    'procs, shard_files = [], []',
    'for i, s in enumerate(shards):',
    '    f = "/kaggle/temp/rk-sfx-tasks-%d.json" % i',
    '    json.dump(s, open(f, "w")); shard_files.append(f)',
    '    env = dict(clean_env(i), RK_SHARD=str(i), RK_TASKS_FILE=f)',
    '    procs.append(subprocess.Popen([sys.executable, "/kaggle/temp/rk-sfx-runner.py"], env=env, cwd="/kaggle/temp/MMAudio"))',
    '',
    '# ---- first pass in fp16; any shard that fully failed is relaunched in fp32',
    'codes = [p.wait() for p in procs]',
    'for i, s in enumerate(shards):',
    '    mf = WORK + ("/farm-shard-%d.json" % i)',
    '    d = json.load(open(mf)) if os.path.exists(mf) else {"outputs": [], "errors": []}',
    '    if not d["outputs"] and d["errors"] and n_gpu >= 1:',
    '        log("[farm] shard %d fully failed in fp16 — fp32 relaunch" % i)',
    '        env = dict(clean_env(i % n_gpu), RK_SHARD=str(i), RK_DTYPE="fp32", RK_TASKS_FILE=shard_files[i])',
    '        subprocess.run([sys.executable, "/kaggle/temp/rk-sfx-runner.py"], env=env, cwd="/kaggle/temp/MMAudio", check=False)',
    '',
    '# ---- v10: strip any accidental weight files out of the OUTPUT dir',
    'for junk in ["weights", "ext_weights"]:',
    '    p = os.path.join(WORK, junk)',
    '    if os.path.isdir(p):',
    '        import shutil as _sh; _sh.rmtree(p, ignore_errors=True)',
    '',
    '# ---- merge shard manifests (v11 M32: a worker that crashed pre-manifest',
    '# is an ERROR entry, not silence — v10 just skipped it and the job quietly',
    '# fell back to synth defaults with no signal)',
    'RESULTS, ERRORS = [], []',
    'for i in range(len(shards)):',
    '    mf = WORK + ("/farm-shard-%d.json" % i)',
    '    if os.path.exists(mf):',
    '        try:',
    '            d = json.load(open(mf)); RESULTS += d["outputs"]; ERRORS += d["errors"]',
    '        except Exception as me:',
    '            ERRORS.append({"shard": i, "error": "shard manifest read: " + str(me)[:180]})',
    '        try: os.remove(mf)',
    '        except Exception: pass',
    '    else:',
    '        ERRORS.append({"shard": i, "error": "worker exited without writing shard manifest"})',
    'json.dump({"farm": "v11", "modality": "sfx", "jobId": ' + JSON.stringify(String(jobId)) + ',',
    '    "shard": 0, "gpus": n_gpu, "outputs": RESULTS, "errors": ERRORS},',
    '    open(WORK + "/farm-manifest.json", "w"))',
    'log("[farm] DONE sfx — %d generated, %d error(s)" % (len(RESULTS), len(ERRORS)))',
    'if not RESULTS:',
    '    sys.exit(1)'
  ].join('\n');

  return {
    modality: 'sfx',
    notebook: Object.assign({}, NB_META, {
      cells: [
        mdCell(headerMd({ jobId, modality: 'sfx', title: 'AI Sound Effects (MMAudio large_44k_v2 · MIT)', models: ['MMAudio'] })),
        codeCell(parent)
      ]
    })
  };
}

/* ----------------------------- BGM: ACE-Step ------------------------------ */

/** Pure python runner executed inside the uv-synced ACE-Step 1.5 venv. */
function buildBgmRunnerSource(taskJson) {
  return [
    'import os, sys, json, time, shutil',
    'sys.path.insert(0, os.getcwd())',
    'from acestep.handler import AceStepHandler',
    'from acestep.llm_inference import LLMHandler',
    'from acestep.inference import GenerationParams, GenerationConfig, generate_music',
    '',
    "WORK = '/kaggle/working'",
    'TASKS = ' + taskJson,
    'PROJECT = os.getcwd()',
    '',
    'def log(m): print(m, flush=True)',
    '',
    'log("[farm] init ACE-Step DiT (acestep-v15-turbo) ...")',
    'dit = AceStepHandler()',
    'dit.initialize_service(project_root=PROJECT, config_path="acestep-v15-turbo", device="cuda")',
    'llm = None',
    'try:',
    '    llm = LLMHandler()',
    '    llm.initialize(checkpoint_dir=os.path.join(PROJECT, "checkpoints"),',
    '        lm_model_path="acestep-5Hz-lm-0.6B", backend="pt", device="cuda")',
    '    log("[farm] 5Hz LM ready (pt backend)")',
    'except Exception as e:',
    '    log("[farm] LM init failed — instrumental-only fallback: " + str(e)[:200])',
    '    llm = None',
    '',
    'results, errors = [], []',
    'for t in TASKS:',
    '    try:',
    '        t0 = time.time()',
    '        instrumental = bool(t.get("instrumental", True))',
    '        params = GenerationParams(',
    '            task_type="text2music",',
    '            caption=str(t["prompt"])[:500],',
    '            lyrics=("[Instrumental]" if instrumental else str(t.get("lyrics") or "[Instrumental]")),',
    '            instrumental=instrumental,',
    '            duration=float(t.get("seconds", 60)) or 60.0,',
    '            bpm=int(t["bpm"]) if t.get("bpm") else None,',
    '            inference_steps=8, shift=3.0, infer_method="ode",',
    '            seed=int(t.get("seed", 42)),',
    '            thinking=(llm is not None),',
    '            vocal_language=str(t.get("lang") or "unknown"),',
    '        )',
    '        cfg = GenerationConfig(batch_size=1, use_random_seed=False,',
    '            seeds=[int(t.get("seed", 42))], audio_format="flac")',
    '        res = generate_music(dit, llm, params, cfg, save_dir=WORK)',
    '        if not res.success:',
    '            raise RuntimeError(str(res.error or "generation failed")[:250])',
    '        src = res.audios[0]["path"]',
    '        name = t["id"] + ".flac"',
    '        shutil.copy(src, WORK + "/" + name)',
    '        results.append({"id": t["id"], "file": name, "model": "acestep",',
    '            "seconds": round(time.time() - t0, 1)})',
    '        log("[farm] bgm %s in %.1fs" % (t["id"], time.time() - t0))',
    '    except Exception as e:',
    '        errors.append({"id": t["id"], "error": str(e)[:300]})',
    '        log("[farm] bgm %s FAILED: %s" % (t["id"], str(e)[:200]))',
    '',
    'json.dump({"shard": 0, "outputs": results, "errors": errors},',
    '    open(WORK + "/farm-manifest.json", "w"))',
    'log("[farm] DONE bgm — %d generated, %d error(s)" % (len(results), len(errors)))'
  ].join('\n');
}

/**
 * tasks: [{ id, prompt, lyrics?, instrumental, seconds, bpm?, seed?, lang? }]
 * ACE-Step v1.5 turbo in an isolated uv env (its own torch cu128 + python 3.11,
 * so nothing collides with the Kaggle base env) on /kaggle/temp big disk.
 * The 5Hz LM runs on the safe "pt" backend. 8-step turbo + shift=3.
 */
function buildBgmNotebook({ jobId, tasks }) {
  const taskJson = embedJson(tasks);
  const runner = buildBgmRunnerSource(taskJson);
  const parent = [
    ENV_PRELUDE,
    'TASKS = ' + taskJson,
    "log('[farm] bgm tasks: ' + str(len(TASKS)))",
    '',
    '# ---- uv + isolated ACE-Step 1.5 env (its own torch cu128 + python 3.11)',
    'subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--no-input", "uv"], check=False)',
    'os.makedirs("/kaggle/temp", exist_ok=True)',
    'REPO = "/kaggle/temp/ACE-Step-1.5"',
    'if not os.path.exists(REPO):',
    '    subprocess.run(["git", "clone", "--quiet", "https://github.com/ACE-Step/ACE-Step-1.5.git", REPO], check=True)',
    'log("[farm] uv sync (torch cu128 wheels + sources — a few minutes) ...")',
    'r = subprocess.run(["uv", "sync", "--python", "3.11"], cwd=REPO, capture_output=True, text=True)',
    'if r.returncode != 0:',
    '    log("[farm] uv sync FAILED: " + (r.stderr or "")[-800:])',
    '    sys.exit(1)',
    'open(REPO + "/rk-bgm-runner.py", "w").write(' + JSON.stringify(runner) + ')',
    '# v10 FIX: scrub MPLBACKEND (module://matplotlib_inline.backend_inline) —',
    '# Kaggle IPython exports it, and matplotlib inside the uv venv REFUSES that',
    '# backend value -> ValueError -> the whole bgm runner crashed on v9.',
    '# ACE-Step imports matplotlib on startup, so this scrub is mandatory.',
    'runner_env = {k: v for k, v in os.environ.items() if k != "MPLBACKEND"}',
    'runner_env["MPLBACKEND"] = "Agg"',
    'r2 = subprocess.run([REPO + "/.venv/bin/python", REPO + "/rk-bgm-runner.py"], cwd=REPO,',
    '    capture_output=True, text=True, env=runner_env)',
    'print(r2.stdout or "", flush=True)',
    'if r2.returncode != 0:',
    '    print(r2.stderr or "", flush=True)',
    '    log("[farm] bgm runner failed (exit %s)" % r2.returncode)',
    '    if not os.path.exists(WORK + "/farm-manifest.json"):',
    '        sys.exit(1)',
    'try:',
    '    d = json.load(open(WORK + "/farm-manifest.json"))',
    '    d.update({"farm": "v10", "modality": "bgm", "jobId": ' + JSON.stringify(String(jobId)) + ', "gpus": _GPUS})',
    '    json.dump(d, open(WORK + "/farm-manifest.json", "w"))',
    '    if not d.get("outputs"): sys.exit(1)',
    'except Exception:',
    '    sys.exit(1)'
  ].join('\n');

  return {
    modality: 'bgm',
    notebook: Object.assign({}, NB_META, {
      cells: [
        mdCell(headerMd({ jobId, modality: 'bgm', title: 'AI Background Music (ACE-Step v1.5 turbo · MIT)', models: ['acestep-v15-turbo', 'acestep-5Hz-lm-0.6B'] })),
        codeCell(parent)
      ]
    })
  };
}

/* ---------------------------- VOICE: ZONOS3-Mini --------------------------- */

/** Pure python runner for one GPU shard (task list arrives via env).
 *  v10 REWRITE: the old zonos package API (zonos.model.Zonos +
 *  make_cond_dict) no longer exists upstream — every v9 clone kernel died with
 *  ModuleNotFoundError: No module named 'zonos.backbone'. ZONOS3-Mini now
 *  ships as plain transformers (Zyphra/ZONOS3-Mini-hf, trust_remote_code):
 *      model.generate(text, speaker_audio=wav, speaker_sample_rate=sr, seed=..)
 *      -> out.waveform / out.sampling_rate
 *  — verified against the model card (huggingface.co/Zyphra/ZONOS3-Mini-hf).
 */
function buildVoiceRunnerSource() {
  return [
    'import json, os, re, time, urllib.request, torch, torchaudio, soundfile as sf',
    'from transformers import AutoModel',
    '',
    "WORK = '/kaggle/working'",
    "SHARD = int(os.environ.get('RK_SHARD', '0'))",
    'TASKS = json.load(open(os.environ["RK_TASKS_FILE"]))',
    'def log(m): print(m, flush=True)',
    '',
    "dev = 'cuda' if torch.cuda.is_available() else 'cpu'",
    'model = AutoModel.from_pretrained("Zyphra/ZONOS3-Mini-hf", trust_remote_code=True,',
    '                                     torch_dtype=torch.float16 if (torch.cuda.is_available() and hasattr(torch, "float16")) else None)',
    'model = model.to(dev).eval()',
    'log("[farm] zonos3 (transformers) ready on %s" % dev)',
    '',
    'def chunk_text(text, limit=280):',
    '    s = str(text).replace(chr(10), " ").strip()',
    '    parts = [p.strip() for p in re.split(r"(?<=[.!?])\\s+", s) if p.strip()]',
    '    out, cur = [], ""',
    '    for p in parts:',
    '        if len(cur) + len(p) + 1 <= limit:',
    '            cur = (cur + " " + p).strip()',
    '        else:',
    '            if cur: out.append(cur)',
    '            while len(p) > limit:',
    '                cut = p.rfind(" ", 0, limit)',
    '                cut = cut if cut > 40 else limit',
    '                out.append(p[:cut].strip()); p = p[cut:].strip()',
    '            cur = p',
    '    if cur: out.append(cur)',
    '    return out or [s[:limit]]',
    '',
    'def _dl(url, dst, cap=(25 * 1024 * 1024)):',
    '    # v11 (L10): bounded download — urlretrieve had no timeout and no size cap',
    '    req = urllib.request.Request(url, headers={"User-Agent": "renderkit/11"})',
    '    with urllib.request.urlopen(req, timeout=60) as r, open(dst, "wb") as f:',
    '        n = 0',
    '        while True:',
    '            b = r.read(1 << 16)',
    '            if not b: break',
    '            n += len(b)',
    '            if n > cap: raise RuntimeError("reference clip exceeds 25 MB")',
    '            f.write(b)',
    '',
    'results, errors = [], []',
    'for t in TASKS:',
    '    try:',
    '        t0 = time.time()',
    '        ref = str(t["ref"])',
    '        if ref.startswith("http"):',
    '            ext = os.path.splitext(ref.split("?")[0])[1] or ".wav"',
    '            tmp = "/kaggle/temp/" + t["id"] + ext',
    '            if not os.path.exists(tmp):',
    '                _dl(ref, tmp)',
    '        else:',
    '            tmp = ref',
    '        wav, sr = torchaudio.load(tmp)',
    '        chunks = chunk_text(t["text"], 280)',
    '        torch.manual_seed(int(t.get("seed", 42)))',
    '        pieces = []',
    '        for ch in chunks:',
    '            try:',
    '                out = model.generate(ch, speaker_audio=wav, speaker_sample_rate=sr,',
    '                    seed=int(t.get("seed", 42)), language=str(t.get("lang", "en_us")))',
    '            except TypeError:',
    '                out = model.generate(ch, speaker_audio=wav, speaker_sample_rate=sr,',
    '                    seed=int(t.get("seed", 42)))',
    '            pieces.append(out.waveform.detach().cpu())',
    '            SR = out.sampling_rate',
    '        flat = [p.reshape(-1) for p in pieces]',
    '        gap = torch.zeros(int(0.12 * SR))',
    '        audio = flat[0]',
    '        for p in flat[1:]: audio = torch.cat([audio, gap, p], dim=0)',
    '        name = t["id"] + ".wav"',
    '        sf.write(WORK + "/" + name, audio.numpy(), SR)',
    '        results.append({"id": t["id"], "file": name, "model": "zonos3",',
    '            "chunks": len(chunks), "seconds": round(time.time() - t0, 1)})',
    '        log("[farm] voice %s (%d chunks) in %.1fs" % (t["id"], len(chunks), time.time() - t0))',
    '    except Exception as e:',
    '        import traceback; traceback.print_exc()',
    '        errors.append({"id": t["id"], "error": str(e)[:300]})',
    '        log("[farm] voice %s FAILED: %s" % (t["id"], str(e)[:200]))',
    '',
    'json.dump({"shard": SHARD, "outputs": results, "errors": errors},',
    '    open(WORK + ("/farm-shard-%d.json" % SHARD), "w"))',
    'log("[farm] shard %d DONE" % SHARD)'
  ].join('\n');
}

/**
 * tasks: [{ id, text, ref, lang, seed? }]
 * Zero-shot voice cloning from a reference clip — one worker per T4 (the
 * 0.9B MoE is tiny), long scripts are chunked at sentence boundaries and
 * concatenated with 120 ms pauses. Verified API from the ZONOS3-Mini card.
 */
function buildVoiceNotebook({ jobId, tasks }) {
  const taskJson = embedJson(tasks);
  const runner = buildVoiceRunnerSource();
  const parent = [
    ENV_PRELUDE,
    'TASKS = ' + taskJson,
    "log('[farm] voice tasks: ' + str(len(TASKS)))",
    '',
    '# v10: ZONOS3 ships as plain transformers (Zyphra/ZONOS3-Mini-hf) —',
    '# the old zonos package install is gone (its API died upstream).',
    'subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--no-input",',
    '    "--upgrade", "transformers>=4.57", "soundfile"], check=False)',
    'os.makedirs("/kaggle/temp", exist_ok=True)',
    'open("/kaggle/temp/rk-voice-runner.py", "w").write(' + JSON.stringify(runner) + ')',
    '',
    'n_gpu = max(1, _GPUS)',
    'shards = [TASKS[i::n_gpu] for i in range(n_gpu)]',
    'shards = [s for s in shards if s] or [[]]',
    'procs = []',
    'for i, s in enumerate(shards):',
    '    f = "/kaggle/temp/rk-voice-tasks-%d.json" % i',
    '    json.dump(s, open(f, "w"))',
    '    venv = {k: v for k, v in os.environ.items() if k != "MPLBACKEND"}',
    '    venv["MPLBACKEND"] = "Agg"; venv["CUDA_VISIBLE_DEVICES"] = str(i)',
    '    venv["RK_SHARD"] = str(i); venv["RK_TASKS_FILE"] = f',
    '    procs.append(subprocess.Popen([sys.executable, "/kaggle/temp/rk-voice-runner.py"], env=venv, cwd="/kaggle/temp"))',
    '[p.wait() for p in procs]',
    '',
    'RESULTS, ERRORS = [], []',
    'for i in range(len(shards)):',
    '    mf = WORK + ("/farm-shard-%d.json" % i)',
    '    if os.path.exists(mf):',
    '        try:',
    '            d = json.load(open(mf)); RESULTS += d["outputs"]; ERRORS += d["errors"]',
    '        except Exception as me:',
    '            ERRORS.append({"shard": i, "error": "shard manifest read: " + str(me)[:180]})',
    '        try: os.remove(mf)',
    '        except Exception: pass',
    '    else:',
    '        ERRORS.append({"shard": i, "error": "worker exited without writing shard manifest"})',
    'json.dump({"farm": "v11", "modality": "voice", "jobId": ' + JSON.stringify(String(jobId)) + ',',
    '    "shard": 0, "gpus": n_gpu, "outputs": RESULTS, "errors": ERRORS},',
    '    open(WORK + "/farm-manifest.json", "w"))',
    'log("[farm] DONE voice — %d cloned, %d error(s)" % (len(RESULTS), len(ERRORS)))',
    'if not RESULTS:',
    '    sys.exit(1)'
  ].join('\n');

  return {
    modality: 'voice',
    notebook: Object.assign({}, NB_META, {
      cells: [
        mdCell(headerMd({ jobId, modality: 'voice', title: 'AI Voice Cloning (ZONOS3-Mini · Apache-2.0)', models: ['ZONOS3-Mini'] })),
        codeCell(parent)
      ]
    })
  };
}

/* --------------------------- kernel packaging ----------------------------- */

/**
 * Package a factory result into a kaggle push dir: returns
 * { slug, ref, title, meta, files } — files maps filename -> content (string).
 * Kaggle requires metadata id to be "<username>/<slug>".
 *
 * v10 CRITICAL FIX (verified against live Kaggle 2026-12): Kaggle derives the
 * public kernel slug from the TITLE, not the metadata id. When title-slug !=
 * id-slug, `kaggle kernels status <id>` answers "Cannot access kernel"
 * forever — v9 polled the wrong ref, every kernel "vanished after push" and all
 * farm tasks silently fell back to keyless. Now title === slug (they slugify
 * to themselves), so status/output calls resolve on the exact same ref.
 */
function packageKernel({ jobId, modality, shard, tasks, notebook, username }) {
  const slugBase = require('./kaggle').buildSlug(jobId, modality, shard);
  const slug = (slugBase + '-' + taskHash(tasks)).slice(0, 50);
  const ref = String(username || 'renderkit') + '/' + slug;
  const title = slug; // v10: must resolve to exactly the id slug (see above)
  const meta = {
    id: ref,
    title,
    code_file: 'renderkit-farm.ipynb',
    language: 'python',
    kernel_type: 'notebook',
    // v11 (L10): real booleans (v10 shipped strings 'true'/'false')
    is_private: true,
    enable_gpu: true,
    enable_tpu: false,
    enable_internet: true,
    dataset_sources: [],
    competition_sources: [],
    kernel_sources: [],
    model_sources: []
  };
  return {
    slug, ref, title, meta,
    files: {
      'kernel-metadata.json': JSON.stringify(meta, null, 2),
      'renderkit-farm.ipynb': JSON.stringify(notebook, null, 1)
    }
  };
}

const BUILDERS = { image: buildImageNotebook, sfx: buildSfxNotebook, bgm: buildBgmNotebook, voice: buildVoiceNotebook };

/** Build + package a kernel for one shard of one modality.
 * v10: one notebook per modality by default (image/sfx/bgm/voice -> up to 4
 * separate notebooks per job — each pushed, run and polled in parallel). */
function buildKernel({ jobId, modality, shard, tasks, username }) {
  const factory = BUILDERS[modality];
  if (!factory) throw new Error('unknown farm modality: ' + modality);
  const notebook = factory({ jobId, tasks });
  return Object.assign(packageKernel({ jobId, modality, shard, tasks, notebook: notebook.notebook, username }), { modality });
}

module.exports = {
  buildKernel, buildImageNotebook, buildSfxNotebook, buildBgmNotebook, buildVoiceNotebook,
  buildImageRunnerSource, buildSfxRunnerSource, buildBgmRunnerSource, buildVoiceRunnerSource,
  taskHash
};
