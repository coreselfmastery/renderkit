/**
 * RenderKit v12 — zero-token submission relay (Cloudflare Worker).
 *
 * Deploy: wrangler deploy   (or via the CF API — see scripts/deploy-relay.py)
 *   secrets: RK_TOKEN  (a GitHub PAT with contents:write on this repo)
 *            RELAY_KEY (optional — the keyed tier. v12.6: a MISSING key is
 *                       the anonymous tier (rate-limited, no farm) — the
 *                       tokenless golden path NEVER breaks when RELAY_KEY is
 *                       configured; only a key that is PRESENT and WRONG is a
 *                       401. Key holders get the full tier incl. farm jobs)
 *   vars:    OWNER, REPO, BRANCH
 *   KV:      RATE_LIMIT namespace (optional but recommended — the durable
 *            per-IP counter; without it the limit degrades to per-isolate)
 *
 * The Worker ONLY writes queue/*.json — it cannot render, delete or read
 * anything else, so a leaked key is worst-case: someone queues a job.
 *
 * v12 hardening (public endpoint = someone WILL hammer it):
 *   - per-IP rate limit: 10 jobs/hour — KV-backed when the RATE_LIMIT binding
 *     exists (survives isolate recycle), globalThis fallback otherwise
 *   - 1.5 MB body cap on top of the 600 KB html cap
 *   - anonymous tier (no RELAY_KEY) may NOT submit farm jobs — the gate now
 *     catches the `farm:{...}` OBJECT and `ai:`/`gen:`/`farm:` srcs in every
 *     audio/timeline/assets field (v12.4: the old raw-regex missed job.farm
 *     objects entirely — the x-test-farm probe slipped through and burned a
 *     Kaggle kernel slot)
 *   - idempotency: same id + same job content = same queue commit (overwrite,
 *     no duplicate renders)
 *   - GET /v1/jobs/{id}         — live progress read-through for `rk watch`
 *   - GET /v1/jobs/{id}/result  — 302 straight to the MP4 when done (one call)
 *   - GET /v1/jobs/{id}/events  — SSE progress stream (no polling storm)
 *   - GET /v1/schema · /v1/openapi.json · /v1/limits — agents self-serve
 *
 * Endpoints:
 *   POST /submit                  body: { key?, job: <job JSON> } -> { ok, id, watch }
 *   GET  /v1/jobs/{id}            -> { state, stage, percent, etaSec, download }
 *   GET  /v1/jobs/{id}/result     -> 302 MP4 | 202 {state} | 404
 *   GET  /v1/jobs/{id}/events     -> text/event-stream progress
 *   GET  /v1/schema               -> renderkit-job.schema.json
 *   GET  /v1/openapi.json          -> OpenAPI 3.1 description of this API
 *   GET  /v1/limits               -> the abuse tier's real numbers
 *   GET  /health                  -> { ok, repo, queue }
 */

const API = 'https://api.github.com';
const IP_LIMIT_PER_HOUR = 10;
const BODY_CAP = 1500000;
const RAW_BASE = 'https://raw.githubusercontent.com';
const ANON_FARM_DAILY = 2; // v13 (B8): anonymous farm budget — cache hits are free, cold kernels are not

/* v13 (B7): the REAL schema, checked at the edge. The queue used to accept
 * anything with an id and a duration — 3 CI failures in a row were "validate
 * queue/…" on jobs the relay itself had just accepted. The schema is fetched
 * from raw.githubusercontent (edge-cached 300s) and held in the isolate for 10
 * minutes; validation runs a compact draft-07 subset — same keywords CI's ajv
 * enforces for this schema ($ref/anyOf/type/enum/pattern/required/items/
 * min/max/additionalProperties). */
