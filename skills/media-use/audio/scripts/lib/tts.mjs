import "../../../scripts/lib/windows-exe-search.mjs";
import { fetchMedia } from "../../../scripts/lib/media-fetch.mjs";
import { refuseUnderLimit } from "../../../scripts/lib/credit-limit.mjs";
import { replaceFile } from "../../../scripts/lib/manifest.mjs";
// tts.mjs — multi-provider TTS for the media audio engine. The provider chain,
// auto-detected from env, is the one documented in ../SKILL.md:
//
//   1. HeyGen (Starfish)  — $HEYGEN_API_KEY / $HYPERFRAMES_API_KEY / ~/.hyperframes.
//        Direct v3 REST (NOT `hyperframes tts`, which in the published build is
//        Kokoro-only and silently ignores a HeyGen key). Returns word_timestamps
//        in the same call, so no separate transcribe pass.
//   2. ElevenLabs         — $ELEVENLABS_API_KEY + `pip install elevenlabs`. No
//        word timings → caller chains transcribeWav().
//   3. Kokoro-82M (local) — always available, via the published `hyperframes tts`
//        CLI. No word timings → caller chains transcribeWav().
//
// "HeyGen available" is decided by CREDENTIAL presence (heygenCredential), never
// by the CLI — see the note above.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  heygenAuthHeaders,
  heygenCredential,
  heygenJSON,
  heygenMessage,
  noteProjectElevenLabsKey,
} from "./heygen.mjs";
import { pythonInvocation } from "./python.mjs";
import { synthesizeGemini } from "./gemini-tts.mjs";
import { geminiConfigured } from "./gemini-auth.mjs";
import { parseWords } from "./recording.mjs";
import { PROBE_INPUT } from "./media-input.mjs";

// ── provider detection ────────────────────────────────────────────────────────
export function heygenAvailable() {
  return heygenCredential() !== null;
}
export function elevenlabsAvailable() {
  if (!process.env.ELEVENLABS_API_KEY) return false;
  const { cmd, args } = pythonInvocation(["-c", "import elevenlabs"]);
  const r = spawnSync(cmd, args, {
    stdio: "ignore",
  });
  return r.status === 0;
}

// First available provider wins; an explicit choice is honored (and validated).
export function pickProvider(userProvider) {
  if (userProvider) {
    if (!["heygen", "elevenlabs", "kokoro", "gemini"].includes(userProvider))
      throw new Error(`invalid provider "${userProvider}" (heygen | elevenlabs | kokoro | gemini)`);
    if (userProvider === "gemini" && !geminiConfigured())
      throw new Error(
        "provider=gemini needs GEMINI_API_KEY or GOOGLE_API_KEY, or service-account credentials (GOOGLE_APPLICATION_CREDENTIALS or GCS_CREDS)",
      );
    // heygenAuthHeaders owns the reason and its fix: no credential, or a credentials path that cannot be read.
    if (userProvider === "heygen" && !heygenAvailable()) heygenAuthHeaders();
    if (userProvider === "elevenlabs" && !process.env.ELEVENLABS_API_KEY)
      throw new Error("provider=elevenlabs but $ELEVENLABS_API_KEY is not set");
    if (userProvider === "elevenlabs") noteProjectElevenLabsKey();
    return userProvider;
  }
  if (heygenAvailable()) return "heygen";
  if (!elevenlabsAvailable()) return "kokoro";
  noteProjectElevenLabsKey();
  return "elevenlabs";
}

