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
import urllib.parse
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


# v13 (B1/B3 parity with rk.mjs): friendly durations, strict timeline checks
KNOWN_TYPES = ["image", "video", "text", "shape", "counter", "sticker", "graphic", "scene3d", "audio", "bgm", "vo"]
KNOWN_KINETICS = ["none", "popWords", "charSlide", "typewriter", "wobble", "focus", "hormozi", "karaoke", "bounce", "glitchText", "shake", "fade"]
KNOWN_ENTERS = ["none", "fade", "fadeUp", "fadeDown", "slideL", "slideR", "slideUp", "slideDown", "zoomIn", "zoomOut", "popIn", "bounceUp", "spinIn", "typewriter", "glitch"]
KNOWN_EXITS = ["none", "fade", "fadeOut", "shrink", "slideL", "slideR", "slideUp", "slideDown", "zoomIn", "zoomOut", "glitch"]
RECIPE_IDS = ["three-hook-reel", "chapter-doc", "data-escalation", "explainer-step", "versus-split", "countdown-banger", "story-arc", "myth-buster", "kinetic-monologue", "product-drop", "tutorial-loop", "quote-card", "trend-teardown", "calm-asmr-loop"]


def _did_you_mean(wrong, known):
    import difflib
    best = difflib.get_close_matches(str(wrong), list(known), n=1)
    return (' — did you mean "%s"?' % best[0]) if best else (" — valid: " + ", ".join(known))


def parse_duration(v):
    """Engine-identical friendly durations ("8s", "1:30", "2m 30s", "auto")."""
    if isinstance(v, (int, float)) and v > 0:
        return float(v)
    if not isinstance(v, str):
        return None
    s = v.strip().lower()
    if s == "auto":
        return -1
    m = re.match(r"^(\d{1,3}):(\d{1,2})(?::(\d{1,2}))?$", s)
    if m:
        a, b, c = int(m.group(1)), int(m.group(2)), int(m.group(3) or 0)
        return a * 3600 + b * 60 + c if m.group(3) else a * 60 + b
    if re.match(r"^-?\d+(\.\d+)?$", s):
        f = float(s)
        return f if f > 0 else None
    unit = re.findall(r"(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)(?![a-z])", s)
    if unit:
        mult = {"ms": 0.001, "s": 1, "sec": 1, "secs": 1, "second": 1, "seconds": 1,
                "m": 60, "min": 60, "mins": 60, "minute": 60, "minutes": 60,
                "h": 3600, "hr": 3600, "hrs": 3600, "hour": 3600, "hours": 3600}
        total = sum(float(n) * mult[u[:6].rstrip("0123456789") or u] * (1 if u in mult else 1) for n, u in unit)
        total = 0
        for n, u in unit:
            total += float(n) * (mult.get(u) or (0.001 if u == "ms" else 1 if u[0] == "s" else 60 if u[0] == "m" else 3600))
        return total if total > 0 else None
    return None


