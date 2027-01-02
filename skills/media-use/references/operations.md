# Media operations: agent guidance

media-use resolves and remembers assets. For **operating** on them: cutting,
reframing, stitching, transforming, it does not wrap every action as a bespoke
command. Instead it points you at the right local tool (decision OP1). Run the
tool, then register the output with `resolve --from <output> --type <type>` so the
result lands in the ledger and the global cache like any other asset.

The ffmpeg and local-model operations below run locally. Anything made on HeyGen
goes through `hyperframes media-use generate` (`references/heygen.md`), which, like
`hyperframes media-use resolve`, uses the HyperFrames-selected credential. The two
direct `heygen` recipes left in the table below (translate, clips from a long
video) have no `generate` type: they use the HeyGen CLI's own login and
HeyGen/API billing, not a HyperFrames subscription, so use them only when that
separate payer was selected. ffmpeg is assumed present (it backs the engine already).

## Cut / trim: keep a slice

```bash
ffmpeg -i in.mp4 -ss 00:00:12 -to 00:00:20 -c copy out.mp4   # 0:12–0:20, no re-encode
```

In-composition trimming usually needs **no new file**: a clip plays a sub-window
via `data-media-start` + `data-duration` (see `/hyperframes` → `references/format.md`). Only cut a
physical file when exporting/assembling outside the composition.

## Reframe / crop: change aspect ratio

```bash
# 16:9 -> 9:16, crop centered
ffmpeg -i in.mp4 -vf "crop=ih*9/16:ih,scale=1080:1920" out.mp4
```

For a non-destructive crop, set a `clip-path` on the element in the composition
itself (render-time, source file untouched) instead of re-encoding with ffmpeg.

## Montage / stitch: join clips

```bash
printf "file '%s'\n" a.mp4 b.mp4 c.mp4 > list.txt
ffmpeg -f concat -safe 0 -i list.txt -c:v copy -af aresample=async=1:min_hard_comp=0.01 -c:a aac out.mp4
```

This copies the picture and re-encodes only the sound. Don't use `-c copy` here: each clip keeps its AAC
padding, so the sound drifts out of sync as joins add up.

Every clip needs sound with the same sample rate and channel count, or parts of the sound go missing or land in the
wrong place. If they differ, convert every clip whose sound isn't 48 kHz stereo. Give a clip with no sound a silent
track; if the first clip has none, the whole file has none.

```bash
ffmpeg -i in.mp4 -c:v copy -c:a aac -ar 48000 -ac 2 out.mp4                                   # has sound
ffmpeg -i in.mp4 -f lavfi -i anullsrc=r=48000:cl=stereo -c:v copy -c:a aac -shortest out.mp4  # no sound
```

## Silence-cut / highlight: trim dead air, grab the best moment

```bash
auto-editor in.mp4 --edit audio:threshold=4% -o tight.mp4   # pip install auto-editor
scenedetect -i in.mp4 detect-adaptive list-scenes           # pip install scenedetect
```

## Transforms with a quality choice (process)

These have a local option AND a higher-quality HeyGen option. Run the local
one for free/offline; use HeyGen when quality matters: `media-use generate` on the
HyperFrames sign-in. Showing the user a **side-by-side** (local vs HeyGen) is the
honest way to let them choose.

