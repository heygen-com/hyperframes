# Audio engine — voiceover, music, SFX, captions, transcription

For a full audio pass (TTS voiceover + background music + sound effects in one
shot), use the shared engine at `audio/scripts/audio.mjs`. It takes a neutral
`audio_request.json` and writes `audio_meta.json` plus assets under the
project's `assets/{voice,bgm,sfx}`, each recorded in the `.media/` ledger:

```bash
node <SKILL_DIR>/audio/scripts/audio.mjs --request ./audio_request.json --out ./audio_meta.json
```

Kokoro voices and word timings by transcription run the HyperFrames CLI. Helpers never look it up in the project: run them through the plugin launcher's `--script`, or set `HYPERFRAMES_CLI_ENTRY` to the absolute path of your installed CLI's `bin/hyperframes.mjs`. Without one, those steps stop and say so.

- **Request** `{ provider?, voice?, lang?, speed?, tts_model?, style?, lines: [{ id, text, style?, sfx?: [names] }], bgm: { mode?, query?, prompt? } }`: `id` joins each line back to your model and names its voice file `assets/voice/<id>.wav`, so it is a plain file name: no `/`, `\` or `:`, and not empty, `.` or `..`; `bgm.mode` = `retrieve | generate | none` (omit for auto). `--only tts,bgm,sfx` runs a subset and merges into an existing `--out`; with `--only tts`, voices merge by line `id`, so a request listing some lines re-voices those and keeps the rest.
- **Your own recording**: a line with `audio` (a path inside the project folder; copy a recording from elsewhere into the project first) instead of `text` is used as the voice: `{ id, audio: "take.m4a", words?: [{ text, start, end }] }`. It is converted to `assets/voice/<id>.wav`, `speed` stretches it with the pitch kept and scales `words` the same (without `words` the recording is transcribed). Its `audio_meta.json` voice has `source: "recording"`; with only recording lines `tts_provider` is `"recording"` and no provider or HeyGen sign-in is needed.
- **Gemini narration** is opt-in with `provider: "gemini"` and an API key or service-account credentials. `tts_model` defaults to `gemini-3.8-flash-tts`; 3.8 Flash-Lite, 3.1 Flash Preview, and 2.5 Pro/Flash Preview TTS are also supported. `style` directs delivery; a line's style overrides the request's style. CLI overrides: `--tts-model`, `--style`. See `audio/references/tts.md` for a complete request. The existing automatic provider order is unchanged.
- **Output** `audio_meta.json` (id-keyed): `voice_credit` (the credits line for the voices, naming where they really came from: your recording or the vendor; use it as is), `voices[].{path,duration_s,words[]}` (word timestamps for captions), `sfx[]`, `bgm`, `total_duration_s`.
- **Providers**: the HyperFrames sign-in (or a HeyGen API key) unlocks HeyGen TTS plus music retrieval; SFX come from Openverse with no account (`audio/references/sfx.md`). Without one, the engine falls back by itself: voices to ElevenLabs (with `$ELEVENLABS_API_KEY`) then local Kokoro, music to Lyria or local MusicGen. Pass `--provider heygen` (voices) and `--bgm-mode retrieve` (music) when that must not happen (`setup-providers.md`, Providers).
- **Result**: the summary names the TTS provider that ran (`tts: heygen`). A line that fails is printed as `⚠ line <id>: …` and omitted, and the run still succeeds; when every voice line fails the run exits 1 without running music or sound effects.
- If transcription fails or HeyGen supplies no word timings, the summary shows `⚠` and names the line. The run still succeeds and keeps the audio with `words: []`. A successful transcription that finds no words needs no warning.
- If BGM took the generate path (`bgm_pending: true`), run `audio/scripts/wait-bgm.mjs` before final render. It writes `bgm_status.json`; music already in place (retrieved) is `ready` at once.

Single-shot helpers: `audio/scripts/heygen-tts.mjs` (one voice file). Transcription / background removal / captions use the `hyperframes` CLI (`transcribe`, `remove-background`), see the per-topic guides in `audio/references/` (`tts.md`, `bgm.md`, `sfx.md`, `transcribe.md`, `remove-background.md`, `captions/`).

Transcription through `scripts/transcribe.mjs` defaults to Parakeet (better than whisper.cpp: 6.05% vs 7.44% WER, 5-10x faster), with whisper.cpp auto-fallback (see `references/operations.md`). `npx hyperframes transcribe` picks its own engine: Parakeet when installed, otherwise whisper with the `small.en` model by default.
