#!/usr/bin/env node
// audio.mjs — the shared HyperFrames audio engine. ONE implementation of TTS +
// BGM + SFX. Callers do NOT vendor a copy: they write a neutral
// `audio_request.json` (mapping their storyboard/scenes into it) and call:
//
//   node <MEDIA_DIR>/scripts/audio.mjs --request ./audio_request.json --hyperframes . --out ./audio_meta.json
//
// TTS and BGM degrade on ONE switch — whether HeyGen is configured (credential
// present, NOT the CLI). SFX needs no credential. This mirrors ../SKILL.md:
//
//   TTS : HeyGen REST → ElevenLabs → Kokoro (CLI)
//   BGM : HeyGen retrieve  → (no credential) Lyria/MusicGen generate
//   SFX : Openverse (CC0 / CC BY) → (offline, rate limited, no match) bundled library
//
// ── audio_request.json (input) ────────────────────────────────────────────────
//   {
//     "provider": "auto",          // auto|heygen|elevenlabs|kokoro|gemini (override: --provider)
//     "lang": "en", "speed": 1.0,
//     "lines": [                   // one TTS unit each; id joins back to the caller's model
//       { "id": "01", "text": "...", "sfx": ["whoosh", "ui click"] }
//     ],
//     "bgm": { "mode": "retrieve", // retrieve|generate|none (override: --bgm-mode / --no-bgm)
//              "query": "calm cinematic underscore",   // mood for retrieval
//              "prompt": null,      // full prompt for generation (else inferred)
//              "blob": "...", "archetype": "...", "arc": "..." }  // optional mood-inference hints
//   }
//
// ── audio_meta.json (output, id-keyed) ───────────────────────────────────────
//   { tts_provider, voice_id, voice_credit,
//     bgm: { path, volume, mode, query?, duration_s? } | null,
//     bgm_pending, bgm_provider, bgm_pid, bgm_log, bgm_mode, bgm_target_duration_s, …,
//     voices: [ { id, path, duration_s, words: [{id,text,start,end}] } ],
//     sfx:    [ { id, name, file, source, offset_s, duration_s, volume, license?, credit? } ],
//     total_duration_s }
//
// --only tts,bgm,sfx  runs a subset and MERGES into an existing --out (so a
// caller can do TTS+BGM early, then SFX later once cues exist). With --only,
// voices merge by id: a request that lists only some lines re-voices those and
// keeps the rest. Without --only, the voices are replaced, as before.
// When BGM uses the generate path it is spawned detached (bgm_pending:true) —
// run wait-bgm.mjs before assembling.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { heygenAuthHeaders, heygenCredential, loadEnvFromDir } from "./lib/heygen.mjs";
import {
  ffprobeDuration,
  pickProvider,
  resolveVoiceId,
  synthesizeOne,
  transcribeWav,
  withWordIds,
} from "./lib/tts.mjs";
import { generateBgmDetached, inferBgmPrompt, retrieveBgm } from "./lib/bgm.mjs";
import { BUNDLED_SFX_DIR, resolveSfx } from "./lib/sfx.mjs";
import { voiceCredit } from "./lib/voice-credit.mjs";
import { parseWords, recordingSource, scaleWords, stretchToWav } from "./lib/recording.mjs";
import { mapWithConcurrency } from "./lib/concurrency.mjs";
import { mergeVoices, openAudioMeta } from "./lib/audio-meta.mjs";
import { recordInManifest, voicePaths, writtenAssets } from "./lib/media-record.mjs";
import { engineBgmLog, projectPath } from "./lib/project-path.mjs";
import { terminalText } from "../../scripts/lib/terminal-text.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const USAGE = `Usage: node audio.mjs [--hyperframes .] [--request <path>] [--out <path>] [options]

Makes the voice lines, music and sound effects an audio_request.json asks for.
Voice and music can be paid HeyGen calls.

