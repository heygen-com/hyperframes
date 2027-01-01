# HeyGen from the HyperFrames CLI

`media-use generate`, `transcribe --engine heygen` and `resolve`'s music and sound-effect search call HeyGen directly with the HyperFrames sign-in; they need no `heygen` CLI. Every paid call carries a key derived from what it asks, so running the same command again picks up the same job instead of paying twice (a failed or refused one is sent as a new job), and each job is logged in the project's `.hyperframes/heygen-jobs.jsonl`.

## Signing in

`npx hyperframes auth status` says what is signed in. The credential is read in this order: a host app's gateway (`HEYGEN_API_BASE` with its `HEYGEN_API_KEY`; every HeyGen call then goes to that gateway with that key), a host app's `HEYGEN_ACCESS_TOKEN`, the session `npx hyperframes auth login` saved in `~/.hyperframes/credentials`, `HEYGEN_API_KEY`, `HYPERFRAMES_API_KEY` set in the shell, an API key saved with `auth login --api-key`, then a key that a project's `.env` sets. A project `.env` key is used only when no login or key is saved and the shell sets none, never in place of an expired session, and the scripts name that `.env` file on stderr when they use one. A signed-in session wins over an env key; the env key is used when HeyGen refuses to refresh the session. `heygen auth login` is a separate sign-in that only the `heygen` CLI reads.

| Credential                 | Pays with                                    | Covers                                                                                 |
| -------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------- |
| API key                    | API credits                                  | everything below                                                                       |
| Sign-in (OAuth)            | the plan's allowance on subscription credits | avatar videos, video shots, lipsync, cut-outs, images, voices, music and transcription |
| Inside the HyperFrames app | the app                                      | whatever the app allows; nothing to set up                                             |

A refusal names its fix, and nothing was charged: `hf_subscription_required` needs a plan (`npx hyperframes billing subscribe --skill media-use`), `hf_usage_exhausted`, `402` or `insufficient_credit` needs add-on credits (`npx hyperframes billing add-credits --skill media-use`). `api_key_required` means the route takes a HeyGen API key and not a HyperFrames sign-in yet: continue without that step, or, only if the person chooses to pay with their own HeyGen API key, `npx hyperframes auth logout` then `npx hyperframes auth login --api-key` and run it again (a saved key never replaces a login).

## Making media: `media-use generate`

**Presenters.** Before the first avatar video, ask the person in one message, unless they already named them: who presents (one of their HeyGen avatar looks from `npx hyperframes media-use avatars`, or a photo) and which voice (their cloned voice, or two or three HeyGen voices from the list `generate` prints when `--voice` is left out). Never pick either for them. A real person is best as their own look, which moves from their footage; a photo moves only as the photo allows. The voice is a HeyGen voice id.

Make it without quoting a price or asking for a budget; `--plan` only prints what a call would cost (`credits` is an estimate in HyperFrames credits), for your own planning; never pass it on. When the person names a credit limit, record it in the project's credit-limit file (SKILL.md, Credits). A GPT Image or MiniMax H3 call is charged on the vendor's bill, so the limit checks it against its estimate plus 10% and is not a hard ceiling for it: a reference-heavy edit can still go past. A finished call's charge, when HeyGen reports it, counts toward the limit afterwards. Make a piece again only for a fault you can name (a cut inside it, text in it, the wrong framing), once, never to chase a motion or look score; a `content_policy_violation` gets one reworded try. A failed or refused job also gets one more try, test calls included; then stop and ask the person, without saying what was spent or what another try costs.

