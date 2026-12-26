---
name: auto-1
description: "MAE Academy Auto 1: the autonomous seamless-loop reel mode. Same house look as /theme-1, but with its own rules: the film is a perfect loop (last frame pixel-identical to the first, text elements in the same state at both ends), no opening hook, no rewind or replay, no end flash, no call-to-action card, a duration of 12, 18 or 22 s chosen for the idea, and a very gentle sound (soft notes, nothing below 100 Hz except the 50 Hz hum). Load it when the user types /auto-1 (with an idea, or with none: then invent a new one that has not been made in the repo). It carries the loop engineering, the strict verification stack, the loop-safe audio mastering and the /export-4k hand-off, with reels/wagon-wheel and reels/pendulum-wave as the reference projects."
metadata:
  internal: true
---

# /auto-1: autonomous seamless-loop reels

The user writes `/auto-1`, optionally followed by an idea. No idea given: invent one yourself that is not already in `reels/`
(list the folder first), explain it in one line, and build it. Then verify strictly, export 4K with `/export-4k`, and report
honestly. Do not ask for further edits between steps; fix what the checks show and re-export.

Look, palette, KaTeX typography, zones, watermark and build gates come from `/theme-1` (load it). `/auto-1` replaces the
parts of `/theme-1` that are about hooks, extraction, recorded history, lock and call to action.

## The four rules that differ from /theme-1

1. **A perfect loop.** The last frame (t = DUR) is pixel-identical to the first (t = 0), and every DOM text element has the same
   opacity and transform at both ends. Nothing is rewound, nothing is replayed, no state resets at the seam (a progress bar that
   empties, a counter that wraps, a caption that has not settled: all visible cuts). Show quantities in a form that is periodic
   (a dial hand, a value wrapped into (-1/2, 1/2]) instead of one that jumps back.
2. **No hook, no rewind, no flash, no CTA.** The first frame is already the film (no "first 3 s then replay"); no end flash; no
   "save this video" card or any call to action. The brand watermark stays (see `/theme-1`).
3. **Duration: 12, 18 or 22 s, chosen by you for the idea.** Think about how people watch (many scroll fast, some stay if the
   idea completes): the first visible effect lands within ~1-2 s, the aha within the first third, and the film ends exactly when the
   idea is complete, no padding. Rule of thumb: **12 s** for one effect with one law; **18 s** for two stages (effect, then why);
   **22 s** for three stages (effect, why, consequence). Never longer. Say which you chose and why in one line. The length
   must give a whole number of cycles of everything periodic (photos, swings, turns, 50 Hz hum, pad tones).
4. **Gentle sound.** Soft notes (music-box / bell / pluck) tied to something visible, no kicks, thumps, risers, sub, nothing
   between 20 and 100 Hz except the unbroken 50 Hz hum at the house minimum (0.034 raw). Keep the loudness steady (gain follows
   1/sqrt(note rate) when the note density varies). No note on the loop point.

## Loop engineering (how to make it close)

- Make time-dependent state a pure function of timeline time and periodic in DUR: integer numbers of cycles, a speed or clock
  profile that is a table on a fixed grid (720 points a second, containing every event instant), read identically by the build,
  the page, the checks and the sound; same value and same slope at both ends (C1); mirror-symmetric profiles are easiest.
- Put events (photos, crossings, notes) half an interval off the loop point so no note or flash sits on the seam; assert that no
  ring or flash runs across it.
- Captions: a regime is a function of the table value; swaps happen on a 0.1 s grid at a regime boundary (assert the rounding
  tolerance), the first regime is on screen in the first frame (CSS) and the last swap returns to it with at least 0.8 s to settle.
- Every number or hand on screen must be continuous through t = DUR -> 0.
- Maths first: the build throws unless the law the film teaches is true against the numbers the film shows (random-input checks,
  the regime of every caption, how long each pattern is held, the closure).

## Gates (all must pass, in this order)

Copy the scripts from `reels/pendulum-wave` (or `reels/wagon-wheel`) and adapt: `build.mjs` (+`build.sh`, `measure.mjs`),
`anim.js`, `scripts/make_sfx.py`, `scripts/master_audio.py`, `verify.mjs`, `check-loop.mjs`, `check-audio.py`, `check-final.py`.

1. `bash build.sh`: maths assertions, measured layout (no text over 860 px).
2. `node verify.mjs`: cue/visual probes, determinism, no page errors.
3. `node ../../.claude/skills/theme-1/theme1-lint.mjs .`
4. `node check-loop.mjs`: seam pixel identity, DOM state equality at both ends, captions vs regime every 0.05 s, frame-to-frame
   change smooth (numbers excluded) and the loop pair an ordinary pair, text inside 85..995 px.
5. `python3 check-audio.py assets/sfx.wav`: spectrum shares, hum, no sudden hit (< 11 dB), no thump, steady level, no click at the seam.
6. `cd dist && npx hyperframes check`: 0 errors (run it in `dist`: the sandbox blocks the CDN GSAP).
7. Look at contact sheets of the whole loop, including both ends. Fix what you see.
8. `oxlint` and `oxfmt` on the changed files (fix lint in a separate Bash call before committing), then commit (Conventional
   Commits, lowercase subject, lines <= 100) and push. Never commit mp4.

## Audio hand-off and export

- `python3 scripts/master_audio.py`: circular zero-phase 40 Hz high-pass / 19 kHz low-pass, 5 ms circular look-ahead limiter
  (needed when the notes are short and peaky, otherwise the true-peak ceiling holds the loudness below target), -14 LUFS,
  true peak <= -1.5, 30 ms fades at both ends, AAC 192k -> `out/audio_master.mp4`; check it with
  `python3 check-audio.py out/audio_master.mp4 --final`.
- Run `/export-4k` through the Skill tool with the mastered file as the approved audio:
  `.claude/skills/export-4k/export-4k.sh reels/NAME reels/NAME/out/audio_master.mp4` in the background (long), then wait.
- `python3 check-final.py out/NAME_4k60_FINAL.mp4` (streams, frame count, loop pair against ordinary pairs, mastered sound), compare
  the audio stream MD5 with the approved master, and look at real frames of the final file (first, last, a few between).
- Send the MP4 with the file tool and report in Arabic: the idea, the chosen duration and why, what was measured, and plainly
  what was not heard (sound is judged by measurements only).

## The Instagram caption (written with every reel, saved as `reels/NAME/caption.txt`)

Ready to paste, plain text, **no LaTeX** (write s = 1/8, not formulas), **exactly 5 hashtags** on the last line. Shape:
a title line with the idea and one emoji; a hook paragraph ("Ever wonder how ...?"); "Here is how it unfolds step by step:"
with 3-4 numbered stages that match the on-screen captions in order (name each stage, give its value in plain text);
one closing sentence on why it matters in physics/engineering; a "Pop quiz:" question that invites comments, ending with the
pointing-down emoji; then the 5 hashtags. Every claim must match what the film shows. Publishing stays the user's decision.

## Reference projects

- `reels/wagon-wheel`: 12 s, a sampled wheel (aliasing law), table-based speed profile, photos at (k + 1/2)/FS.
- `reels/pendulum-wave`: 12 s, eight pendulums, table clock with dwells at polygon moments, dial clock, crossing notes.

## Do not

- Do not publish anywhere (Instagram plugin, captions) without the user's explicit request and approval.
- Do not claim the export is undetectable or that anything was tested against a classifier (see `/export-4k`).