def validate_job(job) -> list:
    errs = []
    if not isinstance(job, dict):
        return ["job is not an object"]
    if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", str(job.get("id") or "")):
        errs.append("id must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}")
    dur = parse_duration(job.get("duration"))
    if dur is None:
        errs.append('duration must be a number > 0, a friendly string ("1:30", "8s", "2m 30s"), or "auto"')
    dur_s = None if dur == -1 else dur
    if not (job.get("html") or job.get("htmlUrl") or job.get("timeline")):
        errs.append("needs html, htmlUrl or timeline")
    if len(str(job.get("html") or "")) > 600000:
        errs.append("html > 600KB")
    tl = job.get("timeline") or {}
    for i, t in enumerate(tl.get("tracks") or []):
        ty = str(t.get("type") or "")
        if ty and ty not in KNOWN_TYPES:
            errs.append("timeline.tracks[%d].type \"%s\" is not a renderable track type%s" % (i, ty, _did_you_mean(ty, KNOWN_TYPES)))
            continue
        if t.get("kinetic") is not None and str(t.get("kinetic")) not in KNOWN_KINETICS:
            errs.append("timeline.tracks[%d].kinetic \"%s\" is unknown%s" % (i, t.get("kinetic"), _did_you_mean(t.get("kinetic"), KNOWN_KINETICS)))
        ent = (t.get("enter") or {}).get("type")
        if ent and ent not in KNOWN_ENTERS:
            errs.append("timeline.tracks[%d].enter.type \"%s\" is unknown%s" % (i, ent, _did_you_mean(ent, KNOWN_ENTERS)))
        ext = (t.get("exit") or {}).get("type")
        if ext and ext not in KNOWN_EXITS:
            errs.append("timeline.tracks[%d].exit.type \"%s\" is unknown%s" % (i, ext, _did_you_mean(ext, KNOWN_EXITS)))
        if t.get("end") is not None and dur_s and float(t["end"]) > float(dur_s) + 0.05:
            errs.append('track "%s" ends at %ss > duration %ss' % (t.get("type"), t.get("end"), dur_s))
        if re.search(r"\.(mp4|webm|mov)(\?|$)", str(t.get("src") or ""), re.I) and not re.match(r"^https?://", str(t.get("src") or "")):
            errs.append('relative video src "%s" — use https URLs' % t.get("src"))
    rc = job.get("recipe")
    if rc and rc not in RECIPE_IDS:
        errs.append('recipe "%s" is not in recipes/index.json%s' % (rc, _did_you_mean(rc, RECIPE_IDS)))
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
        # v12.5: tokenless preview through the relay (no PAT, no browser).
        relay = os.environ.get("RK_RELAY_URL", "https://renderkit-relay.coreselfmastery.workers.dev").rstrip("/")
        times = []
        for x in at.split(","):
            try:
                times.append(float(x))
            except ValueError:
                pass
        status, q = http(relay + "/v1/preview", method="POST", payload={"job": job, "at": times})
        if status == 0:
            die(5, "relay preview network error")
        if status not in (200, 201, 202):
            die(5, "relay preview failed: HTTP %s %s" % (status, (q or {}).get("error", "")))

        def show_frames(j, mode=None, ms=None):
            # two frame shapes: {t, url} (Pages) or {t, jpgB64} (warm host, KV cache)
            import base64 as _b64
            frames = j.get("frames") or []
            out_files = []
            out_urls = []
            outdir = os.path.abspath("previews-%s" % job["id"])
            os.makedirs(outdir, exist_ok=True)
            for fr in frames:
                fn = "f-%ss.jpg" % str(fr.get("t", 0)).replace(".", "_")
                if fr.get("jpgB64"):
                    p = os.path.join(outdir, fn)
                    with open(p, "wb") as fh:
                        fh.write(_b64.b64decode(fr["jpgB64"]))
                    out_files.append(p)
                elif fr.get("url"):
                    out_urls.append(fr["url"])
            if JSON_OUT:
                say({"ok": True, "id": job["id"], "relay": True, "mode": mode or j.get("mode"),
                     "frames": out_files + out_urls, "index": j.get("index")})
            else:
                extra = (" in %.1fs (warm host)" % (ms / 1000.0)) if ms else ""
                print("\npreviews ready%s:" % extra)
                for u in out_files + out_urls:
                    print("  " + u)
            return

        # warm host fast path: frames came back INLINE in the POST response
        if isinstance(q, dict) and q.get("state") == "ready" and q.get("frames"):
            show_frames(q, q.get("mode"), q.get("renderedInMs"))
            return
        if not JSON_OUT:
            sys.stdout.write("preview queued via relay (no PAT needed) ")
            sys.stdout.flush()
        t0 = time.time()
        while True:
            if time.time() - t0 > 300:
                die(5, "preview timeout (~90s expected) — poll %s/v1/preview/%s" % (relay, job["id"]))
            time.sleep(4)
            if not JSON_OUT:
                sys.stdout.write(".")
                sys.stdout.flush()
            st, j = http(relay + "/v1/preview/" + urllib.parse.quote(job["id"]))
            if st == 200 and isinstance(j, dict) and j.get("state") == "ready" and j.get("frames"):
                show_frames(j)
                return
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


