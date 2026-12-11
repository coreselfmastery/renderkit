#!/usr/bin/env python3
# RenderKit v12 CLI (Python, stdlib only) — the exact same contract as rk.mjs:
#   python3 rk.py validate job.json              # <1s sanity
#   python3 rk.py preview job.json --at 3,12,27   # 3 frames to Pages (~90s; needs a PAT)
#   python3 rk.py submit job.json                 # relay, no token
#   python3 rk.py watch <id>                      # stage / percent / ETA until done
#   python3 rk.py get <id>                        # the MP4 URL the moment it's done
#   python3 rk.py doctor
# Every command accepts --json. Exit codes: 0 ok · 2 invalid job · 3 render
# failed · 4 rate limited · 5 timeout.
from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

RELAY = os.environ.get("RK_RELAY", "https://renderkit-relay.coreselfmastery.workers.dev")
PAGES = "https://coreselfmastery.github.io/renderkit"
REPO = os.environ.get("RK_REPO", "coreselfmastery/renderkit")

ARGV = sys.argv[1:]
JSON_OUT = "--json" in ARGV


def say(o) -> None:
    if isinstance(o, str):
        print(o)
        return
    print(json.dumps(o, indent=None if JSON_OUT else 2, ensure_ascii=False))


def die(code: int, msg: str):
    if JSON_OUT:
        say({"error": msg, "code": code})
    else:
        print(msg, file=sys.stderr)
    sys.exit(code)


def flag_value(name: str, default=None):
    if name in ARGV:
        i = ARGV.index(name)
        if i + 1 < len(ARGV) and not ARGV[i + 1].startswith("-"):
            return ARGV[i + 1]
    pref = next((a for a in ARGV if a.startswith(name + "=")), None)
    return pref[len(name) + 1:] if pref else default


def positional(n: int):
    vals = [a for a in ARGV[1:] if not a.startswith("-")]
    return vals[n] if n < len(vals) else None


def gh_token() -> str:
    return (os.environ.get("RK_GH_TOKEN")
            or os.environ.get("GITHUB_TOKEN")
            or os.environ.get("GH_TOKEN")
            or "")


def http(url: str, method: str = "GET", payload=None, token: str = None, timeout: int = 30):
    req = urllib.request.Request(url, method=method)
    req.add_header("User-Agent", "renderkit-rk-py")
    if token:
        req.add_header("Authorization", "Bearer " + token)
        req.add_header("Accept", "application/vnd.github+json")
    body = None
    if payload is not None:
        body = json.dumps(payload).encode()
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, body, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode() or "{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode() or "{}")
        except Exception:
            return e.code, {}
    except Exception as e:  # network / timeout errors
        return 0, {"error": str(e)}


def validate_job(job) -> list:
    errs = []
    if not isinstance(job, dict):
        return ["job is not an object"]
    if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", str(job.get("id") or "")):
        errs.append("id must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}")
    dur = job.get("duration")
    if dur != "auto" and not (isinstance(dur, (int, float)) and dur > 0):
        errs.append('duration must be > 0 or "auto"')
    if not (job.get("html") or job.get("htmlUrl") or job.get("timeline")):
        errs.append("needs html, htmlUrl or timeline")
    if len(str(job.get("html") or "")) > 600000:
        errs.append("html > 600KB")
    tl = job.get("timeline") or {}
    for t in tl.get("tracks") or []:
        if t.get("end") is not None and dur != "auto" and float(t["end"]) > float(dur or 0):
            errs.append('track "%s" ends at %ss > duration %ss' % (t.get("type"), t.get("end"), dur))
        if re.search(r"\.(mp4|webm|mov)(\?|$)", str(t.get("src") or ""), re.I) and not re.match(r"^https?://", str(t.get("src") or "")):
            errs.append('relative video src "%s" — use https URLs' % t.get("src"))
    return errs


def load_job_file(f: str):
    try:
        with open(os.path.abspath(f), encoding="utf-8") as fh:
            return json.load(fh)
    except Exception as e:
        die(2, "bad json: %s" % e)


def cmd_validate():
    f = positional(0)
    if not f or f.startswith("-"):
        die(2, "usage: rk validate job.json")
    job = load_job_file(f)
    errs = validate_job(job)
    if errs:
        die(2, "INVALID:\n - " + "\n - ".join(errs))
    say({"ok": True, "id": job.get("id"), "duration": job.get("duration"),
         "tracks": len((job.get("timeline") or {}).get("tracks") or [])})


