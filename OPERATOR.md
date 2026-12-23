# Operator workflow sheet

A working sheet for running this fork day to day: setup, the video loop, the API providers, and the traps already hit.
Commands assume the fork lives at `~/Desktop/HyperFramesStudio` and run the CLI from this checkout, not the published package.

The shell setup lives in one marked block at the end of `~/.zshrc` ("HyperFrames Studio"); a backup of the file
before it was added is `~/.zshrc.bak-2026-12-23`. It sets:

| Setting                                               | Value                                                       | Why                                                                |
| ----------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------ |
| `alias hf`                                            | `node ~/Desktop/HyperFramesStudio/packages/cli/dist/cli.js` | This checkout's CLI, not the published package                     |
| `PATH` (first)                                        | `~/.local/opt/ffmpeg-n8.0.1`                                | The FFmpeg build the project pins (8.0.1), ahead of Debian's 7.1.6 |
| `HYPERFRAMES_FFMPEG_PATH`, `HYPERFRAMES_FFPROBE_PATH` | the same build                                              | Renders use it even when `PATH` is different                       |
| `HYPERFRAMES_CLI_ENTRY`                               | `.../packages/cli/bin/hyperframes.mjs`                      | The media-use helpers need it for word timings (captions)          |
| `HYPERFRAMES_PYTHON`                                  | `~/.local/opt/hf-python/bin/python`                         | A venv with Kokoro, kept apart from the Anaconda base              |

## Readiness (2026-12-23)

About 95%. Working: build, CLI, the whole video loop, HeyGen catalog music and sound effects, Gemini and Kokoro
voices with word timings, Gemini and DeepInfra vision, FFmpeg 8.0.1, the core agent skills.
Not set up or never tried: CI on the fork's branches (open a PR inside the fork to run it), MusicGen (local music),
OpenRouter and Vertex live calls, paid HeyGen generation, cloud render (`lambda`, `cloudrun`), Pro-only skills
(`/reverse-any-video`, `/style-sampling`; the account is on the Free plan).

## 1. Setup (once per machine)

| Step                         | Command                                                                                                                | Notes                                                                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Bun                          | `sudo npm install -g bun`                                                                                              | The repo uses bun, never pnpm.                                                                                               |
| Dependencies                 | `bun install`                                                                                                          | Leaves `bun.lock` with version churn: `git checkout -- bun.lock` if you did not mean to change it.                           |
| Build                        | `bun run build`                                                                                                        | Needed before any test or typecheck; rerun after editing a package another one imports.                                      |
| Check the machine            | `hf doctor`                                                                                                            | FFmpeg must say "(tested build)"; Kokoro "deps installed".                                                                   |
| FFmpeg 8.0.1                 | see below                                                                                                              | The BtbN build pinned in `Dockerfile.test` (URL and sha256 there), unpacked to `~/.local/opt/ffmpeg-n8.0.1`.                 |
| Kokoro (local voice)         | `python3 -m venv ~/.local/opt/hf-python` then `~/.local/opt/hf-python/bin/python -m pip install kokoro-onnx soundfile` | Free, offline; set `HYPERFRAMES_PYTHON` to that venv's python.                                                               |
| Agent skills                 | `cd ~ && hf skills update`                                                                                             | Installs the core set into `~/.claude/skills`; never run `skills add --all` inside the checkout. `hf skills check` verifies. |
| HeyGen / HyperFrames sign-in | `hf auth login`                                                                                                        | For catalog music and sound effects (free search) and HeyGen voices (paid). `hf auth status` shows it.                       |

## 2. Keys and where they live

| Credential                                | Where                                   | Notes                                                                          |
| ----------------------------------------- | --------------------------------------- | ------------------------------------------------------------------------------ |
| HeyGen / HyperFrames login                | `~/.hyperframes/credentials` (mode 600) | OAuth token, refreshes itself; `hf auth logout` removes it.                    |
| `GEMINI_API_KEY`                          | your shell config                       | Vision captions, `snapshot --describe`, Gemini TTS. Keep the file `chmod 600`. |
| `OPENROUTER_API_KEY`, `DEEPINFRA_API_KEY` | optional, same place                    | Other vision providers.                                                        |
| `HYPERFRAMES_VISION_PROVIDER`             | optional                                | Forces one vision provider (`openrouter`, `vertex`, `gemini`, `deepinfra`).    |

Hygiene: never paste a key into a chat or a command you will share; a typed `export KEY=...` lands in `~/.zsh_history`.
Prefer a `600` file you `source`, or a leading space if `HIST_IGNORE_SPACE` is set. Rotate any key that leaked.

## 3. Developing the fork

| Job                    | Command                                                                |
| ---------------------- | ---------------------------------------------------------------------- |
| Build all              | `bun run build`                                                        |
| Typecheck the CLI      | `bun run --cwd packages/cli typecheck`                                 |
| One test file          | `bun run --cwd packages/cli test src/providers/vision/index.test.ts`   |
| Lint, format           | `node_modules/.bin/oxlint <files>` · `node_modules/.bin/oxfmt <files>` |
| Whole-repo checks      | `bun run lint`                                                         |
| CLI startup stays lazy | `bun run check:cli-lazy-deps` (after a build)                          |

