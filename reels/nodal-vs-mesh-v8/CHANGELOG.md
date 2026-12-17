# Nodal vs Mesh: v1 → v8 changelog

The reel shows one circuit (12 V + 2 Ω | 6 Ω | 2 V + 4 Ω | 6 Ω) solved by mesh (3 equations) and by nodal (1 equation). Both give V = 6 V.
Each entry says what changed, what was wrong before, and why.

| Ver | Length | Voice | Outcome |
|---|---|---|---|
| v1 | 20 s loop | none (music only) | first build |
| v2 | 24 s loop | none | slower pacing |
| v3 | 84 s | Gemini TTS, long script | rejected: far too long |
| v4 | 26 s | 6 lines generated separately | **published: 3,422 IG views in 12 h, 4.7 s average watch, 77 % gone in 3 s** |
| v5 | 26 s | v4 voice | shifted down; banner replaced by synced captions |
| v6 | 25 s | one continuous take | rejected by the user: "voice obviously AI, captions leave the box" |
| v7 | 24 s | v6 take minus "One circuit." | reviewer FAIL: hook, wrong VO line, safe area, small text, loop click |
| v8 | 27 s | energetic hook take + calm body take, line 2 rewritten | this version |

## 1. Script and voice

| Ver | What changed | What was wrong before / why |
|---|---|---|
| v3 | Voice-over added (flash TTS, Charon) | v1–v2 had no voice: a silent reel explains nothing. The script I wrote was far too long (84 s). |
| v4 | Six lines, about 25 s | Reels die past about 30 s. The six lines were **generated one request each** and joined with 0.1 s gaps. |
| v6 | **One continuous take** of the whole script; only silences shortened (0.48 s between sentences, ≤ 0.36 s inside them) | Per-line generation reset the prosody on every line and cut hard at the edges. That "chopping" is what made v4/v5 sound like AI. |
| v6 | De-esser plus −2 dB at 9.5 kHz, gentle 2.2:1 compression, a faint small-room tail (−21 dB) | The TTS hissed: sibilants sat +2.6 dB above the vowels (now −7.1 dB). A voice with no room sounds pasted on. |
| v6 | Ducking follows whole phrases (attack 150 ms, release 500 ms, 8 dB); busy SFX removed (hats, whooshes under speech) | Word-level ducking made the bed pump between words. Busy SFX under a voice sound cheap. |
| v7 | Cut "One circuit." | The first spoken second said nothing; 77 % of viewers left inside 3 s. |
| v8 | **Line 1 is its own energetic take** ("Mesh needs three equations. Nodal needs one."), level-matched to the calm body take | A calm tutor tone in second one does not stop the scroll. |
| v8 | **Line 2 corrected:** "each loop adds all its resistors, minus each shared one times its neighbour's current, equals its source." | "Each loop takes its own resistors" is **physically wrong**: loop 2 has no resistor of its own (6 Ω and 4 Ω are both shared), yet its diagonal is 10. The rule is: diagonal = sum of every resistor in the loop; off-diagonal = −(shared R) × neighbour current. |

## 2. Hook (first 3 s)

| Ver | What it opened on | Problem |
|---|---|---|
| v1–v6 | The empty circuit, empty lanes and a small "1 EQUATION OR 3?"; "3 EQUATIONS" only at 2 s; the answer 6 V at 18.7 s | The frame shows no contrast and no payoff. 77 % skip. |
| v7 | "3 EQUATIONS" at 0.05 s; "1 EQUATION" beside it at 2.2 s | Still faint (30 px look on a phone), and still no answer on screen. |
| v8 | **Frame 0 = the answer card at full contrast:** NODAL "1 EQUATION · NODES − 1 = 2 − 1 · V = 6 V" against MESH "3 EQUATIONS · ONE PER WINDOW · V = 6 V". The card pulses on "three" and "one". The reel ends on the same card, so the loop closes on it. | The contrast and the result are readable before the first word ends. |

