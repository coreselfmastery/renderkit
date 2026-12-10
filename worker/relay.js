/**
 * RenderKit v5 — zero-token submission relay (Cloudflare Worker).
 *
 * Deploy: wrangler deploy worker/relay.js
 *   secrets: wrangler secret put RK_TOKEN   (a GitHub PAT with contents:write)
 *            wrangler secret put RELAY_KEY  (the secret browsers must present)
 *   vars:    OWNER, REPO, BRANCH
 *
 * The public Studio then submits jobs here instead of calling api.github.com
 * with a token in the browser — the token only ever lives in the Worker.
 * The Worker ONLY writes queue/*.json — it cannot render, delete or read
 * anything else, so a leaked RELAY_KEY is worst-case: someone queues a job.
 *
 * Endpoints:
 *   POST /submit  body: { key: 'relay-key', job: <job JSON> }
 *   GET  /health  -> { ok: true, repo, queue }
 */

const API = 'https://api.github.com';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    };
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (request.method === 'GET' && url.pathname === '/health') {
      return Response.json({ ok: true, repo: env.OWNER + '/' + env.REPO, queue: 'queue/' }, { headers: cors });
    }
    if (request.method === 'POST' && (url.pathname === '/submit' || url.pathname === '/')) {
      let body;
      try { body = await request.json(); } catch (e) {
        return Response.json({ error: 'bad json' }, { status: 400, headers: cors });
      }
      const job = body.job || body;
      // 1) relay key required (unless unset = dev mode)
      if (env.RELAY_KEY) {
        const key = String(body.key || request.headers.get('x-relay-key') || '');
        if (key !== env.RELAY_KEY) return Response.json({ error: 'bad relay key' }, { status: 401, headers: cors });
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
      const repo = env.OWNER + '/' + env.REPO;
      const path = '/repos/' + repo + '/contents/queue/' + encodeURIComponent(id) + '.json';
      // 3) write via the GitHub contents API
      const rawJson = JSON.stringify(job, null, 2);
      const payload = typeof Buffer !== 'undefined' ? Buffer.from(rawJson).toString('base64') : btoa(unescape(encodeURIComponent(rawJson)));
      let sha = null;
      const head = await gh(env, 'GET', path);
      if (head && head.sha) sha = head.sha; // overwrite in-flight same-id job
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