def cmd_preview():
    f = positional(0)
    at = flag_value("--at", "3,12,27")
    if not f:
        die(2, "usage: rk preview job.json [--at 3,12,27]")
    job = load_job_file(f)
    errs = validate_job(job)
    if errs:
        die(2, "INVALID:\n - " + "\n - ".join(errs))
    token = gh_token()
    if not token:
        die(2, "preview needs a PAT (set RK_GH_TOKEN / GITHUB_TOKEN) — or use `rk submit` for the tokenless relay path")
    status, _ = http("https://api.github.com/repos/%s/dispatches" % REPO, method="POST",
                     payload={"event_type": "renderkit-preview", "client_payload": {"job": job, "at": at}},
                     token=token)
    if status == 422:
        die(2, "dispatch rejected (422) — job too large for a payload? use htmlUrl")
    if status == 0:
        die(5, "dispatch network error")
    if status not in (200, 201, 204):
        die(5, "dispatch failed: HTTP %s" % status)
    base = "%s/previews/%s" % (PAGES, job["id"])
    if not JSON_OUT:
        sys.stdout.write("preview dispatched — polling %s/ " % base)
        sys.stdout.flush()
    t0 = time.time()
    while True:
        if time.time() - t0 > 300:
            die(5, "preview timeout after 5 min — check https://github.com/%s/actions" % REPO)
        time.sleep(6)
        if not JSON_OUT:
            sys.stdout.write(".")
            sys.stdout.flush()
        status, idx = http("%s/index.json?t=%d" % (base, time.time() * 1000))
        frames = (idx or {}).get("frames") if status == 200 else None
        if isinstance(frames, list) and frames:
            urls = ["%s/%s" % (base, fr["file"]) for fr in frames]
            if JSON_OUT:
                say({"ok": True, "id": job["id"], "preview": base + "/", "frames": urls})
            else:
                print("\npreviews ready in %ds:" % int(time.time() - t0))
                for u in urls:
                    print("  " + u)
            return


def cmd_submit():
    f = positional(0)
    if not f:
        die(2, "usage: rk submit job.json")
    job = load_job_file(f)
    errs = validate_job(job)
    if errs:
        die(2, "INVALID:\n - " + "\n - ".join(errs))
    payload = {"job": job}
    key = os.environ.get("RK_RELAY_KEY")
    if key:
        payload["key"] = key
    status, body = http(RELAY + "/submit", method="POST", payload=payload)
    if status == 429:
        die(4, body.get("error") or "rate limited")
    if status != 200:
        die(2 if status else 5, str(body.get("error") or ("submit failed: HTTP %s" % status)))
    say(body)


def cmd_watch_get():
    mode = sys.argv[1]
    jid = positional(0)
    if not jid:
        die(2, "usage: rk %s <id>" % mode)
    t0 = time.time()
    while True:
        if time.time() - t0 > 3600:
            die(5, "timeout after 60 min watching %s — poll again later or check the Actions run" % jid)
        status, d = http("%s/v1/jobs/%s" % (RELAY, jid))
        if status == 0:
            if mode == "get":
                die(5, "unreachable")
            say({"state": "unknown", "id": jid})
            sys.exit(5 if JSON_OUT else 0)
        state = d.get("state")
        if mode == "get":
            if state == "done":
                say({"ok": True, "id": jid, "download": d.get("download")})
                return
            if state == "failed":
                die(3, "render failed: " + str(d.get("note") or "see progress"))
        else:
            if JSON_OUT:
                say(d)
                if state in ("done", "failed"):
                    sys.exit(0 if state == "done" else 3)
            else:
                note = " ~%ss" % d["etaSec"] if d.get("etaSec") else ""
                sys.stdout.write("\r%s: %s %d%%%s   " % (jid, d.get("stage") or "?", int(d.get("percent") or 0), note))
                sys.stdout.flush()
        if state in ("done", "failed") and mode == "watch":
            print()
            sys.exit(0 if state == "done" else 3)
        time.sleep(5)


def cmd_doctor():
    out = {"python": sys.version.split()[0], "relay": None, "pages": None, "indexes": None, "token": None}
    for key, url in (("relay", RELAY + "/health"), ("limits", RELAY + "/v1/limits"),
                     ("indexes", PAGES + "/done-index.json"), ("pages", PAGES + "/gallery.html")):
        status, _ = http(url)
        out[key] = "ok" if status == 200 else ("unreachable" if status == 0 else "HTTP %s" % status)
    out["token"] = "set (rk preview available)" if gh_token() else "unset (relay-only: submit/watch/get)"
    say(out)
    if out["relay"] != "ok" or out["indexes"] != "ok":
        sys.exit(1)


def main():
    cmd = ARGV[0] if ARGV else "help"
    if cmd in ("help", "-h", "--help"):
        print(__doc__)
        return
    table = {
        "validate": cmd_validate,
        "preview": cmd_preview,
        "submit": cmd_submit,
        "watch": cmd_watch_get,
        "get": cmd_watch_get,
        "doctor": cmd_doctor,
    }
    fn = table.get(cmd)
    if not fn:
        die(2, "unknown command: %s (validate|preview|submit|watch|get|doctor)" % cmd)
    fn()


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except KeyboardInterrupt:
        sys.exit(130)
    except Exception as e:  # noqa: BLE001 — CLI last-resort guard, mirrors rk.mjs
        die(5, str(e))
