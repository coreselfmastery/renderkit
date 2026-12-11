'use strict';

/**
 * chunk-speech.js — v12.4 slice-aware speech planning (the deep long-form fix).
 *
 * THE BUG (v11): run-job.js ran expandJobSynth() + runSpeechPipeline() on the
 * FULL script inside EVERY chunk worker BEFORE the slice branch. A 20-chunk
 * 100-minute job synthesized the entire Kokoro/WhisperX pipeline 20× in
 * parallel — each runner burned the full-script TTS + alignment cost while
 * rendering only its own 60s window. gw-doc-goldwindow: 582s of audio → 78 min
 * wall clock, mostly duplicated speech AI.
 *
 * THE FIX (this module): every chunk worker computes the SAME deterministic
 * sentence plan locally (splitter + char-rate estimator are pure functions of
 * the script — identical on all 20 runners), then synthesizes/aligns ONLY the
 * sentences whose estimated start falls inside its own [t0, t1) window. Across
 * the fleet that is exactly ONE full script's worth of TTS + alignment,
 * executed in parallel. True word timings come from per-chunk WhisperX
 * alignment; timestamps are offset to the absolute timeline (chunk-relative
 * placement start = track.start + estimated local start of the chunk's first
 * sentence), so captions stay in lockstep with the audio exactly as mixed.
 *
 * Determinism: same voice + same speed + same sentence text => identical
 * Kokoro output on every worker; the split/assignment depends only on
 * (script text, track start, speed, window bounds, chunk count).
 *
 * Accepted tradeoff (vs one giant wav): inter-sentence silence follows the
 * estimator rather than one continuous synthesis; per-sentence drift is
 * bounded by the chunk length and captions are generated from the SAME
 * aligned words the audio is placed by — never out of sync.
 */

/* ~13.5 chars/sec at speed 1.0 (Kokoro's natural narration pace; the
 * estimate only decides chunk assignment + wav placement — alignment gives
 * the true word times). */
const CHARS_PER_SEC = 13.5;
const INTER_SENTENCE_GAP = 0.18;

const ABBREV_RE = /(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|Fig|Inc|Ltd|Co|Corp|No|Vol|approx|dept|est|min|max|ca|cf|al)\.$/i;

/** Sentence-aware splitter. Units never split:
 *  - inside kokoro:multi [voice] marker blocks (a marker starts a unit)
 *  - after common abbreviations / single-letter initials ("J. K. Rowling")
 *  - mid-decimal ("3.14") — a period with no following whitespace is not a
 *    boundary, so numbers are naturally safe
 * Paragraph breaks (blank lines) are hard boundaries.
 * Returns [{ text, marker }] — marker is the [xx_yy] speaker prefix, if any,
 * which must be re-attached when the unit is re-serialized for synthesis. */