// ── voice resolution ──────────────────────────────────────────────────────────
// HeyGen /v3/voices/speech only accepts STARFISH voice_ids; auto-pick the first
// English public starfish voice when none is pinned. ElevenLabs/Kokoro have
// their own defaults.
export async function resolveVoiceId({ provider, userVoice, lang = "en" }) {
  if (userVoice) return userVoice;
  if (provider === "gemini") return "Kore";
  if (provider === "elevenlabs") return "21m00Tcm4TlvDq8ikWAM"; // Rachel
  if (provider === "kokoro") {
    if (lang === "en") return "am_michael";
    throw new Error("Kokoro non-English needs an explicit --voice (see references/tts.md)");
  }
  // heygen — pin a fixed English default so the choice is deterministic. The old
  // "first English voice the API returns" drifts whenever HeyGen re-sorts the
  // public catalog. Marcia (mature, low female). Override with --voice / request.voice.
  if (lang === "en") return "05f19352e8f74b0392a8f411eba40de1"; // Marcia · English · female
  // Non-English: no fixed default — fall back to the first matching catalog voice.
  const payload = await heygenJSON(`/voices?engine=starfish&type=public&limit=50`, {
    headers: heygenAuthHeaders(),
  });
  const voices = payload.data ?? payload.voices ?? [];
  const pick = voices.find((v) => v.language === "English") ?? voices[0];
  if (!pick) throw new Error("no public starfish voice to default to — pass --voice");
  return pick.voice_id;
}

// ── helpers ─────────────────────────────────────────────────────────────────
export function withWordIds(words) {
  return (words ?? []).map((w, i) => ({
    id: `w${i}`,
    text: w.text,
    start: w.start,
    end: w.end,
  }));
}

// `ffmpeg -i <file>` prints a `Duration: HH:MM:SS.ms` line to stderr even
// though it exits non-zero with no output requested. Parsing pulled out as
// a pure function so the ENOENT fallback below can be tested without
// depending on whether ffprobe/ffmpeg are actually installed on the
// machine running the tests.
export function parseFfmpegDurationBanner(stderrText) {
  const match = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderrText ?? "");
  if (!match) return NaN;
  const [, hours, minutes, seconds] = match;
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

// Some "essentials"-style ffmpeg distributions (common on Windows) ship
// ffmpeg.exe without ffprobe.exe. ffprobeDuration's caller (audio.mjs)
// otherwise reads a spurious NaN as "the WAV file is corrupt" and drops an
// already-successfully-synthesized TTS line, rather than "the tool for
// measuring it is missing".
function ffmpegDurationFallback(absPath) {
  const r = spawnSync("ffmpeg", ["-nostdin", ...PROBE_INPUT, "-i", absPath], { encoding: "utf8" });
  return parseFfmpegDurationBanner(r.stderr);
}

export function ffprobeDuration(absPath) {
  const r = spawnSync(
    "ffprobe",
    [
      "-v",
      "error",
      ...PROBE_INPUT,
      "-show_entries",
      "format=duration",
      "-of",
      "default=nw=1:nk=1",
      "--",
      absPath,
    ],
    { encoding: "utf8" },
  );
  if (r.error?.code === "ENOENT") return ffmpegDurationFallback(absPath);
  if (r.status !== 0) return NaN;
  return parseFloat(String(r.stdout).trim());
}

export function resolveNpxCliFromNpmExecPath(
  npmExecPath = process.env.npm_execpath,
  pathExists = existsSync,
) {
  if (!npmExecPath) return null;
  const fileName = npmExecPath.replace(/\\/g, "/").split("/").pop()?.toLowerCase();
  const npxCliPath =
    fileName === "npx-cli.js" ? npmExecPath : join(dirname(npmExecPath), "npx-cli.js");
  return pathExists(npxCliPath) ? npxCliPath : null;
}

export function resolveNpxCliPath(
  npmExecPath = process.env.npm_execpath,
  nodeExecPath = process.env.npm_node_execpath || process.execPath,
  pathExists = existsSync,
) {
  const fromNpm = resolveNpxCliFromNpmExecPath(npmExecPath, pathExists);
  if (fromNpm) return fromNpm;
  const besideNode = join(dirname(nodeExecPath), "node_modules", "npm", "bin", "npx-cli.js");
  return pathExists(besideNode) ? besideNode : null;
}

export const MISSING_CLI_MESSAGE =
  "No HyperFrames CLI was handed to this helper, and it does not look one up in the project. " +
  "Run the helper through the plugin launcher (`plugin-cli.mjs --script <helper> ...`), or set " +
  "HYPERFRAMES_CLI_ENTRY to the absolute path of your installed CLI's bin/hyperframes.mjs.";

