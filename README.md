# RenderKit v3

**Template-free, AI-agent-driven video rendering that lives entirely on GitHub — and works for anyone with zero API keys.**

HTML/CSS/JS in — or now a **declarative JSON timeline** in — finished video out. No templates, no timeline editors. If it renders in a browser, RenderKit renders it to video. Full creative freedom: any duration (minutes welcome), any framework, BGM/SFX on every word, background removal, image edits, watermarks — rendered in parallel on all available hardware.

**v3 — what's new (all keyless):**
- **JSON multi-track timeline** — the v3 headline. One declarative `timeline` object (image / video / text / shape / counter / audio / bgm / vo tracks, camera keyframes with 2.5D parallax, kenburns, kinetic typography, style-matched transitions: fade/flash/ink/paper/glitch/zoom/wipe/slide/burn, film FX: grain/vignette/letterbox/scanlines). The GUI Studio tab previews it with the same virtual-clock engine, no GUI fiddling required for agents.
- **Synthesized SFX bank** — 31 one-shots + 3 BGM beds (`sfx:impact`, `bgm:dark`, …) synthesized deterministically by ffmpeg. Zero downloads, zero keys, word-paced `autoSfx` ticks included.
- **Stock + AI assets** — keyless image tracks: `search:{source: openverse|picsum|pollinations}` and `gen:{prompt}` (keyless AI images); optional pixabay/unsplash/pexels activate automatically when repo secrets are set (status panel in the GUI).
- **AI thumbnails** — multi-option thumbnail candidates (bold/dark/neon/clean/minimal) on every render.
- **Live progress** — renders commit `progress/<id>.json` as they run; the GUI polls total minutes, pending/finished, frames.
- **Auto-publish releases** — every finished video lands as a public GitHub Release asset (`releases/download/rk-<id>/<id>.mp4`) — permanent tokenless download URL.
- **Instant queueing** — pushing to `queue/` now triggers the Render workflow immediately (plus the 30-min safety sweep).
- **Agent console pages** — `agent.html` (self-documenting: everything an agent must read to drive RenderKit), `skills.html` (editing-skills knowledge kernel + verified external skill repos).

<!-- v2 feature list below still applies and is extended by v3 above -->


- **Keyless** — no GitHub token required to use it: fork/template → renders run on the built-in free `GITHUB_TOKEN`; or commit jobs via the web UI and press *Run workflow*. A PAT is optional (fully-automated mode).
- **Preview** — paste your HTML and the GUI plays it with the *same virtual-clock runtime as the render farm*: pause, scrub anywhere on the timeline, frame-step, pick the aspect ratio on the preview bar. Paste/drop any video → auto-probed (duration, resolution, aspect) with the same timeline.
- **GUI** — static, agent-operable control panel on **GitHub Pages** (fill form → preview → Render → download artifact)
- **Backend** — **GitHub Actions** runners: headless Chromium (Playwright) captures frames under a deterministic virtual clock; FFmpeg mixes audio, composites layers, encodes
- **Parallel engine** — the timeline is split into segments captured by N Chromium workers at once (auto = CPU cores, capped by RAM; override with `engine.workers`); x264/x264/VP9 encoders use every core explicitly
- **Audio** — voiceover + BGM (auto-ducked under speech via sidechain compression) + SFX + **autoSFX: a tick on every word** derived from caption timing
- **Image power** — per-asset `edit` pipelines: `removeBg` (AI via rembg — auto-installed on CI; chromakey fallback) + ImageMagick ops (`blur 6`, `brightness 110%`, `vignette`, `rotate 90`, `grayscale`, any raw option) + text/image **watermarks**
- **Durations** — `90`, `"1:30"`, `"01:30.5"`, `"1m30s"`, `"2m 30s"`, `"1h 5m"` — seconds *and* minutes, up to 1 hour
- **Output** — 16:9 / 9:16 / 1:1 · 1080p / 4K · 24/30/60 fps · **MP4 / WebM / GIF** (faststart MP4 default)
- **Scale** — batch 100+ jobs per sweep: one matrix job per video, up to 20 parallel runners, overflow auto-queues (older jobs are **never cancelled**), artifacts appear one-by-one
- **Publish** — optional Google Drive auto-push: every rendered video lands in your Drive folder with an anyone-with-link share URL that agents can fetch back into chat (`done/<id>.gdrive.json`)
- **Extras** — optional OpenAI-compatible AI chat built into the GUI, full local install (same engine, no GitHub), self-hosted runner path for unlimited parallelism

## Links