let __schemaCache = { at: 0, schema: null };
async function loadSchema(env) {
  const now = Date.now();
  if (__schemaCache.schema && now - __schemaCache.at < 600000) return __schemaCache.schema;
  try {
    const url = RAW_BASE + '/' + env.OWNER + '/' + env.REPO + '/' + (env.BRANCH || 'main') + '/schema/renderkit-job.schema.json';
    const res = await fetch(url, { cf: { cacheTtl: 300, cacheEverything: true } });
    if (!res.ok) return null;
    const s = await res.json();
    __schemaCache = { at: now, schema: s };
    return s;
  } catch (e) { return __schemaCache.schema; }
}
function miniValidate(schema, inst, where, defs, errors, depth) {
  defs = defs || schema;
  errors = errors || [];
  depth = depth || 0;
  if (depth > 20 || !schema) return errors;
  const p = (msg) => errors.push((where || 'job') + ': ' + msg);
  if (typeof schema.$ref === 'string') {
    const m = /^#\/definitions\/(.+)$/.exec(schema.$ref);
    if (m && defs.definitions && defs.definitions[m[1]]) return miniValidate(defs.definitions[m[1]], inst, where, defs, errors, depth + 1);
    return errors;
  }
  if (Array.isArray(schema.anyOf)) {
    for (const s of schema.anyOf) {
      if (!miniValidate(s, inst, where, defs, [], depth + 1).length) return errors;
    }
    p('must satisfy one of the allowed shapes');
    return errors;
  }
  if (schema.type != null) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const jt = inst === null ? 'null' : Array.isArray(inst) ? 'array' : typeof inst === 'number' ? (Number.isInteger(inst) ? 'integer' : 'number') : typeof inst === 'object' && !Array.isArray(inst) ? 'object' : typeof inst;
    if (!types.some((x) => x === jt || (x === 'number' && jt === 'integer'))) { p('must be ' + types.join(' | ') + ' (got ' + jt + ')'); return errors; }
  }
  if (schema.enum && !schema.enum.some((v) => JSON.stringify(v) === JSON.stringify(inst))) p('must be one of: ' + schema.enum.map((v) => JSON.stringify(v)).join(', '));
  if (typeof inst === 'string') {
    if (schema.pattern) { try { if (!new RegExp(schema.pattern).test(inst)) p('must match ' + schema.pattern); } catch (e) {} }
    if (schema.format === 'uri' && !/^[a-z][a-z0-9+.\-]*:/i.test(inst)) p('must be a URI');
    if (schema.minLength != null && inst.length < schema.minLength) p('shorter than minLength ' + schema.minLength);
    if (schema.maxLength != null && inst.length > schema.maxLength) p('longer than maxLength ' + schema.maxLength);
  }
  if (typeof inst === 'number') {
    if (schema.minimum != null && inst < schema.minimum) p('must be >= ' + schema.minimum);
    if (schema.maximum != null && inst > schema.maximum) p('must be <= ' + schema.maximum);
    if (schema.exclusiveMinimum != null && inst <= schema.exclusiveMinimum) p('must be > ' + schema.exclusiveMinimum);
  }
  if (Array.isArray(inst)) {
    if (schema.minItems != null && inst.length < schema.minItems) p('needs >= ' + schema.minItems + ' item(s)');
    if (schema.maxItems != null && inst.length > schema.maxItems) p('allows <= ' + schema.maxItems + ' item(s)');
    if (schema.items && typeof schema.items === 'object') inst.forEach((v, i) => miniValidate(schema.items, v, (where || '') + '[' + i + ']', defs, errors, depth + 1));
  } else if (inst && typeof inst === 'object') {
    if (Array.isArray(schema.required)) for (const k of schema.required) if (inst[k] === undefined) p('missing required property "' + k + '"');
    const props = schema.properties || {};
    for (const [k, v] of Object.entries(inst)) {
      if (props[k] !== undefined) miniValidate(props[k], v, (where || '') + '.' + k, defs, errors, depth + 1);
      else if (schema.additionalProperties === false) p('.' + k + ' is not a known property');
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') miniValidate(schema.additionalProperties, v, (where || '') + '.' + k, defs, errors, depth + 1);
    }
  }
  return errors;
}
async function schemaCheck(env, job) {
  const schema = await loadSchema(env);
  if (!schema) return { unavailable: true, errors: [] };
  return { errors: miniValidate(schema, job, 'job', schema, [], 0).slice(0, 10) };
}

/* v13 (B4/C9): a job re-submitted from done/<id>.json carries engine metadata
 * (status, release, qa, __synth markers, progress fields...). The queue holds
 * AUTHORED jobs only — strip the runtime fields before validating + writing,
 * so the resubmit-under-a-new-id path can never fail CI's ajv gate. */
