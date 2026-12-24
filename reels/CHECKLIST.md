# Reel pre-handover checklist (run on EVERY reel before handing it over)

Goal: reviews pass in round 1, round 2 at most. Run the whole list; when one item is fixed, re-run the whole list.
Submit the result with a PASS or a measured value on every line (see the template at the end).

| # | Item | Rule | How |
|---|------|------|-----|
| 1 | Layout | Frames every 0.25 s INCLUDING transitions: no overlap, >= 24 px clear gap between text lines, all text inside the safe area (side margin >= 30 px, text above y 1497) | `precheck.cjs` (text boxes at every 0.25 s) + eyeball stills of every transition |
| 2 | Text size | Every text >= 44 px (1080-wide layout) | `precheck.cjs` (min nominal size, lists offenders) |
| 3 | Hook | Motion and message from frame 0; no static stretch (first 0.5 s motion > 1.0, no still half second) | `precheck.cjs` (frame differences @8 fps) |
| 4 | Voice | Gaps <= 0.6 s unless motion covers them; each VO line lands within 0.1 s of its visual | gaps: `precheck.cjs` (from voice/segs.json, motion-covered gaps flagged); sync: look at stills at each VO start |
| 5 | Final hold | Final result held long enough to read, no more than ~1.5 s of dead screen | `precheck.cjs` (last VO end vs DUR, stillness of the last 1.5 s) |
| 6 | Audio | -14 LUFS (+-0.5), true peak <= -1 dBFS, no clipping, tail fades | `precheck.cjs <reel> <mp4>` (ffmpeg ebur128 + peak + last 0.3 s level) |
| 7 | Loop seam | check_loop must actually complete (run it alone, not next to a render); no pop; frame DUR == frame 0 | `precheck.cjs` (pixel-identical t=0 / t=DUR) and `_liquid/check_loop.cjs` |
| 8 | Maths | Re-derived independently (not only asserted in build); no redundant step; counts on screen, in the VO and in the caption agree | build.mjs asserts + a hand check written in the report |
| 9 | Video spec | 2160x3840, 60 fps, flicker 0, under 20 MB | `precheck.cjs <reel> <mp4>` + out/finish.log |
| 10 | Caption | Matches the video (same steps, same order, same counts); quiz answer correct | read caption.txt against the stills |

## Usage
```
cd reels
NODE_PATH=/opt/node22/lib/node_modules node _liquid/precheck.cjs <reel dir> [final.mp4] [--http]   # --http for three.js reels
```
Run it alone (no render in parallel), otherwise the page can time out.

## Report template (paste in the hand-over message)
```
1 Layout        PASS/FAIL  worst gap NN px at t=..; worst margin NN px
2 Text >=44     PASS/FAIL  min NN px
3 Hook          PASS/FAIL  first 0.5 s motion a b c d; stillest 0.5 s NN at t=..
4 Voice         PASS/FAIL  longest gap NN s at t=.. (motion covered: yes/no); sync checked at ..
5 Final hold    PASS/FAIL  last VO ends at NN s, DUR NN s, still tail NN s
6 Audio         PASS/FAIL  NN LUFS, TP NN dBFS, tail fade yes/no
7 Loop seam     PASS/FAIL  identical; check_loop completed
8 Maths         PASS/FAIL  how it was re-derived; counts agree: screen/VO/caption
9 Spec          PASS/FAIL  2160x3840 60 fps, NN MB, flicker 0/N
10 Caption      PASS/FAIL  matches video; quiz answer: ..
```