Options:
  --hyperframes <dir>     the project folder. Default: .
  --request <path>        Default: <project>/audio_request.json
  --out <path>            Default: <project>/audio_meta.json
  --only <parts>          comma list of tts,bgm,sfx; merges into an existing --out
  --provider <name>       auto | heygen | elevenlabs | kokoro | gemini
  --voice <id>            voice for every line
  --lang <code>           language. Default: the request's, else en
  --speed <n>             above 0, at most 3. Default: the request's, else 1
  --tts-model <id>        Gemini TTS model
  --style <text>          Gemini delivery direction
  --bgm-mode <mode>       retrieve | generate | none
  --no-bgm                no music
  --seed-seconds <n>      length of a generated music seed. Default: 28
  --sfx-lib <dir>         sound-effect library. Default: the bundled one
  --lyria-recipe <path>   Lyria generation script
  -h, --help              show this help and exit`;

const die = (m) => {
  console.error(`✗ audio engine: ${m}`.split("\n").map(terminalText).join("\n"));
  process.exit(1);
};
const argv = process.argv.slice(2);
// Help answers before the request is read, and makes no request.
if (argv.includes("-h") || argv.includes("--help")) {
  console.log(USAGE);
  process.exit(0);
}
const VALUE_FLAGS = new Set([
  "hyperframes",
  "request",
  "out",
  "only",
  "provider",
  "voice",
  "lang",
  "speed",
  "tts-model",
  "style",
  "bgm-mode",
  "seed-seconds",
  "sfx-lib",
  "lyria-recipe",
]);
// A mistyped flag (`--no-bgms`) stops the run: ignored, it would let paid work it meant to skip go ahead.
for (let i = 0; i < argv.length; i++) {
  const name = argv[i].startsWith("--") ? argv[i].slice(2) : null;
  if (name === "no-bgm") continue;
  if (name === null || !VALUE_FLAGS.has(name))
    die(`unknown argument ${argv[i]}. Run with --help for the flags.`);
  if (i + 1 >= argv.length) die(`--${name} needs a value after it.`);
  i++;
}
const flag = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
};
const has = (name) => argv.includes(`--${name}`);
const r3 = (x) => Number(x.toFixed(3));

// Two independent reports of an unbounded Promise.all over TTS lines
// overwhelming a machine: one OOM'd 12/13 concurrent Kokoro TTS +
// whisper-transcribe lines on a resource-constrained laptop, the other saw
// 7/8 lines fail on first run (concurrent cold-start model loads) and pass on
// retry once the model was cached. Kokoro/Whisper each load their own local
// model per subprocess, so firing every line at once multiplies that cost by
// the line count. mapWithConcurrency caps how many run at once — still
// parallel, just bounded.
const ttsConcurrency = Math.max(1, Number(process.env.HYPERFRAMES_TTS_CONCURRENCY) || 4);

const hyperframesDir = resolve(flag("hyperframes", "."));
const requestPath = resolve(flag("request", join(hyperframesDir, "audio_request.json")));
const outPath = resolve(flag("out", join(hyperframesDir, "audio_meta.json")));
const sfxLibDir = resolve(flag("sfx-lib", BUNDLED_SFX_DIR));
const lyriaRecipe = resolve(flag("lyria-recipe", join(HERE, "lyria-recipe.py")));
const onlyArg = flag("only", "tts,bgm,sfx");
const only = new Set(
  onlyArg
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);
const providerOverride = flag("provider", null);
const bgmModeOverride = flag("bgm-mode", null);
const noBgm = has("no-bgm");
const voiceOverride = flag("voice", null);
const speedOverride = flag("speed", null);
const langOverride = flag("lang", null);
const seedSeconds = Number(flag("seed-seconds", "28")) || 28;

if (!existsSync(requestPath)) die(`audio_request.json not found at ${requestPath}`);
let request;
try {
  request = JSON.parse(readFileSync(requestPath, "utf8"));
} catch (e) {
  die(`audio_request.json parse: ${e.message}`);
}
const lines = Array.isArray(request.lines) ? request.lines : [];
const lang = langOverride || request.lang || "en";
const speedInput = speedOverride ?? request.speed ?? 1;
const speed = Number(speedInput);
if (!(speed > 0 && speed <= 3))
  die(`speed must be above 0 and at most 3, got ${JSON.stringify(speedInput)}`);

// ── env + HeyGen availability (the single switch) ─────────────────────────────
loadEnvFromDir(hyperframesDir);
const heygenOK = heygenCredential() !== null;

// ── merge base: preserve sections not selected by --only ──────────────────────
// An output inside the project must stay there: a link planted at audio_meta.json must not lead outside.
const outRel = relative(hyperframesDir, outPath);
const outInProject = outRel !== ".." && !outRel.startsWith(`..${sep}`) && !isAbsolute(outRel);
if (outInProject && !projectPath(hyperframesDir, outRel))
  die(`${outPath} leads outside the project folder; replace it with a regular file`);
let audioMeta;
try {
  audioMeta = openAudioMeta(outPath);
} catch (e) {
  die(`audio_meta.json at ${outPath}: ${e.message}`);
}
const prev = audioMeta.value;
const anomalies = [];

// ── TTS ───────────────────────────────────────────────────────────────────────
let voices = prev.voices ?? [];
let freshVoices = [];
let ttsProvider = prev.tts_provider ?? null;
let voiceId = prev.voice_id ?? null;
// Lines that asked for a voice (text or a recording) and how many of them came out empty-handed.
let voiceAsked = 0;
let voiceFailed = 0;
const timingWarnings = [];
if (only.has("tts") && lines.length) {
  // Every voice file and recording path is checked before any TTS runs.
  let paths;
  const recordings = new Map();
  try {
    paths = voicePaths(hyperframesDir, lines, anomalies);
    for (const line of lines.filter((l) => l.audio))
      recordings.set(String(line.id), recordingSource(hyperframesDir, line.audio));
  } catch (e) {
    die(e.message);
  }
  if (lines.some((l) => !l.audio)) {
    try {
      ttsProvider = pickProvider(
        providerOverride || (request.provider === "auto" ? null : request.provider),
      );
    } catch (e) {
      die(e.message);
    }
    voiceId = await resolveVoiceId({
      provider: ttsProvider,
      userVoice: voiceOverride || request.voice,
      lang,
    });
  } else {
    ttsProvider = "recording"; // every line is the person's own recording: no TTS provider to pick
    voiceId = null;
  }
  console.error(terminalText(`· tts: ${ttsProvider} · voice ${voiceId} · ${lines.length} line(s)`));
  // A line with `audio` is the person's own recording (path inside the project), with optional
  // `words`; `speed` applies to it like to a generated voice. Returns synthesizeOne's shape.
  const useRecording = (line, abs) => {
    const made = stretchToWav(recordings.get(String(line.id)), abs, speed);
    if (!made.ok) return made;
    try {
      const given = parseWords(line.words);
      return { ok: true, words: given && scaleWords(given, speed), source: "recording" };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  };
  const synthLine = async (line) => {
    const id = String(line.id);
    const text = String(line.text ?? "").trim();
    if (!text && !line.audio) {
      anomalies.push(`line ${id}: empty text — skipped`);
      return null;
    }
    const rel = paths.get(id);
    const abs = join(hyperframesDir, rel);
    const { ok, words, error, source } = line.audio
      ? useRecording(line, abs)
      : await synthesizeOne({
          provider: ttsProvider,
          text,
          voiceId,
          lang,
          speed,
          model: flag("tts-model", request.tts_model),
          style: flag("style", line.style ?? request.style),
          wavAbs: abs,
          hyperframesDir,
        });
    if (!ok) {
      const why = `line ${id}: ${line.audio ? "recording" : "TTS"} failed — omitted${error ? ` (${error})` : ""}`;
      anomalies.push(why);
      console.error(terminalText(`⚠ ${why}`));
      return null;
    }
    const wordArr = words ?? (await transcribeWav({ wavRel: rel, lang, hyperframesDir }));
    const dur = ffprobeDuration(abs);
    if (!isFinite(dur) || dur <= 0) {
      anomalies.push(`line ${id}: bad voice duration — omitted`);
      console.error(terminalText(`⚠ line ${id}: bad voice duration — omitted`));
      return null;
    }
    if (wordArr === null)
      timingWarnings.push(
        `line ${id}: transcription failed. Kept the audio without word timings. See \`hyperframes transcribe --help\` for setup.`,
      );
    else if (words?.length === 0 && ttsProvider === "heygen" && !line.audio)
      timingWarnings.push(`line ${id}: HeyGen returned no word timings. Kept the audio.`);
    return {
      id,
      path: rel,
      duration_s: r3(dur),
      words: withWordIds(wordArr),
      ...(source && { source }),
    };
  };
  const results = await mapWithConcurrency(lines, ttsConcurrency, synthLine);
  freshVoices = results.filter(Boolean);
  voiceAsked = lines.filter((l) => l.audio || String(l.text ?? "").trim()).length;
  voiceFailed = voiceAsked - freshVoices.length;
  if (voiceFailed > 0 && freshVoices.length > 0)
    console.error(`⚠ tts: ${voiceFailed} of ${voiceAsked} voice line(s) failed — see anomalies`);
  for (const v of freshVoices)
    console.error(
      terminalText(`  voice ${v.id}: ${v.path} (${v.duration_s}s, ${v.words.length} words)`),
    );
  voices = has("only")
    ? mergeVoices(voices, freshVoices, {
        requested: lines.map((line) => String(line.id)),
        exists: (rel) => existsSync(join(hyperframesDir, rel)),
      })
    : freshVoices;
}
const hasVoice = voices.length > 0;
// Every line failed: music sized to a voice that isn't there, or cues for it, would be wasted work
// (and a paid generate). Voices, BGM and SFX keep what an earlier run left; the run ends non-zero below.
const noVoiceMade = voiceAsked > 0 && freshVoices.length === 0;
if (noVoiceMade) {
  for (const part of ["bgm", "sfx"])
    if (only.delete(part)) anomalies.push(`${part}: not run — no voice line was made`);
}
const totalDuration = r3(voices.reduce((a, v) => a + (v.duration_s || 0), 0));