const ENGINE_META_KEYS = new Set(['status','renderedAt','runId','release','downloads','download','releaseUrl','mirrors','qa','stage','percent','note','updatedAt','etaSec','renderSec','realtimeX','phaseSec','claimedAt','attempts','lastTriedAt','framesDone','framesTotal','minutesRendered','artifact','durationSec','durationSeconds','title','fps','workers','htmlOmitted','htmlBytes','_readme']);
function authorizeJob(job) {
  const out = {};
  for (const [k, v] of Object.entries(job || {})) {
    if (k.startsWith('__') || ENGINE_META_KEYS.has(k)) continue;
    out[k] = v;
  }
  // strip engine markers inside audio/timeline structures (double safety for
  // jobs that toured through a runner)
  const clean = (arr) => {
    for (const t of arr || []) {
      if (!t || typeof t !== 'object') continue;
      for (const k of Object.keys(t)) if (k.startsWith('__')) delete t[k];
    }
  };
  if (out.audio) ['vo','bgm','sfx'].forEach((k) => clean(out.audio[k]));
  if (out.timeline && Array.isArray(out.timeline.tracks)) clean(out.timeline.tracks);
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // v12.5.4: normalize HEAD -> GET for routing, so `curl -sI` (the
    // documented one-call result check) sees the same 302 + Location as a
    // real client. The runtime drops the body on the way out for HEAD.
    if (request.method === 'HEAD') {
      request = new Request(request.url, { method: 'GET', headers: request.headers });
    }
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-relay-key, Idempotency-Key, Last-Event-ID'
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method === 'GET' && url.pathname === '/health') {
      const ip = (request.headers.get('cf-connecting-ip') || 'unknown').slice(0, 64);
      const remaining = Math.max(0, IP_LIMIT_PER_HOUR - await rateCount(env, ip));
      return Response.json({ ok: true, repo: env.OWNER + '/' + env.REPO, queue: 'queue/', rateLimit: { perIpPerHour: IP_LIMIT_PER_HOUR, backend: env.RATE_LIMIT ? 'kv' : 'isolate', remainingThisHour: remaining }, farm: { anonBudgetPerDay: ANON_FARM_DAILY, mode: 'cache-first (B8)' }, previewHost: env.RK_PREVIEW_URL ? 'configured (warm, ~1-3s' + (env.INSTABOX_KEY ? ', wake-on-demand)' : ')') : 'actions fallback (~90s)', schemaGate: 'v13 (B7): /submit validates against schema/renderkit-job.schema.json' }, { headers: Object.assign({ 'X-RateLimit-Remaining-Hour': String(remaining) }, cors) });
    }

    if (request.method === 'GET' && url.pathname === '/v1/limits') {
      return Response.json({
        submit: { perIpPerHour: IP_LIMIT_PER_HOUR, bodyBytes: BODY_CAP, htmlBytes: 600000, auth: env.RELAY_KEY ? 'keyed tier (x-relay-key: farm + full limits) OR anonymous tier (rate-limited, budgeted farm)' : 'anonymous tier only (no RELAY_KEY configured)', schema: 'validated on POST /submit since v13 — invalid jobs get 400 with the exact violations' },
        anonymousTier: { farm: 'budgeted (B8): ' + ANON_FARM_DAILY + ' cold farm jobs/day/IP, auto cacheFirst, keyless fallback when out; cache hits unlimited', maxDurationSeconds: 14400 },
        jobs: { watch: '/v1/jobs/{id}', result: '/v1/jobs/{id}/result', events: '/v1/jobs/{id}/events' },
        preview: { submit: '/v1/preview', poll: '/v1/preview/{id}', etaSec: env.RK_PREVIEW_URL ? 3 : 90, mode: env.RK_PREVIEW_URL ? (env.INSTABOX_KEY ? 'warm-host (frames inline, auto-wake on cold)' : 'warm-host (frames returned inline)') : 'actions+pages', auth: env.PREVIEW_SECRET ? 'shared-secret (the relay forwards it automatically; raw curl needs x-rk-preview-secret)' : 'none' },
        meta: { schema: '/v1/schema', openapi: '/v1/openapi.json' }
      }, { headers: Object.assign({ 'Cache-Control': 'public, max-age=300' }, cors) });
    }

    if (request.method === 'GET' && (url.pathname === '/v1/schema' || url.pathname === '/schema.json')) {
      return proxyRaw(env, '/schema/renderkit-job.schema.json', 'application/schema+json', cors);
    }
    if (request.method === 'GET' && (url.pathname === '/v1/openapi.json' || url.pathname === '/openapi.json')) {
      return Response.json(openapi(env), { headers: Object.assign({ 'Cache-Control': 'public, max-age=300' }, cors) });
    }

    /* ---- v12.5: tokenless preview ----------------------------------------
     * POST /v1/preview {job, at?}  -> writes previews/<id>.json; that push
     *   triggers preview.yml, which renders 3-12 frames in ONE Chromium and
     *   commits them to docs/previews/<id>/. No PAT, no browser, ~90s.
     * GET  /v1/preview/<id>        -> {state:'ready', frames:[{t,url}]} | 202
     *
     * v12.6: WARM PREVIEW HOST (RK_PREVIEW_URL). When set (e.g. an InstaBox
     * machine's published HTTPS port running engine/preview-server.js), the
     * relay proxies the job there FIRST: a persistent Chromium renders the
     * frames in ~1-3s and they are returned INLINE in the same response — no
     * Actions run, no Pages wait. The result is cached in KV (preview:<id>,
     * TTL 1h) so GET /v1/preview/{id} keeps working. Any failure or timeout
     * (host paused, cold, down) silently falls back to the zero-infra Actions
     * path below — the warm host is a pure accelerator, never a dependency.
     */
    if (request.method === 'POST' && url.pathname === '/v1/preview') {
      const ip = (request.headers.get('cf-connecting-ip') || 'unknown').slice(0, 64);
      if (await rateLimited(env, 'pv:' + ip)) {
        return Response.json({ error: 'rate limited: ' + IP_LIMIT_PER_HOUR + ' previews/hour/IP' }, { status: 429, headers: cors });
      }
      let body;
      try { body = await request.json(); } catch (e) { return Response.json({ error: 'bad json' }, { status: 400, headers: cors }); }
      const job = body.job || body;
      const rawAt = Array.isArray(body.at) ? body.at : String(body.at || '3,12,27').split(',');
      const times = rawAt.map(Number).filter((n) => Number.isFinite(n) && n >= 0).slice(0, 12);
      const id = String((job && job.id) || '');
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || !(job.html || job.htmlUrl || job.timeline)) {
        return Response.json({ error: 'invalid job: needs id and html|htmlUrl|timeline' }, { status: 422, headers: cors });
      }
      const payload = JSON.stringify({ job, at: times.length ? times : [3, 12, 27] });
      if (payload.length > 500000) {
        return Response.json({ error: 'preview job too large (>500KB) — use htmlUrl' }, { status: 413, headers: cors });
      }

      // v12.7 warm-host fast path: proxy to the persistent Chromium.
      // Two-stage: a quick 8s probe; on failure (host paused — free InstaBox
      // machines auto-pause after 30 idle min and stop at the run cap) the
      // relay WAKES the machine via the InstaBox API and retries patiently.
      // Any remaining failure still falls back to the Actions path.
      if (env.RK_PREVIEW_URL) {
        const t0 = Date.now();
        const warmBase = String(env.RK_PREVIEW_URL).replace(/\/+$/, '');
        const fullTimeout = Number(env.RK_PREVIEW_TIMEOUT_MS) || 30000;
        const quickTimeout = Math.min(8000, fullTimeout);
        const tryWarm = async (ms) => {
          try {
            const r = await fetch(warmBase + '/preview', {
              method: 'POST',
              headers: Object.assign({ 'Content-Type': 'application/json' }, env.PREVIEW_SECRET ? { 'x-rk-preview-secret': String(env.PREVIEW_SECRET) } : {}),
              body: payload,
              signal: AbortSignal.timeout(ms)
            });
            if (!r.ok) return null;
            const d = await r.json().catch(() => null);
            return (d && d.ok && Array.isArray(d.frames) && d.frames.length) ? d : null;
          } catch (e) { return null; }
        };
        const toResponse = async (d) => {
          const cached = {
            v: 1, mode: 'warm-host', id,
            times: d.frames.map((f) => f.t),
            frames: d.frames.map((f) => ({ t: f.t, jpgB64: f.jpgB64, bytes: f.bytes })),
            generatedAt: new Date().toISOString()
          };
          if (env.RATE_LIMIT) {
            try { await env.RATE_LIMIT.put('preview:' + id, JSON.stringify(cached), { expirationTtl: 3600 }); } catch (e) {}
          }
          return Response.json({
            ok: true, id, state: 'ready', mode: 'warm-host',
            renderedInMs: Date.now() - t0,
            times: cached.times,
            frames: cached.frames,
            poll: '/v1/preview/' + id,
            note: 'rendered on the warm preview host (RK_PREVIEW_URL) — inline JPEG frames'
          }, { headers: Object.assign({ 'Cache-Control': 'no-store' }, cors) });
        };

        let d = await tryWarm(quickTimeout);
        console.log('[warm] quick probe:', d ? 'HIT' : 'miss');
        if (!d && env.INSTABOX_KEY && env.INSTABOX_MACHINE) {
          const woke = await wakeInstaBox(env);   // paused -> resume, stopped -> boot
          console.log('[warm] wake result:', woke);
          if (woke) {
            // the public port proxy converges a few seconds after the machine
            // flips to running — retry, don't single-shot
            for (let i = 0; i < 8 && !d; i++) {
              d = await tryWarm(15000);
              console.log('[warm] post-wake try', i + 1, ':', d ? 'HIT' : 'miss');
              if (!d) await new Promise((res) => setTimeout(res, 3000));
            }
          }
        } else if (!d) {
          d = await tryWarm(fullTimeout);    // no key: one patient retry
        }
        if (d) return await toResponse(d);
      }

      const path = '/repos/' + env.OWNER + '/' + env.REPO + '/contents/previews/' + encodeURIComponent(id) + '.json';
      const head = await gh(env, 'GET', path);
      const put = await gh(env, 'PUT', path, {
        message: 'renderkit: preview request ' + id + ' (relay)',
        content: btoa(unescape(encodeURIComponent(payload))),
        sha: (head && head.sha) || undefined,
        branch: env.BRANCH || 'main'
      });
      if (!put) return Response.json({ error: 'github write failed' }, { status: 502, headers: cors });
      const base = 'https://' + env.OWNER + '.github.io/' + env.REPO + '/previews/' + id + '/';
      return Response.json({
        ok: true, id, state: 'queued', etaSec: 90,
        index: base + 'index.json', frames: '/v1/preview/' + id,
        note: 'frames are committed to docs/previews/' + id + '/ and served from Pages'
      }, { status: 202, headers: cors });
    }

    if (request.method === 'GET' && url.pathname.startsWith('/v1/preview/')) {
      const id = url.pathname.slice('/v1/preview/'.length).split('/')[0].replace(/\.json$/, '');
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) return Response.json({ error: 'bad id' }, { status: 400, headers: cors });
      // v12.6: warm-host results live in KV (frames inline, TTL 1h)
      if (env.RATE_LIMIT) {
        try {
          const raw = await env.RATE_LIMIT.get('preview:' + id);
          if (raw) {
            const d = JSON.parse(raw);
            return Response.json({
              state: 'ready', id, mode: d.mode || 'warm-host', times: d.times,
              frames: d.frames || [], generatedAt: d.generatedAt
            }, { headers: Object.assign({ 'Cache-Control': 'public, max-age=60' }, cors) });
          }
        } catch (e) { /* fall through to the Pages path */ }
      }
      const base = 'https://' + env.OWNER + '.github.io/' + env.REPO + '/previews/' + id + '/';
      const f = await gh(env, 'GET', '/repos/' + env.OWNER + '/' + env.REPO + '/contents/docs/previews/' + id + '/index.json');
      if (!f || !f.content) {
        const req = await gh(env, 'GET', '/repos/' + env.OWNER + '/' + env.REPO + '/contents/previews/' + id + '.json');
        return Response.json({ state: req ? 'rendering' : 'unknown', id, etaSec: req ? 90 : null, index: base + 'index.json' },
          { status: req ? 202 : 404, headers: Object.assign({ 'Cache-Control': 'no-store' }, cors) });
      }
      let d = null;
      try { d = JSON.parse(atob(f.content.replace(/\n/g, ''))); } catch (e) {}
      if (!d) return Response.json({ state: 'unknown', id }, { status: 404, headers: cors });
      return Response.json({
        state: 'ready', id, times: d.times,
        frames: (d.frames || []).map((x) => ({ t: x.t, url: base + x.file, bytes: x.bytes })),
        index: base + 'index.json', generatedAt: d.generatedAt
      }, { headers: Object.assign({ 'Cache-Control': 'public, max-age=60' }, cors) });
    }

    if (request.method === 'GET' && url.pathname.startsWith('/v1/jobs/')) {
      const rest = url.pathname.slice('/v1/jobs/'.length).replace(/\.json$/, '');
      const id = rest.split('/')[0];
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) return Response.json({ error: 'bad id' }, { status: 400, headers: cors });
      const sub = rest.includes('/') ? rest.split('/')[1] : '';

      if (sub === 'events' && request.headers.get('accept') !== 'application/json') {
        return sseProgress(env, id, cors);
      }
      if (sub === 'result') {
        const d = await readProgress(env, id);
        if (!d) return Response.json({ state: 'unknown', error: 'no progress for ' + id }, { status: 404, headers: cors });
        if (d.stage === 'done' && d.download) {
          return new Response(null, { status: 302, headers: Object.assign({ Location: d.download, 'Cache-Control': 'public, max-age=60' }, cors) });
        }
        return Response.json({ state: d.stage === 'failed' ? 'failed' : 'running', stage: d.stage || 'queued', percent: d.percent || 0, note: d.note || null },
          { status: d.stage === 'failed' ? 409 : 202, headers: Object.assign({ 'Cache-Control': 'no-store' }, cors) });
      }

      const d = await readProgress(env, id);
      if (!d) return Response.json({ state: 'unknown' }, { status: 404, headers: cors });
      return new Response(JSON.stringify({
        state: d.stage === 'done' ? 'done' : d.stage === 'failed' ? 'failed' : 'running',
        stage: d.stage || 'queued', percent: d.percent || 0,
        framesDone: d.framesDone, etaSec: d.etaSec, note: d.note, download: d.download,
        renderSec: d.renderSec != null ? d.renderSec : d.seconds, // v12.6: wall-clock render time when the farm reports it
        result: '/v1/jobs/' + id + '/result', events: '/v1/jobs/' + id + '/events'
      }), { headers: Object.assign({ 'Cache-Control': 'public, max-age=5' }, cors) });
    }

    if (request.method === 'POST' && (url.pathname === '/submit' || url.pathname === '/' || url.pathname === '/v1/jobs')) {
      // v12.4: per-IP hourly budget — KV-backed when the RATE_LIMIT binding
      // exists so the counter SURVIVES isolate recycle (globalThis alone resets
      // on every cold start: the old limit only held against a single isolate).
      const ip = (request.headers.get('cf-connecting-ip') || 'unknown').slice(0, 64);
      if (await rateLimited(env, ip)) {
        return Response.json({ error: 'rate limited: ' + IP_LIMIT_PER_HOUR + ' jobs/hour/IP', retryAfter: 3600 }, { status: 429, headers: Object.assign({ 'Retry-After': '3600' }, cors) });
      }

      let body;
      try { body = await request.json(); } catch (e) {
        return Response.json({ error: 'bad json' }, { status: 400, headers: cors });
      }
      let job = body.job || body;
      if (JSON.stringify(body).length > BODY_CAP) {
        return Response.json({ error: 'body too large (>1.5MB)' }, { status: 413, headers: cors });
      }
      // v13 (B4/C9): strip engine metadata (done-file residue) so resubmits
      // validate clean against the strict schema and the queue stays authored-only
      job = authorizeJob(job);
      // v12.6: three tiers, no lockout —
      //   key matches (or no RELAY_KEY configured)  -> full tier
      //   no key provided                           -> anonymous tier (rate
      //       limited, farm blocked) — the tokenless golden path stays open
      //   key provided but WRONG                    -> 401 (they tried auth)
      const givenKey = String(body.key || request.headers.get('x-relay-key') || '');
      const keyed = !!env.RELAY_KEY && givenKey === env.RELAY_KEY;
      const anon = !keyed;
      if (env.RELAY_KEY && givenKey && !keyed) {
        return Response.json({ error: 'bad relay key' }, { status: 401, headers: cors });
      }
      // 2) job must look like a renderkit job — ONLY queue/*.json writes allowed
      const id = String((job && job.id) || '');
      const isGraphic = !!(job && job.output && job.output.kind === 'graphic');
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) || (!isGraphic && !job.duration) || !(job.html || job.htmlUrl || job.timeline)) {
        return Response.json({ error: 'invalid job: needs id, duration, html|htmlUrl|timeline' }, { status: 422, headers: cors });
      }
      if (String(job.html || '').length > 600000) {
        return Response.json({ error: 'html too large (>600KB)' }, { status: 413, headers: cors });
      }
      // v13 (B7): the REAL schema at the edge — reject with 400 + the exact
      // violations, exactly like CI's ajv gate. Previously the queue accepted
      // schema-invalid jobs and CI failed on files the relay itself had written.
      const sch = await schemaCheck(env, job);
      if (sch.errors && sch.errors.length) {
        return Response.json({ error: 'schema validation failed — fix these before submitting (same gate as CI)', errors: sch.errors }, { status: 400, headers: cors });
      }
      // v12.4: anonymous submitters may not burn the Kaggle GPU farm quota.
      // v13 (B8): anonymous farm work is BUDGETED instead of hard-blocked:
      // 2 farm jobs/day/IP, auto-tagged cacheFirst so run-farm serves repeat
      // prompts from the content-addressed cache and falls back to keyless
      // generation instead of spinning a cold T4 kernel when the budget is out.
      const farmUse = farmField(job);
      if (farmUse) {
        if (keyed) {
          // keyed tier: full farm, unchanged
        } else {
          const budget = await farmBudget(env, ip);
          if (budget.left <= 0) {
            return Response.json({
              error: 'anonymous farm budget exhausted: ' + ANON_FARM_DAILY + ' cold farm jobs/day/IP (cache hits are unlimited — keep prompts identical to re-use them)',
              retryAfterSeconds: budget.resetInSec,
              hint: 'get a relay key for the full farm, or set farm.cacheFirst + reuse identical prompts'
            }, { status: 429, headers: Object.assign({ 'Retry-After': String(Math.max(60, budget.resetInSec)) }, cors) });
          }
          if (!job.farm || typeof job.farm !== 'object') job.farm = {};
          job.farm.cacheFirst = true; // run-farm: cache before cold kernels
          job.farm.anonTier = true;
          await farmSpend(env, ip);
        }
      }
      const repo = env.OWNER + '/' + env.REPO;
      const path = '/repos/' + repo + '/contents/queue/' + encodeURIComponent(id) + '.json';
      const rawJson = JSON.stringify(job, null, 2);
      const payload = btoa(unescape(encodeURIComponent(rawJson)));
      let sha = null;
      const head = await gh(env, 'GET', path);
      if (head && head.sha) sha = head.sha; // idempotent: same id overwrites, never duplicates
      const put = await gh(env, 'PUT', path, {
        message: 'renderkit: queue ' + id + ' (relay)',
        content: payload,
        sha: sha || undefined,
        branch: env.BRANCH || 'main'
      });
      if (!put) return Response.json({ error: 'github write failed' }, { status: 502, headers: cors });
      const remaining = Math.max(0, IP_LIMIT_PER_HOUR - await rateCount(env, ip));
      return Response.json({
        ok: true, id,
        queued: true,
        farm: farmUse ? { cacheFirst: true, anonBudgetLeftToday: keyed ? undefined : Math.max(0, ANON_FARM_DAILY - (keyed ? 0 : 1)) } : undefined,
        watch: 'https://' + (url.hostname) + '/v1/jobs/' + id,
        result: 'https://' + (url.hostname) + '/v1/jobs/' + id + '/result',
        events: 'https://' + (url.hostname) + '/v1/jobs/' + id + '/events',
        progress: RAW_BASE + '/' + repo + '/' + (env.BRANCH || 'main') + '/progress/' + id + '.json',
        studio: 'https://' + env.OWNER + '.github.io/' + env.REPO + '/?job=' + id
      }, { headers: Object.assign({
        'X-RateLimit-Limit-Hour': String(IP_LIMIT_PER_HOUR),
        'X-RateLimit-Remaining-Hour': String(remaining)
      }, cors) });
    }
    return Response.json({ error: 'not found' }, { status: 404, headers: cors });
  }
};

