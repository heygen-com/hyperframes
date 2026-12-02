import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./heygen-tts.mjs", import.meta.url));
// Every fetch answers as HeyGen does for a voice that no longer exists.
const refusing = `data:text/javascript,globalThis.fetch = async () => new Response(${JSON.stringify(
  JSON.stringify({ error: { code: "voice_not_found", message: "Voice not found: vc_gone" } }),
)}, { status: 404, headers: { "content-type": "application/json" } });`;

test("a refused speech prints HeyGen's own message, so a caller can act on it", () => {
  const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
  const run = spawnSync(
    process.execPath,
    ["--import", refusing, script, "Hello", "--voice", "vc_gone", "-o", join(dir, "out.mp3")],
    {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        HEYGEN_API_KEY: "",
        HYPERFRAMES_API_KEY: "",
        HEYGEN_ACCESS_TOKEN: "t",
      },
    },
  );
  assert.equal(run.status, 1);
  assert.match(run.stderr, /✗ heygen-tts: Voice not found: vc_gone\n/);
  assert.doesNotMatch(
    run.stderr,
    /HTTP 404|"error"/,
    "HeyGen's message alone, not the raw response",
  );
});

// Every speech request is refused with the text it asked for, so the test can read that text.
const echoing = `data:text/javascript,globalThis.fetch = async (url, init) => new Response(
  JSON.stringify({ error: { code: "refused", message: "asked: " + JSON.parse(init.body).text } }),
  { status: 400, headers: { "content-type": "application/json" } });`;

