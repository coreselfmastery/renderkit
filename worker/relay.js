/**
 * RenderKit v12 — zero-token submission relay (Cloudflare Worker).
 *
 * Deploy: wrangler deploy worker/relay.js   (or via the CF API — see README)
 *   secrets: RK_TOKEN  (a GitHub PAT with contents:write on this repo)
 *            RELAY_KEY (optional — required from browsers/anonymous submitters;
 *                       agents with no key go through the abuse-limited tier)
 *   vars:    OWNER, REPO, BRANCH
 *
 * The Worker ONLY writes queue/*.json — it cannot render, delete or read
 * anything else, so a leaked key is worst-case: someone queues a job.
 *
 * v12 hardening (public endpoint = someone WILL hammer it):
 *   - per-IP rate limit: 10 jobs/hour (best-effort per isolate, no KV needed)
 *   - 1.5 MB body cap on top of the 600 KB html cap
 *   - anonymous tier (no RELAY_KEY) may NOT submit farm:/gen: jobs — those
 *     burn the Kaggle GPU quota and must never be free for strangers
 *   - idempotency: same id + same job content = same queue commit (overwrite,
 *     no duplicate renders)
 *   - GET /v1/jobs/{id} — live progress read-through for `rk watch`
 *
 * Endpoints:
 *   POST /submit              body: { key?, job: <job JSON> } -> { ok, id, watch }
 *   GET  /v1/jobs/{id}        -> { state, stage, percent, etaSec, download }
 *   GET  /health              -> { ok, repo, queue }
 */

const API = 'https://api.github.com';
const IP_LIMIT_PER_HOUR = 10;
const BODY_CAP = 1500000;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, x-relay-key, Idempotency-Key'
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method === 'GET' && url.pathname === '/health') {
      return Response.json({ ok: true, repo: env.OWNER + '/' + env.REPO, queue: 'queue/' }, { headers: cors });
    }
    if (request.method === 'GET' && url.pathname.startsWith('/v1/jobs/')) {
      const id = url.pathname.slice('/v1/jobs/'.length).replace(/\.json$/, '');
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) return Response.json({ error: 'bad id' }, { status: 400, headers: cors });
      const repo = env.OWNER + '/' + env.REPO;
      const p = await gh(env, 'GET', '/repos/' + repo + '/contents/progress/' + encodeURIComponent(id) + '.json');
      if (!p || !p.content) return Response.json({ state: 'unknown' }, { status: 404, headers: cors });
      let d = null;
      try { d = JSON.parse(atob((p.content || '').replace(/\n/g, ''))); } catch (e) {}
      if (!d) return Response.json({ state: 'unknown' }, { status: 404, headers: cors });
      return new Response(JSON.stringify({
        state: d.stage === 'done' ? 'done' : d.stage === 'failed' ? 'failed' : 'running',
        stage: d.stage || 'queued', percent: d.percent || 0,
        framesDone: d.framesDone, etaSec: d.etaSec, note: d.note, download: d.download
      }), { headers: Object.assign({ 'Cache-Control': 'public, max-age=5' }, cors) });
    }
    if (request.method === 'POST' && (url.pathname === '/submit' || url.pathname === '/' || url.pathname === '/v1/jobs')) {
      // v12: per-IP hourly budget — a public submit endpoint is a free render
      // farm for anyone with a loop unless we cap it on day one.
      const ip = (request.headers.get('cf-connecting-ip') || 'unknown').slice(0, 64);
      const now = Date.now();
      if (!globalThis.__rkIps) globalThis.__rkIps = new Map();
      const hits = (globalThis.__rkIps.get(ip) || []).filter((t) => now - t < 3600000);
      if (hits.length >= IP_LIMIT_PER_HOUR) {
        return Response.json({ error: 'rate limited: ' + IP_LIMIT_PER_HOUR + ' jobs/hour/IP' }, { status: 429, headers: cors });
      }
      hits.push(now);
      globalThis.__rkIps.set(ip, hits);
      if (globalThis.__rkIps.size > 10000) globalThis.__rkIps.clear(); // isolate memory guard

      let body;
      try { body = await request.json(); } catch (e) {
        return Response.json({ error: 'bad json' }, { status: 400, headers: cors });
      }
      const job = body.job || body;
      if (JSON.stringify(body).length > BODY_CAP) {
        return Response.json({ error: 'body too large (>1.5MB)' }, { status: 413, headers: cors });
      }
      const anon = !env.RELAY_KEY || String(body.key || request.headers.get('x-relay-key') || '') !== env.RELAY_KEY;
      if (env.RELAY_KEY && anon) {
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
      // v12: anonymous submitters may not burn the Kaggle GPU farm quota
      const raw = JSON.stringify(job);
      if (anon && (/\bfarm:/.test(raw) || /\bgen:/.test(raw) || (job.engine && job.engine.farm))) {
        return Response.json({ error: 'anonymous tier cannot submit farm:/gen: jobs (GPU quota is not free for strangers)' }, { status: 403, headers: cors });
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
      return Response.json({
        ok: true, id,
        queued: true,
        watch: 'https://' + (url.hostname) + '/v1/jobs/' + id,
        progress: 'https://raw.githubusercontent.com/' + repo + '/' + (env.BRANCH || 'main') + '/progress/' + id + '.json',
        studio: 'https://' + env.OWNER + '.github.io/' + env.REPO + '/?job=' + id
      }, { headers: cors });
    }
    return Response.json({ error: 'not found' }, { status: 404, headers: cors });
  }
};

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