| What | Where |
|---|---|
| GUI (agent console) | https://coreselfmastery.github.io/renderkit/ |
| Usage guide | the **Guide** tab of the GUI (source: `docs/guide.html`) |
| Render workflow runs | https://github.com/coreselfmastery/renderkit/actions |
| Job JSON schema | [`schema/renderkit-job.schema.json`](schema/renderkit-job.schema.json) |
| Examples | [`examples/`](examples) — CSS+captions, vertical promo (layers/audio), Three.js WebGL, **v2-showcase** (minutes + workers + watermark + autoSfx + removeBg) |

## Zero-token ways to use RenderKit

1. **Fork / Use this template** (for anyone) — your fork's renders run on its own free built-in `GITHUB_TOKEN`, its GUI publishes to `<you>.github.io/renderkit` and auto-detects the fork. No keys anywhere.
2. **Web-UI flow** (repo owner/collaborator) — GUI → Render (keyless mode) downloads `queue/<id>.json` → upload it on the repo's web upload page → press *Run workflow* on the Actions tab (or just wait: the 30-minute safety sweep picks up new jobs automatically).
3. **CLI with `gh`** — `gh workflow run Render --repo <owner>/renderkit` uses your logged-in gh, no pasted PAT.
4. **Optional PAT mode** — paste a fine-grained PAT in Settings for fully-automated commit+dispatch from the GUI (classic: `repo`+`workflow`; fine-grained: Contents RW, Actions RW, Metadata R).

## Quick start (agent, keyless)

1. Open the GUI → **Render** tab → pick preset → paste your complete HTML document → set duration (minutes + seconds) → **↻ reload** and play the preview with the timeline.
2. Add layers/audio/captions if needed; toggle watermark / autoSfx / ducking; set `workers` for parallel capture.
3. **▶ Render** → keyless flow (download job file → web upload → Run workflow) or automated flow if a token is set.
4. Download `renderkit-<id>` artifact when it appears (in-GUI button, `gh run download`, or the run page in a logged-in browser). If `GDRIVE_CREDENTIALS` is configured, the finished video is also in your Drive with a share link.

CLI-only flow: commit `queue/<id>.json` → trigger the workflow (dispatch, `gh workflow run`, or the web UI) → `gh run download`. Or skip GitHub entirely:

```bash
git clone https://github.com/coreselfmastery/renderkit && cd renderkit/engine
npm install
npx playwright install chromium      # ffmpeg + ImageMagick on PATH too
node run-job.js --job ../examples/v2-showcase.json --out out/v2
```

## How rendering works

```
queue/<id>.json ──▶ plan (list pending) ──▶ matrix: one runner per job
                                              │  [media stage] removeBg / ImageMagick / watermark prep
                                              │  N parallel Chromium workers (timeline split)
                                              │  virtual clock: rAF/setTimeout/CSS anims/<video> scrubbed
                                              │  screenshot every 1/fps s → JPEG frames (global numbering)
                                              │  FFmpeg: + layers + VO/BGM/SFX/autoSfx mix (VO ducking)
                                              │  → H.264/AAC MP4 | VP9 WebM | palette GIF
                                              ▼
                                    artifact renderkit-<id> (video, poster, manifest, log, gdrive.json?)
                                              │
                              optional: Google Drive push (share link recorded)
                                              │
                                    finalize: queue/ → done/ (+30d cleanup)
```

- Never cancels in-flight renders (`concurrency` + `cancel-in-progress: false`); a dispatch during a running sweep simply queues a follow-up sweep. A 30-minute scheduled sweep guarantees nothing is left behind.
- Failed renders produce an artifact with `render.log` + `result.json` for debugging, and are retried once automatically.
- Parallelism: per job, N capture workers (default `min(cores, RAM/1.2GB, 4)`, override `engine.workers` 1–8 or `RK_WORKERS` env); per sweep, up to 20 runners (GitHub cap; raise with self-hosted).

## Google Drive publishing (optional)

1. Repo → Settings → Secrets → `GDRIVE_CREDENTIALS` = a JSON: service account (`{private_key, client_email}` — share a Drive folder with the service-account email) **or** OAuth (`{client_id, client_secret, refresh_token}`).
2. Optional vars: `GDRIVE_FOLDER_ID`, `GDRIVE_SHARE` (default `true` = anyone-with-link).
3. Per job: `publish.gdrive = { folderId, filename, share }`.
4. After each render the video is uploaded + shared; the link is written into the artifact (`gdrive.json`, `result.json`) and committed to `done/<id>.gdrive.json` — an agent (or human) can fetch it from the repo or the artifact.

## Security

Tokens are never committed; jobs run with the ephemeral `GITHUB_TOKEN` (public repo = free standard-runner minutes). Jobs are code — don't paste secrets into `html`. Rotate any token pasted into chats. See the Guide tab for details.

## License

MIT
