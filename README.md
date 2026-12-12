# RenderKit v12.8 — Zero-Install AI-Agent & Creator Cloud Video Studio · GitHub Actions + Kaggle T4 x2 GPU Farm (armed)

> **v12.8 release**: **KAGGLE FARM SPEED STACK** — **mounted Kaggle SDXL & Z-Image weights** (`model_sources` mounts `/kaggle/input/models/stabilityai/stable-diffusion-xl/pytorch/base-1-0/1` locally at 0s HF download, falling back to `hf_transfer` only when unmounted) · **content-addressed cross-job farm cache** (`farm/cache.js` checks `.rk-cache/farm/` + `rk-farm-cache` GitHub Release before pushing any kernel — repeat prompts/seeds resolve in **<1s** with zero GPU wait) · **T4 GPU optimizations** (removed upfront attention-slicing bottleneck on 16 GB T4, enabled TF32 + cuDNN benchmark, added `sdxl-fast` 14-step preset, dual-GPU variant sharding for `count > 1`) · **faster orchestration** (skip redundant pre-push probes, 5s polling, progressive 15s→30s→60s session backoff, clean `cancelKernel` metadata).

> **v12.7 release**: **THE WARM HOST IS LIVE + THE KAGGLE FARM HONESTLY FIXED** — **~1-3s previews for every agent**: the deployed relay now answers POST /v1/preview INLINE through a persistent-Chromium warm host on a free InstaBox machine (`Dockerfile.preview-slim` — ~3 GB, fits the 20 GiB free-tier disk where the >10 GB runner image never could; `scripts/instabox-setup.mjs` provisions it in one command) · **wake-on-demand**: free-tier machines auto-pause after 30 idle min and stop at the run cap — the relay now WAKES them (`/start`, Idempotency-Key header — its absence was a silent 400) before falling back to the ~90s Actions path: running ≈ 3s, paused ≈ 10s, stopped ≈ 15s, measured end-to-end · **the Kaggle kernel-ref bug that quietly killed the GPU farm**: SaveKernel answers `/code/<owner>/<slug>`, the old normalizer produced the garbage ref `code/<owner>`, every kernel poll 404'd and all modality work degraded to keyless fallbacks while looking "rendered" — `normalizeRef()` now strips the domain/slashes/`code|kernels` prefix/query (8-shape regression test) and `runKernel` re-polls the original metadata ref before declaring a kernel vanished · warm-host frames fixed everywhere they were decoded (Studio cloud-frames button, `rk.mjs`, `rk.py` — the inline `{t,jpgB64}` shape and the Pages `{t,url}` shape now both work, and both CLIs use the inline fast path) · `rk lint` no longer flags kinetic text as static holds (it read `style.kinetic` and missed the top-level `kinetic`).

> **v12.6 release**: **THE SPEED STACK, FULLY WIRED** — **~1-3s previews** via the warm preview host (`RK_PREVIEW_URL`: one persistent-Chromium machine running `engine/preview-server.js`, e.g. free InstaBox via `scripts/instabox-setup.mjs`; the relay proxies `POST /v1/preview` there and returns frames INLINE — the ~90s Actions path stays as the automatic fallback, results cached in KV for polling) · **release-cap-aware capture** (jobs whose CRF-10 master would exceed the 1.5 GB cap now capture ONCE at the delivery bitrate — the stitch re-encode pass is GONE and chunk artifacts shrink ~4x) · **bounded-parallel release uploads** (4 streams instead of 1) · `scripts/instabox-setup.mjs` — one command provisions the entire warm host (create machine -> docker build from the runner image -> publish port -> snapshot -> verify) · **relay keyed tier** (`x-relay-key` unlocks farm jobs; a missing key keeps the anonymous tier, a wrong key is a 401 — the tokenless path never breaks) · **always-20 fan-out** (every >=120s job drives the full 20-runner farm — a 3-min reel = 20 x 9s chunks) · **render time counted** (done/, progress/, the relay API, `rk watch` and the Jobs tab all carry renderSec wall-clock + realtimeX) · **the panel is fully connected** (relayUrl configured: tokenless submit, cloud frames button, SSE watch, live relay tier in Settings + the API hub).

