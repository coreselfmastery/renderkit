# The 7-Decision Prompt (docs/agent-brief.md)

Fill ALL SEVEN decisions BEFORE writing a single line of job JSON. One line
per decision is enough; specificity beats length. An unfilled decision is
the usual cause of a craft-gate failure, and craft-gate failures discovered
after authoring are expensive to fix. Copy the template at the bottom.

Why decide first: the blocking rules are cheap on paper (>=30% coverage,
<=70% text-ratio, hook <3s, bgm + 2 sfx, VO 2.6 words/s) and expensive to
retrofit. Decide, then build.

## 1. THESIS
Fill: ONE claim, <=12 words, the single thing the reel proves true.
  Good: "compound interest beats timing the market" (7 words).
  Bad: "finance is interesting and there are many tips" (a topic, not a claim).
Verify: the first caption/frame states it -- node rk.mjs preview job.json --at 3
  (the hook frame must carry the thesis); word count <=12 by hand.
Prevents: unfocused reels; nothing strong enough for the 3-second hook.

## 2. WHO / AUDIENCE
Fill: one audience + the stake they feel RIGHT NOW, one line.
  Good: "retail investors 22-35 who think $10/week is pointless".
Verify: your LOOK and SOUND choices fit them -- node rk.mjs recipe --show <id>
  prints pairing hints; node rk.mjs review job.json flags look-authored.
Prevents: "for everyone" mush; the sameness failure where every reel looks
  and sounds identical because nobody specified who it is for.

## 3. DURATION + ASPECT
Fill: duration in seconds (or "auto" to fit the VO) + aspect: 9:16 for
  Shorts/Reels, 16:9 for YouTube long-form, 1:1 / 4:5 for feed posts,
  21:9 for cinematic. gif exports only under 10s.
Verify: node rk.mjs validate job.json --json (friendly durations "8s"/"1:30",
  end-bounds, export fit all checked in <1s).
Prevents: wrong-frame renders and wasted GPU on the wrong surface.

## 4. LOOK (6 tokens, exactly one per axis)
Fill: palette / type / motion / texture / rhythm / sound -- e.g.
  goldwindow / hormozi / punchy / cinema / reel / hype. Full token tables:
  docs/llms-full.txt. All six axes change pixels in v13.
Verify: node rk.mjs recipe --show <id> (pairing hints), then
  node rk.mjs lint job.json --craft (the look-tokens rule hard-fails typos
  and unknown tokens).
Prevents: default-looking sameness; unknown-token hard errors at render time.

## 5. DEVICE DIET (the anti-text-only rule)
Fill: a row per 6s window naming the PRIMARY visual device, chosen from:
  photo / 3d / diagram / chart / type / footage / texture / split / collage.
  Constraints: >=1 non-text visual per 6s window; <=40% of windows may use
  type as the primary device. Example 30s reel:
    0-6 photo | 6-12 3d | 12-18 chart | 18-24 type | 24-30 photo+split
Verify: node rk.mjs lint job.json --craft --json -- visual-coverage (jobs
  >=15s with >=4 visual tracks need >=30% of duration covered by
  image/video/graphic tracks) and text-ratio (text+counter+sticker <=70% of
  visual tracks; a 26-text-track job FAILS); then node rk.mjs preview
  job.json --at 0,6,12,18,24 and read per-frame coverage % in
  visual-report.json.
Prevents: the #1 failure mode -- a text-only job that fails the craft gate
  and burns a preview/render before anyone notices.

## 6. SOUND
Fill: one bgm bed (bgm:dark | bgm:tense | bgm:lofi) + >=3 DISTINCT sfx with
  timestamps; the FIRST hit must land <3s (the hook law). Sound grammar:
  whoosh on movement, riser into reveals, impact on numbers.
Verify: node rk.mjs lint job.json --craft -- audio-floor (bgm + >=2 sfx),
  hook-three-seconds, sfx-unknown (did-you-mean for typos); then
  node rk.mjs critique job.json for the <=40-line readable verdict.
Prevents: silent reels; a slamming soundtrack with no first-3s payoff.

## 7. REJECTED ALTERNATIVES (the anti-sameness rule)
Fill: three directions you deliberately did NOT take, one line each, with
  the reason. Example:
    a) countdown-banger -- overused for finance, feels like every other reel
    b) quote-card -- no authority figure to quote, would read as filler
    c) kinetic-monologue -- the device diet would collapse to all-type
Verify: your chosen recipe + look must differ from all three. Cross-check
  with node rk.mjs create "<brief>" --n 4 -- it ranks 8 candidates x
  mutations x 3 generations; confirm the winner is not one of your
  rejections. node rk.mjs variants job.json --n 4 re-scores form later.
Prevents: every agent converging on the same goldwindow+hormozi reel; a
  rejected alternative is a decision, not a miss.

## Template (copy and fill)
1. THESIS:
2. WHO:
3. DURATION + ASPECT:
4. LOOK: palette= type= motion= texture= rhythm= sound=
5. DEVICE DIET (6s windows): 0-6: | 6-12: | 12-18: | 18-24: | 24-30:
6. SOUND: bgm= | sfx 1) at=<3s 2) 3)
7. REJECTED: a) b) c)

## Then the golden loop
node rk.mjs create "<brief>" --n 4   # optional: draft candidates + scorecard
node rk.mjs validate job.json        # schema, durations, did-you-mean
node rk.mjs lint job.json --craft    # must PASS: visual-coverage, text-ratio
node rk.mjs preview job.json --at 3,12,27   # check coverage % + framing
node rk.mjs critique job.json        # plain-text critique, <=40 lines
node rk.mjs submit job.json          # only when all of the above are green
