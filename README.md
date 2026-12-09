# RenderKit v1

**Template-free, AI-agent-driven video rendering that lives entirely on GitHub.**

HTML/CSS/JS in → finished MP4 out. No templates, no timeline editors. If it renders in a browser, RenderKit renders it to video.

- **GUI** — static, agent-operable control panel on **GitHub Pages** (fill form → click Render → download artifact)
- **Backend** — **GitHub Actions** runners: headless Chromium (Playwright) captures frames under a deterministic virtual clock; FFmpeg mixes audio, composites layers, encodes H.264/AAC
- **I/O** — voiceover scripts + timestamps, one whole HTML/CSS/JS code block (any framework/CDN: React, Three.js, GSAP, Lottie…), SFX/BGM, stock or AI-generated media (MP3/MP4/PNG/JPG/JSON), layer-based composition
- **Output** — 16:9 / 9:16 / 1:1 · 1080p / 4K · 24/30/60 fps · MP4 (faststart)
- **Scale** — batch 50+ jobs per sweep: one matrix job per video, up to 20 parallel runners, overflow auto-queues (older jobs are **never cancelled**), artifacts appear one-by-one as each video finishes
- **Extras** — optional OpenAI-compatible AI chat built into the GUI, full local install (same engine, no GitHub), self-hosted runner path for unlimited parallelism

## Links

| What | Where |
|---|---|
| GUI (agent console) | https://coreselfmastery.github.io/renderkit/ |
| Usage guide | the **Guide** tab of the GUI (source: `docs/guide.html`) |
| Render workflow runs | https://github.com/coreselfmastery/renderkit/actions |
| Job JSON schema | [`schema/renderkit-job.schema.json`](schema/renderkit-job.schema.json) |
| Examples | [`examples/`](examples) — CSS+captions, vertical promo (layers+audio), Three.js WebGL |

## Quick start (agent)

1. Open the GUI → **Settings** → paste a fine-grained PAT (Contents RW, Actions RW, Metadata R) → **Test connection**.
2. **Render** tab → pick preset → paste your HTML document → add layers/audio/captions if needed → **▶ Render**.
3. Download `renderkit-<id>` artifact when it appears (in-GUI button, or the ready-made `curl`/`gh` command).

CLI-only flow (no GUI) is documented in the Guide tab: commit `queue/<id>.json` → `POST /dispatches` (`event_type: renderkit-render`) → `gh run download`.

## How rendering works

```
queue/<id>.json ──▶ plan (list pending) ──▶ matrix: one runner per job
                                              │  Chromium + virtual clock
                                              │  rAF/setTimeout/CSS anims/<video> scrubbed
                                              │  screenshot every 1/fps s → JPEG frames
                                              │  FFmpeg: + layers + VO/BGM/SFX mix
                                              │  → H.264/AAC MP4 (CRF 18, faststart)
                                              ▼
                                    artifact renderkit-<id> (mp4, poster, manifest, log)
                                              │
                                    finalize: queue/ → done/ (+30d cleanup)
```

- Never cancels in-flight renders (`concurrency` + `cancel-in-progress: false`); a dispatch during a running sweep simply queues a follow-up sweep. A 30-minute scheduled sweep guarantees nothing is left behind.
- Failed renders produce an artifact with `render.log` + `result.json` for debugging, and are retried once automatically.

## Local install

```bash
git clone https://github.com/coreselfmastery/renderkit && cd renderkit/engine
npm install
npx playwright install chromium      # ffmpeg must be on PATH too
node run-job.js --job ../examples/hello-gradient.json --out out/hello
```

The GUI can be served locally: `cd docs && python3 -m http.server 8080`.

## Fair use

Public repo → free standard-runner minutes. The pipeline is deliberately polite (max-parallel 20, 45-min job timeout, 7-day artifact retention, 30-day record cleanup) so it stays well within GitHub's normal CI workload profile. For heavy/unbounded parallelism use self-hosted runners (see Guide).

## Security

Tokens are never committed; jobs run with the ephemeral `GITHUB_TOKEN`. Fine-grained PATs scoped to this repo are recommended. See the Guide tab for details.

## License

MIT
