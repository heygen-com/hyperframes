# Setup and providers — install, auth, RAM ladders, forcing a provider

## Setup — sign in to HyperFrames, and install the search helper

`npx hyperframes auth login` is all `media-use generate`, `transcribe --engine heygen`,
the audio engine and `heygen-tts.mjs` need: they call HeyGen directly. `resolve`'s
`--type voice` and `--type video` run `media-use generate` on that sign-in and spend
HyperFrames credits (capped by `.hyperframes/credit-limit.json`); video needs the
person's `--avatar-id` (Avatar 6, no default avatar). `resolve` searches music and sound
effects on that sign-in and shells the HeyGen CLI only for image and icon search (and for
music and sound effects with no sign-in), so for those searches also
install it through its [verified release instructions](https://developers.heygen.com/cli):

```bash
heygen update                  # requires v0.3.0+
npx hyperframes auth login     # dedicated HyperFrames OAuth session
```

HyperFrames owns the OAuth session in `~/.hyperframes/credentials` and supplies an access-only temporary credential to the HeyGen helper. Signing into `heygen` separately does not configure this path. The server decides subscription eligibility, free allowances and charges; an explicit API key uses API billing. **Wherever media-use runs `heygen`, it needs v0.3.0 or later.** Verify setup with:

```bash
npx hyperframes media-use resolve --doctor
```

## Host HeyGen access (no CLI sign-in)

A host app can give media-use HeyGen access of its own by setting
`HEYGEN_API_BASE` (its gateway), `HEYGEN_API_KEY` (the token that gateway
accepts) and, for a loopback gateway, `HEYGEN_ALLOW_HTTP=1`. The gateway adds
the host's key, so it never enters the agent's environment, and every
call is charged to that key's API credits. The `heygen` CLI honours the same
variables, so `resolve` (bgm/sfx/image/icon/voice/avatar-video) and the audio
engine's TTS all go through the host. With host access, skip CLI install and
sign-in, prefer the host's own HeyGen tools where it has them, never fall back
to a local or third-party generator on your own, and relay a refused call's
message (for example "add a key in Settings > Account") as written.

## Providers

HyperFrames selects the credential for its HeyGen media helpers. Sign in with
`hyperframes auth login`: `resolve` then finds bgm and sfx on that sign-in
alone. Image and icon search also need `heygen` installed, and so do bgm and
sfx with no sign-in. A host app's own tools need none of it. To make something new on HeyGen, use
`media-use generate` (`references/heygen.md`). `resolve` spec-checks
AVAILABLE RAM for the local ladders inside the CLI (the image tiers are listed
in `references/operations.md`).

**Fallbacks happen on their own.** Use local tools and the person's own keys
only when they ask, but know that the engines reach for them unasked when
HeyGen is not signed in or has nothing:

| Engine       | Need  | Order it tries                                                           |
| ------------ | ----- | ------------------------------------------------------------------------ |
| `resolve`    | image | HeyGen asset search → mflux (if installed, RAM fits) → codex `image_gen` |
| `resolve`    | voice | HeyGen TTS via `generate` (credits) → Kokoro                             |
| `resolve`    | video | Avatar 6 via `generate` (credits, `--avatar-id`) → LTX (if installed)    |
| `resolve`    | sfx   | HeyGen sounds → Openverse → bundled library → local sound index          |
| audio engine | voice | HeyGen → ElevenLabs (`$ELEVENLABS_API_KEY`) → Kokoro                     |
| audio engine | music | HeyGen catalog when signed in; else Lyria (Gemini key) → MusicGen        |

To keep a run on HeyGen, pass `--provider heygen`: `resolve` then uses HeyGen
providers only (and skips the cache floor, so check `--candidates` first), and
the audio engine stops when HeyGen is not signed in. For the audio engine's music
also pass `--bgm-mode retrieve` (or `bgm.mode: "retrieve"`), which never generates.

| Type      | Provider / path                                                                                                                                                                    |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| bgm       | heygen catalog HyperFrames-authenticated path; a host app's own music tools come first                                                                                             |
| sfx       | heygen sound catalog, then Openverse (CC0 / CC BY, no account), bundled library offline; a host app's own sound tools come first                                                   |
| image     | heygen search HyperFrames-authenticated path; on a miss local mflux, then codex `image_gen`; `media-use generate --type image` to make one on HeyGen                               |
| voice     | heygen tts HyperFrames-authenticated path; local **Kokoro** (free, on-device) fallback; `media-use generate --type voice` for a chosen voice                                       |
| icon      | heygen asset search HyperFrames-authenticated path                                                                                                                                 |
| logo      | theSVG (thesvg.org), then GitHub org avatar, then domain favicon (all free)                                                                                                        |
| grade/lut | local core-preset map, params/CDN look index, deterministic `buildCube` fallback                                                                                                   |
| video     | heygen avatar video HyperFrames-authenticated path (sign-in nudge on auth failure); local LTX (`videogen` ladder) fallback. A look, a photo, a shot, lipsync: `media-use generate` |

Local Kokoro (voice), mflux (image), and LTX (video) run on-device (free,
private, offline once cached). The `codex` CLI remains the ChatGPT-sub image
upsell. Paid calls follow the Credits rule in `SKILL.md`: no cost volunteered,
and a question only when a step won't fit.

To force a specific generator (e.g. a user says "make this image with codex"),
pass `--provider codex`: it pins resolution to that provider and skips the
default provider. See `references/operations.md` for the RAM ladders and
provider recipes.

`--local-only` skips every network provider, including HeyGen,
leaving the project + global cache and any installed local provider. For
HeyGen-only types, that means no fresh resolve.

## CLI tools used (what to run, and how to enable each)

`resolve` auto-cascades; each provider shells one CLI. HeyGen is the
HyperFrames-authenticated path for `resolve`'s bgm/sfx/image/icon catalog search, TTS
(voice), and avatar video, so those need a HyperFrames login (and `heygen` installed
for `resolve`'s image and icon search). An installed local tool joins the cascade: `resolve` runs it on its
own when HeyGen has nothing (see Fallbacks above). Only `ffmpeg`/`ffprobe` are
strictly required for the tool to run at all.

| Tool               | Serves                                                                                   | Install                                                                                                                                                                                                                                                         |
| ------------------ | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ffmpeg`/`ffprobe` | adopt probing, smart-grade signalstats, cut, duck bake, loudnorm                         | system package (`brew install ffmpeg`)                                                                                                                                                                                                                          |
| `heygen`           | `resolve`'s image/icon search (bgm/sfx with no sign-in), voice and video; not `generate` | install through [verified HeyGen release instructions](https://developers.heygen.com/cli), then `npx hyperframes auth login` (helper needs >= v0.3.0)                                                                                                           |
| `mflux-generate`   | local image gen (FLUX), best-for-RAM                                                     | `uv venv ~/.venvs/mflux && VIRTUAL_ENV=~/.venvs/mflux uv pip install mflux==0.9.6`                                                                                                                                                                              |
| `codex`            | image gen upsell (ChatGPT sub)                                                           | Codex CLI, logged in via ChatGPT (owns its own auth)                                                                                                                                                                                                            |
| `parakeet-mlx`     | local transcription (default ASR, best) on Apple Silicon                                 | `uv venv ~/.venvs/parakeet && VIRTUAL_ENV=~/.venvs/parakeet uv pip install parakeet-mlx`                                                                                                                                                                        |
| `ltx-2-mlx`        | local video gen                                                                          | `git clone https://github.com/dgrauet/ltx-2-mlx && cd ltx-2-mlx && uv sync --all-extras`                                                                                                                                                                        |
| `npx hyperframes`  | Kokoro TTS (voice), Parakeet or whisper.cpp (transcribe), remove-background              | via the hyperframes CLI; Kokoro needs Python 3.10+ with `pip install kokoro-onnx soundfile`; Parakeet on macOS, Windows and glibc 2.32+ Linux: `npx hyperframes models install parakeet`; whisper.cpp is built on first use (Homebrew on macOS, else git+cmake) |

The RAM-graded local-model shortlist + exact per-tier install/invoke lives in
the CLI's bundled media-use engine, not in the standalone skill. Without a tool on PATH, its provider
prints a one-line diagnostic to stderr and resolve falls through where another
provider exists (e.g. no `mflux` -> codex image upsell; no `parakeet-mlx` -> whisper.cpp).

`heygen asset search` is a pre-launch command hidden from `heygen --help`, but it
runs; providers tag requests with the allowlisted `X-HeyGen-Client-Source` header
(v0.3.0+).