// ── BGM ─────────────────────────────────────────────────────────────────────
let bgm = prev.bgm ?? null;
// A running job's pid and log carry over only with the engine's own log in assets/bgm.
const ownJob = engineBgmLog(hyperframesDir, prev.bgm_log) !== null;
const bgmFields = {
  bgm_pending: prev.bgm_pending ?? false,
  bgm_provider: prev.bgm_provider ?? null,
  bgm_pid: ownJob ? (prev.bgm_pid ?? null) : null,
  bgm_log: ownJob ? prev.bgm_log : null,
  bgm_mode: prev.bgm_mode ?? null,
  bgm_target_duration_s: prev.bgm_target_duration_s ?? null,
  bgm_seed_duration_s: prev.bgm_seed_duration_s ?? null,
  bgm_loop_count: prev.bgm_loop_count ?? null,
  bgm_replaces: prev.bgm_replaces ?? null,
};
if (only.has("bgm")) {
  bgm = null;
  Object.keys(bgmFields).forEach((k) => (bgmFields[k] = k === "bgm_pending" ? false : null));
  // Mode resolution. An EXPLICIT mode (flag or request.bgm.mode) is strict:
  // "retrieve" means retrieve-or-nothing — it never silently starts a detached
  // generate (a caller with no wait-bgm step must not get a pending job it
  // can't await). Only the UNSET/auto default picks generate
  // when HeyGen is absent.
  const explicitMode = bgmModeOverride || request.bgm?.mode || null;
  let mode = noBgm ? "none" : explicitMode || (heygenOK ? "retrieve" : "generate");
  if (mode === "retrieve" && !heygenOK) {
    anomalies.push(
      "bgm: retrieve requires a HeyGen credential — skipped (no generate fallback for an explicit retrieve)",
    );
    mode = "none";
  }

  if (mode === "none") {
    console.error(`· bgm: disabled`);
  } else if (mode === "retrieve") {
    try {
      bgm = await retrieveBgm({
        query: request.bgm?.query,
        headers: heygenAuthHeaders(),
        hyperframesDir,
        hasVoice,
        anomalies,
      });
      if (bgm) {
        bgmFields.bgm_provider = "heygen";
        bgmFields.bgm_mode = "retrieve";
        console.error(terminalText(`  bgm: ${bgm.path} (retrieve "${bgm.query}")`));
      } else {
        anomalies.push(`bgm: no music match for "${request.bgm?.query ?? ""}" — skipped`);
      }
    } catch (e) {
      anomalies.push(`bgm retrieve failed: ${e.message} — skipped`);
    }
  } else {
    // generate
    const prompt = inferBgmPrompt({
      userPrompt: request.bgm?.prompt,
      blob: request.bgm?.blob || request.bgm?.query,
      archetype: request.bgm?.archetype,
      arc: request.bgm?.arc,
    });
    const gen = generateBgmDetached({
      prompt,
      durationS: totalDuration || 30,
      hyperframesDir,
      lyriaRecipe: existsSync(lyriaRecipe) ? lyriaRecipe : null,
      seedSeconds,
      hasVoice,
      anomalies,
    });
    if (gen.disabled) {
      anomalies.push(`bgm: ${gen.reason}`);
    } else {
      bgm = { path: gen.path, volume: gen.volume, mode: gen.mode, duration_s: null };
      bgmFields.bgm_pending = true;
      bgmFields.bgm_provider = gen.provider;
      bgmFields.bgm_pid = gen.pid;
      bgmFields.bgm_log = gen.log;
      bgmFields.bgm_mode = gen.mode;
      bgmFields.bgm_target_duration_s = gen.target_duration_s ?? null;
      bgmFields.bgm_seed_duration_s = gen.seed_duration_s ?? null;
      bgmFields.bgm_loop_count = gen.loop_count ?? null;
      bgmFields.bgm_replaces = gen.replaces;
      console.error(
        terminalText(`  bgm: launched ${gen.provider} (detached, pid ${gen.pid}) → ${gen.path}`),
      );
    }
  }
}

