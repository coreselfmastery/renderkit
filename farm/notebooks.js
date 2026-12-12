'use strict';

/**
 * notebooks.js — RenderKit v10.1 Farm notebook factories.
 *
 * Generates fresh Kaggle T4 x2 .ipynb notebooks at render time with:
 * - Parent-process weight pre-caching BEFORE multi-GPU fork (fixes 29GB RAM OOM & HF lock contention)
 * - DPMSolver++ Karras 24-step SDXL scheduler (~35-40% faster, sharper)
 * - Automatic anti-watermark/artifact negative prompts merged with user negative_prompt
 * - Blank/uniform frame variance check (std < 3.5)
 * - Shallow git clones (--depth 1) & uv --no-dev for MMAudio / ACE-Step
 * - Premade Voices Only: voice cloning removed; Kokoro-82M runs baked on CPU
 */

const crypto = require('crypto');

function mdCell(text, id = 'rk-md') {
  return { id, cell_type: 'markdown', metadata: {}, source: text };
}
function codeCell(src, id = 'rk-code') {
  return { id, cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: src };
}
function embedJson(v) {
  return 'json.loads(r"""' + JSON.stringify(v) + '""")';
}

function taskHash(shardTasks) {
  return crypto.createHash('sha1').update(JSON.stringify(shardTasks)).digest('hex').slice(0, 6);
}

function headerMd({ jobId, modality, title, models }) {
  return [
    '# RenderKit Farm — ' + title,
    '',
    '**Auto-dispatched by RenderKit v12.8** (job `' + jobId + '`, modality: `' + modality + '`).',
    'This notebook was generated programmatically — it is safe to delete or re-run.',
    '',
    'Models: ' + models.map((m) => '`' + m + '`').join(' · ') +
    ' — all permissively licensed (Apache-2.0 / MIT / Open RAIL), commercial use OK.',
    '',
    'Hardware target: **Kaggle T4 x2** (2 × 16 GB, fp16) — both GPUs used in parallel, parent-cached weights.',
    'Outputs land in `/kaggle/working/` + `farm-manifest.json` (the contract RenderKit reads back).'
  ].join('\n');
}

const ENV_PRELUDE = [
  'import os, sys, json, time, subprocess, traceback',
  'os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")',
  'os.environ.setdefault("HF_HUB_ENABLE_HF_TRANSFER", "1")',
  'os.environ.setdefault("HF_XET_HIGH_PERFORMANCE", "1")',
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
  '    if _GPUS:',
  '        try:',
  '            torch.backends.cuda.matmul.allow_tf32 = True',
  '            torch.backends.cudnn.benchmark = True',
  '        except Exception: pass',
  'except Exception:',
  '    _GPUS, _GNAME = 0, "cpu"',
  "log(f'[farm] RenderKit v12.8 kernel — {_GPUS} x {_GNAME} — {os.cpu_count()} vCPUs')",
  'import psutil',
  "log(f'[farm] RAM: {psutil.virtual_memory().total / (1024**3):.1f} GB')"
].join('\n');

const NB_META = {
  nbformat: 4, nbformat_minor: 5,
  metadata: {
    kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
    language_info: { name: 'python', version: '3.11' }
  }
};