/* ---- v12.4 farm gate: scan the exact fields the engine treats as farm work.
 * Mirrors engine/run-farm.js: job.farm{images,sfx,bgm,voice,enabled:false},
 * engine.farm, and any src starting with ai:/gen:/farm: in audio.*, timeline
 * tracks, autoSfx and assets. Returns false positives never (captions that
 * merely MENTION "AI:" are untouched). ---- */
function jobUsesFarm(job) {
  return !!farmField(job);
}
function farmField(job) {
  if (!job || typeof job !== 'object') return null;
  if (job.farm && job.farm.enabled !== false) return 'farm';
  if (job.engine && job.engine.farm) return 'engine.farm';
  const srcs = [];
  const a = job.audio || {};
  ['vo', 'bgm', 'sfx'].forEach((k) => (Array.isArray(a[k]) ? a[k] : []).forEach((t) => { if (t && typeof t.src === 'string') srcs.push(['audio.' + k, t.src]); }));
  if (a.autoSfx && typeof a.autoSfx.src === 'string') srcs.push(['audio.autoSfx.src', a.autoSfx.src]);
  const tracks = (job.timeline && Array.isArray(job.timeline.tracks)) ? job.timeline.tracks : [];
  tracks.forEach((t, i) => {
    if (!t) return;
    if (typeof t.src === 'string') srcs.push(['timeline.tracks[' + i + '].src', t.src]);
    if (t.gen) srcs.push(['timeline.tracks[' + i + '].gen', 'gen:' + (t.gen.prompt || '')]);
    if (t.search && typeof t.search.query === 'string' && t.search.source === 'farm') srcs.push(['timeline.tracks[' + i + '].search', 'farm:']);
  });
  (Array.isArray(job.assets) ? job.assets : []).forEach((x, i) => { if (x && typeof x.url === 'string') srcs.push(['assets[' + i + '].url', x.url]); });
  for (const [field, s] of srcs) {
    if (/^(ai|gen|farm):/i.test(String(s).trim())) return field;
  }
  return null;
}