// The HyperFrames CLI or plugin launcher that starts this code hands over its own entry file, so
// `npx hyperframes` runs that same CLI with the same Node. Without one it fails rather than
// letting npx resolve `hyperframes` from the project.
function launchingCliCommand(cmd, args, env = process.env) {
  if (cmd !== "npx" || args[0] !== "hyperframes") return null;
  const entry = env.HYPERFRAMES_CLI_ENTRY;
  if (!entry || !isAbsolute(entry)) throw new Error(MISSING_CLI_MESSAGE);
  return { cmd: process.execPath, args: [entry, ...args.slice(1).map((arg) => String(arg))] };
}

export function resolveSpawnCommand(
  cmd,
  args,
  opts = {},
  platform = process.platform,
  env = process.env,
  pathExists = existsSync,
) {
  const cli = launchingCliCommand(cmd, args, env);
  if (cli) return { ...cli, opts: { stdio: "ignore", windowsHide: true, ...opts } };
  if (cmd !== "npx" || platform !== "win32") {
    return { cmd, args, opts: { stdio: "ignore", ...opts } };
  }

  // On Windows, npx resolves to npx.cmd, which Node cannot execute directly.
  // Avoid `shell:true` and the .cmd shim entirely by invoking npm's JS CLI with
  // node, preserving request-provided values as argv data instead of shell text.
  const nodeExecPath = env.npm_node_execpath || process.execPath;
  const npxCliPath = resolveNpxCliPath(env.npm_execpath, nodeExecPath, pathExists);
  if (!npxCliPath) return null;
  return {
    cmd: nodeExecPath,
    args: [npxCliPath, ...args.map((arg) => String(arg))],
    opts: { stdio: "ignore", windowsHide: true, ...opts },
  };
}

// `platform`/`spawnFn` params (default process.platform / the real spawn)
// exist so tests can exercise the win32 branch without mocking node:child_process
// (its ESM exports are non-configurable, so mock.method can't patch it).
// One-shot so a whole batch of TTS lines doesn't repeat the same diagnostic.
let _warnedNpxResolution = false;
let _warnedMissingCli = false;
/** Test-only: reset the one-shot npx-resolution warning latches. */
export function _resetNpxResolutionWarnForTests() {
  _warnedNpxResolution = false;
  _warnedMissingCli = false;
}

export function spawnP(
  cmd,
  args,
  opts = {},
  platform = process.platform,
  spawnFn = spawn,
  env = process.env,
  pathExists = existsSync,
) {
  let resolved;
  try {
    resolved = resolveSpawnCommand(cmd, args, opts, platform, env, pathExists);
  } catch (error) {
    if (!_warnedMissingCli) {
      _warnedMissingCli = true;
      console.error(`[media-use] ${error.message}`);
    }
    return Promise.resolve({ status: -1, error: error.message });
  }
  if (!resolved) {
    // resolveSpawnCommand only returns null for the npx-on-win32 case where
    // neither npm's configured CLI nor the beside-node fallback exists. Without
    // this, every call silently returns status:-1 and stdio:"ignore" hides why.
    if (!_warnedNpxResolution) {
      _warnedNpxResolution = true;
      const reason = env.npm_execpath
        ? `npm_execpath (${env.npm_execpath}) and the beside-node npm fallback could not be found`
        : "npm_execpath is unset and the beside-node npm fallback could not be found";
      console.error(
        `[media-use] Cannot run "${cmd}" on Windows: ${reason}. ` +
          `Every "${cmd}" call is being skipped. Install npm with Node, or run via ` +
          `\`npx\`/\`npm run\` with a valid npm_execpath.`,
      );
    }
    return Promise.resolve({ status: -1 });
  }
  return new Promise((resolve) => {
    const p = spawnFn(resolved.cmd, resolved.args, resolved.opts);
    p.on("exit", (code) => resolve({ status: code ?? -1 }));
    p.on("error", () => resolve({ status: -1 }));
  });
}

function saveSpeech(path, bytes, checkOutputs) {
  checkOutputs?.();
  mkdirSync(dirname(path), { recursive: true });
  replaceFile(path, bytes, checkOutputs);
}

