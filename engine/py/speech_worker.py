#!/usr/bin/env python3
"""
speech_worker.py — RenderKit v9 local CPU neural speech & alignment worker.

Commands:
  kokoro      Synthesize natural speech via kokoro-onnx (supports 54+ voices,
              voice blending like af_heart:0.6+am_michael:0.4, and speed).
  vad         Detect speech & silence intervals via Silero VAD.
  transcribe  CPU int8 transcription via faster-whisper + Silero VAD +
              WhisperX phoneme wav2vec2 forced alignment for word timestamps.
  align       WhisperX wav2vec2 forced alignment of a known script against audio.
"""

import argparse
import json
import os
import re
import sys
import wave


MODEL_DIR = os.environ.get("RK_MODEL_DIR", "/opt/rk-models")
KOKORO_MODEL = os.environ.get("RK_KOKORO_MODEL", os.path.join(MODEL_DIR, "kokoro-v1.0.onnx"))
KOKORO_VOICES = os.environ.get("RK_KOKORO_VOICES", os.path.join(MODEL_DIR, "voices-v1.0.bin"))

VOICE_LANG_MAP = {
    "a": "en-us",
    "b": "en-gb",
    "j": "ja",
    "z": "cmn",
    "e": "es",
    "f": "fr-fr",
    "h": "hi",
    "i": "it",
    "p": "pt-br",
}

WHISPER_LANG_FROM_VOICE = {
    "a": "en",
    "b": "en",
    "j": "ja",
    "z": "zh",
    "e": "es",
    "f": "fr",
    "h": "hi",
    "i": "it",
    "p": "pt",
}


def emit(payload, exit_code=0):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    sys.exit(exit_code)


def wav_duration(path):
    with wave.open(path, "rb") as w:
        frames = w.getnframes()
        rate = w.getframerate() or 1
        return float(frames) / float(rate)


def infer_kokoro_lang(voice_spec, explicit=None):
    if explicit and explicit.lower() not in ("auto", ""):
        e = explicit.lower()
        if e in ("en", "en_us"):
            return "en-us"
        if e in ("uk", "en_gb"):
            return "en-gb"
        if e == "zh":
            return "cmn"
        if e == "fr":
            return "fr-fr"
        if e == "pt":
            return "pt-br"
        return e
    first = voice_spec.split("+")[0].split(":")[0].strip().lower()
    if first:
        return VOICE_LANG_MAP.get(first[0], "en-us")
    return "en-us"


def split_kokoro_chunks(text, max_chars=280):
    text = re.sub(r"\s+", " ", str(text or "")).strip()
    if not text:
        return []
    parts = re.split(r"(?<=[.!?।。！？])\s+", text)
    chunks = []
    cur = ""
    for part in parts:
        part = part.strip()
        if not part:
            continue
        if len(part) > max_chars:
            if cur:
                chunks.append(cur)
                cur = ""
            clauses = re.split(r"(?<=[,;:])\s+", part)
            sub = ""
            for cl in clauses:
                if len(cl) > max_chars:
                    if sub:
                        chunks.append(sub)
                        sub = ""
                    words = cl.split(" ")
                    wbuf = ""
                    for w in words:
                        if len(wbuf) + len(w) + 1 > max_chars and wbuf:
                            chunks.append(wbuf)
                            wbuf = w
                        else:
                            wbuf = (wbuf + " " + w).strip()
                    if wbuf:
                        chunks.append(wbuf)
                elif len(sub) + len(cl) + 1 > max_chars and sub:
                    chunks.append(sub)
                    sub = cl
                else:
                    sub = (sub + " " + cl).strip()
            if sub:
                chunks.append(sub)
        elif len(cur) + len(part) + 1 > max_chars and cur:
            chunks.append(cur)
            cur = part
        else:
            cur = (cur + " " + part).strip()
    if cur:
        chunks.append(cur)
    return chunks