test("a .txt path that starts with two separators is refused, and the file it names is not read", () => {
  const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
  writeFileSync(join(dir, "script.txt"), "text of the file");
  const speak = (word) =>
    spawnSync(
      process.execPath,
      ["--import", echoing, script, word, "--voice", "v", "-o", join(dir, "out.mp3")],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          HEYGEN_API_KEY: "",
          HYPERFRAMES_API_KEY: "",
          HEYGEN_ACCESS_TOKEN: "t",
        },
      },
    ).stderr;
  try {
    assert.match(speak(join(dir, "script.txt")), /asked: text of the file/);
    for (const word of ["//host/share/script.txt", "\\\\host\\share\\script.txt"]) {
      const said = speak(word);
      assert.match(said, /not read\. Copy the file to a local folder/);
      assert.doesNotMatch(said, /asked:/);
    }
    assert.match(speak("// and then"), /asked: \/\/ and then/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("text after a lone -- is spoken as written, even when it starts with dashes or names a flag", () => {
  const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
  const run = (...args) =>
    spawnSync(process.execPath, ["--import", echoing, script, ...args], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        HEYGEN_API_KEY: "",
        HYPERFRAMES_API_KEY: "",
        HEYGEN_ACCESS_TOKEN: "t",
      },
    });
  const out = join(dir, "out.mp3");
  try {
    for (const line of ["--and then it stopped.", "--list", "--voice", "-o", "--"]) {
      const said = run("--voice", "v", "-o", out, "--", line);
      assert.equal(said.status, 1);
      assert.ok(said.stderr.includes(`asked: ${line}\n`), `${line}: ${said.stderr}`);
      assert.equal(said.stdout, "");
    }
    // Flags before the -- still apply, and a flag with no value before it does not take the text.
    assert.match(run("-o", out, "--voice", "v", "--", "Hi").stderr, /asked: Hi\n/);
    const cut = run("-o", out, "--voice", "v", "--words", "--", "Hi");
    assert.equal(cut.status, 1);
    assert.match(cut.stderr, /--words needs a path after it/);
    assert.doesNotMatch(cut.stderr, /asked:/);
    // Without the --, a first word that starts with dashes is an unknown flag, and the hint says so.
    const bare = run("--and then it stopped.", "--voice", "v", "-o", out);
    assert.equal(bare.status, 1);
    assert.match(bare.stderr, /unknown flag --and then it stopped\..* goes after a lone --\./);
    assert.doesNotMatch(bare.stderr, /asked:/);
    assert.match(run("--voice", "v", "-o", out, "--").stderr, /no text given\./);
    assert.match(run("Hi", "--voice", "v", "-o", out, "--").stderr, /asked: Hi\n/);
    // Nothing given is dropped without a word: flags after the text, a second text, a flag
    // whose value the -- cut off.
    const refused = [
      [["--voice", "v", "--", "--and then", "-o", out], /only the text goes after a lone --/],
      [["Hello", "--voice", "v", "-o", out, "--", "--and then"], /two texts given/],
      [["--voice", "v", "-o", "--", "Hi"], /-o needs a path after it/],
      [["--voice", "v", "--output", "--", "Hi"], /--output needs a path after it/],
    ];
    for (const [args, message] of refused) {
      const stopped = run(...args);
      assert.equal(stopped.status, 1);
      assert.match(stopped.stderr, message);
      assert.doesNotMatch(stopped.stderr, /asked:/);
    }
    assert.equal(existsSync(join(dir, "narration.wav")), false);
    writeFileSync(join(dir, "--notes.txt"), "text of the file");
    assert.match(
      run("--voice", "v", "-o", out, "--", "--notes.txt").stderr,
      /asked: text of the file\n/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--help and -h print usage and exit 0 without a request; unknown flags and empty text are refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
  // Any request at all fails the test: help and refusals must not reach HeyGen.
  const noNetwork = `data:text/javascript,globalThis.fetch = async () => { process.stderr.write("asked: network\\n"); process.exit(9); };`;
  const run = (...args) =>
    spawnSync(process.execPath, ["--import", noNetwork, script, ...args], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        HEYGEN_API_KEY: "",
        HYPERFRAMES_API_KEY: "",
        HEYGEN_ACCESS_TOKEN: "t",
      },
    });
  try {
    for (const args of [["-h"], ["--help"], ["help"], ["Hello", "-o", "x.wav", "-h"]]) {
      const help = run(...args);
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /^Usage: node heygen-tts\.mjs/);
      assert.doesNotMatch(help.stderr, /asked:/);
    }
    const refused = [
      [["Hello", "-x"], /unknown flag -x\./],
      [["Hello", "--vocie", "v"], /unknown flag --vocie\./],
      [["Hello", "world", "--voice", "v"], /two texts given/],
      [["   ", "--voice", "v"], /input text is empty/],
      [["--voice", "v"], /no text given/],
      [["Hello", "--voice", "v", "--speed", "fast"], /--speed must be a number above 0/],
      [["Hello", "--voice", "v", "--speed", "0x10"], /at most 3/],
      [["-", "--voice", "v"], /unknown flag -\./],
      [["scirpt.txt", "--voice", "v"], /no file at scirpt\.txt/],
    ];
    for (const [args, message] of refused) {
      const stopped = run(...args);
      assert.equal(stopped.status, 1, `${args.join(" ")}: ${stopped.stderr}`);
      assert.match(stopped.stderr, message);
      assert.doesNotMatch(stopped.stderr, /asked:/);
    }
    assert.equal(existsSync(join(dir, "narration.wav")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Speech with one timed word; the audio itself is the file named by $TTS_AUDIO.
const speaking = `data:text/javascript,import { readFileSync } from "node:fs";
globalThis.fetch = async (url) => String(url).endsWith("/voices/speech")
  ? new Response(JSON.stringify({ data: { audio_url: "https://audio.example/a",
      word_timestamps: [{ word: "Hello", start: 0, end: 0.4 }] } }),
      { headers: { "content-type": "application/json" } })
  : new Response(readFileSync(process.env.TTS_AUDIO));
const { mediaTransport } = await import(${JSON.stringify(new URL("../../scripts/lib/media-fetch.mjs", import.meta.url).href)});
mediaTransport.fetch = (url, init) => globalThis.fetch(url, init);`;

const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
const canLink = (() => {
  const dir = mkdtempSync(join(tmpdir(), "heygen-tts-link-"));
  try {
    symlinkSync(join(dir, "nowhere"), join(dir, "link"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

function speak(dir, args, audio) {
  return spawnSync(process.execPath, ["--import", speaking, script, "Hello", ...args], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      HEYGEN_API_KEY: "",
      HYPERFRAMES_API_KEY: "",
      HEYGEN_ACCESS_TOKEN: "t",
      TTS_AUDIO: audio,
    },
  });
}

test(
  "a link at the wav and words outputs is replaced, and the files it points at are kept",
  { skip: !canLink || !hasFfmpeg },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
    const outside = mkdtempSync(join(tmpdir(), "heygen-tts-outside-"));
    try {
      const audio = join(outside, "speech.wav");
      spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=d=0.5", audio]);
      const wavTarget = join(outside, "wav-target");
      const wordsTarget = join(outside, "words-target");
      writeFileSync(wavTarget, "keep me");
      writeFileSync(wordsTarget, "keep me too");
      symlinkSync(wavTarget, join(dir, "narration.wav"));
      symlinkSync(wordsTarget, join(dir, "words.json"));
      const run = speak(dir, ["--voice", "v1", "--words", "words.json"], audio);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(readFileSync(wavTarget, "utf8"), "keep me");
      assert.equal(readFileSync(wordsTarget, "utf8"), "keep me too");
      assert.ok(lstatSync(join(dir, "narration.wav")).isFile());
      assert.ok(lstatSync(join(dir, "words.json")).isFile());
      assert.equal(JSON.parse(readFileSync(join(dir, "words.json"), "utf8"))[0].text, "Hello");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  },
);

test(
  "a dangling link at the mp3 and words outputs creates nothing where it points",
  { skip: !canLink },
  () => {
    const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
    const outside = mkdtempSync(join(tmpdir(), "heygen-tts-outside-"));
    try {
      const audio = join(outside, "speech.mp3");
      writeFileSync(audio, "mp3 bytes");
      symlinkSync(join(outside, "made.mp3"), join(dir, "narration.mp3"));
      symlinkSync(join(outside, "made.json"), join(dir, "words.json"));
      const run = speak(
        dir,
        ["--voice", "v1", "-o", "narration.mp3", "--words", "words.json"],
        audio,
      );
      assert.equal(run.status, 0, run.stderr);
      assert.equal(existsSync(join(outside, "made.mp3")), false);
      assert.equal(existsSync(join(outside, "made.json")), false);
      assert.equal(readFileSync(join(dir, "narration.mp3"), "utf8"), "mp3 bytes");
      assert.ok(lstatSync(join(dir, "words.json")).isFile());
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  },
);