def vo_text(job) -> str:
    parts = []
    for t in ((job.get("audio") or {}).get("vo") or []):
        parts.append(str(t.get("src") or t.get("script") or ""))
    for t in ((job.get("timeline") or {}).get("tracks") or []):
        if t and t.get("type") == "vo":
            parts.append(str(t.get("src") or t.get("script") or ""))
    import re as _re
    return _re.sub(r"^(kokoro[:@0-9a-z_.+\s]*:|tts(-[a-z-]+)?:|clone:)", " ", " ".join(parts), flags=_re.I).strip()


LOOK_TOKENS = {
    "palette": ["goldwindow", "bloodsimple", "terminalgreen", "papercut", "ultraviolet", "morningshow", "moneymoon", "brutalist", "botanical", "sandstorm", "coldsteel", "risograph"],
    "type": ["broadcast", "editorial", "monowave", "hormozi", "documentary", "stencil", "handcut", "ticker"],
    "motion": ["punchy", "smooth", "kinetic", "cinematic", "typewriter", "glitchcut"],
    "texture": ["cinema", "clean", "analog", "broadcast", "print", "hologram"],
    "rhythm": ["reel", "documentary", "explainer", "trailer", "lecture"],
    "sound": ["documentary", "hype", "tense", "playful", "minimal"],
}
VISUAL_TYPES = ("image", "video", "text", "shape", "counter", "sticker", "graphic", "scene3d")