def resolve_blended_voice(kokoro, voice_spec):
    spec = (voice_spec or "af_heart").strip()
    if "+" not in spec and ":" not in spec:
        return spec
    blend = None
    total_w = 0.0
    for token in spec.split("+"):
        token = token.strip()
        if not token:
            continue
        if ":" in token:
            name, w_str = token.split(":", 1)
            weight = float(w_str)
        else:
            name, weight = token, 1.0
        style = kokoro.get_voice_style(name.strip())
        blend = style * weight if blend is None else (blend + style * weight)
        total_w += weight
    if blend is None:
        return "af_heart"
    if total_w > 0:
        blend = blend / total_w
    return blend


def cmd_kokoro(args):
    try:
        import numpy as np
        import soundfile as sf
        from kokoro_onnx import Kokoro
    except Exception as exc:
        emit({"ok": False, "error": f"kokoro_onnx unavailable: {exc}"}, 2)

    if not os.path.exists(KOKORO_MODEL) or not os.path.exists(KOKORO_VOICES):
        emit({
            "ok": False,
            "error": f"kokoro model files missing ({KOKORO_MODEL}, {KOKORO_VOICES})"
        }, 3)

    text = args.text or ""
    if args.text_file and os.path.exists(args.text_file):
        with open(args.text_file, "r", encoding="utf-8") as fh:
            text = fh.read()
    text = text.strip()
    if not text:
        emit({"ok": False, "error": "empty text"}, 1)

    if str(args.voice).strip().lower() == "multi":
        emit({
            "ok": False,
            "error": "voice 'multi' is handled by the engine (per-voice segment synthesis); "
                     "the worker requires a concrete voice id like af_heart",
        }, 1)

    kokoro = Kokoro(KOKORO_MODEL, KOKORO_VOICES)
    voice_arg = resolve_blended_voice(kokoro, args.voice)
    lang = infer_kokoro_lang(args.voice, args.lang)
    speed = max(0.5, min(2.0, float(args.speed)))
    chunks = split_kokoro_chunks(text)

    pieces = []
    sr = 24000
    pause = np.zeros(int(sr * 0.14), dtype=np.float32)
    for idx, chunk in enumerate(chunks):
        samples, chunk_sr = kokoro.create(chunk, voice=voice_arg, speed=speed, lang=lang)
        sr = int(chunk_sr)
        if len(chunks) > 1 and idx > 0:
            pause = np.zeros(int(sr * 0.14), dtype=np.float32)
            pieces.append(pause)
        pieces.append(np.asarray(samples, dtype=np.float32))

    audio = np.concatenate(pieces) if len(pieces) > 1 else pieces[0]
    peak = float(np.max(np.abs(audio))) if audio.size else 0.0
    if peak > 0.96:
        audio = audio * (0.94 / peak)

    out_dir = os.path.dirname(os.path.abspath(args.out))
    os.makedirs(out_dir, exist_ok=True)
    sf.write(args.out, audio, sr, subtype="PCM_16")
    dur = float(audio.shape[0]) / float(sr) if sr else 0.0
    emit({
        "ok": True,
        "engine": "kokoro-onnx",
        "voice": args.voice,
        "speed": speed,
        "lang": lang,
        "chunks": len(chunks),
        "sampleRate": sr,
        "duration": round(dur, 3),
        "file": os.path.abspath(args.out),
    })


def compute_silero_vad(audio_path, threshold=0.5, min_silence_ms=350, min_speech_ms=220, pad_ms=80):
    from silero_vad import load_silero_vad, read_audio, get_speech_timestamps
    import torch

    sr = 16000
    wav = read_audio(audio_path, sampling_rate=sr)
    total_dur = float(wav.shape[-1]) / float(sr)
    model = load_silero_vad()
    with torch.no_grad():
        raw_ts = get_speech_timestamps(
            wav,
            model,
            threshold=float(threshold),
            sampling_rate=sr,
            min_speech_duration_ms=int(min_speech_ms),
            min_silence_duration_ms=int(min_silence_ms),
            speech_pad_ms=int(pad_ms),
            return_seconds=True,
        )

    speech = []
    for seg in raw_ts:
        s = max(0.0, round(float(seg["start"]), 3))
        e = min(total_dur, round(float(seg["end"]), 3))
        if e > s + 0.02:
            if speech and s - speech[-1]["end"] < 0.05:
                speech[-1]["end"] = max(speech[-1]["end"], e)
            else:
                speech.append({"start": s, "end": e})

    silences = []
    cur = 0.0
    min_sil = max(0.08, float(min_silence_ms) / 1000.0)
    for seg in speech:
        if seg["start"] - cur >= min_sil:
            silences.append({"start": round(cur, 3), "end": round(seg["start"], 3)})
        cur = max(cur, seg["end"])
    if total_dur - cur >= min_sil:
        silences.append({"start": round(cur, 3), "end": round(total_dur, 3)})

    voiced_sec = sum(s["end"] - s["start"] for s in speech)
    return {
        "duration": round(total_dur, 3),
        "speechSegments": speech,
        "silences": silences,
        "speechRatio": round(voiced_sec / max(0.001, total_dur), 3),
    }


