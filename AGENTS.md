# AGENTS.md — how to work in this repo (machines first)

RenderKit is a zero-install video render farm: agents submit job JSON, GitHub
Actions renders it (20 parallel runners, 350-min budget), results publish as
public releases. This file is the repo-map + the rules that keep the farm
healthy. Human docs: README.md. Agent contract: docs/llms.txt.

## The golden path (prompt -> MP4 in minutes)

```bash
curl -O https://coreselfmastery.github.io/renderkit/rk.mjs      # zero-dep CLI
node rk.mjs validate job.json          # 1s: catches 90% of failures
node rk.mjs preview job.json --at 2,10,22   # ~1-3s inline (warm host) / ~90s Pages (PAT)
# ...fix framing if needed, then:
node rk.mjs submit job.json            # relay, no token -> 202
node rk.mjs watch my-reel-01          # stage/%/ETA until done
node rk.mjs get my-reel-01            # prints the public MP4 URL
```
No PAT? Steps 3-4 work tokenless via the relay. Python mirror: `rk.py`
(same commands, same exit codes: 0 ok · 2 invalid · 3 render failed ·
4 rate limited · 5 timeout).

## Repo map

| Path | What it is | Touch rules |
|---|---|---|
| `queue/<id>.json` | the render inbox — commit = render starts | never hand-edit a job that is `claimed` (check progress/) |
| `progress/<id>.json` | live render state (stage, %, frames) | written by the farm — read-only for agents |
| `done/` `failed/` | terminal states (+ `docs/*-index.json` static copies) | 30-day retention, then archived into `done-archive.json` |
| `engine/` | the renderer (run-job, stitch, src/*) | `npm test` in engine/ must stay green; timeline.js has a docs copy that must stay byte-identical |
| `engine/src/chunk-speech.js` | slice-aware speech planner (pure, unit-tested) | any change MUST keep the partition invariant: every sentence spoken by exactly one window |
| `farm/` | Kaggle GPU farm (ai:/gen:/clone: sources) | never commit credentials; KAGGLE_API_TOKEN is a repo secret |
| `worker/relay.js` | the Cloudflare Worker (submit/progress/result/SSE/API) | deploy via wrangler.toml; KV binding RATE_LIMIT |
| `docs/` | the Pages site (studio UI + indexes + rk.mjs copy) | `docs/rk.mjs` must equal `rk.mjs` (CI parity gate); `docs/timeline.js` must equal `engine/src/timeline.js` |
| `examples/` | job templates + `bench-100min.json` (THE benchmark) | schema-validated in CI — `publish` must be an OBJECT, not a boolean |
| `.github/workflows/` | render.yml (20-runner farm) · preview.yml (warm-host fallback frames) · ci-test.yml (gates) · pages.yml · gallery-index.yml | push-to-main races: always `pull --rebase` + retry loops |
| `scripts/` | `instabox-setup.mjs` (one-command warm preview host on InstaBox) · `gen-preview-runtime.js` | the setup script needs a valid `INSTABOX_API_KEY`; the relay uses `RK_PREVIEW_URL` (plain var — scripts/deploy-relay.py sets it) plus `INSTABOX_KEY` + `INSTABOX_MACHINE` (secret + var) for wake-on-demand when the free-tier machine auto-pauses |

## Hard rules (CI enforces most of these)

1. **Every job file passes the schema** (ajv gate). `publish` is an object
   (`publish: {gdrive:{...}}`) — omit it entirely for the default public
   release; `"publish": true` FAILS the gate.
2. **`node --check` on every .js file**, `npm test` in engine/, farm unit
   tests, safeFetch SSRF probes, slice-aware-speech partition tests.
3. **Never commit secrets** (PATs, Kaggle tokens, CF tokens). They live in
   repo secrets / Worker secrets. If one lands in a commit: rotate first.
4. **GITHUB_TOKEN pushes never trigger workflows** — any automation that
   commits and needs a follow-up run must dispatch explicitly
   (see gallery-index.yml / preview.yml for the pattern).
5. **20 runners always**: v12.6 plan.js fans EVERY >=120s job out to the
   full 20-runner farm (a 3-min reel = 20 x 9s chunks); `engine.chunked:1`
   opts out, explicit `engine.chunked:2..20` pins the width. Long-form speech
   is slice-aware — do NOT reintroduce full-script TTS per chunk worker (it
   was the 8x-realtime killer). Relay key tier (v12.6): missing key =
   anonymous tier, WRONG key = 401, matching key = farm access — the
   tokenless path never breaks.
6. **safeFetch() for every user-supplied URL** (htmlUrl, --job <url>,
   assets, webhooks, LUTs, stock search). Plain `fetch()` on user data is
   an SSRF regression.
7. **Preview iframes stay sandboxed** (`allow-scripts` + rk-bridge.js
   postMessage). Direct contentWindow access is a PAT-exfiltration hole.
8. **Job ids**: `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`, never reuse a finished
   id with different content (done/ idempotency skips it).
9. Wall-clock numbers go in the README benchmark table — measured, never
   invented. Rerun the bench with a fresh id (`rk-bench-100min-<date>`).

## Useful commands

```bash
node engine/test-chunk-speech.js     # slice-aware partition invariants
node engine/test-capture-modes.js   # screencast/canvasShot bench (local)
cd engine && npm test               # full engine suite
node .github/scripts/jobs-index.js   # regen static job indexes (needs gh)
```