| Op                      | Local (free)                                       | HeyGen (quality)                                                                                                                                                             |
| ----------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Background removal      | `hyperframes remove-background in.png` (u2net)     | `hyperframes media-use generate --type cutout --video in.mp4`; stills stay local                                                                                             |
| Upscale                 | `realesrgan-ncnn-vulkan -i in.png -o out.png -s 4` | n/a                                                                                                                                                                          |
| Lipsync (dub)           | n/a                                                | `hyperframes media-use generate --type lipsync --video in.mp4 --audio vo.mp3`                                                                                                |
| A shot from a prompt    | LTX via `resolve --type video` (if installed)      | `hyperframes media-use generate --type video --prompt "…"` (heygen-video-1, 5–15 s)                                                                                          |
| A person speaking       | n/a                                                | `hyperframes media-use generate --type avatar` (`--avatar <look id>` or `--photo`)                                                                                           |
| Clone a voice           | n/a                                                | `node <SKILL_DIR>/audio/scripts/heygen-voice.mjs clone take.mp3 --name "…"`, then `hyperframes media-use voices`; ask the person before `delete` (`audio/references/tts.md`) |
| Translate               | n/a                                                | `heygen video-translate` (direct recipe: the `heygen` CLI's own login and billing)                                                                                           |
| Clips from a long video | n/a                                                | `heygen ai-clipping` (direct recipe: the `heygen` CLI's own login and billing)                                                                                               |

`generate` already records its output in the ledger. After any other op:
`resolve --from out.ext --type <type>` to register the derived asset (it records
provenance and auto-promotes to the global cache).

> ponytail: media-use doesn't re-wrap ffmpeg/heygen here, that's deliberate
> (OP1). The value it adds is the ledger + global reuse on the _output_, via
> `--from`. Add a thin `process` verb only if agents repeatedly fumble these
> recipes.

## Exact error-diffusion dither

Use the local processor when the requested look specifically calls for
Floyd-Steinberg, Atkinson/Macintosh, Jarvis-Judice-Ninke, Stucki, Burkes, or a
Sierra variant. These are sequential error-diffusion algorithms, not the
realtime Bayer `effects.dither` shader.

```bash
node <SKILL_DIR>/scripts/dither.mjs \
  --input source.mp4 \
  --out source.atkinson.mp4 \
  --algorithm atkinson \
  --palette '#0f380f,#306230,#8bac0f,#9bbc0f' \
  --point-size 3

npx hyperframes media-use resolve \
  --from source.atkinson.mp4 --type video --project .
```

Available algorithms: `floyd-steinberg`, `atkinson`,
`jarvis-judice-ninke`, `stucki`, `burkes`, `sierra`, `sierra-lite`, and
`two-row-sierra`. The default is balanced Floyd-Steinberg with a black/white
palette. Palettes contain 2-6 `#rrggbb` colors in authored dark-to-light order;
reversing the order intentionally inverts the mapping. `--point-size` controls
1-20px blocks; `--brightness` and `--contrast` accept 0.5-2; `--detail` accepts
0.1-1.

The processor supports ordinary SDR images and MP4 video, preserves video
audio, and emits BT.709 MP4. It rejects tagged PQ/HLG input rather than silently
tone-mapping it. To animate the transformation, keep the original and processed
files as two real media layers and use the seek-safe GSAP timeline to reveal or
crossfade between them. Use the realtime Bayer shader instead when the dither
amount itself must animate continuously.

## Transcription (default: Parakeet, better than whisper.cpp)

`transcribe.mjs` is the default local transcription path. It runs **NVIDIA
Parakeet-TDT via parakeet-mlx**, which beats whisper.cpp on the Open ASR
Leaderboard (avg WER ~6.05% vs 7.44%; on NOISY audio 4.73% vs 5.96%, where
whisper-large-v3 hallucinated to 308% WER on meetings) and is 5-10x faster.
It emits `{ text, words:[{text,start,end}] }` with word timestamps (merged from
Parakeet's sub-word tokens), feeding transcript-cut, captions, and the audio
engine directly.

```bash
# install once: uv venv ~/.venvs/parakeet && VIRTUAL_ENV=~/.venvs/parakeet uv pip install parakeet-mlx
node <SKILL_DIR>/scripts/transcribe.mjs --input talk.mp4 --out talk.transcribe.json

# the hyperframes CLI runs Parakeet on macOS, Linux and Windows once it is installed:
npx hyperframes models install parakeet                 # once, ~640 MB, ask the user first
npx hyperframes transcribe talk.mp4 --engine parakeet   # or --engine auto (default)
```

VERIFIED on 24GB: accurate, ~3s (cached) for 8s audio. Parakeet covers 25
European languages, English included. For other languages, or when parakeet-mlx is not
installed, transcribe.mjs falls back to `hyperframes transcribe` (the CLI handed over as
`HYPERFRAMES_CLI_ENTRY`, see `references/audio.md`), which uses the
CLI's Parakeet when `models install parakeet` has run and whisper.cpp (99
languages) otherwise. `--engine parakeet|whisper` forces one, except that a
`--language` other than English runs whisper whenever it is installed, since
Parakeet detects the language itself. (Cohere
Transcribe tops the leaderboard on paper but its mlx-audio quants produced
garbage and ran 40-70x slower on a Mac in testing, so it is not wired in.)

## Text-based editing (transcript cut)

`transcript-cut.mjs` is a compiler, not a wrapper: it turns word timestamps and
agent cut decisions into exact kept segments. It is provided even though the rest
of this file is guidance-only.

```bash
node <SKILL_DIR>/scripts/transcript-cut.mjs \
  --input talk.mp4 \
  --transcript talk.transcribe.json \
  --remove "12.41-15.02,88.3-91.7" \
  --remove-fillers "um,uh,like" \
  --cut-silence 0.8 \
  --out talk.cut.mp4

resolve --from talk.cut.mp4 --type video
```

Use `--plan` with the source file in `--input` to inspect the kept segments before encoding.
Without an available recording, the plan uses the requested `--keep` times as written
and estimates the end of removal edits from the last word.
The cut uses the audio and video tracks selected for playback. A longer alternate
track or a late subtitle does not extend the cut. Use the same `--out` extension for
planning and export so an audio-only cut stops at the end of the audio.
Audio-only cuts skip video decoding.

If the recording cannot be measured reliably, the command warns on stderr and
makes the original transcript-based cut. The last word then limits both kept
and removed ranges. Check the plan if you need material beyond that word.
A readable part of a recording can look complete. Use a finished copy as input.

## Ducking (declare in-composition / bake for export)

B1, declare ducking in the composition. Use this example for a background
`<audio>` clip with a fixed `data-volume`, no `data-automation` attribute and
no GSAP volume tween. Replacing an existing attribute discards its lanes,
and a volume lane takes precedence over a volume tween.

`audio-duck.mjs` prints a `data-automation` attribute to add to the clip.
Pass `--composition` to subtract the clip's `data-start` from the lane times.
With `data-volume="0.6"`, a lane value of 0.25 plays at 0.15.

```bash
node <SKILL_DIR>/scripts/audio-duck.mjs \
  --meta audio_meta.json \
  --target "#bgm" \
  --composition index.html
```

```html
<!-- auto-duck: #bgm under narration; add to its <audio> element -->
data-automation='{"version":1,"lanes":[{"target":"volume","points":[{"t":0,"v":1},{"t":3.42,"v":1},{"t":3.57,"v":0.25},{"t":9.87,"v":0.25},{"t":10.27,"v":1}]}]}'
```

B2, bake ducking only for exported or standalone files.

```bash
ffmpeg -i bgm.mp3 -i voice.wav \
  -filter_complex "[0][1]sidechaincompress=threshold=0.03:ratio=8:attack=200:release=400[ducked]" \
  -map "[ducked]" bgm.ducked.wav
```

Declare inside compositions. Bake only for assets leaving the hyperframes
pipeline.

## Publish loudness

Two-pass `loudnorm` measures first, then applies the measured values with the
target LUFS baked in.

Socials target, -14 LUFS:

```bash
ffmpeg -i mix.wav \
  -af loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json \
  -f null -

ffmpeg -i mix.wav \
  -af loudnorm=I=-14:TP=-1.5:LRA=11:measured_I=<input_i>:measured_TP=<input_tp>:measured_LRA=<input_lra>:measured_thresh=<input_thresh>:offset=<target_offset>:linear=true:print_format=summary \
  mix.social.wav
```

Podcast target, -16 LUFS:

```bash
ffmpeg -i mix.wav \
  -af loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json \
  -f null -

ffmpeg -i mix.wav \
  -af loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=<input_i>:measured_TP=<input_tp>:measured_LRA=<input_lra>:measured_thresh=<input_thresh>:offset=<target_offset>:linear=true:print_format=summary \
  mix.podcast.wav
```

## Generate: images

To make an image on HeyGen (from a prompt, or edited from reference pictures),
use `hyperframes media-use generate --type image` (`references/heygen.md` has
the models, aspect ratios and prices):

```bash
npx hyperframes media-use generate --type image --prompt "soft gradient tech background, no text" --aspect 16:9 --out assets/bg.png
```

`resolve --type image` is search first: it retrieves from the HeyGen asset
catalog, and on a miss it falls through, by itself, to the local generators
below in this order (skip the fallback with `--provider heygen`, which also
skips the cache floor; then make the image with `generate`):

1. **Local (free, private): mflux** (FLUX-on-MLX), when installed. `resolve`
   spec-checks AVAILABLE RAM and runs the best FLUX-class model that fits, using
   the CLI-bundled `imagegen` ladder (its modules are not shipped in the
   standalone skill). The RAM ladder:

   | Tier   | Model                | Needs (available RAM) | Notes                               |
   | ------ | -------------------- | --------------------- | ----------------------------------- |
   | medium | FLUX.1 schnell int4  | ~8GB (`--low-ram`)    | ~20s/512px on 24GB. VERIFIED. Fast. |
   | large  | FLUX.2 Klein 4B int4 | ~32GB                 | higher quality, full-resident       |
   | xlarge | Qwen-Image           | ~64GB                 | top quality, 64GB+ Macs only        |

   Gotchas baked into the table: the official FLUX repos are HF-gated, so it
   points at non-gated community 4-bit re-uploads; and `--low-ram` is MANDATORY
   at the medium tier (without it a 768x512 run swap-thrashed to 90 minutes on
   24GB; with it, 20 seconds).

2. **The `codex` CLI** `image_gen` tool, on the user's ChatGPT subscription
   (codex owns auth, no key here), when installed and signed in. It runs when
   mflux is not installed or no local model fits, and `--provider codex`
   forces it.

`--local-only` keeps mflux (once cached) and skips codex (network).

## Generate: video

HeyGen video is made with `hyperframes media-use generate`:

- **A person speaking:** `--type avatar`, with the person's own avatar look
  (`--avatar <look id>`; list the looks with `hyperframes media-use avatars`,
  never `heygen avatar list`, a separate sign-in that can be another account)
  or a photo (`--photo`), saying a `--script` in a `--voice`, or a finished
  voice (`--audio`). Avatar 6 by default.
- **A generated shot:** `--type video` (heygen-video-1, 5–15 s) from a
  `--prompt`, a `--first-frame`, or a `--reference` person with `--audio` and
  a `--motion` guide clip.
- **A mouth redone to a voice:** `--type lipsync --video <shot> --audio <voice>`.

```bash
npx hyperframes media-use generate --type avatar --photo assets/person.png --script "Your narration here." --voice English --out assets/host.mp4 --plan
npx hyperframes media-use generate --type video --prompt "slow push in on a desk at dawn" --seconds 6 --out assets/s01.mp4
```

`references/heygen.md` has every option, the presenter and voice questions to
ask first, and prices. The output lands at `--out` and is already in the
ledger.

`resolve --type video --intent "<script>"` is the search-free shortcut: it
makes an Avatar 6 video of the intent as the script through `generate`, paid
from HyperFrames credits (capped by `.hyperframes/credit-limit.json`). It needs
the person's own look (`--avatar-id`, from `hyperframes media-use avatars`);
there is no default avatar, and without one HeyGen makes and charges nothing.
`--voice-id` picks the voice. It falls back by itself to **local
LTX 2.3 on MLX** (`dgrauet/ltx-2-mlx`, the `videogen` ladder bundled in the
HyperFrames CLI, spec-gated to RAM; verified on 24GB: 512x320 x 33f with audio)
when HeyGen is unavailable, not signed in, or `--local-only` is passed. The
two are non-substitutable outputs (a real presenter vs. a generic generative
clip), so treat the fallback as "HeyGen wasn't reachable," not "upgrade the
quality". For anything more than a script read by one of the person's
looks, use `generate`.

## HEVC / H.265 sources

HEVC/H.265 sources need no conversion for **render** (FFmpeg pre-decodes all
input video) or for **preview** (auto-proxy transcodes and caches an H.264
copy on first use, disable with `--no-proxy` or `media.autoProxy: false` in
hyperframes.json). A manual H.264 proxy via `ffmpeg -i in.mp4 -c:v libx264
-crf 18 proxy.mp4`, registered with `resolve --from`, remains available for
edge cases (e.g. auto-proxy disabled, or ffmpeg unavailable at preview time).