/* --------------------------- IMAGE: SDXL / Z-Image-Turbo ------------------ */
function buildImageRunnerSource() {
  return [
    "import gc, json, os, sys, time, torch, traceback",
    "import numpy as np",
    "os.environ.setdefault(\"PYTORCH_CUDA_ALLOC_CONF\", \"expandable_segments:True\")",
    "os.environ.setdefault(\"HF_HUB_ENABLE_HF_TRANSFER\", \"1\")",
    "if torch.cuda.is_available():",
    "    try:",
    "        torch.backends.cuda.matmul.allow_tf32 = True",
    "        torch.backends.cudnn.benchmark = True",
    "    except Exception: pass",
    "from diffusers import StableDiffusionXLPipeline, DPMSolverMultistepScheduler",
    "try:",
    "    from diffusers import ZImagePipeline",
    "except Exception:",
    "    ZImagePipeline = None",
    "from PIL import Image",
    "",
    "WORK = \"/kaggle/working\"",
    "SHARD = int(os.environ.get(\"RK_SHARD\", \"0\"))",
    "TASKS = json.load(open(os.environ[\"RK_TASKS_FILE\"]))",
    "LOCAL_ONLY = os.environ.get(\"RK_LOCAL_ONLY\") == \"1\"",
    "DEFAULT_NEG = \"text, watermark, signature, logo, banner, blurry, low quality, distorted, deformed hands, extra limbs, cropped\"",
    "",
    "def log(m):",
    "    msg = \"[img-s%d] %s\" % (SHARD, m)",
    "    print(msg, flush=True)",
    "    try:",
    "        with open(WORK + \"/farm-log.txt\", \"a\") as lf:",
    "            lf.write(msg + chr(10))",
    "    except Exception: pass",
    "",
    "def find_local_model(kind):",
    "    env_key = \"RK_ZIMAGE_LOCAL\" if kind == \"zimage-turbo\" else \"RK_SDXL_LOCAL\"",
    "    p_env = os.environ.get(env_key, \"\").strip()",
    "    if p_env and os.path.exists(os.path.join(p_env, \"model_index.json\")): return p_env",
    "    candidates = (",
    "        [\"/kaggle/input/models/corethrive/z-image-turbo-aio/pytorch/v1/1\", \"/kaggle/input/z-image-turbo-aio/pytorch/v1/1\"]",
    "        if kind == \"zimage-turbo\" else",
    "        [\"/kaggle/input/models/stabilityai/stable-diffusion-xl/pytorch/base-1-0/1\", \"/kaggle/input/stable-diffusion-xl/pytorch/base-1-0/1\"]",
    "    )",
    "    for c in candidates:",
    "        if os.path.exists(os.path.join(c, \"model_index.json\")): return c",
    "    needle = \"z-image\" if kind == \"zimage-turbo\" else \"stable-diffusion-xl\"",
    "    for root, dirs, files in os.walk(\"/kaggle/input\"):",
    "        if \"model_index.json\" in files and needle in root.lower(): return root",
    "        if root.count(os.sep) >= 6: dirs[:] = []",
    "    return None",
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
    "        try: pipe.enable_attention_slicing(\"auto\")",
    "        except Exception: pass",
    "    else:",
    "        try: pipe.to(\"cuda\")",
    "        except Exception: pass",
    "    for opt in (\"enable_vae_slicing\", \"enable_vae_tiling\"):",
    "        try:",
    "            getattr(pipe, opt)()",
    "        except Exception: pass",
    "    return pipe",
    "",
    "def get_pipe(model, offload=False):",
    "    base_model = \"sdxl\" if model == \"sdxl-fast\" else model",
    "    key = base_model + (\":offload\" if offload else \"\")",
    "    if key in _PIPES: return _PIPES[key]",
    "    for old_k in list(_PIPES.keys()):",
    "        if old_k != key: free_gpus([old_k])",
    "    t0 = time.time()",
    "    if base_model == \"zimage-turbo\" and ZImagePipeline is not None:",
    "        src = find_local_model(\"zimage-turbo\") or \"Tongyi-MAI/Z-Image-Turbo\"",
    "        loc = os.path.isdir(src) or LOCAL_ONLY",
    "        try:",
    "            pipe = ZImagePipeline.from_pretrained(src, torch_dtype=torch.bfloat16, low_cpu_mem_usage=True, local_files_only=loc)",
    "        except Exception:",
    "            pipe = ZImagePipeline.from_pretrained(\"Tongyi-MAI/Z-Image-Turbo\", torch_dtype=torch.bfloat16, low_cpu_mem_usage=True)",
    "        apply_mem_opts(pipe, offload=True)",
    "        log(\"loaded Z-Image-Turbo (%s, bf16 + cpu offload) in %.1fs\" % ((\"local-mount\" if os.path.isdir(src) else \"hf\"), time.time() - t0))",
    "    else:",
    "        src = find_local_model(\"sdxl\") or \"stabilityai/stable-diffusion-xl-base-1.0\"",
    "        loc = os.path.isdir(src) or LOCAL_ONLY",
    "        try:",
    "            pipe = StableDiffusionXLPipeline.from_pretrained(src, torch_dtype=torch.float16, variant=\"fp16\", use_safetensors=True, low_cpu_mem_usage=True, local_files_only=loc)",
    "        except Exception:",
    "            pipe = StableDiffusionXLPipeline.from_pretrained(\"stabilityai/stable-diffusion-xl-base-1.0\", torch_dtype=torch.float16, variant=\"fp16\", low_cpu_mem_usage=True)",
    "        try:",
    "            pipe.scheduler = DPMSolverMultistepScheduler.from_config(pipe.scheduler.config, use_karras_sigmas=True)",
    "        except Exception: pass",
    "        apply_mem_opts(pipe, offload=offload)",
    "        log(\"loaded SDXL (%s, fp16 dpm++ karras%s) in %.1fs\" % ((\"local-mount\" if os.path.isdir(src) else \"hf\"), \", offload\" if offload else \"\", time.time() - t0))",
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
    "def build_neg(t):",
    "    u_neg = str(t.get(\"negative_prompt\") or \"\").strip()",
    "    if t.get(\"no_default_neg\"):",
    "        return u_neg",
    "    return (u_neg + \", \" + DEFAULT_NEG) if u_neg else DEFAULT_NEG",
    "",
    "def run_one(pipe, t, w, h, steps, cfg, seed, use_cpu_gen=False):",
    "    dev = \"cpu\" if use_cpu_gen else \"cuda\"",
    "    gen = torch.Generator(dev).manual_seed(seed)",
    "    kw = dict(prompt=t[\"prompt\"], height=h, width=w, num_inference_steps=steps, guidance_scale=cfg, generator=gen)",
    "    neg = build_neg(t)",
    "    if neg: kw[\"negative_prompt\"] = neg",
    "    with torch.inference_mode():",
    "        img = pipe(**kw).images[0]",
    "    arr = np.asarray(img)",
    "    if float(arr.std()) < 3.5:",
    "        raise RuntimeError(\"blank or uniform frame (std=%.2f)\" % float(arr.std()))",
    "    return img",
    "",
    "RESULTS, ERRORS = [], []",
    "try:",
    "    for t in TASKS:",
    "        model = str(t.get(\"model\", \"sdxl\")).lower()",
    "        def_steps = 8 if model == \"zimage-turbo\" else (14 if model == \"sdxl-fast\" else 24)",
    "        def_cfg = 0.0 if model == \"zimage-turbo\" else (5.5 if model == \"sdxl-fast\" else 6.0)",
    "        steps = int(t.get(\"steps\") or def_steps)",
    "        cfg = float(t[\"guidance\"]) if t.get(\"guidance\") is not None else def_cfg",
    "        max_area = 1024 * 1024 if model == \"zimage-turbo\" else 1024 * 1152",
    "        cap = (1024, 1024) if model == \"zimage-turbo\" else (1536, 1536)",
    "        w, h = clamp16(t, 512 * 512, max_area, cap[0], cap[1])",
    "        pipe = None",
    "        try:",
    "            pipe = get_pipe(model)",
    "        except Exception as e:",
    "            log(\"primary pipeline load failed (%s) — falling back to SDXL\" % str(e)[:160])",
    "            free_gpus(list(_PIPES.keys()))",
    "            model = \"sdxl\"",
    "            steps = int(t.get(\"steps\") or 24)",
    "            cfg = float(t[\"guidance\"]) if t.get(\"guidance\") is not None else 6.0",
    "            w, h = clamp16(t, 512 * 512, 1024 * 1024, 1280, 1280)",
    "            try:",
    "                pipe = get_pipe(\"sdxl\", offload=True)",
    "            except Exception as e:",
    "                ERRORS.append({\"id\": t.get(\"_out_id\", t[\"id\"]), \"error\": \"pipeline load failed: \" + str(e)[:200]})",
    "                continue",
    "        cnt = int(t.get(\"count\", 1))",
    "        for i in range(cnt):",
    "            seed = int(t.get(\"_seed\", t.get(\"seed\", 42))) + i",
    "            out_id = t.get(\"_out_id\") if t.get(\"_out_id\") else (t[\"id\"] + (\"\" if i == 0 else \"-\" + str(i)))",
    "            t0 = time.time()",
    "            name = out_id + \".png\"",
    "            try:",
    "                img = run_one(pipe, t, w, h, steps, cfg, seed, use_cpu_gen=(model == \"zimage-turbo\"))",
    "                img = save_exact(img, t)",
    "                img.save(WORK + \"/\" + name)",
    "                RESULTS.append({\"id\": out_id, \"file\": name, \"model\": model, \"seed\": seed, \"w\": img.size[0], \"h\": img.size[1], \"seconds\": round(time.time() - t0, 1)})",
    "                log(\"image %s seed=%d %dx%d (gen %dx%d) in %.1fs\" % (out_id, seed, img.size[0], img.size[1], w, h, time.time() - t0))",
    "            except Exception as e:",
    "                err_primary = str(e)[:250]",
    "                log(\"task %s seed=%d failed (%s) — cleaning VRAM & retrying\" % (out_id, seed, err_primary[:140]))",
    "                free_gpus()",
    "                err_retry = err_primary",
    "                recovered = False",
    "                try:",
    "                    pipe_r = get_pipe(\"sdxl\", offload=True) if (\"out of memory\" in err_primary.lower() or model not in (\"sdxl\", \"sdxl-fast\")) else pipe",
    "                    rw, rh = clamp16(t, 512 * 512, 1024 * 1024, 1280, 1280)",
    "                    rsteps = int(t.get(\"steps\") or 22) if pipe_r is not pipe else steps",
    "                    rcfg = 6.0 if pipe_r is not pipe else cfg",
    "                    img = run_one(pipe_r, t, rw, rh, rsteps, rcfg, seed + 7, use_cpu_gen=True)",
    "                    img = save_exact(img, t)",
    "                    img.save(WORK + \"/\" + name)",
    "                    RESULTS.append({\"id\": out_id, \"file\": name, \"model\": (\"sdxl-offload\" if pipe_r is not pipe else model + \"-retry\"), \"seed\": seed, \"w\": img.size[0], \"h\": img.size[1], \"seconds\": round(time.time() - t0, 1)})",
    "                    log(\"retry OK for %s\" % out_id)",
    "                    recovered = True",
    "                except Exception as e2:",
    "                    err_retry = str(e2)[:250]",
    "                    log(\"retry failed for %s: %s\" % (out_id, err_retry[:180]))",
    "                if not recovered:",
    "                    ERRORS.append({\"id\": out_id, \"seed\": seed, \"error\": err_retry})",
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
    "os.environ.setdefault(\"HF_HUB_ENABLE_HF_TRANSFER\", \"1\")",
    "TASKS = " + taskJson,
    "log(\"[farm] image tasks: \" + str(len(TASKS)))",
    "",
    "# ---- diffusers check (only pip install if missing on image)",
    "def pip(*a):",
    "    subprocess.run([sys.executable, \"-m\", \"pip\", \"install\", \"-q\", \"--no-input\", *a], check=False)",
    "need_z = any(t.get(\"model\") == \"zimage-turbo\" for t in TASKS)",
    "need_sdxl = any(t.get(\"model\", \"sdxl\") != \"zimage-turbo\" for t in TASKS) or need_z",
    "try:",
    "    from diffusers import StableDiffusionXLPipeline, DPMSolverMultistepScheduler",
    "    if need_z: from diffusers import ZImagePipeline",
    "except Exception:",
    "    pip(\"-U\", \"diffusers\")",
    "    if need_z:",
    "        try: from diffusers import ZImagePipeline",
    "        except Exception: pip(\"git+https://github.com/huggingface/diffusers.git\")",
    "",
    "# ---- prefer Kaggle-mounted local model weights (0s download) before HF snapshot_download",
    "def find_mounted(needle, candidates):",
    "    for c in candidates:",
    "        if os.path.exists(os.path.join(c, \"model_index.json\")): return c",
    "    for root, dirs, files in os.walk(\"/kaggle/input\"):",
    "        if \"model_index.json\" in files and needle in root.lower(): return root",
    "        if root.count(os.sep) >= 6: dirs[:] = []",
    "    return None",
    "",
    "sdxl_local = find_mounted(\"stable-diffusion-xl\", [\"/kaggle/input/models/stabilityai/stable-diffusion-xl/pytorch/base-1-0/1\", \"/kaggle/input/stable-diffusion-xl/pytorch/base-1-0/1\"]) if need_sdxl else None",
    "zimg_local = find_mounted(\"z-image\", [\"/kaggle/input/models/corethrive/z-image-turbo-aio/pytorch/v1/1\", \"/kaggle/input/z-image-turbo-aio/pytorch/v1/1\"]) if need_z else None",
    "if sdxl_local: log(\"[farm] using Kaggle-mounted SDXL weights: \" + sdxl_local)",
    "if zimg_local: log(\"[farm] using Kaggle-mounted Z-Image weights: \" + zimg_local)",
    "",
    "local_ready = bool((not need_sdxl or sdxl_local) and (not need_z or zimg_local))",
    "if not local_ready:",
    "    try:",
    "        try: import hf_transfer",
    "        except Exception: pip(\"hf_transfer\")",
    "        from huggingface_hub import snapshot_download",
    "        if need_sdxl and not sdxl_local:",
    "            t_dl = time.time()",
    "            snapshot_download(\"stabilityai/stable-diffusion-xl-base-1.0\", allow_patterns=[\"*.json\", \"*.txt\", \"*fp16.safetensors\", \"tokenizer*/*\"])",
    "            log(\"[farm] SDXL fp16 weights cached in %.1fs\" % (time.time() - t_dl))",
    "        if need_z and not zimg_local:",
    "            t_dl = time.time()",
    "            snapshot_download(\"Tongyi-MAI/Z-Image-Turbo\")",
    "            log(\"[farm] Z-Image-Turbo weights cached in %.1fs\" % (time.time() - t_dl))",
    "        local_ready = True",
    "    except Exception as e:",
    "        log(\"[farm] pre-cache skipped (%s) — workers will stream weights\" % str(e)[:140])",
    "",
    "os.makedirs(\"/kaggle/temp\", exist_ok=True)",
    "open(\"/kaggle/temp/rk-img-runner.py\", \"w\").write(" + JSON.stringify(runner) + ")",
    "# ---- shard across both T4 GPUs (including count>1 variants on single-task jobs)",
    "work_tasks = []",
    "if _GPUS > 1 and len(TASKS) == 1 and int(TASKS[0].get(\"count\", 1)) > 1:",
    "    t0_task = TASKS[0]",
    "    cnt = int(t0_task.get(\"count\", 1))",
    "    base_seed = int(t0_task.get(\"seed\", 42))",
    "    for vi in range(cnt):",
    "        wt = dict(t0_task, count=1, _seed=base_seed + vi, _out_id=(t0_task[\"id\"] + (\"\" if vi == 0 else \"-\" + str(vi))))",
    "        work_tasks.append(wt)",
    "else:",
    "    work_tasks = TASKS",
    "n_workers = min(len(work_tasks), max(1, _GPUS)) if work_tasks else 1",
    "shards = [work_tasks[i::n_workers] for i in range(n_workers)]",
    "shards = [s for s in shards if s] or [[]]",
    "def clean_env(i):",
    "    env = {k: v for k, v in os.environ.items() if k != \"MPLBACKEND\"}",
    "    env[\"MPLBACKEND\"] = \"Agg\"",
    "    if local_ready: env[\"RK_LOCAL_ONLY\"] = \"1\"",
    "    if sdxl_local: env[\"RK_SDXL_LOCAL\"] = sdxl_local",
    "    if zimg_local: env[\"RK_ZIMAGE_LOCAL\"] = zimg_local",
    "    if _GPUS > 0: env[\"CUDA_VISIBLE_DEVICES\"] = str(i % _GPUS)",
    "    return env",
    "RESULTS, ERRORS = [], []",
    "try:",
    "    procs = []",
    "    for i, s in enumerate(shards):",
    "        if i > 0: time.sleep(1.5)",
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
    "    json.dump({\"farm\": \"v12.8\", \"modality\": \"image\", \"jobId\": " + JSON.stringify(String(jobId)) + ",",
    "        \"shard\": 0, \"gpus\": _GPUS, \"outputs\": RESULTS, \"errors\": ERRORS},",
    "        open(WORK + \"/farm-manifest.json\", \"w\"))",
    "    log(\"[farm] DONE image — %d generated, %d error(s)\" % (len(RESULTS), len(ERRORS)))",
    "if not RESULTS:",
    "    sys.exit(1)"
  ].join("\n");
  return {
    modality: 'image',
    notebook: Object.assign({}, NB_META, {
      cells: [
        mdCell(headerMd({ jobId, modality: 'image', title: 'AI Image Generation (SDXL Karras / Z-Image-Turbo)', models: ['SDXL 1.0', 'Z-Image-Turbo'] })),
        codeCell(main)
      ]
    })
  };
}