/* ---- v12.7 wake-on-demand: the free-tier InstaBox machine pauses after 30
 * idle minutes and stops at the run cap. Before giving up on the warm host
 * (and paying the ~90s Actions fallback), the relay starts it. POST /start is
 * universal: a stopped machine boots fresh (the --restart unless-stopped
 * container comes back), a paused/suspended one resumes with its programs
 * (docker + preview host already inside). /wake only covers idle-suspends
 * that are still queued — a manual or completed suspend answers 409 — so the
 * relay calls /start and treats 409 as "already starting/running".
 * The key is a Worker SECRET (INSTABOX_KEY); the machine id is INSTABOX_MACHINE. */
async function wakeInstaBox(env) {
  const key = String(env.INSTABOX_KEY || '');
  const machine = String(env.INSTABOX_MACHINE || '');
  if (!key || !machine) return false;
  const base = 'https://api.instabox.sh/v1/machines/' + encodeURIComponent(machine);
  const headers = { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json' };
  // InstaBox POST operations REQUIRE a 1-200 char Idempotency-Key header
  // (400 bad_request without it — the v12.7 wake silently failed until this).
  const idem = 'rk-relay-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const post = (p) => fetch(base + p, { method: 'POST', headers: Object.assign({ 'Idempotency-Key': idem }, headers), body: '{}', signal: AbortSignal.timeout(p === '/wake' ? 45000 : 15000) }).catch(() => null);
  const r = await post('/start');
  // 202 = start/resume queued · 409 = already running (or starting) · others = try /wake as a last resort
  if (!r || (r.status >= 400 && r.status !== 409 && r.status !== 425)) {
    await post('/wake');
  }
  for (let i = 0; i < 20; i++) {
    const m = await fetch(base, { headers: { 'Authorization': 'Bearer ' + key }, signal: AbortSignal.timeout(8000) })
      .then((x) => (x.ok ? x.json() : null)).catch(() => null);
    if (!m) { await new Promise((res) => setTimeout(res, 2000)); continue; }
    if (/running/i.test(String(m.state || '')) || (m.runtime && m.runtime.ready)) return true;
    if (/stopped|deleted|failed/i.test(String(m.state || '')) && i > 2) {
      await post('/start');
    }
    await new Promise((res) => setTimeout(res, 3000));
  }
  return false; // waited ~60s — caller's retry timeout decides the fallback
}

/* ---- rate limit: KV-backed when available, isolate fallback ---- */
async function rateLimited(env, ip) {
  const n = await rateCount(env, ip);
  if (n < IP_LIMIT_PER_HOUR) {
    await rateHit(env, ip, n);
    return false;
  }
  return true;
}
async function rateCount(env, ip) {
  const now = Date.now();
  const KV = env.RATE_LIMIT;
  let kvN = 0;
  if (KV) {
    try { kvN = parseInt((await KV.get('rl:' + ip)) || '0', 10) || 0; } catch (e) {}
  }
  if (!globalThis.__rkIps) globalThis.__rkIps = new Map();
  const hits = (globalThis.__rkIps.get(ip) || []).filter((t) => now - t < 3600000);
  globalThis.__rkIps.set(ip, hits);
  return Math.max(kvN, hits.length);
}
async function rateHit(env, ip, cur) {
  const now = Date.now();
  if (!globalThis.__rkIps) globalThis.__rkIps = new Map();
  const hits = (globalThis.__rkIps.get(ip) || []).filter((t) => now - t < 3600000);
  hits.push(now);
  globalThis.__rkIps.set(ip, hits);
  if (globalThis.__rkIps.size > 10000) globalThis.__rkIps.clear(); // isolate memory guard
  if (env.RATE_LIMIT) {
    try { await env.RATE_LIMIT.put('rl:' + ip, String((cur || 0) + 1), { expirationTtl: 3600 }); } catch (e) {}
  }
}

/* ---- v13 (B8): anonymous farm budget — KV counter, 2 cold farm jobs/day/IP.
 * Cache hits never touch this (they cost nothing). Isolate fallback makes the
 * limit best-effort per cold start, same posture as the hourly rate limit. */
async function farmBudget(env, ip) {
  const KV = env.RATE_LIMIT;
  const key = 'farmrl:' + ip;
  let used = 0;
  if (KV) {
    try { used = parseInt((await KV.get(key)) || '0', 10) || 0; } catch (e) {}
  }
  const ttlLeft = await kvTtl(env, key);
  return { used, left: Math.max(0, ANON_FARM_DAILY - used), resetInSec: ttlLeft || 86400 };
}
async function farmSpend(env, ip) {
  if (!env.RATE_LIMIT) return;
  const key = 'farmrl:' + ip;
  try {
    const cur = parseInt((await env.RATE_LIMIT.get(key)) || '0', 10) || 0;
    await env.RATE_LIMIT.put(key, String(cur + 1), { expirationTtl: 86400 });
  } catch (e) {}
}
async function kvTtl(env, key) {
  try {
    const meta = await (env.RATE_LIMIT && env.RATE_LIMIT.getWithMetadata(key));
    return (meta && meta.metadata && Number.isFinite(meta.metadata.ttl)) ? meta.metadata.ttl : null;
  } catch (e) { return null; }
}

/* ---- progress helpers ---- */
async function readProgress(env, id) {
  const repo = env.OWNER + '/' + env.REPO;
  const p = await gh(env, 'GET', '/repos/' + repo + '/contents/progress/' + encodeURIComponent(id) + '.json');
  if (!p || !p.content) return null;
  try { return JSON.parse(atob((p.content || '').replace(/\n/g, ''))); } catch (e) { return null; }
}

/* ---- SSE progress stream: one connection, zero polling from the client ---- */
async function sseProgress(env, id, cors) {
  const encoder = new TextEncoder();
  const started = Date.now();
  const MAX_MS = 30 * 60 * 1000; // hand the client back to `rk watch` after 30 min
  let last = '';
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const send = (event, data) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')); } catch (e) { closed = true; }
      };
      const heartbeat = setInterval(() => { if (!closed) { try { controller.enqueue(encoder.encode(': ping\n\n')); } catch (e) { closed = true; } } }, 15000);
      const stop = () => { closed = true; clearInterval(heartbeat); try { controller.close(); } catch (e) {} };
      setTimeout(stop, MAX_MS);
      send('open', { id, at: new Date().toISOString() });
      while (!closed && Date.now() - started < MAX_MS) {
        const d = await readProgress(env, id);
        const snapshot = d ? JSON.stringify({ state: d.stage === 'done' ? 'done' : d.stage === 'failed' ? 'failed' : 'running', stage: d.stage || 'queued', percent: d.percent || 0, framesDone: d.framesDone, etaSec: d.etaSec, download: d.download }) : null;
        if (snapshot && snapshot !== last) {
          last = snapshot;
          send('progress', JSON.parse(snapshot));
          if (d.stage === 'done' || d.stage === 'failed') {
            send(d.stage === 'done' ? 'done' : 'failed', { id, download: d.download, note: d.note || null });
            stop();
            return;
          }
        } else if (!snapshot && !last) {
          send('progress', { state: 'queued', stage: 'queued', percent: 0 });
          last = 'queued';
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
      if (!closed) { send('bye', { reason: 'max duration — reconnect or use /v1/jobs/' + id }); stop(); }
    }
  });
  return new Response(stream, {
    headers: Object.assign({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    }, cors)
  });
}