// ── SFX ─────────────────────────────────────────────────────────────────────
let sfx = prev.sfx ?? [];
if (only.has("sfx")) {
  const cues = lines.flatMap((l) =>
    (Array.isArray(l.sfx) ? l.sfx : [])
      .map((name) => ({ id: String(l.id), name: String(name).trim() }))
      .filter((c) => c.name),
  );
  const res = await resolveSfx({ cues, hyperframesDir, sfxLibDir });
  sfx = res.sfx;
  anomalies.push(...res.anomalies);
  const openverse = sfx.filter((s) => s.source === "openverse").length;
  console.error(
    `· sfx: ${sfx.length} cue(s) resolved (${openverse} Openverse, ${sfx.length - openverse} bundled library)`,
  );
}

// ── write audio_meta.json ─────────────────────────────────────────────────────
const kept = noVoiceMade
  ? {
      tts_provider: prev.tts_provider ?? null,
      voice_id: prev.voice_id ?? null,
      voices: prev.voices ?? [],
    }
  : { tts_provider: ttsProvider, voice_id: voiceId, voices };
const meta = {
  tts_provider: kept.tts_provider,
  voice_id: kept.voice_id,
  voice_credit: voiceCredit(kept.voices, kept.tts_provider),
  bgm,
  ...bgmFields,
  voices: kept.voices,
  sfx,
  total_duration_s: noVoiceMade ? (prev.total_duration_s ?? 0) : totalDuration,
};
mkdirSync(dirname(outPath), { recursive: true });
audioMeta.write(meta);
const written = writtenAssets({
  only,
  lines,
  voices: freshVoices,
  ttsProvider,
  bgm,
  bgmFields,
  sfx,
});
anomalies.push(...recordInManifest(hyperframesDir, written));