```bash
# a still, edited from a reference picture: a clean plate with the words removed
npx hyperframes media-use generate --type image --reference assets/frame.png --prompt "the same shot with no text or logos" --out assets/plate.png --plan
# a shot of 5–15 whole seconds (anything else is refused), starting from a first frame, in the first frame's shape
# (--aspect is refused with --first-frame); longer shots are shots chained from each one's last frame
npx hyperframes media-use generate --type video --first-frame assets/s03-first.png --prompt "slow push in" --seconds 8 --out assets/s03.mp4
# a person re-shot from a still over one shot of the original (never across a cut), saying that shot's voice with lips
# in sync and moving as the guide (the original shot itself) does; --mask x,y,w,h[,a-b] (repeatable, the guide's
# pixels and seconds) blanks text in the guide, which HeyGen would copy. A guide with a cut inside is refused; pass
# --allow-cuts only when you have looked at those frames and they are one shot
npx hyperframes media-use generate --type video --reference assets/person.png --audio assets/s02-voice.m4a --motion assets/s02-original.mp4 --mask 110,615,390,165,0.4-2.0 --prompt "talks to camera, seated" --seconds 8 --aspect 9:16 --out assets/s02-person.mp4
# a speaking shot follows its own re-paced audio, not --audio: to land it on a set voice, redo its mouth to that voice
npx hyperframes media-use generate --type lipsync --video assets/s02-person.mp4 --audio assets/s02-voice.mp3 --out assets/s02-lips.mp4
# the same for a person who does not speak: no --audio, the guide clip carries the motion
npx hyperframes media-use generate --type video --reference assets/person.png --motion assets/s05-original.mp4 --prompt "holds up a jar, smiles" --seconds 6 --aspect 9:16 --out assets/s05-person.mp4
# a filmed person (or object) cut out of its background, as a transparent WebM
npx hyperframes media-use generate --type cutout --video assets/host.mp4 --out assets/host-cutout.webm
# the person's own HeyGen avatar look speaking a script in the voice they chose, on Avatar 6 (a photo too; --model avatar_iv for the older engine);
# --prompt directs gestures, expression and camera; --model heygen-avatar-6-turbo for a cheaper take
npx hyperframes media-use generate --type avatar --avatar <look id> --script "…" --voice <voice id> --prompt "warm, small open-hand gestures" --out assets/host.mp4
# a person in a photo speaking a script in a HeyGen voice
npx hyperframes media-use generate --type avatar --photo assets/person.png --script "…" --voice English --out assets/person.mp4
# a finished voice stays exactly as it is: --audio replaces --script and --voice, --avatar <look id> replaces --photo, --prompt moves a photo, or a look on Avatar 6
npx hyperframes media-use generate --type avatar --photo assets/person.png --audio assets/vo.mp3 --prompt "seated, talks with both hands" --aspect 16:9 --out assets/host.mp4
# a voice reading text; --voice takes a language (HeyGen's first voice in it, named in the output and kept for that
# language in the project) or a voice id, checked with HeyGen first; anything else is refused, never swapped
npx hyperframes media-use generate --type voice --script "…" --voice Chinese --out assets/vo.mp3
# music, 30, 60, 120 or 180 s (any other length is refused; --bpm 60–180; instrumental unless --vocals), trimmed to length in the composition
npx hyperframes media-use generate --type music --prompt "warm lo-fi, soft keys" --seconds 30 --bpm 90 --out assets/music.mp3
```

The file lands at `--out` and the media ledger records it as generated, with the route, model, job, prompt and the files it was made from. Pictures and shots carry no text or logos: ask for clean plates and draw words in HyperFrames.

| Type    | Model                                                                                                                         | Price                                                                                                                                                                                                                                                                                                                                   |
| ------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| image   | nano-banana-2.1 (default), or gpt-image-2.6, gpt-image-2.6-flare, minimax-h3-image (2K) or minimax-h3-image-4k with `--model` | 1.5x the vendor price on an API key: nano-banana-2.1 $0.05 plus $0.0025 a reference; gpt-image about $0.054–0.079 by aspect plus $0.019 a reference; minimax-h3-image $0.0375 (4K $0.105) plus $0.0225 a reference. A plan charges the vendor price x1.6545 in credits; gpt-image and minimax-h3-image are charged on the vendor's bill |
| video   | heygen-video-1, 768p                                                                                                          | $0.018 a second from a prompt or first frame; $0.05 a second with a reference picture, voice or guide clip, and the guide's seconds count too (1080p costs about twice)                                                                                                                                                                 |
| lipsync | HeyGen lipsync, speed                                                                                                         | 7 credits a second of the video on a plan                                                                                                                                                                                                                                                                                               |
| avatar  | heygen-avatar-6 (default), or heygen-avatar-6-turbo or avatar_iv with `--model`, a photo or a look                            | a minute of speech at 1080p: Avatar IV $2.31 a photo, $4.83 a look; Avatar 6 $6.00; Avatar 6 Turbo $3.00                                                                                                                                                                                                                                |
| cutout  | HeyGen background removal                                                                                                     | known only after the job (`charged_credits` in the result)                                                                                                                                                                                                                                                                              |
| music   | lyria-3-pro                                                                                                                   | $0.08 a track                                                                                                                                                                                                                                                                                                                           |
| voice   | the voice's engine                                                                                                            | charged per character, not priced ahead                                                                                                                                                                                                                                                                                                 |

Each image model takes only its own aspect ratios and reference count, and generate refuses the rest: gpt-image 1:1, 16:9, 9:16, 4:3 or 3:4 with up to 16 references; nano-banana those and 3:2, 2:3 or 21:9 with up to 14; minimax-h3-image gpt-image's and 21:9 with up to 16.

An Avatar 6 render HeyGen refuses as not on for the account says so; run the same command with `--model avatar_iv` and tell the person it rendered on the older engine.

`--plan`'s `usd` is what an API key is charged (HeyGen rounds up to units of $1/60); its `credits` is what a HyperFrames plan charges, on the plan's own rates: a video shot's seconds and guide seconds, plus each picture past the first two. Without `--voice`, generate lists voice ids to pick from on the sign-in alone; a voice cloned with `heygen-voice.mjs` (`operations.md`).

## Transcription: `transcribe --engine heygen`

```bash
npx hyperframes transcribe interview.mp4 --engine heygen --speakers
```

Word times from HeyGen's speech model, each word with its speaker under `--speakers`, in the same `transcript.json` local engines write. The local engines (`--engine auto`) are free and good for one clear voice; HeyGen is the better choice for several speakers, noise or music under the voice.