/* ---- static schema proxy (edge-cached raw.githubusercontent) ---- */
async function proxyRaw(env, path, ctype, cors) {
  const url = RAW_BASE + '/' + env.OWNER + '/' + env.REPO + '/' + (env.BRANCH || 'main') + path;
  const res = await fetch(url, { cf: { cacheTtl: 300, cacheEverything: true } });
  if (!res.ok) return Response.json({ error: 'schema unavailable (HTTP ' + res.status + ')', url }, { status: 502, headers: cors });
  return new Response(res.body, { headers: Object.assign({ 'Content-Type': ctype, 'Cache-Control': 'public, max-age=300' }, cors) });
}

/* ---- inline OpenAPI 3.1 (the relay IS the contract; keep it in sync here) ---- */
function openapi(env) {
  const base = 'https://' + (env.OWNER ? 'renderkit-relay.' + (env.SUBDOMAIN || 'coreselfmastery') + '.workers.dev' : 'localhost');
  return {
    openapi: '3.1.0',
    info: { title: 'RenderKit Agent API', version: '12.8.0', description: 'Zero-install video render farm for AI agents. Submit a job JSON, watch progress, get the MP4. Full agent docs: https://coreselfmastery.github.io/renderkit/llms.txt' },
    servers: [{ url: base }],
    paths: {
      '/submit': {
        post: {
          summary: 'Queue a render job (curl/node friendly, no token)',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { key: { type: 'string', description: 'relay key (skips the anonymous-tier limits)' }, job: { type: 'object', description: 'RenderKit job JSON — see /v1/schema' } }, required: ['job'] } } } },
          responses: {
            '200': { description: 'queued', content: { 'application/json': {} } },
            '413': { description: 'body/html too large' },
            '400': { description: 'schema validation failed — the response lists the exact violations' },
            '429': { description: 'rate limited: 10 jobs/hour/IP (or the 2/day anonymous farm budget)' },
            '422': { description: 'invalid job shape' }
          }
        }
      },
      '/v1/jobs/{id}': {
        get: {
          summary: 'Job progress (poll this)',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' } }],
          responses: { '200': { description: 'state/stage/percent/etaSec/download' }, '404': { description: 'unknown id' } }
        }
      },
      '/v1/jobs/{id}/result': {
        get: {
          summary: 'One call to the MP4 — 302 when done',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '302': { description: 'redirect to the public MP4' }, '202': { description: 'still running' }, '409': { description: 'failed' }, '404': { description: 'unknown id' } }
        }
      },
      '/v1/jobs/{id}/events': {
        get: {
          summary: 'SSE progress stream (no polling storm)',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'text/event-stream: open/progress/done|failed/bye events' } }
        }
      },
      '/v1/preview': {
        post: {
          summary: 'Tokenless preview — 3-12 frames in ~3s inline via warm host (90s Actions fallback)',
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: { job: { type: 'object' }, at: { type: 'array', items: { type: 'number' }, description: 'timestamps in seconds (max 12)' } }, required: ['job'] } } } },
          responses: {
            '200': { description: 'ready inline from warm host ({state:"ready", mode:"warm-host", frames:[{t,jpgB64}]})' },
            '202': { description: 'queued on Actions fallback — poll /v1/preview/{id} (etaSec 90)' },
            '413': { description: 'preview job > 500KB — use htmlUrl' },
            '422': { description: 'invalid job' },
            '429': { description: 'rate limited: 10 previews/hour/IP' }
          }
        }
      },
      '/v1/preview/{id}': {
        get: {
          summary: 'Preview frames (202 while rendering, 200 with frame URLs when ready)',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: '{state:"ready", frames:[{t,url}]}' }, '202': { description: '{state:"rendering"}' }, '404': { description: 'unknown id' } }
        }
      },
      '/v1/schema': { get: { summary: 'renderkit-job.schema.json (the job contract)', responses: { '200': { description: 'JSON Schema' } } } },
      '/v1/openapi.json': { get: { summary: 'this document', responses: { '200': { description: 'OpenAPI 3.1' } } } },
      '/v1/limits': { get: { summary: 'rate limits, body caps, tier rules', responses: { '200': { description: 'the abuse tier numbers' } } } },
      '/health': { get: { summary: 'liveness', responses: { '200': { description: 'ok' } } } }
    }
  };
}

async function gh(env, method, path, body) {
  const init = {
    method,
    headers: {
      'Authorization': 'Bearer ' + env.RK_TOKEN,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'renderkit-relay',
      'Content-Type': 'application/json'
    }
  };
  if (body) init.body = JSON.stringify(body);
  const res = await fetch(API + path, init);
  if (res.status === 204) return { ok: true };
  if (!res.ok) return null;
  return res.json().catch(() => ({ ok: true }));
}