// mp3/whatever bytes → wav 44.1k mono at destWav (ffmpeg detects true format). ffmpeg writes in a
// private temp folder and the result replaces destWav, so a link at destWav is replaced, not followed.
function transcodeToWav(bytes, destWav, checkOutputs) {
  const td = mkdtempSync(join(tmpdir(), "hf-tts-"));
  try {
    const tmp = join(td, "a.mp3");
    const wav = join(td, "a.wav");
    writeFileSync(tmp, bytes);
    const ff = spawnSync(
      "ffmpeg",
      [
        "-y",
        "-nostdin",
        "-loglevel",
        "error",
        ...PROBE_INPUT,
        "-i",
        tmp,
        "-ar",
        "44100",
        "-ac",
        "1",
        wav,
      ],
      { stdio: "ignore" },
    );
    if (ff.status !== 0 || !existsSync(wav)) return false;
    saveSpeech(destWav, readFileSync(wav), checkOutputs);
    return true;
  } finally {
    removeTempDir(td);
  }
}

const ELEVENLABS_PY = `
import os, sys
from elevenlabs.client import ElevenLabs
from elevenlabs import save
client = ElevenLabs(api_key=os.environ["ELEVENLABS_API_KEY"])
text = open(sys.argv[1], encoding="utf-8").read()
audio = client.text_to_speech.convert(
    text=text, voice_id=sys.argv[2],
    model_id="eleven_multilingual_v2", output_format="mp3_44100_128",
)
save(audio, sys.argv[3])
`;

// ── synthesize one line ───────────────────────────────────────────────────────
// Writes wav at wavAbs. Returns { ok, words, error } — words is the raw
// [{text,start,end}] array for HeyGen (native), or null for ElevenLabs/Kokoro
// (caller must transcribeWav). Never throws; failures return { ok:false, error }
// where `error` states WHY (so the caller can surface it, not a bare "TTS failed").
export async function synthesizeOne({
  provider,
  text,
  voiceId,
  lang = "en",
  speed = 1.0,
  model,
  style,
  wavAbs,
  hyperframesDir,
}) {
  if (provider === "heygen") return synthesizeHeygen({ text, voiceId, lang, speed, wavAbs });
  if (provider === "gemini")
    return synthesizeGemini({ text, voiceId, model, style, speed, wavAbs });
  if (provider === "elevenlabs") {
    // The output folder is made before the request, so a folder that cannot be made
    // (EACCES/EROFS) drops the line before it spends a generation. Guarded so that
    // failure returns { ok:false } rather than throwing (the function's contract is
    // "never throws; failures return { ok:false }").
    try {
      mkdirSync(dirname(wavAbs), { recursive: true });
    } catch {
      return { ok: false, words: null };
    }
    return withStagedWav(text, wavAbs, "elevenlabs (python)", (textPath, staged) => {
      const { cmd, args } = pythonInvocation(["-c", ELEVENLABS_PY, textPath, voiceId, staged]);
      return spawnP(cmd, args, {});
    });
  }
  // kokoro — via the published CLI, run in the project dir.
  return withStagedWav(text, wavAbs, "kokoro (npx hyperframes tts)", (textPath, staged) => {
    const args = [
      "hyperframes",
      "tts",
      "--text-file",
      textPath,
      "--voice",
      voiceId,
      "--output",
      staged,
    ];
    if (lang !== "en") args.push("--lang", lang);
    if (speed !== 1) args.push("--speed", String(speed));
    return spawnP("npx", args, { cwd: hyperframesDir });
  });
}

// The subprocess writes into the private text folder; its wav then replaces wavAbs, so a link
// at wavAbs is replaced, not followed.
function withStagedWav(text, wavAbs, label, run) {
  return withTmpText(text, async (textPath) => {
    const staged = join(dirname(textPath), basename(wavAbs));
    const result = synthResult(await run(textPath, staged), staged, label);
    if (!result.ok) return result;
    try {
      mkdirSync(dirname(wavAbs), { recursive: true });
      replaceFile(wavAbs, readFileSync(staged));
    } catch (error) {
      return { ok: false, words: null, error: `${label}: ${error.message}` };
    }
    return result;
  });
}