def lint_job(job, with_taste=False):
    E, W = [], []
    stats = {"tracks": 0, "visual": 0, "imagery": 0, "words": 0, "sfx": 0, "sfxDistinct": 0, "cuts": 0, "z": 0, "coverage": 0, "textRatio": 0}
    tracks = [t for t in ((job.get("timeline") or {}).get("tracks") or []) if t]
    dur = parse_duration(job.get("duration"))
    dur = None if dur == -1 else dur
    dur = parse_duration(job.get("duration"))
    dur = None if dur == -1 else dur
    vo = vo_text(job)
    stats["words"] = len(vo.split()) if vo else 0
    sfx = list((job.get("audio") or {}).get("sfx") or []) + [t for t in tracks if t.get("type") == "audio"]
    stats["sfx"] = len(sfx)
    stats["sfxDistinct"] = len({str(t.get("src") or "").split(":", 1)[-1] for t in sfx})
    bgm = list((job.get("audio") or {}).get("bgm") or []) + [t for t in tracks if t.get("type") == "bgm"]
    stats["tracks"] = len(tracks)

    err = lambda i, m: E.append({"id": i, "msg": m})  # noqa: E731
    warn = lambda i, m: W.append({"id": i, "msg": m})  # noqa: E731

    if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", str(job.get("id") or "")):
        err("id-hygiene", "id must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ (and never reuse a finished id)")
    if not (job.get("html") or job.get("htmlUrl") or job.get("timeline")):
        err("one-source", "needs exactly one of timeline | html | htmlUrl")
    if dur is not None and not (0.5 <= dur <= 14400):
        err("duration-bounds", "duration must be 0.5..14400s")
    for t in tracks:
        if t.get("end") is not None and t.get("start") is not None and float(t["end"]) <= float(t["start"]):
            err("duration-bounds", 'track "%s" at %ss ends (%ss) before it starts' % (t.get("type"), t.get("start"), t.get("end")))
        elif t.get("end") is not None and dur and float(t["end"]) > dur + 0.05:
            err("duration-bounds", 'track "%s" ends at %ss > duration %ss' % (t.get("type"), t.get("end"), dur))
    if job.get("look"):
        for axis, val in job["look"].items():
            if axis not in LOOK_TOKENS:
                err("look-tokens", 'look axis "%s" unknown — palette/type/motion/texture/rhythm/sound' % axis)
            elif val not in LOOK_TOKENS[axis]:
                err("look-tokens", "look.%s '%s' unknown — valid: %s" % (axis, val, ", ".join(LOOK_TOKENS[axis])))

    visuals = [t for t in tracks if t.get("type") in VISUAL_TYPES]
    stats["visual"] = len(visuals)
    if tracks:
        if not any((float(t.get("start") or 0)) <= 0.5 for t in visuals):
            err("hook-three-seconds", "no visual track starts in the first 0.5s — the hook law needs your strongest visual at the top")
        if not any(float(t.get("at") if t.get("at") is not None else t.get("start") or 0) <= 3 for t in sfx) and not (job.get("audio") or {}).get("autoSfx"):
            err("hook-three-seconds", "no sfx lands in the first 3s — pair the hook with a hit (sfx:impact/riser)")
    # v13 (B2): the two rules a 26-text-track job sailed through
    IMAGERY_TYPES = ("image", "video", "graphic", "scene3d")
    visuals = [t for t in tracks if t.get("type") in VISUAL_TYPES]
    imagery = [t for t in visuals if t.get("type") in IMAGERY_TYPES]
    stats["visual"] = len(visuals)
    stats["imagery"] = len(imagery)
    spans = sorted([[max(0.0, float(t.get("start") or 0)), min(dur, float(t["end"]) if t.get("end") is not None else dur)] for t in imagery if dur and min(dur, float(t["end"]) if t.get("end") is not None else dur) > max(0.0, float(t.get("start") or 0))])
    covered, cur = 0.0, None
    for sp in spans:
        if cur is None:
            cur = [sp[0], sp[1]]
        elif sp[0] <= cur[1]:
            cur[1] = max(cur[1], sp[1])
        else:
            covered += cur[1] - cur[0]
            cur = [sp[0], sp[1]]
    if cur:
        covered += cur[1] - cur[0]
    stats["coverage"] = round(covered / dur, 3) if dur else 0
    textish = sum(1 for t in visuals if t.get("type") in ("text", "counter", "sticker"))
    stats["textRatio"] = round(textish / len(visuals), 3) if visuals else 0
    if dur and dur >= 15 and len(visuals) >= 4 and stats["coverage"] < 0.3:
        err("visual-coverage", "imagery covers %d%% of %ds — need >=30%% (add image/video/scene3d b-roll; text alone renders as slides)" % (stats["coverage"] * 100, dur))
    if len(visuals) >= 4 and stats["textRatio"] > 0.7:
        err("text-ratio", "%d%% of visual tracks are text/counter/sticker (max 70%%) — swap some for imagery" % (stats["textRatio"] * 100))
    if dur and dur >= 15 and len(visuals) >= 3 and not imagery:
        err("visual-coverage", "zero image/video/scene3d/graphic tracks — a >=15s job of pure text reads as a slideshow")
    for t in visuals:
        st, en = float(t.get("start") or 0), float(t.get("end") or dur or 0)
        animated = bool(t.get("kenburns") or t.get("camera") or t.get("keyframes") or (t.get("kinetic") and t.get("kinetic") != "none") or (t.get("type") == "counter" and t.get("pop") is not False) or t.get("type") == "scene3d")
        if en - st > 6 and not animated:
            err("static-holds", 'track "%s" (%ss-%ss) holds static for %ds > 6s — add kenburns / camera / kinetic text / pop' % (t.get("type"), st, en, en - st))
    if vo and dur and dur >= 10 and not (job.get("captions") or []) and not (job.get("words") or []) and not ((job.get("speech") or {}).get("align")):
        err("captions-present", "VO without captions and speech.align is off — captions drive autoSfx + preview marks (skills §1)")
    for c in job.get("captions") or []:
        if dur and float(c.get("end") or 0) > dur + 0.05:
            err("caption-window", 'caption "%s" ends at %ss > duration %ss' % (str(c.get("text"))[:28], c.get("end"), dur))
        n = len(str(c.get("text") or "").split())
        if n > 7:
            warn("captions-present", 'caption "%s…" chunks %d words — 2-5 reads at speed' % (str(c.get("text"))[:24], n))
    if stats["words"] and dur:
        need = stats["words"] / 2.6 + 0.6
        if need > dur * 1.1:
            err("vo-fit", "VO needs ~%ds (%d words @2.6w/s) but duration is %ds — use 'auto' or extend" % (need, stats["words"], dur))
    if tracks and not job.get("html"):
        if not bgm:
            err("audio-floor", "no bgm — the preflight checklist wants bgm + 2-3 sfx minimum")
        if len(sfx) < 2 and not (job.get("audio") or {}).get("autoSfx"):
            err("audio-floor", "only %d sfx — the checklist wants at least 2 (whoosh/riser/impact)" % len(sfx))
    for tr in ((job.get("timeline") or {}).get("transitions") or []):
        if tr.get("at") is None or not tr.get("type"):
            err("transitions-well-formed", "transition needs at + type")
        elif dur and float(tr["at"]) > dur:
            err("transitions-well-formed", "transition at %ss > duration" % tr["at"])
        elif tr.get("dur") is not None and not (0.3 <= float(tr["dur"]) <= 0.45):
            warn("transition-length", "transition at %ss is %ss — 0.3-0.45s reads best (skills §13)" % (tr.get("at"), tr.get("dur")))
    for t in [x for x in tracks if x.get("type") in ("text", "counter")]:
        size = float((t.get("style") or {}).get("size") or t.get("size") or 0)
        if size and size < 2.5:
            err("text-legibility", "text track at %ss size %srem < 2.5rem floor (28px @1080p)" % (t.get("start"), size))
    for t in tracks:
        if t.get("type") == "video" and t.get("src") and not re.match(r"^(https?:|data:)", str(t.get("src"))) and not re.match(r"^(sfx|bgm|gen|farm|ai):", str(t.get("src") or ""), re.I):
            err("relative-video-src", 'video track src "%s" is not an https URL' % str(t.get("src"))[:40])
        if t.get("type") == "image" and not (t.get("src") or t.get("search") or t.get("gen")):
            err("track-completeness", "image track at %ss has no src/search/gen" % t.get("start"))
        if t.get("type") == "text" and not str(t.get("text") or "").strip():
            err("track-completeness", "text track at %ss is empty" % t.get("start"))
        if t.get("type") == "counter" and t.get("to") is None:
            err("track-completeness", "counter at %ss needs 'to'" % t.get("start"))
    starts = sorted(float(t.get("start") or 0) for t in visuals)
    stats["cuts"] = len([s for i, s in enumerate(starts) if i == 0 or s - starts[i - 1] > 0.25])
    stats["z"] = len({float(t.get("z") or 0) for t in visuals})
    if with_taste:
        if len(visuals) >= 3 and stats["z"] < 2:
            warn("z-depth", "all visuals share one z plane — 2-3 depth layers separate slideshow from cinema (skills §8)")
        if tracks and not (job.get("vars") or (job.get("timeline") or {}).get("style") or job.get("captionsStyle") or job.get("look")):
            warn("look-authored", "no authored look — pick tokens (job.look) or a recipe from recipes/")
        for t in [x for x in tracks if x.get("type") == "image" and x.get("search")]:
            q = str((t.get("search") or {}).get("query") or "")
            if q and len(q.split()) < 4:
                warn("b-roll-literal", 'image query "%s" is too thin — literal subject + setting + lighting (skills §14)' % q)
        if stats["sfxDistinct"] < 3:
            warn("sfx-variety", "only %d distinct sfx — 3+ keeps the sound design from repeating" % stats["sfxDistinct"])
        if stats["cuts"] >= 3 and dur:
            mean = dur / stats["cuts"]
            if mean > 3.5:
                warn("cut-rhythm", "mean shot length %.1fs — cuts want 1.5-3.5s (skills §2)" % mean)
        if (job.get("output") or {}).get("format") == "gif" and dur and dur > 10:
            warn("export-fit", "gif > 10s explodes in size — use webm")
    return {"errors": E, "warnings": W, "stats": stats}