Known on this machine: with FFmpeg 8.0.1 and the auth fixture fix (`8c391791d`), only the Chrome page-crash test
(`capture/captureCompositionFrame.pageCrash.browser.test.ts`, "Iframe page loading is disabled") is expected to fail.
Tests that touch FFmpeg fail on Debian's 7.1.6: run them in a shell that loaded `~/.zshrc`. Before blaming a change,
run the failing file with the change stashed (`git stash push -u`).

Git: work on a branch, commit locally, push only to `origin` (this fork). Upstream PRs are out of scope.

## 4. API providers in the CLI

- Vision (one image in, one line out): `packages/cli/src/providers/vision/`.
  - `table.ts`: the only place the order lives: OpenRouter → Vertex AI → Gemini → DeepInfra.
  - `openaiCompatible.ts`: OpenRouter and DeepInfra (one request function, an endpoint each).
  - `google.ts`: Gemini and Vertex, through `@google/genai`, installed on first use.
  - Used by website capture (image captions) and `hf snapshot --describe`.
- Audio readiness (which voice and music engine a run would use): `packages/cli/src/providers/audio/readiness.ts`.
- media-use (images, music, sound effects, voice): `packages/cli/src/media-use/lib/registry.mjs`.
  It must stay byte-identical with `skills/media-use/scripts/lib`: never edit one without the other.

Adding an OpenAI-compatible vision provider: one entry in `table.ts`, one endpoint in `openaiCompatible.ts`, one case in
`createVisionClient`, its key in `PROJECT_ENV_KEYS` and `SECRET_PROVIDER_KEYS` (`utils/dotEnv.ts`), tests, and the two
docs pages (`docs/packages/cli.mdx`, `docs/guides/authentication.mdx`).

## 5. Making a video (the loop)

Project folders live outside the repo (for example `~/Desktop/<name>-promo`). Each step ends with something to look at.

1. **Capture** the site: `hf capture https://www.<site>/ -o <dir> --json`. Use the final URL (with `www.`), not one that redirects.
   Look at `screenshots/contact-sheet.jpg` and `extracted/visible-text.txt`; real copy and colours come from here.
2. **Brief**: language, length, aspect, audio, the one call to action.
3. **Storylines**: three different films in words, saved as `STORYLINES.md`; pick one.
4. **Spec**: `SPEC.md`, every adjective as a number, every shot by frame range, a BANNED list.
5. **Build**: `index.html` mounts one scene per file in `compositions/`; fonts from `assets/fonts`, logo from `assets/svgs`.
6. **Gates** (both must pass): `hf lint` and `hf check --json`. Fix every error; treat each warning as a question.
7. **Look**: `hf snapshot --at <t,...>` for a change, `hf snapshot --review` for the whole film (beats, seams, phone width).
   Write `REVIEW.md`.
8. **Audio**
   - Music: `hf media-use resolve --type bgm --intent "<feel and tempo>" --project .`, then measure it:
     `hf audio <file> --json` and `hf beats <file> --json`. Catalog descriptions can be wrong.
   - Voice (free): Gemini TTS through `skills/media-use/audio/scripts/audio.mjs --provider gemini --only tts`
     with an `audio_request.json`; the free tier allows 3 requests a minute. Offline: `--provider kokoro`.
     Word timings come back in `audio_meta.json` (needs `HYPERFRAMES_CLI_ENTRY`).
   - Sound effects: `hf media-use resolve --type sfx --intent "..."`; compare hashes, since the catalog repeats files.
   - Levels: `hf normalize-audio . --target <id> --lufs -16 --write` per voice line; music bed about 12 dB under.
9. **Preview** in Studio: `hf preview <dir>` (port 3002), then listen with sound on.
10. **Render** after approval: `hf render <dir> -o renders/<name>.mp4`, then measure the file: `hf audio renders/<name>.mp4 --json`.

Claims: every word on screen and in the voice comes from the source; check plan details (free vs paid) before a call to action.

## 6. Traps already hit

| Symptom                                                       | Cause                                                | Fix                                                            |
| ------------------------------------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------- |
| Capture: "proxy refused the connection"                       | A one-off failure on the redirecting address         | Retry with the final `https://www.` URL.                       |
| A colour change passes through grey                           | Tweening one background colour into another          | Wipe the new colour in (`clip-path: circle()`).                |
| Lint `gsap_repeated_fromto_without_baseline`                  | Several `fromTo` on one element                      | `immediateRender: false` on every one but the first.           |
| Gemini TTS `HTTP 429`                                         | Free tier, 3 requests a minute                       | Wait about 45 s and redo only the failed line.                 |
| Same whoosh on every cut                                      | The catalog returned one file for several searches   | `sha256sum .media/audio/sfx/*`, search again with other words. |
| A gap between sliding colour bands                            | Bands moving and shrinking at once expose the paper  | Keep a full-width band underneath that never moves.            |
| `npx hyperframes ...` runs an older or newer version          | `npx` fetches the published package                  | Use `hf` (this checkout's build).                              |
| A zsh loop variable holds several paths but the tool sees one | zsh does not split an unquoted `$VAR`                | Write the paths out, or use an array.                          |
| A caption word reads "Rizzo" instead of "rezo212"             | The word timings come from a transcript              | Use the timings, but take each word's text from the script.    |
| `doctor` warns loudness is "only comparable on 8.0.1"         | A shell without the `~/.zshrc` block (Debian FFmpeg) | Open a new terminal, or `source ~/.zshrc`.                     |
