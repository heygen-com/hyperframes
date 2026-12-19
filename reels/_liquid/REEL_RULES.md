# MAE Academy reel rules: one prompt so v1 ships right

Paste this at the start of any reel request. It condenses every fix from Nodal vs Mesh v1→v8 and the rectifier v1→v3 review.
Treat each line as a gate: the reel is not done until each item is verified with a measurement or a frame, not by assumption.

```
Make a MAE Academy reel: light Liquid Glass style, English, 2160x3840 at 60 fps, under 20 MB, never posted by you.

SCRIPT AND VOICE
- 20-30 s total. At most 6 short spoken lines; each sentence must be physically exact. Check every claim against the maths
  before you generate audio (e.g. "each loop adds ALL its resistors", never "its own"; state where a formula holds:
  "V_dc ∝ cos α only with continuous current").
- Line 1 is the hook: its own ENERGETIC take, about 2-3 s, saying the payoff or the contrast. Never a filler ("One circuit.").
- Lines 2+ come from ONE continuous calm take (never one request per line: per-line takes reset prosody and sound like AI).
  Edit only silence: sentence pauses to about 0.45 s, no cuts inside words; match the hook level to the body (speech RMS).
- Voice chain: soxr to 48 k, HP 70 Hz, -1.5 dB at 280 Hz, +1 dB at 3.2 kHz, de-esser, -2 dB at 9.5 kHz, 2.2:1 compression,
  a faint small-room tail (-21 dB). Verify sibilance at least 6 dB below the vowels and zero clicks.
- Bed: calm pad plus sparse soft notes; nothing busy under speech; duck under whole phrases (150/500 ms, 8 dB).
  Master: -14 LUFS, true peak <= -1.5 dBFS, fade-in 0.15 s and fade-out 0.4 s (the platform loop must not click).

HOOK (frame 0 to 3 s)
- Frame 0 already shows the full contrast AND the answer at full contrast (big, bold, >= 60 px), e.g. "3 EQUATIONS vs 1 EQUATION,
  both V = 6 V" or "R-L: smooth current | R-C: flat voltage". No build-up, no empty panels, no faint first frame.
- The key result is on screen by 8 s at the latest. Motion and an audio hit at t = 0. The reel ends on the frame it starts on.

LAYOUT AND LEGIBILITY
- Everything (title, panels, caption pill, handle) inside y 250-1520 of 1080x1920; nothing in the IG caption zone.
- Minimum text: 32-34 px for labels and notes, >= 44 px for equations and substitutions; ink contrast >= 4.5:1 on the glass.
- Every text element holds >= 1.5 s. No live number that is smoothed or averaged: a readout shows the TRUE value
  of the state on screen.
- No text touches a wire, symbol, sign or other text (check symbols drawn with noRec too). Labels sit beside the right part.
- Sign conventions are consistent with the arrows drawn (an arrow down with 3 A up is labelled -3 A).
- Captions: one line each, auto-fitted with >= 44 px padding inside the pill; they appear 0.1-0.2 s before the words.
- Colours red/blue/purple only; no push-in camera; nothing outside its panel; no label on a curve.

MATHS
- Every number and curve comes from code: exact asserts (rationals) or a simulation with asserted closed forms.
  Assert each spoken claim (e.g. "dips below zero only past 60°", "current stays > 0", "spikes ≥ 3.5x average").

VERIFY BEFORE RENDER
- check_loop: seam identical, first 0.5 s motion > 1, no still 0.5 s (>= 0.25), text margins.
- Contact sheet every 0.5 s: look for overlaps, flights crossing text, half-faded states, anything too small.
- Captions: each chunk inside the pill; times against the speech onsets.

VERIFY AFTER RENDER
- flicker.py + runs.py: drop and patch the glitch frames, then re-run both until 0.
- ffprobe: 2160x3840, 60 fps, exact DUR; ebur128: -14 LUFS, TP <= -1.5; size < 20 MB.

DELIVER
- media branch: final MP4 + caption file; sources on the work branch; report commit, file, MD5.
- Caption: the hook line first; qualifiers where a formula has limits; a question last.
- First comment: simulator invite + the exact maeacademy.org circuit-lab deep link. Never the quiz answer (reply with it later).
```