## 3. Maths and labels

| Ver | Change | Why |
|---|---|---|
| all | Every number is asserted in build.mjs with exact BigInt rationals (13 V − 78 = 0; 3×3 determinant 312 → i = 3, 2, 1 A; branch currents agree with nodal; KCL) | A wrong number on screen kills credibility. |
| v8 | Tags "own 2+6" → **"loop 2+6"** | Same error as the line-2 wording. |
| v8 | Branch pills: **I₁ = −3 A** (was "3 A"). The I₁…I₄ arrows stay visible until the end. | The arrows point *down*, out of the top node, so I₁ = (V − 12)/2 = −3 A. Writing "3 A" next to a down arrow contradicted it. Now asserted (sum of the four leaving currents = 0). |
| v8 | The small elimination-step lines are gone; the three results i₁ = 3 A, i₂ = 2 A, i₃ = 1 A land at 44 px and stay | The steps were 36 px, faint, and changed every 0.55 s, so they could not be read. |

## 4. Layout and legibility

| Ver | Change | Why |
|---|---|---|
| v5 | Whole reel shifted down 70 px; the bottom banner replaced by voice-synced captions | The user asked for both. |
| v6 | Captions split into short chunks, one line each, auto-fitted to ≥ 48 px padding inside the pill | Long captions overflowed the pill ("comes out of the box"). |
| v6 | Flying tokens rise into their own slot; no two flights cross; the title sub-line fades out before the next fades in | Frame-by-frame review found overlapping text mid-flight. |
| v8 | **Everything inside the safe area y 250–1520:** title 60 px at 283; circuit 320–650; nodal 660–950; mesh 960–1390; caption pill 1398–1486; handle 1504. The subtitle line and the ground symbol are removed ("0 V" label instead). | The title, caption and handle sat under Instagram's UI (caption overlay at 81–88 % of the height). |
| v8 | Minimum text sizes: notes ≥ 34 px, equations/substitutions ≥ 44 px, ink alpha 0.74–0.9 (≥ 4.5:1 on the glass); every text holds ≥ 1.5 s | The 24–30 px labels and faint ink were unreadable on a phone. |
| v8 | The source "+" moved below the plate (34 px); the I labels sit 34 px right of their wires | The I₁/I₃ labels touched the "+" (it was drawn with noRec, so the overlap check never saw it). |

## 5. Audio

| Ver | Change | Why |
|---|---|---|
| v1–v3 | Loop-safe bed: pad tones with f₀·DUR an integer; DUR a whole number of seconds | Seamless loop. |
| v8 | **Fade-in 0.15 s, fade-out 0.4 s** on the master | The platform loops the file with a hard cut, and the pad clicked there. |
| all | −14 LUFS, true peak ≤ −1.5 dBFS (v8: −14.0 / −1.7) | Platform loudness. |

## 6. Verification added along the way

| Added in | Check | What it caught |
|---|---|---|
| v1 | check_loop: seam identical; first 0.5 s motion > 1; no still 0.5 s window (≥ 0.25); text ≥ 30 px from the frame edge | Seam failures (a period that does not divide DUR) |
| v3 | Every ambient and sweep period must divide DUR | v3 seam fail (1.6 s sweep in 84 s) |
| v5 | flicker.py: single-frame render glitches, patched by dropping the frame and holding the previous one | 14 / 36 / 11 glass-blur glitch frames per render |
| v6 | runs.py: glitch runs of 1–5 frames | Runs the single-frame detector missed (frames 63–67, 1397–1400) |
| v6 | Sibilance, click and ducking measurements; caption-inside-pill check for every chunk | The "AI voice" and the caption overflow |
| v8 | Asserts that line 2 does not say "own" and that the leaving currents are I₁ = −3 A, I₂…I₄ = 1 A, summing to 0 | Wording and sign errors |