def cmd_lint():
    f = positional(0)
    with_taste = "--taste" in ARGV
    if not f:
        die(2, "usage: rk lint job.json [--craft|--taste]")
    job = load_job_file(f)
    r = lint_job(job, with_taste)
    if JSON_OUT:
        say({"id": job.get("id"), "ok": not r["errors"], "errors": r["errors"], "warnings": r["warnings"], "stats": r["stats"]})
        sys.exit(2 if r["errors"] else 0)
    s = r["stats"]
    lines = ["rk lint %s · %s" % ("(craft + taste)" if with_taste else "(craft — blocking)", job.get("id"))]
    lines.append("  stats: %(tracks)d tracks · %(visual)d visual · %(cuts)d cuts · %(words)d VO words · %(sfx)d sfx (%(sfxDistinct)d distinct) · %(z)d z-planes" % s)
    for e in r["errors"]:
        lines.append("  x [craft] %s: %s" % (e["id"], e["msg"]))
    for w in r["warnings"]:
        lines.append("  ! [taste] %s: %s" % (w["id"], w["msg"]))
    lines.append("  FAIL — %d craft violation(s)" % len(r["errors"]) if r["errors"] else "  PASS — craft clean" + (" (%d taste note(s))" % len(r["warnings"]) if r["warnings"] else ""))
    say("\n".join(lines))
    sys.exit(2 if r["errors"] else 0)