// Shape a spawn result into { ok, words, error }, naming why on failure so the
// caller surfaces it instead of a bare "TTS failed".
export function synthResult(r, wavAbs, label) {
  if (r.status === 0 && existsSync(wavAbs)) return { ok: true, words: null };
  const why =
    r.error ??
    (r.status !== 0 ? `${label} exited with status ${r.status}` : `${label} produced no wav file`);
  return { ok: false, words: null, error: why };
}

// `deps` is injectable for tests; production uses the real network/ffmpeg impls.
// Every failure path returns an `error` string so the caller can surface WHY a
// line was dropped instead of the bare "TTS failed" that hid the real cause
// (e.g. an HTTP 402 plan_upgrade_required thrown by heygenJSON was swallowed).
export async function synthesizeHeygen(
  { text, voiceId, lang, speed, wavAbs, checkOutputs },
  deps = {},
) {
  const requestJSON = deps.heygenJSON ?? heygenJSON;
  const authHeaders = deps.heygenAuthHeaders ?? heygenAuthHeaders;
  const fetchImpl = deps.fetch;
  const transcode = deps.transcodeToWav ?? transcodeToWav;
  try {
    refuseUnderLimit(deps.projectDir ?? process.cwd(), "a HeyGen voice", "voice");
    const body = { text, voice_id: voiceId, speed };
    if (lang !== "en") body.language = lang;
    const payload = await requestJSON(`/voices/speech`, {
      method: "POST",
      headers: authHeaders(),
      body,
    });
    const inner = payload.data ?? payload;
    if (!inner.audio_url) {
      return { ok: false, words: null, error: "HeyGen /voices/speech returned no audio_url" };
    }
    const res = await fetchMedia(inner.audio_url, { fetchImpl });
    if (!res.ok) {
      return { ok: false, words: null, error: `audio_url fetch failed: HTTP ${res.status}` };
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    // .wav output → transcode to 44.1k mono; .mp3 → raw bytes (no ffmpeg). The
    // engine always asks for .wav; the standalone heygen-tts CLI may ask for .mp3.
    if (wavAbs.endsWith(".wav")) {
      if (!transcode(bytes, wavAbs, checkOutputs)) {
        return {
          ok: false,
          words: null,
          error: "wav transcode failed (ffmpeg)",
        };
      }
    } else {
      saveSpeech(wavAbs, bytes, checkOutputs);
    }
    const words = Array.isArray(inner.word_timestamps)
      ? inner.word_timestamps
          .filter(
            (w) =>
              w && typeof w.word === "string" && Number.isFinite(w.start) && Number.isFinite(w.end),
          )
          .filter((w) => !/^<.*>$/.test(w.word.trim())) // drop <start>/<end> sentinels
          .map((w) => ({ text: w.word, start: w.start, end: w.end }))
      : [];
    return { ok: true, words };
  } catch (e) {
    return { ok: false, words: null, error: heygenMessage(e) };
  }
}

// A successful transcript can be empty. Reserve null for a failed command or
// unusable output so the engine can name the affected line without dropping its audio.
export async function transcribeWav({ wavRel, lang = "en", hyperframesDir }) {
  const model = lang === "en" ? "small.en" : "small";
  let td;
  try {
    td = mkdtempSync(join(tmpdir(), "hf-trans-"));
    const args = ["hyperframes", "transcribe", wavRel, "--model", model, "--dir", td];
    if (lang !== "en") args.push("--language", lang);
    const r = await spawnP("npx", args, { cwd: hyperframesDir });
    if (r.status !== 0) return null;
    const words = JSON.parse(readFileSync(join(td, "transcript.json"), "utf8"));
    return Array.isArray(words) && words.length === 0 ? [] : parseWords(words);
  } catch {
    return null;
  } finally {
    if (td) removeTempDir(td);
  }
}

// ── tiny local utils ──────────────────────────────────────────────────────────
async function withTmpText(text, run) {
  const td = mkdtempSync(join(tmpdir(), "hf-txt-"));
  try {
    const p = join(td, "line.txt");
    writeFileSync(p, text);
    return await run(p);
  } finally {
    removeTempDir(td);
  }
}

// Cleanup must preserve the voice or transcript result and any original error.
function removeTempDir(td) {
  try {
    rmSync(td, { recursive: true, force: true });
  } catch {
    console.error("⚠ Could not remove temporary voice files.");
  }
}