anomalies.push(...timingWarnings);
const status = noVoiceMade ? "✗" : timingWarnings.length ? "⚠" : "✓";
console.log(terminalText(`${status} audio engine → ${outPath}`));
console.log(
  terminalText(
    `  tts: ${ttsProvider ?? "none"}  ·  heygen credential: ${heygenOK ? "yes" : "no"}  ·  ran: ${[...only].join(",")}`,
  ),
);
console.log(
  terminalText(
    `  voices: ${voiceFailed > 0 ? `${freshVoices.length} of ${voiceAsked}` : voices.length}  ·  bgm: ${bgm ? `${bgmFields.bgm_provider}${bgmFields.bgm_pending ? " (pending)" : ""}` : "none"}  ·  sfx: ${sfx.length}`,
  ),
);
console.log(`  total voice duration: ${totalDuration}s`);
if (anomalies.length) {
  console.log(noVoiceMade ? `\nanomalies:` : `\nanomalies (non-fatal):`);
  for (const a of anomalies) console.log(terminalText(`  - ${a}`));
}
if (noVoiceMade)
  die(
    `no voice line was made: all ${voiceAsked} failed${ttsProvider && ttsProvider !== "recording" ? ` with ${ttsProvider}` : ""} (reasons above). Fix the cause and run again.`,
  );