def cmd_vad(args):
    try:
        res = compute_silero_vad(
            args.audio,
            threshold=args.threshold,
            min_silence_ms=args.min_silence_ms,
            min_speech_ms=args.min_speech_ms,
            pad_ms=args.pad_ms,
        )
        res["ok"] = True
        res["engine"] = "silero-vad"
        emit(res)
    except Exception as exc:
        emit({"ok": False, "error": f"silero-vad failed: {exc}"}, 2)


def whisperx_align_segments(audio_path, raw_segments, lang_code):
    import whisperx

    audio_arr = whisperx.load_audio(audio_path)
    align_model, metadata = whisperx.load_align_model(language_code=lang_code, device="cpu")
    aligned = whisperx.align(
        raw_segments,
        align_model,
        metadata,
        audio_arr,
        "cpu",
        return_char_alignments=False,
    )
    words = []
    segs_out = []
    for seg in aligned.get("segments", []):
        segs_out.append({
            "start": round(float(seg.get("start", 0.0)), 3),
            "end": round(float(seg.get("end", 0.0)), 3),
            "text": str(seg.get("text", "")).strip(),
        })
        for w in seg.get("words", []):
            txt = str(w.get("word", "")).strip()
            if not txt or w.get("start") is None or w.get("end") is None:
                continue
            words.append({
                "word": txt,
                "start": round(float(w["start"]), 3),
                "end": round(float(max(w["end"], float(w["start"]) + 0.04)), 3),
                "score": round(float(w["score"]), 3) if w.get("score") is not None else 1.0,
            })
    return words, segs_out


def cmd_transcribe(args):
    try:
        from faster_whisper import WhisperModel
    except Exception as exc:
        emit({"ok": False, "error": f"faster-whisper unavailable: {exc}"}, 2)

    vad_info = None
    if args.vad:
        try:
            vad_info = compute_silero_vad(args.audio)
        except Exception:
            vad_info = None

    model = WhisperModel(args.model, device="cpu", compute_type="int8")
    lang_in = None if not args.language or args.language == "auto" else args.language
    segments_iter, info = model.transcribe(
        args.audio,
        language=lang_in,
        vad_filter=bool(args.vad),
        word_timestamps=True,
    )

    raw_segments = []
    fw_words = []
    full_texts = []
    for seg in segments_iter:
        txt = str(seg.text or "").strip()
        if not txt:
            continue
        full_texts.append(txt)
        raw_segments.append({
            "start": round(float(seg.start), 3),
            "end": round(float(seg.end), 3),
            "text": txt,
        })
        if getattr(seg, "words", None):
            for w in seg.words:
                wt = str(w.word or "").strip()
                if wt:
                    fw_words.append({
                        "word": wt,
                        "start": round(float(w.start), 3),
                        "end": round(float(max(w.end, w.start + 0.04)), 3),
                        "score": round(float(getattr(w, "probability", 1.0)), 3),
                    })

    lang = getattr(info, "language", None) or (lang_in or "en")
    duration = float(getattr(info, "duration", 0.0) or (vad_info["duration"] if vad_info else 0.0))
    words = fw_words
    segs_out = raw_segments
    engine = "faster-whisper"

    if args.align and raw_segments:
        try:
            wx_words, wx_segs = whisperx_align_segments(args.audio, raw_segments, lang)
            if wx_words:
                words = wx_words
                if wx_segs:
                    segs_out = wx_segs
                engine = "faster-whisper+whisperx"
        except Exception:
            pass

    emit({
        "ok": True,
        "engine": engine,
        "model": args.model,
        "language": lang,
        "duration": round(duration, 3),
        "text": " ".join(full_texts).strip(),
        "segments": segs_out,
        "words": words,
        "speechSegments": vad_info["speechSegments"] if vad_info else [],
        "silences": vad_info["silences"] if vad_info else [],
    })


