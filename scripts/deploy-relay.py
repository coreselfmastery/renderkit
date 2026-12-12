#!/usr/bin/env python3
"""deploy-relay.py — deploy worker/relay.js to Cloudflare WITHOUT wrangler.

The one-command path in wrangler.toml assumes you have wrangler installed.
This script does the same job through the public CF API, so the sandbox
agents (and any machine with nothing but curl-level HTTP) can deploy:

    export CF_API_TOKEN=cfut_... CF_ACCOUNT_ID=...
    export RK_TOKEN=<GitHub PAT, contents:write>      # optional: re-set secret
    export RELAY_KEY=<shared key for the keyed tier>  # optional: set/rotate
    export RK_PREVIEW_URL=https://....instabox.sh    # optional: warm preview host
    python3 scripts/deploy-relay.py

Behaviour:
  1. PUT the script (multipart: metadata + module) with the plain vars and
     the KV binding from wrangler.toml. Secret bindings are NOT declared in
     this upload — re-declare them right after (step 2) so the values are
     never dropped mid-deploy.
  2. PUT each provided secret (RK_TOKEN / RELAY_KEY) via the secrets
     endpoint. Secrets you do not pass are left untouched.
  3. GET /health on the workers.dev host and print the live config.

The script never prints secret values (names only).
"""
import json
import os
import sys
import urllib.request
import urllib.error

API = 'https://api.cloudflare.com/client/v4'

# --- config from wrangler.toml (kept in sync manually) ----------------------
NAME = 'renderkit-relay'
MAIN = 'worker/relay.js'
COMPAT = '2024-09-01'
VARS = {'OWNER': 'coreselfmastery', 'REPO': 'renderkit', 'BRANCH': 'main'}
KV_BINDINGS = {'RATE_LIMIT': 'dec51794e693473389b01abb465f01ae'}
SUBDOMAIN = 'coreselfmastery'  # *.workers.dev host


def cf(token, account, path, data=None, method=None, raw=None, ctype='application/json'):
    url = API + path.format(account=account)
    req = urllib.request.Request(url, method=method or ('POST' if data is not None or raw is not None else 'GET'))
    req.add_header('Authorization', 'Bearer ' + token)
    if data is not None:
        raw = json.dumps(data).encode()
        ctype = 'application/json'
    if raw is not None:
        req.add_header('Content-Type', ctype)
        req.data = raw
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            body = r.read()
    except urllib.error.HTTPError as e:
        raise SystemExit('CF API %s -> HTTP %s: %s' % (path, e.code, e.read().decode()[:400]))
    return json.loads(body or b'{}')


def main():
    token = os.environ.get('CF_API_TOKEN', '')
    account = os.environ.get('CF_ACCOUNT_ID', '')
    if not token or not account:
        raise SystemExit('need CF_API_TOKEN and CF_ACCOUNT_ID in the environment')
    here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    script = open(os.path.join(here, MAIN), 'rb').read()

    # optional overrides
    name = os.environ.get('RELAY_NAME', NAME)
    subdomain = os.environ.get('RELAY_SUBDOMAIN', SUBDOMAIN)
    host = 'https://%s.%s.workers.dev' % (name, subdomain)

    v = cf(token, account, '/user/tokens/verify')
    if not v.get('success'):
        raise SystemExit('CF token failed verification')
    print('[deploy] token ok')

    # v12.6: the warm preview host (InstaBox machine running
    # engine/preview-server.js). Plain var, not a secret — an optional URL.
    preview_url = os.environ.get('RK_PREVIEW_URL', '').strip()
    preview_timeout = os.environ.get('RK_PREVIEW_TIMEOUT_MS', '').strip()
    # v12.7: wake-on-demand — INSTABOX_KEY is a SECRET, the machine id a var.
    instabox_machine = os.environ.get('INSTABOX_MACHINE', '').strip()

    # 1) upload the script (plain vars + KV only; secrets re-set in step 2)
    bindings = [{'type': 'plain_text', 'name': k, 'text': val} for k, val in VARS.items()]
    bindings += [{'type': 'kv_namespace', 'name': k, 'namespace_id': val} for k, val in KV_BINDINGS.items()]
    if preview_url:
        bindings.append({'type': 'plain_text', 'name': 'RK_PREVIEW_URL', 'text': preview_url})
        print('[deploy] warm preview host wired: %s' % preview_url)
    if preview_timeout:
        bindings.append({'type': 'plain_text', 'name': 'RK_PREVIEW_TIMEOUT_MS', 'text': preview_timeout})
    if instabox_machine:
        bindings.append({'type': 'plain_text', 'name': 'INSTABOX_MACHINE', 'text': instabox_machine})
        print('[deploy] wake-on-demand machine: %s' % instabox_machine)
    metadata = {
        'main_module': 'relay.js',
        'compatibility_date': COMPAT,
        'bindings': bindings
    }
    boundary = '----rkdeploy' + str(os.getpid())
    parts = []
    parts.append(('--' + boundary + '\r\nContent-Disposition: form-data; name="metadata"; filename="metadata.json"\r\n'
                  'Content-Type: application/json\r\n\r\n' + json.dumps(metadata) + '\r\n').encode())
    parts.append(('--' + boundary + '\r\nContent-Disposition: form-data; name="relay.js"; filename="relay.js"\r\n'
                  'Content-Type: application/javascript+module\r\n\r\n').encode() + script + ('\r\n').encode())
    parts.append(('--' + boundary + '--\r\n').encode())
    body = b''.join(parts)
    r = cf(token, account, '/accounts/{account}/workers/scripts/' + name,
           method='PUT', raw=body, ctype='multipart/form-data; boundary=' + boundary)
    if not r.get('success'):
        raise SystemExit('script upload failed: ' + json.dumps(r.get('errors'))[:400])
    print('[deploy] script uploaded (%d bytes)' % len(script))

    # 2) secrets — only the ones provided; untouched otherwise
    for env_name, label in (('RK_TOKEN', 'GitHub PAT'), ('RELAY_KEY', 'relay key'), ('INSTABOX_KEY', 'InstaBox wake key')):
        val = os.environ.get(env_name, '')
        if not val:
            print('[secrets] %s: not provided — leaving as-is' % env_name)
            continue
        r = cf(token, account, '/accounts/{account}/workers/scripts/%s/secrets' % name,
               method='PUT', data={'name': env_name, 'text': val, 'type': 'secret_text'})
        if not r.get('success'):
            raise SystemExit('secret %s failed: %s' % (env_name, json.dumps(r.get('errors'))[:300]))
        print('[secrets] %s set (%s)' % (env_name, label))

    # 3) live check (the edge takes a few seconds to agree on the new deploy —
    # a 403/404 right after PUT is propagation, not failure, so retry)
    import time
    import urllib.request as u
    import urllib.error
    h = None
    for attempt in range(9):
        try:
            req_h = u.Request(host + '/health', headers={'User-Agent': 'renderkit-deploy/1.0'})
            with u.urlopen(req_h, timeout=30) as resp:
                h = json.loads(resp.read())
            break
        except urllib.error.HTTPError as e:
            if e.code in (403, 404, 522) and attempt < 8:
                time.sleep(5)
                continue
            raise SystemExit('health check failed: HTTP %s at %s/health' % (e.code, host))
        except Exception as e:
            if attempt < 8:
                time.sleep(5)
                continue
            raise SystemExit('health check failed: ' + str(e))
    print('[health]', json.dumps(h))
    print('[deploy] live at ' + host)


if __name__ == '__main__':
    main()