def cmd_review():
    f = positional(0)
    if not f:
        die(2, "usage: rk review job.json")
    job = load_job_file(f)
    r = lint_job(job, True)
    s = r["stats"]
    dur = parse_duration(job.get("duration"))
    dur = None if dur == -1 else dur
    score = 100 - len(r["errors"]) * 15 - min(20, len(r["warnings"]) * 5)
    if dur and s["cuts"]:
        mean = dur / s["cuts"]
        score += 4 if 1.5 <= mean <= 3.5 else -4
    if s["sfxDistinct"] >= 3:
        score += 3
    if s["z"] >= 2:
        score += 3
    if s["words"] and dur and (s["words"] / 2.6 + 0.6) <= dur:
        score += 2
    score = max(0, min(100, score))
    verdict = ("fix the craft gate first" if r["errors"] else "strong" if score >= 85 else "solid — tighten taste notes" if score >= 70 else "thin — more cuts, sound, depth")
    say({
        "id": job.get("id"), "score": score, "verdict": verdict, "ok": not r["errors"],
        "craft": r["errors"], "taste": r["warnings"],
        "pacing": {"durationSeconds": dur, "cuts": s["cuts"], "meanShotSeconds": round(dur / s["cuts"], 2) if s["cuts"] and dur else None, "voWords": s["words"]},
        "sound": {"sfx": s["sfx"], "distinct": s["sfxDistinct"], "bgm": bool((job.get("audio") or {}).get("bgm") or [t for t in ((job.get("timeline") or {}).get("tracks") or []) if t.get("type") == "bgm"])},
        "depth": {"zPlanes": s["z"]},
        "note": "scores gate at 70 for publish; taste notes are advisory (rk review never auto-picks)",
    })
    sys.exit(2 if r["errors"] else 0)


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
        "lint": cmd_lint,
        "review": cmd_review,
        "preview": cmd_preview,
        "submit": cmd_submit,
        "watch": cmd_watch_get,
        "get": cmd_watch_get,
        "doctor": cmd_doctor,
    }
    fn = table.get(cmd)
    if not fn:
        die(2, "unknown command: %s (validate|lint|review|preview|submit|watch|get|doctor)" % cmd)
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