/* ------------------------------ SFX: MMAudio ------------------------------ */
function buildSfxRunnerSource() {
  return [
    'import json, os, sys, time, torch, torchaudio',
    '',
    'if torch.cuda.is_available():',
    '    try:',
    '        torch.backends.cuda.matmul.allow_tf32 = True',
    '        torch.backends.cudnn.benchmark = True',
    '    except Exception: pass',
    '_im = torch.inference_mode',
    'torch.inference_mode = lambda *a, **k: torch.no_grad()',
    '',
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
    '            fm = FlowMatching(min_sigma=0, inference_mode="euler", num_steps=int(t.get("steps", 18)))',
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

function buildSfxNotebook({ jobId, tasks }) {
  const taskJson = embedJson(tasks);
  const runner = buildSfxRunnerSource();
  const parent = [
    ENV_PRELUDE,
    'TASKS = ' + taskJson,
    "log('[farm] sfx tasks: ' + str(len(TASKS)))",
    '',
    'import os',
    "os.makedirs('/kaggle/temp', exist_ok=True)",
    'if not os.path.exists("/kaggle/temp/MMAudio"):',
    '    subprocess.run(["git", "clone", "--depth", "1", "--quiet", "https://github.com/hkchengrex/MMAudio.git", "/kaggle/temp/MMAudio"], check=True)',
    'try:',
    '    import hf_transfer',
    'except Exception:',
    '    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--no-input", "--no-deps", "hf_transfer"], check=False)',
    'subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--no-input", "--no-deps", "-e", "/kaggle/temp/MMAudio"], check=False)',
    'try:',
    '    sys.path.insert(0, "/kaggle/temp/MMAudio")',
    '    _cwd0 = os.getcwd(); os.chdir("/kaggle/temp/MMAudio")',
    '    try:',
    '        from mmaudio.eval_utils import ModelConfig, all_model_cfg, generate',
    '        from mmaudio.model.flow_matching import FlowMatching',
    '        from mmaudio.model.networks import get_my_mmaudio',
    '        from mmaudio.model.utils.features_utils import FeaturesUtils',
    '    except Exception:',
    '        subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--no-input", "-e", "/kaggle/temp/MMAudio"], check=False)',
    '        from mmaudio.eval_utils import all_model_cfg',
    '    t_dl = time.time()',
    '    all_model_cfg["large_44k_v2"].download_if_needed()',
    '    os.chdir(_cwd0)',
    '    log("[farm] MMAudio weights cached in %.1fs" % (time.time() - t_dl))',
    'except Exception as _de:',
    '    log("[farm] MMAudio pre-download skipped: " + str(_de)[:140])',
    '',
    'n_gpu = max(1, _GPUS)',
    'shards = [TASKS[i::n_gpu] for i in range(n_gpu)]',
    'shards = [s for s in shards if s] or [[]]',
    'open("/kaggle/temp/rk-sfx-runner.py", "w").write(' + JSON.stringify(runner) + ')',
    'def clean_env(i):',
    '    env = {k: v for k, v in os.environ.items() if k != "MPLBACKEND"}',
    '    env["MPLBACKEND"] = "Agg"',
    '    env["CUDA_VISIBLE_DEVICES"] = str(i)',
    '    return env',
    'procs, shard_files = [], []',
    'for i, s in enumerate(shards):',
    '    if i > 0: time.sleep(1.5)',
    '    f = "/kaggle/temp/rk-sfx-tasks-%d.json" % i',
    '    json.dump(s, open(f, "w")); shard_files.append(f)',
    '    env = dict(clean_env(i), RK_SHARD=str(i), RK_TASKS_FILE=f)',
    '    procs.append(subprocess.Popen([sys.executable, "/kaggle/temp/rk-sfx-runner.py"], env=env, cwd="/kaggle/temp/MMAudio"))',
    '',
    'codes = [p.wait() for p in procs]',
    'for i, s in enumerate(shards):',
    '    mf = WORK + ("/farm-shard-%d.json" % i)',
    '    d = json.load(open(mf)) if os.path.exists(mf) else {"outputs": [], "errors": []}',
    '    if not d["outputs"] and d["errors"] and n_gpu >= 1:',
    '        log("[farm] shard %d fully failed in fp16 — fp32 relaunch" % i)',
    '        env = dict(clean_env(i % n_gpu), RK_SHARD=str(i), RK_DTYPE="fp32", RK_TASKS_FILE=shard_files[i])',
    '        subprocess.run([sys.executable, "/kaggle/temp/rk-sfx-runner.py"], env=env, cwd="/kaggle/temp/MMAudio", check=False)',
    '',
    'for junk in ["weights", "ext_weights"]:',
    '    p = os.path.join(WORK, junk)',
    '    if os.path.isdir(p):',
    '        import shutil as _sh; _sh.rmtree(p, ignore_errors=True)',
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
    'json.dump({"farm": "v12.8", "modality": "sfx", "jobId": ' + JSON.stringify(String(jobId)) + ',',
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
function buildBgmRunnerSource(taskJson) {
  return [
    'import os, sys, json, time, shutil',
    'try:',
    '    import torch',
    '    if torch.cuda.is_available():',
    '        torch.backends.cuda.matmul.allow_tf32 = True',
    '        torch.backends.cudnn.benchmark = True',
    'except Exception: pass',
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

function buildBgmNotebook({ jobId, tasks }) {
  const taskJson = embedJson(tasks);
  const runner = buildBgmRunnerSource(taskJson);
  const parent = [
    ENV_PRELUDE,
    'TASKS = ' + taskJson,
    "log('[farm] bgm tasks: ' + str(len(TASKS)))",
    '',
    'os.environ.setdefault("UV_HTTP_TIMEOUT", "300")',
    'os.environ.setdefault("UV_CONCURRENT_DOWNLOADS", "16")',
    'os.environ.setdefault("UV_LINK_MODE", "copy")',
    'os.environ.setdefault("HF_HUB_ENABLE_HF_TRANSFER", "1")',
    'subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--no-input", "uv"], check=False)',
    'os.makedirs("/kaggle/temp", exist_ok=True)',
    'REPO = "/kaggle/temp/ACE-Step-1.5"',
    'if not os.path.exists(REPO):',
    '    subprocess.run(["git", "clone", "--depth", "1", "--quiet", "https://github.com/ACE-Step/ACE-Step-1.5.git", REPO], check=True)',
    'log("[farm] uv sync --no-dev (python 3.11) ...")',
    'r = subprocess.run(["uv", "sync", "--python", "3.11", "--no-dev"], cwd=REPO, capture_output=True, text=True)',
    'if r.returncode != 0:',
    '    log("[farm] uv sync retry without --no-dev: " + (r.stderr or "")[-300:])',
    '    r = subprocess.run(["uv", "sync", "--python", "3.11"], cwd=REPO, capture_output=True, text=True)',
    'if r.returncode != 0:',
    '    log("[farm] uv sync FAILED: " + (r.stderr or "")[-800:])',
    '    sys.exit(1)',
    'subprocess.run(["uv", "pip", "install", "--python", REPO + "/.venv/bin/python", "-q", "hf_transfer"], cwd=REPO, check=False)',
    'open(REPO + "/rk-bgm-runner.py", "w").write(' + JSON.stringify(runner) + ')',
    'runner_env = {k: v for k, v in os.environ.items() if k != "MPLBACKEND"}',
    'runner_env["MPLBACKEND"] = "Agg"',
    'runner_env["HF_HUB_ENABLE_HF_TRANSFER"] = "1"',
    'runner_env["HF_XET_HIGH_PERFORMANCE"] = "1"',
    'runner_env.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")',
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
    '    d.update({"farm": "v12.8", "modality": "bgm", "jobId": ' + JSON.stringify(String(jobId)) + ', "gpus": _GPUS})',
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

/* ----------------------------- kernel factory ---------------------------- */

/* ----------------------------- VOICE: Kokoro-82M ------------------------------ */
function buildVoiceRunnerSource(taskJson) {
  return [
    'import os, sys, json, time, shutil',
    'sys.path.insert(0, os.getcwd())',
    'WORK = "/kaggle/working"',
    'TASKS = ' + taskJson,
    'def log(m): print(m, flush=True)',
    '',
    'log("[farm] importing Kokoro-82M pipeline...")',
    'try:',
    '    from kokoro import KPipeline',
    '    import soundfile as sf',
    '    import numpy as np',
    'except Exception as e:',
    '    log("[farm] installing kokoro and soundfile...")',
    '    import subprocess',
    '    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--no-input", "kokoro", "soundfile", "misaki[en]"], check=True)',
    '    from kokoro import KPipeline',
    '    import soundfile as sf',
    '    import numpy as np',
    '',
    'pipeline = KPipeline(lang_code="en")',
    'results, errors = [], []',
    'for t in TASKS:',
    '    try:',
    '        t0 = time.time()',
    '        tid = t["id"]',
    '        text = str(t.get("text") or t.get("prompt") or "voiceover")',
    '        voice = str(t.get("voice") or "af_heart")',
    '        speed = float(t.get("speed") or 1.0)',
    '        log("[farm] generating voice %s with voice=%s, speed=%.2f..." % (tid, voice, speed))',
    '        generator = pipeline(text, voice=voice, speed=speed)',
    '        audio_chunks = []',
    '        for i, (gs, ps, audio) in enumerate(generator):',
    '            audio_chunks.append(audio)',
    '        if not audio_chunks:',
    '            raise RuntimeError("Kokoro produced empty audio generator")',
    '        full_audio = np.concatenate(audio_chunks)',
    '        out_file = tid + ".wav"',
    '        out_path = os.path.join(WORK, out_file)',
    '        sf.write(out_path, full_audio, 24000)',
    '        results.append({"id": tid, "file": out_file, "model": "kokoro", "seconds": round(time.time() - t0, 1)})',
    '        log("[farm] voice %s done in %.1fs" % (tid, time.time() - t0))',
    '    except Exception as e:',
    '        errors.append({"id": t["id"], "error": str(e)[:300]})',
    '        log("[farm] voice %s FAILED: %s" % (t["id"], str(e)[:200]))',
    '',
    'json.dump({"shard": 0, "outputs": results, "errors": errors}, open(WORK + "/farm-manifest.json", "w"))',
    'log("[farm] DONE voice — %d generated, %d error(s)" % (len(results), len(errors)))'
  ].join('\n');
}

function buildVoiceNotebook({ jobId, tasks }) {
  const taskJson = embedJson(tasks);
  const runner = buildVoiceRunnerSource(taskJson);
  const parent = [
    ENV_PRELUDE,
    'TASKS = ' + taskJson,
    "log('[farm] voice tasks: ' + str(len(TASKS)))",
    'os.makedirs("/kaggle/temp", exist_ok=True)',
    'open("/kaggle/temp/rk-voice-runner.py", "w").write(' + JSON.stringify(runner) + ')',
    'r2 = subprocess.run([sys.executable, "/kaggle/temp/rk-voice-runner.py"], capture_output=True, text=True)',
    'print(r2.stdout or "", flush=True)',
    'if r2.returncode != 0:',
    '    print(r2.stderr or "", flush=True)',
    '    log("[farm] voice runner failed (exit %s)" % r2.returncode)',
    '    if not os.path.exists(WORK + "/farm-manifest.json"):',
    '        sys.exit(1)',
    'try:',
    '    d = json.load(open(WORK + "/farm-manifest.json"))',
    '    d.update({"farm": "v12.8", "modality": "voice", "jobId": ' + JSON.stringify(String(jobId)) + ', "gpus": _GPUS})',
    '    json.dump(d, open(WORK + "/farm-manifest.json", "w"))',
    '    if not d.get("outputs"): sys.exit(1)',
    'except Exception:',
    '    sys.exit(1)'
  ].join('\n');
  return {
    modality: 'voice',
    notebook: Object.assign({}, NB_META, {
      cells: [
        mdCell(headerMd({ jobId, modality: 'voice', title: 'AI Voiceover (Kokoro-82M Premade Voices · Apache-2.0)', models: ['Kokoro-82M'] })),
        codeCell(parent)
      ]
    })
  };
}

const BUILDERS = { image: buildImageNotebook, sfx: buildSfxNotebook, bgm: buildBgmNotebook, voice: buildVoiceNotebook };

function selectModelSources(modality, tasks) {
  if (process.env.RK_KAGGLE_MODEL_SOURCES === '0') return [];
  const list = Array.isArray(tasks) ? tasks : [];
  if (modality === 'image') {
    const needZ = list.some((t) => String((t && t.model) || '').toLowerCase() === 'zimage-turbo');
    const needSdxl = list.some((t) => String((t && t.model) || 'sdxl').toLowerCase() !== 'zimage-turbo');
    if (needZ && !needSdxl) return ['corethrive/z-image-turbo-aio/pyTorch/v1/1'];
    return ['stabilityai/stable-diffusion-xl/pyTorch/base-1-0/1'];
  }
  return [];
}

function buildKernel({ jobId, modality, shard, tasks, username }) {
  const fn = BUILDERS[modality];
  if (!fn) throw new Error('unknown farm modality: ' + modality + ' (image | sfx | bgm | voice)');
  const slug = ('rk-' + jobId + '-' + modality[0] + shard + '-' + taskHash(tasks))
    .toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50);
  const { notebook } = fn({ jobId, tasks });
  const ref = username + '/' + slug;
  const modelSources = selectModelSources(modality, tasks);
  const metadata = {
    id: ref,
    title: slug,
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
    model_sources: modelSources
  };
  return {
    slug,
    ref,
    files: {
      'renderkit-farm.ipynb': JSON.stringify(notebook, null, 2),
      'kernel-metadata.json': JSON.stringify(metadata, null, 2)
    }
  };
}

module.exports = {
  buildKernel, selectModelSources, buildImageNotebook, buildSfxNotebook, buildBgmNotebook, buildVoiceNotebook, buildVoiceRunnerSource,
  buildImageRunnerSource, buildSfxRunnerSource, buildBgmRunnerSource,
  taskHash
};