function splitSpeechUnits(text) {
  const src = String(text || '').replace(/\r\n?/g, '\n');
  if (!src.trim()) return [];
  // split into marker blocks first (kokoro:multi): text before the first
  // marker is an unmarked block (kept — synthesis of a subset must still be
  // valid: unmarked text goes to the default/multi base voice like Kokoro
  // multi itself would)
  const markerRe = /\[([a-z]{2}_[a-z0-9_+]+)\]/gi;
  const blocks = [];
  let m;
  let cursor = 0;
  let blockStart = 0;
  let blockMarker = null;
  const pushBlock = (from, to, marker) => {
    const t = src.slice(from, to);
    if (t.trim()) blocks.push({ marker, text: t });
  };
  let any = false;
  while ((m = markerRe.exec(src)) !== null) {
    if (!any) {
      pushBlock(blockStart, m.index, null);
      any = true;
    } else {
      pushBlock(blockStart, m.index, blockMarker);
    }
    blockMarker = m[1].toLowerCase();
    blockStart = m.index + m[0].length;
    cursor = blockStart;
  }
  pushBlock(blockStart, src.length, any ? blockMarker : null);

  // sentence-split each block
  const units = [];
  for (const block of blocks) {
    const b = block.text;
    const chars = Array.from(b);
    let buf = '';
    const flush = () => {
      const t = buf.replace(/\s+/g, ' ').trim();
      if (t) units.push({ text: t, marker: block.marker });
      buf = '';
    };
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      buf += ch;
      if (/[.!?…。！？]/.test(ch)) {
        // swallow closing quotes/brackets that belong to this sentence
        let j = i + 1;
        while (j < chars.length && /["'”’)\]»]/.test(chars[j])) { buf += chars[j]; j++; }
        const next = j < chars.length ? chars[j] : '';
        const hardBreak = /\n\s*\n/.test(b.slice(j));
        if (next === '' || hardBreak) { i = j - 1; flush(); continue; }
        if (!/^\s/.test(b.slice(j))) continue;         // no whitespace after -> not a boundary (3.14, e.g)
        // abbreviation / initial guard: "Mr." / "J." do not end sentences
        const tail = buf.replace(/\s+$/, '');
        const lastTok = /([A-Za-z.]+)$/.exec(tail);
        if (lastTok && (ABBREV_RE.test(tail) || /^[A-Z]$/.test(lastTok[1]))) continue;
        const rest = b.slice(j).replace(/^\s+/, '');
        const nextMarker = /^\[/.test(rest);
        const nextLower = /^[a-z0-9"“'(]/.test(rest) && !nextMarker;
        if (nextLower && !hardBreak) {
          // "This. that" — treat as boundary anyway when the next char is
          // lowercase? No: lower-case continuation is usually a list or an
          // abbreviation miss; keep it one unit (safer for TTS prosody).
          continue;
        }
        i = j - 1;
        flush();
      }
    }
    flush();
  }
  return units;
}

/** Estimated spoken seconds for one sentence at `speed` (>= 0.32s). */
function estimateSentenceSeconds(text, speed) {
  const sp = Number(speed) > 0 ? Number(speed) : 1;
  const t = String(text || '');
  let s = Math.max(0.32, t.replace(/\s+/g, ' ').trim().length / (CHARS_PER_SEC * sp));
  const commas = (t.match(/[,;:—–]/g) || []).length;
  s += commas * 0.06;
  if (/[.!?…。！？]["'”’)\]]?$/.test(t.trim())) s += 0.12; // sentence-final pause
  return s;
}

/**
 * Pure planner: which sentences of ONE voice track belong to the worker
 * rendering [t0, t1) of the job timeline?
 * Returns null when nothing starts inside the window (this worker skips the
 * track entirely — another chunk synthesizes it), else:
 *   { text, localStart, count }
 *   text      — the re-serialized script for just this window (markers kept)
 *   localStart— seconds into the ORIGINAL track where this window's audio
 *               begins (the chunk wav is placed at track.start + localStart)
 */
function planSpeechWindow({ text, start, speed, t0, t1 }) {
  const base = Number(start) || 0;
  const winT0 = Number(t0);
  const winT1 = Number(t1);
  if (!isFinite(winT0) || !isFinite(winT1) || winT1 <= winT0) return null;
  const units = splitSpeechUnits(text);
  if (!units.length) return null;
  let t = base;
  const withEst = [];
  for (const u of units) {
    const dur = estimateSentenceSeconds(u.text, speed);
    withEst.push(Object.assign({ estStart: t, estDur: dur }, u));
    t += dur + INTER_SENTENCE_GAP;
  }
  // assignment key = estimated START time: a sentence belongs to exactly one
  // chunk — the one whose window contains its start. Spill past t1 is fine
  // (the timeline keeps playing); sentences starting before t0 belong to the
  // previous chunk even if their audio reaches into this window.
  const mine = withEst.filter((u) => u.estStart >= winT0 - 1e-9 && u.estStart < winT1 - 1e-9);
  if (!mine.length) return null;
  const localStart = mine[0].estStart - base;
  const serialized = mine
    .map((u) => (u.marker ? '[' + u.marker + '] ' + u.text : u.text))
    .join(' ');
  return { text: serialized, localStart: Math.max(0, localStart), count: mine.length, sentences: mine.length };
}

/**
 * Does a plain (already-audio-file) track overlap the window at all?
 * Used to skip downloading/aligning audio that lives entirely in other
 * chunks. Lag pads 2s so sentence spill and fades never clip.
 */
function trackIntersectsWindow(track, window, probedDuration) {
  if (!window) return true;
  const t0 = Number(window.t0) || 0;
  const t1 = Number(window.t1) || 0;
  const s = Number(track && track.start) || 0;
  const d = Number(track && track.__duration) || Number(probedDuration) || 0;
  if (d > 0) return s < t1 + 2 && s + d > t0 - 2;
  return s < t1 + 2; // unknown duration — only skip if it starts well past the window
}

module.exports = {
  splitSpeechUnits,
  estimateSentenceSeconds,
  planSpeechWindow,
  trackIntersectsWindow,
  CHARS_PER_SEC,
  INTER_SENTENCE_GAP
};
