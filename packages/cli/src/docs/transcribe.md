# Transcribe

Word-level timestamps for captions, or an import of an existing transcript.

## Run it

- `hyperframes transcribe audio.mp3 --model small.en` — known English
- `hyperframes transcribe video.mp4 --model small --language es` — known non-English; no `.en` model
- `hyperframes transcribe subtitles.srt` — import an SRT, a VTT or an OpenAI Whisper JSON response
- `hyperframes transcribe transcript.json --to srt` — export captions; `--to vtt` for VTT, `--output` for the path
- `--json` prints the result as JSON and sends progress lines to stderr

## Pick the model

- Always pass `--model`. The default `small.en` translates non-English audio into English.
- `.en` models (`tiny.en`, `base.en`, `small.en`, `medium.en`) are English only. Use `small`, `medium` or `large-v3` with `--language` for anything else.
- Speech over music: start with `medium.en`.

## Pick the engine

- `--engine auto` (default) uses Parakeet when it is installed and covers `--language`, otherwise whisper
- `--engine whisper` or `--engine parakeet` force one; install Parakeet with `hyperframes models install parakeet`
- `--engine cohere` uses the full Cohere Transcribe 2 model locally after `hyperframes models install cohere`. Requires native arm64 HyperFrames and Python 3.12 with pip and venv on Apple silicon with macOS 26 or later. The model download is about 1.9 GB.
- Cohere uses verbatim decoding and its model's word timings. Use `--language` with `ar`, `de`, `el`, `en`, `es`, `fr`, `it`, `ja`, `ko`, `nl`, `pl`, `pt`, `vi`, or `zh`. Omit it or use `auto` to let the model select the language internally. The runtime does not return a detected language label.
- `--engine heygen` uses HeyGen's speech model; it bills the HyperFrames plan when signed in, or API credits with an API key. `--speakers` labels each word with its speaker
- `--no-runtime-install` refuses to install the whisper runtime; `--optional` exits 0 when whisper is unavailable
- `--timeout <ms>` raises the whisper time limit on slow machines (minimum 5000)

Run `hyperframes transcribe --help` for every flag.
