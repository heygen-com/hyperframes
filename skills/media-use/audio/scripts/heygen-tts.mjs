#!/usr/bin/env node
// Self-contained HeyGen TTS — single text in → one wav (+ optional words JSON)
// out. A thin CLI over lib/tts.mjs (the same code the audio engine uses), so the
// HeyGen REST call, starfish voice pick, mp3→wav transcode, and word-timestamp
// filtering live in exactly one place. Bypasses the `hyperframes` CLI, which in
// the published build is Kokoro-only.
//
// Usage:
//   node heygen-tts.mjs "Text to speak"  -o narration.wav [--words narration.words.json]
//   node heygen-tts.mjs ./script.txt     -o narration.wav --words narration.words.json
//   node heygen-tts.mjs "Bonjour"        -o fr.wav --lang fr --voice <id>
//   node heygen-tts.mjs --list           # list starfish voices and exit
//   node heygen-tts.mjs -o dash.wav -- "--and then it stopped."
//   node heygen-tts.mjs --help           # usage; no request
//
// The full flag list is USAGE below. An unknown flag is refused, never spoken.

import { existsSync, lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { heygenAuthHeaders, heygenJSON, loadEnvFromDir } from "./lib/heygen.mjs";
import { fileId, fileIdentity, realFilePath } from "../../scripts/lib/received-env.mjs";
import { replaceFile } from "../../scripts/lib/manifest.mjs";
import { terminalText } from "../../scripts/lib/terminal-text.mjs";
import { ffprobeDuration, resolveVoiceId, synthesizeHeygen, withWordIds } from "./lib/tts.mjs";

const USAGE = `Usage: node heygen-tts.mjs <text | script.txt> [-o out.wav|out.mp3] [options]
       node heygen-tts.mjs [options] -- <text that starts with ->
       node heygen-tts.mjs --list

Speaks one text with HeyGen (a paid call) and writes the audio.

Options:
  -o, --output <path>   .wav (ffmpeg transcode) or .mp3 (raw bytes). Default: narration.wav
  --words <path>        also write word timestamps as JSON
  --voice <id>          HeyGen voice id (default: a starfish voice for --lang)
  --speed <n>           speaking speed, above 0, at most 3. Default: 1
  --lang <code>         language. Default: en
  --list                list starfish voices and exit
  -h, --help            show this help and exit

A lone -- ends the flags: the word after it is the text / .txt path, whatever it starts with.
Requires $HEYGEN_API_KEY or a HyperFrames sign-in, and ffmpeg for .wav output.`;

const die = (m) => {
  console.error(`✗ heygen-tts: ${m}`.split("\n").map(terminalText).join("\n"));
  process.exit(1);
};

const given = process.argv.slice(2);
const flagsEnd = given.indexOf("--");
const argv = flagsEnd < 0 ? given : given.slice(0, flagsEnd);
// Help answers before anything else is read, and makes no request.
// A bare `help` too: spoken, it would be a paid call for the word. To speak it, put it after a lone --.
if (argv.includes("-h") || argv.includes("--help") || (argv.length === 1 && argv[0] === "help")) {
  console.log(USAGE);
  process.exit(0);
}
const VALUE_FLAGS = new Map([
  ["-o", "output"],
  ["--output", "output"],
  ["--words", "words"],
  ["--voice", "voice"],
  ["--speed", "speed"],
  ["--lang", "lang"],
]);
const SWITCHES = new Map([["--list", "list"]]);
const isFlagWord = (a) => VALUE_FLAGS.has(a) || SWITCHES.has(a) || a.startsWith("--");

// Every word before a lone `--` is a known flag, a flag's value, or the one text / .txt path.
// An unknown flag stops the run: it would otherwise be spoken (and billed) as the text.
const opts = {};
const texts = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (SWITCHES.has(a)) {
    opts[SWITCHES.get(a)] = true;
    continue;
  }
  if (VALUE_FLAGS.has(a)) {
    const next = argv[i + 1];
    if (next === undefined || isFlagWord(next))
      die(
        `${a} needs a ${a === "-o" || a === "--output" || a === "--words" ? "path" : "value"} after it.`,
      );
    opts[VALUE_FLAGS.get(a)] = next;
    i++;
    continue;
  }
  if (a.startsWith("-"))
    die(
      `unknown flag ${a}. Run with --help for the flags. Text that starts with - goes after a lone --.`,
    );
  texts.push(a);
}

// Flags written after the `--` would be dropped without a word, and so would a second text.
const afterEnd = flagsEnd < 0 ? [] : given.slice(flagsEnd + 1);
if (afterEnd.length > 1)
  die("only the text goes after a lone --. Put every flag, and its value, before the --.");
if (texts.length > 1 || (afterEnd.length === 1 && texts.length === 1))
  die("two texts given. Pass one: quote text with spaces, or put it after a lone --.");
const positional = afterEnd.length === 1 ? afterEnd[0] : (texts[0] ?? null);