def cmd_align(args):
    text = args.text or ""
    if args.text_file and os.path.exists(args.text_file):
        with open(args.text_file, "r", encoding="utf-8") as fh:
            text = fh.read()
    text = re.sub(r"\s+", " ", text).strip()
    if not text:
        emit({"ok": False, "error": "empty text"}, 1)

    vad_info = None
    if args.vad:
        try:
            vad_info = compute_silero_vad(args.audio)
        except Exception:
            vad_info = None

    total_dur = (vad_info["duration"] if vad_info else None)
    if total_dur is None:
        try:
            total_dur = wav_duration(args.audio)
        except Exception:
            total_dur = 5.0

    # Group known text coarsely into spans across speechSegments (or [0, total_dur])
    segs_vad = (vad_info or {}).get("speechSegments") or [{"start": 0.0, "end": total_dur}]
    s_start = float(segs_vad[0]["start"])
    s_end = float(segs_vad[-1]["end"])
    sentences = split_kokoro_chunks(text, max_chars=220) or [text]
    char_total = sum(max(1, len(c)) for c in sentences)
    raw_segments = []
    cursor = s_start
    span = max(0.1, s_end - s_start)
    for c in sentences:
        d = span * (max(1, len(c)) / char_total)
        raw_segments.append({"start": round(cursor, 3), "end": round(cursor + d, 3), "text": c})
        cursor += d

    lang = args.language or "en"
    if len(lang) > 2 and "-" in lang:
        lang = lang.split("-")[0]
    if lang == "cmn":
        lang = "zh"

    try:
        words, segs_out = whisperx_align_segments(args.audio, raw_segments, lang)
        if words:
            emit({
                "ok": True,
                "engine": "whisperx",
                "language": lang,
                "duration": round(total_dur, 3),
                "text": text,
                "segments": segs_out,
                "words": words,
                "speechSegments": (vad_info or {}).get("speechSegments", []),
                "silences": (vad_info or {}).get("silences", []),
            })
    except Exception as exc:
        emit({"ok": False, "error": f"whisperx align failed: {exc}"}, 2)


def main():
    p = argparse.ArgumentParser(description="RenderKit v9 Speech AI worker")
    sub = p.add_subparsers(dest="cmd", required=True)

    pk = sub.add_parser("kokoro")
    pk.add_argument("--text", default="")
    pk.add_argument("--text-file", default="")
    pk.add_argument("--voice", default="af_heart")
    pk.add_argument("--speed", type=float, default=1.0)
    pk.add_argument("--lang", default="auto")
    pk.add_argument("--out", required=True)

    pv = sub.add_parser("vad")
    pv.add_argument("--audio", required=True)
    pv.add_argument("--threshold", type=float, default=0.5)
    pv.add_argument("--min-silence-ms", type=int, default=350)
    pv.add_argument("--min-speech-ms", type=int, default=220)
    pv.add_argument("--pad-ms", type=int, default=80)

    pt = sub.add_parser("transcribe")
    pt.add_argument("--audio", required=True)
    pt.add_argument("--model", default="base")
    pt.add_argument("--language", default="auto")
    pt.add_argument("--align", type=int, default=1)
    pt.add_argument("--vad", type=int, default=1)

    pa = sub.add_parser("align")
    pa.add_argument("--audio", required=True)
    pa.add_argument("--text", default="")
    pa.add_argument("--text-file", default="")
    pa.add_argument("--language", default="en")
    pa.add_argument("--vad", type=int, default=1)

    args = p.parse_args()
    if args.cmd == "kokoro":
        cmd_kokoro(args)
    elif args.cmd == "vad":
        cmd_vad(args)
    elif args.cmd == "transcribe":
        cmd_transcribe(args)
    elif args.cmd == "align":
        cmd_align(args)


if __name__ == "__main__":
    main()