> **v12 release**: **THE AGENT FAST PATH** — a zero-token submit relay (per-IP rate limits, farm gate, KV-backed counters) · static job indexes (Jobs tab: ~123 API calls -> ~1, zero 403 storms, full 160+ job history) · `rk.mjs`/`rk.py` zero-dependency CLI (validate · preview · submit · watch · get · doctor, --json, exit-code contract 0/2/3/4/5) · **~90s previews** (`rk preview` -> 3-12 frames on Pages) · **always-20 parallelism** (auto-chunk >=120s, ~60s/chunk) · **slice-aware speech** (each of the 20 runners speaks ONLY its window — the script is synthesized once fleet-wide, not 20x) · **screencast capture** (compositor JPEG push + per-encoder thread pinning + canvasShot fast path) · **-c:v copy chunk stitches** for transform-free jobs · sandboxed preview iframes (PAT can never be read by scene HTML) · SSRF-guarded fetches (safeFetch everywhere) · done/ 30-day archiving.

## Benchmark (v12.4 — measured on the 20-runner farm)

| Job | v11 wall clock | v12 wall clock | Notes |
|---|---|---|---|
| 30s finance reel (1080p, VO + captions) | ~4.8 min | **_to measure_** | flagship class |
| **240s chunked smoke** (4 chunks, Kokoro VO + captions + QA) | n/a (v11 had the 20x TTS waste) | **9:00 measured** — claim-to-release, 13.3fps/runner screencast, `-c:v copy` stitch in 19s | `rk-v124-smoke-chunked`, run #158 |
| 60s reel | ~6.6 min | **_to measure_** | |
| 10-min documentary | ~78 min (8.0x realtime) | **_to measure_** | gw-doc-goldwindow class |
| **100-min bench** (`examples/bench-100min.json`, 60-circle scene) | 3-5 h (est.; v11 ran the full script TTS 20x) | **38.6 min measured** (18:11:13Z claim → 18:49:49Z done, run #161) — 2.6x realtime: ~27 min capture (20 parallel chunks, heavy scene) + 8 min audio mastering (`-c:v copy` stitch, encode 477s) + publish. Stitch log: `slice-aware chunk-audio merge: 20 chunk(s) -> 296 word(s), 84 caption(s)` | THE benchmark — rerun with a fresh id; light scenes project to ~15-16 min (the 240s smoke ran at 27x realtime). NOTE: v12.5 re-encoded a capped delivery copy at stitch; v12.6 captures at that bitrate directly (1,676 kbps for the 100-min class — byte-identical budget), so the concat fits the cap with ZERO second-pass encode and ~4x smaller chunk transfers |

Measurement protocol: queue the job, wall-clock from `claim` (progress/<id>.json) to the stitched release; the farm always fans out to 20 parallel runners. Long-form v12 numbers rely on slice-aware speech (the script is synthesized once fleet-wide, not 20x — verified in the smoke run's chunk logs) + screencast capture + `-c:v copy` stitch. Capture is content-bound: light canvas scenes sustain ~13fps/runner (the 240s smoke rendered at 27x realtime); the 100-min bench fixture deliberately draws a heavier scene (~60 shapes + two text layers per frame) — its number is a conservative floor, not the fleet ceiling.

> **AI AGENTS — DO NOT INSTALL OR DOWNLOAD ANYTHING ON YOUR SANDBOX.**
> Open **https://coreselfmastery.github.io/renderkit/** or drop one JSON into `queue/<id>.json` — RenderKit runs **Kokoro TTS (54 neural voices)**, **WhisperX**, **faster-whisper**, **Silero VAD**, headless Chromium/Playwright, WebGL/Three.js, `rembg`, and FFmpeg entirely in the cloud — **and the v9 Kaggle GPU Farm renders real AI media on free T4 x2 kernels**: **Z-Image-Turbo** images, **MMAudio** SFX, **ACE-Step v1.5** music and **ZONOS3** voice clones, auto-pushed per job. Zero templates, zero local installs, unlimited creative freedom, any canvas `width x height`, and up to **4 hours** per video.
>
> **v11 release**: **ALL 90 AUDIT FINDINGS FIXED + FINANCE REELS PACK** — timeline text flow (the "vertical word tower"), time-inverted exit animations, z-order for every track type, counter formats, 13 transition fixes, standard easing names (outCubic/inOutQuad/…, unknown names warn), rk.bpm/beats/downbeats/silences top-level, string-duration NaN poison (job.duration normalized), true 4-hour capture, chunked-slice completeness + stitch capture spec, real kokoro:multi speaker synthesis, BPM octave-fold fix, ducked-BGM loop (music no longer dies after one pass), kenBurns framerate sync, CSS-animation pause (deterministic frames), LUFS + frame-count QA gates, claim/runId atomicity (no double renders), PAT & Kaggle token REMOVED from the repo (KAGGLE_API_TOKEN + RK_DISPATCH_TOKEN repo secrets, zero-fallback retries re-dispatch instantly), preview parity (seed/vars/words/sfx + timeline audio), Jobs-tab API budget (~150 calls -> ~1), gallery 1000 releases, XSS fix, fork-aware storage, and the flagship **30s finance reel** (rendered, QA-passed, vision-certified 8.5/10) plus a 60s formula template — examples/finance-reel-*.json.

> **v9 release**: **KAGGLE GPU FARM** — write `ai:` / `gen:` / `clone:` sources (or a `farm{}` block) and RenderKit **generates a fresh Kaggle notebook per job** (never preset), pushes it with the Kaggle API, runs it on **free T4 x2** — both GPUs via `device_map="balanced"`, fp16, all vCPUs, private + internet — polls, and maps outputs straight back into the video: **Z-Image-Turbo** (Apache-2.0, top-ranked open image model, 8-step turbo, EN/CN text-in-image) · **MMAudio** (MIT, CVPR-2025 SFX) · **ACE-Step v1.5 turbo** (MIT, minutes-long instrumental/vocal music) · **ZONOS3-Mini** (Apache-2.0, zero-shot voice cloning, WhisperX re-aligned). Parallel kernels (default 3, up to 16), unlimited notebooks, chunk-dedup, auto-retry — and **without credentials every farm task still renders via keyless fallbacks** (pollinations / synth SFX / synth BGM / Kokoro), so jobs ALWAYS work ·
> **v10 release**: **FARM ARMED IN-REPO + 4 SEPARATE NOTEBOOKS + FULL-LENGTH AGENT VIDEOS** — the `KAGGLE_API_TOKEN` repo secret carries a Kaggle **API token** (KGAT_ format), so `ai:`/`gen:`/`clone:` sources render on real T4 x2 kernels with **zero setup** for any AI agent; **one separate notebook per modality (image/sfx/bgm/voice — up to 4 pushed & polled in parallel**, default `farm.parallel` = 4); **critical fix**: kernel titles now resolve to their metadata slug (v9 polled the wrong ref — kernels always "vanished after push" and silently fell back to keyless; verified against live Kaggle); the local builder now parses full duration grammar (`1 min`, `2 minutes`, `1:30`, `3m30s`, hours) with a **60s full-video default and 10-minute cap + auto chunk fan-out ≥ 4 min** — agents make complete full-length videos, not 20-30s clips; **live progress everywhere** (capture milestones every 10% + live Kaggle kernel notes + ETA on the Jobs tab, plus a header Actions popover); **Studio "Human edit" panel** — every text, VO script and BGM mix editable in one place; premium v10 GUI pass (glass header, layered cards, animated progress bars, gallery/agent/llms refresh) ·
> **v9 speech**: **Kokoro TTS** (54 neural voices across 9 languages, dual-voice blending `kokoro:af_heart:0.65+am_michael:0.35@1.05:...`, multi-speaker dialogue, full Voice Studio UI) · **WhisperX** wav2vec2 millisecond word-level alignment (`job.words[]` + auto Hormozi/karaoke captions) · **faster-whisper** CPU `int8` transcription for uploaded audio & video tracks · **Silero VAD** speech/silence maps (`rk.isSpeaking(t)`, `rk.speechSegmentAt(t)`) + **auto-jumpcut silence trimming** (`speech.vadCut`) · **Custom `width × height` canvas** + `3:4` & `2:1` aspects + **4-hour max duration (14,400s)** + adaptive long-clip filmstrips.
>
> **v8 release**: CapCut-style interactive canvas stage gizmo (drag/resize/rotate/snap/inline-edit) · 17 built-in vector stickers & overlays (`subscribe`, `lower-third`, `callout`, `progress-bar`, arrows, badges) · per-track keyframes (`x/y/scale/rotate/opacity` + `spring` easing) · Hormozi & karaoke viral captions · `whip` / `rgbSplit` / `blur` / `circleOpen` transitions · all-rounder AI agent patch actions (`rkaction` `add_track`/`update_track`/`add_keyframe`/`viral_polish`) · zero-queue parallel execution + Live GitHub Actions monitor HUD · `engine.chunked` lowered to `>= 120s` + VO `podcast`/`studio` FX.

> **v6 release**: built-in keyless AI director · stock FOOTAGE search (wikimedia) · tts: voiceovers in any language ·
> GitHub repo storage for uploads · visual timeline editor (drag/trim/drop + AI edits) · long-video timestamp frame grabs ·
> gallery with 4 view modes (thumbs/carousel/banner) + real fullscreen · mobile-ready UI · viral/code thumbnail styles ·
> Python/WASM scene support (examples/py-scene.json) · wikimedia stock source in the engine.

> **v5 release**: fixed audio-reactive bridge (window.renderkit.audio never returns 0 again),
> multi-BGM chapters with end/crossfade + corrected fadeIn timing, word-level kinetic captions
> (words[] + hormozi-pop/karaoke-fill/highlight-pill/typewriter/blur-reveal), 90+ baked studio
> foley sounds (sfx://whoosh-whip), layer FX (blendMode/chromaKey/kenBurns/keyframes/speed),
> rk.shader GLSL + rk.camera + rk.rig + rk.spectrum(16-band) + rk.palette, true subframe
> shutter blur, draft 540p previews, deterministic job.seed, lookahead BGM ducking, HEVC/ProRes,
> automated QA gate + contact-sheet, R2/S3 mirrors + HMAC webhooks, multi-runner chunked
> long-form, gallery hover-to-preview, docs/llms.txt agent spec + zero-token Worker relay.

Write **any** creative code (HTML / CSS / Canvas / WebGL / Three.js / GSAP / Lottie / your own shaders), submit a job JSON, and free GitHub runners render it into a finished, mastered MP4 — or, as of **v7**, a set of designed **PNG/JPG graphics** (thumbnail / banner / logo / carousel / post / story) — then auto-publish it as a **public, tokenless download** that lands in the **Gallery**.

**v4 headline changes:**

| Area | What changed |
|---|---|
| Gallery | `docs/gallery.html` — every video ever made, in **Vertical Reels (9:16)** and **Horizontal (16:9)** shelves (+ square/other), play in a lightbox straight from the release CDN, one-click download, search/filter/sort/stats |
| Zero setup | The access key is **preset** (embedded obfuscated, sent only to `api.github.com`) — anyone can open the site and press Render. No GitHub screen, no token pasting |
| Speed | Piped capture (0 disk frame writes instead of 900), per-worker FFmpeg encoders, **per-job Release publish inside the worker**, milestone-throttled progress commits, optional pre-baked runner image (`ghcr.io/<owner>/renderkit-v4`) |
| Fail-fast | 3-frame **preflight smoke check** before the burn: page errors, blank frames and crash diagnostics in <2s |
| Determinism | `Math.random` is frame-seeded — parallel workers produce identical random sequences, no seams. Plus the `window.rk` runtime: `rand`, `noise2d`, `spring`, `seq`, `keyframes`, `timeMap`, `ease.*` |
| Audio-reactive | `window.renderkit.audio.energy/bass/mid/high/beat(t)` — a real DSP pass over the mixed track, 100% deterministic. Procedural page audio via `window.renderkitAudio()` (OfflineAudioContext → auto-mixed) |
| Finishing | -14 LUFS loudnorm mastering, `output.lut` film grades (`.cube` or named looks), `output.motionBlur` tmix shutter blur, `output.seamlessLoop` tail crossfade, `output.stems` (srt/vtt/wav) |
| Formats | Alpha output (`output.transparent` → VP9 yuva420p WebM / ProRes 4444 MOV), arbitrary `width`×`height`, 4:5 / 21:9 / 2:1 aspects, `supersample: 2` Lanczos, `mov` format |
| SFX/BGM | 31 synthesized SFX + 3 BGM beds (keyless, offline, deterministic), stereo pan + pitch per cue, autoSFX per word/caption, VO ducking |
| Multi-aspect | `output.aspects: ["16:9","9:16"]` — one responsive scene renders several crops in one job |
| Webhooks | `job.webhook` gets `{id, status, mp4Url, thumbUrls, srtUrl, renderSeconds}` the moment the release is ready |
| Git hygiene | `done/<id>.json` records metadata + release URLs with heavy inline `html` stripped — clones stay fast after 1000+ scenes |

---

## Quickstart (human)

1. Open the **Studio**: https://coreselfmastery.github.io/renderkit/
2. Pick an example or build a timeline in the **Studio** tab — the preview runs the exact same virtual clock the farm uses. Need a **thumbnail / banner / logo / Instagram post / carousel** instead? Open the **Design** tab, set your **Brand Kit**, and generate.
3. Press **▶ Render**. The preset key commits `queue/<id>.json` and dispatches the workflow automatically — you just watch the live progress bar (stage, %, frames, minutes).
4. When it finishes: the video (or the PNG/JPG graphic set) auto-publishes as a public GitHub Release and appears in the **Gallery** — play it and download it from there (permanent URL, no auth ever).

## Quickstart (agent / CLI)

```bash
# submit any job file straight to the queue
curl -X PUT \
  -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/OWNER/REPO/contents/queue/my-job.json \
  -d '{"message":"renderkit: queue my-job","content":"<base64 job json>"}'
# then trigger the sweep (optional — a 30-min safety sweep also picks jobs up)
curl -X POST -H "Authorization: Bearer $TOKEN" \
  https://api.github.com/repos/OWNER/REPO/dispatches \
  -d '{"event_type":"renderkit-render"}'
# poll progress (public, tokenless)
curl https://raw.githubusercontent.com/OWNER/REPO/main/progress/my-job.json
# done — permanent public download
curl -LO https://github.com/OWNER/REPO/releases/download/rk-my-job/my-job.mp4
```

## The v9 Kaggle GPU Farm (T4 x2 · auto-notebooks)

The farm is the quality engine for AI media: **best-per-license models researched 2026-12, verified against a 16 GB T4** (fp16, both GPUs, all vCPUs):

| Modality | Model | License | Why it wins on T4 x2 |
|---|---|---|---|
| Image | **SDXL Base 1.0** (Stability AI) — v10 default | Open RAIL++-M | **T4-verified end-to-end**: exact 1920×1080 frames in ~78 s on Kaggle T4 x2 with vae tiling, zero failures · **Z-Image-Turbo** (Apache-2.0, 6B DiT) is opt-in `model:"zimage-turbo"` — its full-size inference needs 16–20 GB, so on a 14.6 GB T4 it runs bf16+cpu-offload at a capped canvas, upscaled to your exact W×H |
| SFX | **MMAudio large_44k_v2** (CVPR 2025) | MIT | Best open text-to-audio: 44.1 kHz, ~2 GB weights, seconds per effect, one process per GPU |
| BGM | **ACE-Step v1.5 turbo** (2B DiT + 0.6B LM) | MIT + open weights | Strongest open music model: minutes-long instrumental beds or full songs at 8 steps, <4 GB, isolated uv env |
| Voice | **ZONOS3-Mini** (0.9B MoE) | Apache-2.0 | Best permissive zero-shot voice cloning from a 5-10 s reference clip; **Kokoro-82M** remains the default 54-voice TTS on the CPU runner |

Rejected as defaults (ranked higher somewhere but failed license/hardware): FLUX.1-dev & Qwen-Image (non-commercial / research licenses), MusicGen (CC-BY-NC + 30 s + 16 GB), F5-TTS/XTTS/Breeze (non-commercial weights), Stable Audio Open (community license + 47 s), YuE (>16 GB). Full reasoning in the **Farm tab** and `docs/llms.txt`.

### How it runs

1. Job hits `queue/<id>.json` → the render workflow's new **farm stage** scans every surface: `assets[].url "ai:<prompt>"`, `layers[].src "ai:"`, timeline `gen{engine:"kaggle"}`, `audio.sfx/bgm[].src "gen:<prompt>"`, `audio.vo[].src "clone:<text>@<ref-url>"`, plus explicit `farm.images/sfx/bgm/voice[]` tasks.
2. Tasks shard per modality (image≤3 · sfx≤4 · bgm=1 · voice≤3 per kernel) → **`farm/notebooks.js` writes a fresh `.ipynb` + `kernel-metadata.json`** into the job dir → `kaggle kernels push --accelerator NvidiaTeslaT4` (auto-run, private, internet on).
3. The pool runs up to `farm.parallel` (default 2 — Kaggle's free tier allows ~2 concurrent GPU sessions; going higher just queues with backoff) kernels concurrently — unlimited notebooks queue behind it; session limits are waited out with 120 s backoff; kernels retry once on failure; chunked long-form jobs **dedupe kernels by task hash** (slices reuse one kernel's outputs).
4. `farm-manifest.json` + outputs download back, map into the job (image outputs register as assets), and the normal engine pipeline takes over: synth → WhisperX speech → timeline → capture → compose → QA → Release.
5. **No `KAGGLE_USERNAME` + `KAGGLE_KEY` secrets? Zero breakage** — every task falls back to keyless paths (pollinations images, keyword-mapped synth SFX, mood-mapped synth BGM beds, Kokoro default voice) with clear warnings. Jobs without farm sources never touch the farm at all.

### Arming it (already armed — v10 ships in-repo credentials)

`farm/kaggle.json` (committed) carries `{ username, token: "KGAT_…" }`, so the farm is live for every AI agent and the GUI out of the box. Replace it with your own token to re-arm under your account:

```jsonc
// farm/kaggle.json — any ONE source arms the farm:
{ "username": "<your-kaggle-username>", "token": "KGAT_<your-api-token>" }
```

Other credential sources (in priority order — any one works):
`KAGGLE_API_TOKEN` env / repo secret (new-style API token, beats the file; username auto-resolved via the CLI) · `RK_KAGGLE_USERNAME` + `RK_KAGGLE_KEY` env · `KAGGLE_USERNAME` + `KAGGLE_KEY` env/secrets · `farm/kaggle.json` · `~/.kaggle/kaggle.json`. Bypass the in-repo file for keyless runs: `RK_KAGGLE_JSON=0`. Farm unit tests: `node farm/test-farm.js` (also in CI).

```bash
# create your own token: kaggle.com -> Settings -> API Tokens -> Create Token
# optional repo secret (overrides the file):
KAGGLE_API_TOKEN = KGAT_xxxxxxxxxxxxxxxx
```

The **Agent tab** in the GUI (and `docs/agent.html`) is an agentic console with local commands (`/build`, `/timeline`, `/sfx`, `/gen`, `/submit`, `/progress`, `/done`) — no AI endpoint needed.

---

## The v4 job JSON

```jsonc
{
  "id": "rk-anything-unique",
  "notes": "shows as the gallery/release title",
  "duration": "1:30",                  // 0.5..14400s (up to 4 hours): "90", "1m30s", "2m 30s"…
  "html": "<!doctype html>… your scene …",   // or htmlUrl, or timeline
  "background": "#000000",
  "output": {
    "aspect": "16:9",                  // 16:9 | 9:16 | 1:1 | 4:5 | 3:4 | 21:9 | 2:1
    "width": 1080, "height": 1350,     // …or arbitrary custom canvas (16..7680)
    "resolution": "1080p",             // 1080p | 4k (with aspect) — ignored for custom
    "fps": 30,                         // 24 | 30 | 60
    "format": "mp4",                   // mp4 | webm | gif | mov
    "transparent": true,               // alpha — requires webm (VP9 yuva420p) or mov (ProRes 4444)
    "supersample": 2,                  // render 2x, Lanczos downscale (razor text)
    "motionBlur": 6,                   // tmix shutter frames (4 | 8 …)
    "lut": "kodak-2383",               // kodak-2383 | teal-orange | noir | bleach-bypass | warm-vintage | cyberpunk | https://…/x.cube
    "loudnorm": true,                  // default: -14 LUFS / -1.5 dBTP mastering
    "seamlessLoop": 0.4,               // tail crossfaded into head — infinite loops
    "stems": true,                     // export .srt + .vtt + audio-mix.wav
    "aspects": ["16:9", "9:16"],       // optional multi-crop from one responsive scene
    "thumbnails": { "count": 4, "style": "bold", "title": "THUMB" },
    "crf": 18, "jpegQuality": 92
  },
  "vars": { "ticker": "$RK", "score": 42 },   // read via window.renderkit.vars — batch personalization
  "audio": {
    "vo":  [{ "src": "kokoro:af_heart:0.65+am_michael:0.35:Zero sandbox installs.", "start": 0 }],
    "bgm": [{ "src": "bgm:dark", "volume": 0.3 }],
    "sfx": [{ "src": "sfx:whoosh", "at": 2.4, "pan": -0.8, "pitch": 1.15 }],
    "autoSfx": { "src": "sfx:tick", "per": "word", "volume": 0.5 },
    "duck": { "enabled": true, "ratio": 8, "threshold": 0.02 }
  },
  "captions":   [{ "start": 0.4, "end": 2.6, "text": "burned-in captions" }],
  "captionsStyle": { "position": "bottom", "size": 0.05 },
  "layers":     [{ "type": "video", "src": "https://…/broll.mp4", "start": 0, "end": 4 }],
  "assets":     [{ "id": "logo", "url": "https://…/logo.png", "edit": { "removeBg": true } }],
  "watermark":  { "text": "© me", "position": "bottom-right" },
  "webhook":    "https://…/done-hook",   // POSTed when the release is ready
  "engine":     { "workers": 4, "pipe": true, "skipPreflight": false }
}
```

Full v3 capabilities (timeline JSON with camera/parallax/kinetic type/counters/transitions, stock+AI image search, removeBg, ImageMagick edits, Drive publish) are all still here — see the **Guide** tab and `schema/renderkit-job.schema.json`.

## The v7 graphic job JSON (thumbnails · banners · logos · carousels · posts)

```jsonc
{
  "id": "rk-my-thumbnail",
  "notes": "design · thumbnail — MY BIG TITLE",
  "output": {
    "kind": "graphic",          // "graphic" = still images instead of video
    "width": 1280, "height": 720,   // exact canvas: thumbnail 1280x720 · banner 1920x640 ·
                                    // logo 1024/512 square · IG post 1080x1080 · carousel/portrait
                                    // 1080x1350 · story 1080x1920 · X header 1500x500
    "fps": 30,
    "format": "png",             // png (alpha for logos) | jpg
    "transparent": true          // alpha PNG — logo cutouts
  },
  "graphic": { "slides": 3 },     // carousel: 1..10 slides (or times: [0.2, 0.7, 1.2])
  "duration": 1.5,               // slides * 0.5 — the slide switch clock
  "html": "<!doctype html>… STATIC design …",   // full document; mark slide divs
                                    // data-slide="0..2" for carousels — the engine
                                    // switches them on the virtual clock
  "background": "#000000",
  "settleMs": 400
}
```

The **Design tab** in the GUI builds these end-to-end: type presets, ✦ AI generate (keyless, brand-aware) or ⚡ deterministic code templates (viral/bold/neon/clean/dark/code styles), live preview at the exact size, then Render — the finished PNG/JPGs auto-publish as release assets and show up in the gallery as real image releases.

---

## Inside the page — the deterministic runtime

Every page runs under a virtual clock; render time is stepped frame-by-frame, identical in the preview and on the farm.

```js
// time & scene data
window.renderkit.time()            // current virtual seconds
window.renderkit.vars               // your job.vars
window.renderkit.viewport           // { w, h, isPortrait } — multi-aspect aware

// v4 deterministic helpers (Math.random is frame-seeded automatically!)
rk.rand(0, 1)                       // deterministic random
rk.noise2d(x, y)                    // 2D simplex noise
rk.spring(t, { stiffness: 170, damping: 26 })   // analytical physics
rk.seq(t, 0, 6)                     // clamped 0..1 chapter progress
rk.keyframes(t, [{ t: 0, c: '#000' }, { t: 10, c: '#fff' }])
rk.timeMap(fn)                      // speed ramps / whip cuts
rk.ease.backOut, rk.ease.elasticOut // easing curves

// v4 audio-reactive bridge (real DSP over the mixed track)
window.renderkit.audio.energy(t)   // 0..1.2 RMS loudness
window.renderkit.audio.bass(t)     // 20–160 Hz envelope
window.renderkit.audio.mid(t), .high(t)
window.renderkit.audio.beat(t)     // 1 on beat frames
```

Procedural WebAudio (synths/chords generated *inside* the page) is captured via an optional hook and mixed automatically:

```js
window.renderkitAudio = async (duration, sampleRate) => {
  const ctx = new OfflineAudioContext(2, duration * sampleRate, sampleRate);
  // …build your synth…
  return await ctx.startRendering();    // an AudioBuffer
};
```

Lottie rigs are frame-bound automatically (`goToAndStop(t * fps)`), Three.js/GSAP/D3 resolve from pinned local copies when running on the baked runner image.

---

## Speed design (why v4 renders faster)

- **Piped capture** — each parallel Chromium worker streams JPEG buffers straight into its own FFmpeg (`image2pipe → H.264` segment). Zero intermediate frame files; encoding overlaps capture.
- **Per-job Release publish** — each matrix worker uploads its own GitHub Release the moment its MP4 exists. No end-of-run 90-second finalize bottleneck; `release.downloads` is populated by the job itself.
- **Milestone progress commits** — `progress/<id>.json` remote PUTs only at 25/50/75% + stage changes; 20 parallel runners no longer fight over git push locks.
- **Pre-baked runner image** — `docker build -f Dockerfile.runner` → `ghcr.io/<owner>/renderkit-v5:main`. Chromium + Node + ffmpeg + ImageMagick + engine deps + top fonts + three/gsap/d3 baked in; runner startup ~5s instead of ~60s of installs. `render.yml` runs the matrix in that container (build it once via the **Build Runner Image** workflow).
- **3-frame preflight** — broken scenes die in seconds with a real diagnosis instead of burning a full runner.

## Repository layout

```
docs/            the GUI (index/studio/design/brand/preview/agent/guide/skills) + gallery.html + gallery.js
engine/          the render engine (run-job.js + src/*) — video AND graphic stills (v7)
farm/            v9 Kaggle GPU Farm — models.js (catalog) · kaggle.js (CLI client) ·
                 notebooks.js (per-job notebook factories) · run-farm.js (orchestrator) ·
                 test-farm.js (unit suite) — auto-pushed T4 x2 kernels for ai:/gen:/clone:
  src/render.js      capture: preflight, pipe encoders, alpha PNG path, local asset routes, captureStills (v7 graphics)
  src/compose.js    FFmpeg: concat, layers, LUT, motion blur, loudnorm, stems, loops
  src/runtime.js    virtual clock + rk helpers + audio bridge injection
  src/audio-dsp.js  the deterministic DSP pass (energy/bass/mid/high/beat)
  src/publish.js    per-job release publish + done/ + webhook
queue/ done/ progress/ failed/    job state (public, pollable, tokenless)
.github/workflows/render.yml      the farm (20 parallel runners)
.github/workflows/build-runner.yml  builds the v4 container image
Dockerfile.runner                 the image recipe
```

## Notes

- Pages deploys only on `docs/**` changes; queue/progress/done commits never trigger it.
- `done/*.json` keeps metadata + release URLs (html stripped) so clones stay lean; everything creative lives in Releases.
- The preset key in `docs/config.js` is obfuscated and only ever sent to `api.github.com` from the visitor's own browser. Replace it (or delete it and return to keyless mode) by editing that one file.
- Fork it and it runs on your own free built-in `GITHUB_TOKEN` — gallery, studio and all.