const output = resolve(opts.output ?? "narration.wav");
const wordsPath = opts.words ? resolve(opts.words) : null;
const userVoice = opts.voice ?? null;
const speed = opts.speed === undefined ? 1.0 : Number(opts.speed);
if (!(speed > 0 && speed <= 3))
  die(`--speed must be a number above 0, at most 3, not ${opts.speed}.`);
const lang = opts.lang ?? "en";
const listOnly = opts.list === true;

loadEnvFromDir(process.cwd());
let authHeaders;
try {
  authHeaders = heygenAuthHeaders();
} catch (e) {
  die(e.message);
}

// ---------- --list ----------
if (listOnly) {
  const payload = await heygenJSON(`/voices?engine=starfish&type=public&limit=50`, {
    headers: authHeaders,
  });
  for (const v of payload.data ?? payload.voices ?? []) {
    console.log(terminalText(`${v.voice_id}\t${v.name}\t${v.language ?? ""}`));
  }
  process.exit(0);
}

// ---------- resolve text + voice ----------
// Two leading separators name a network share or a device on Windows; looking one up reaches out
// to that host, so a .txt path of that form is refused, not looked up and not spoken.
if (!positional)
  die(
    "no text given. Pass a string or a .txt path, or use --list. Text that starts with -- goes after a lone --.",
  );
if (/^[\\/]{2}/.test(positional) && /\.txt$/i.test(positional))
  die("a .txt path on a network share is not read. Copy the file to a local folder.");
if (positional.endsWith(".txt") && !existsSync(resolve(positional)))
  die(`no file at ${positional}. To speak text that ends in .txt, end it with a space.`);
const text = positional.endsWith(".txt")
  ? readFileSync(resolve(positional), "utf8").trim()
  : positional;
if (!text.trim()) die("input text is empty");

// Speech alone replaces a link at its name. With two outputs, a linked folder can be the way to the other one.
function refuseFolder(path, flag) {
  const look = wordsPath ? statSync : lstatSync;
  if (look(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${flag} is a folder`);
}

// The folders can be aliases before either file exists.
function separateOutputs() {
  if (!wordsPath) return;
  const speech = fileIdentity(output);
  const timings = fileIdentity(wordsPath);
  const missing = !speech || !timings;
  const speechName = basename(output);
  const timingsName = basename(wordsPath);
  const sameName =
    speechName === timingsName ||
    (missing && speechName.toLowerCase() === timingsName.toLowerCase());
  if (
    (speech && speech === timings) ||
    (sameName && realFilePath(dirname(output)) === realFilePath(dirname(wordsPath)))
  )
    throw new Error("--words must differ from --output");
}

// Null on a drive that reports no file IDs: there the resolved path alone identifies the folder.
function folderId(real) {
  const folder = lstatSync(real, { bigint: true, throwIfNoEntry: false });
  if (!folder?.isDirectory()) throw new Error("file changed");
  return fileId(folder);
}

// Bind each folder as soon as it exists. It can move while speech is in flight.
const parents = wordsPath ? [dirname(output), dirname(wordsPath)] : [dirname(output)];
const folders = [];
try {
  for (const path of parents) {
    mkdirSync(path, { recursive: true });
    const real = realFilePath(path);
    folders.push({ path, real, id: folderId(real) });
  }
  checkOutputs();
} catch (error) {
  die(error.message);
}

function checkOutputs() {
  refuseFolder(output, "--output");
  if (wordsPath) refuseFolder(wordsPath, "--words");
  separateOutputs();
  for (const { path, real, id } of folders) {
    if (realFilePath(path) !== real || folderId(real) !== id) throw new Error("file changed");
  }
}

const voiceId = await resolveVoiceId({ provider: "heygen", userVoice, lang });
if (!userVoice) console.error(terminalText(`· using voice ${voiceId}`));

// ---------- synthesize (shared engine code) ----------
const { ok, words, error } = await synthesizeHeygen({
  text,
  voiceId,
  lang,
  speed,
  wavAbs: output,
  checkOutputs,
});
// HeyGen's own refusal, verbatim: a caller shows it or acts on it (a deleted voice, a limit).
if (!ok) die(error ?? "synthesis failed (HeyGen request/transcode error)");

let wordCount = 0;
if (wordsPath) {
  if (words && words.length) {
    try {
      const timings = JSON.stringify(withWordIds(words), null, 2);
      checkOutputs();
      replaceFile(wordsPath, timings, checkOutputs);
    } catch (error) {
      die(error.message);
    }
    wordCount = words.length;
  } else {
    console.error("⚠ no word_timestamps in response — run `hyperframes transcribe` instead");
  }
}

const dur = ffprobeDuration(output);
const durStr = isFinite(dur) ? ` (${dur.toFixed(2)}s)` : "";
console.log(
  terminalText(`✓ ${output}${durStr}${wordCount ? ` · ${wordsPath} (${wordCount} words)` : ""}`),
);
