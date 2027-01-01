import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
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
const speaking = `data:text/javascript,import { existsSync, readFileSync, renameSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import fs from "node:fs";
import { resolve } from "node:path";
import { syncBuiltinESMExports } from "node:module";
if (process.env.TTS_LINK === "no-id") {
  const stat = fs.lstatSync;
  fs.lstatSync = (path, ...args) => {
    const found = stat(path, ...args);
    if (found && args[0]?.bigint) found.ino = 0n;
    return found;
  };
  syncBuiltinESMExports();
} else if (process.env.TTS_LINK === "missing") {
  const mkdir = fs.mkdirSync;
  fs.mkdirSync = (path, ...args) => {
    const made = mkdir(path, ...args);
    if (path === resolve("project")) {
      renameSync("project", "old");
      console.error("folder moved");
    }
    return made;
  };
  syncBuiltinESMExports();
} else if (process.env.TTS_LINK === "serialize") {
  const write = fs.writeFileSync;
  fs.writeFileSync = (file, ...args) => {
    if (existsSync("old") && String(file).includes("words.json")) console.error("staged timings");
    return write(file, ...args);
  };
  syncBuiltinESMExports();
}
globalThis.fetch = async (url) => {
  if (!String(url).endsWith("/voices/speech")) return new Response(readFileSync(process.env.TTS_AUDIO));
  console.error("speech requested");
  if (process.env.TTS_LINK === "serialize") {
    const stringify = JSON.stringify;
    JSON.stringify = (value, ...rest) => {
      if (Array.isArray(value) && value[0]?.id === "w0") {
        renameSync("project", "old");
        renameSync("other", "project");
        console.error("folder swapped");
      }
      return stringify(value, ...rest);
    };
  } else if (process.env.TTS_LINK === "missing") {
    renameSync("other", "project");
  } else if (process.env.TTS_LINK === "swap") {
    renameSync("project", "old");
    renameSync("other", "project");
  } else if (process.env.TTS_LINK && process.env.TTS_LINK !== "no-id") {
    if (process.env.TTS_LINK === "move") unlinkSync("out");
    else if (existsSync("out")) rmdirSync("out");
    symlinkSync(process.cwd(), "out", "dir");
  }
  return new Response(JSON.stringify({ data: { audio_url: "https://audio.example/a",
      word_timestamps: [{ word: "Hello", start: 0, end: 0.4 }] } }),
      { headers: { "content-type": "application/json" } });
};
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

function speak(dir, args, audio, link = "") {
  return spawnSync(process.execPath, ["--import", speaking, script, "Hello", ...args], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      HEYGEN_API_KEY: "",
      HYPERFRAMES_API_KEY: "",
      HEYGEN_ACCESS_TOKEN: "t",
      TTS_AUDIO: audio,
      TTS_LINK: link,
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

for (const words of [false, true]) {
  test(`a drive without file IDs can save speech: words=${words}`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const source = join(dir, "source.mp3");
    writeFileSync(source, "new speech");
    const args = ["--voice", "v1", "-o", "take.mp3"];
    if (words) args.push("--words", "words.json");
    const run = speak(dir, args, source, "no-id");
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(join(dir, "take.mp3"), "utf8"), "new speech");
    if (words)
      assert.equal(JSON.parse(readFileSync(join(dir, "words.json"), "utf8"))[0].text, "Hello");
  });
}

for (const [flag, args] of [
  ["--output", ["-o", "taken"]],
  ["--output", ["-o", "taken", "--words", "words.json"]],
  ["--words", ["-o", "take.mp3", "--words", "taken"]],
]) {
  test(`a folder at an output name is named before the request: ${args.join(" ")}`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "taken"));
    const run = speak(dir, ["--voice", "v1", ...args], "");
    assert.equal(run.status, 1);
    assert.doesNotMatch(run.stderr, /speech requested/);
    assert.ok(run.stderr.includes(`${flag} is a folder`), run.stderr);
  });
}

test("speech alone replaces a link to a folder at its name", { skip: !canLink }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "source.mp3");
  writeFileSync(source, "new speech");
  mkdirSync(join(dir, "other"));
  symlinkSync(join(dir, "other"), join(dir, "take.mp3"), "dir");
  const run = speak(dir, ["--voice", "v1", "-o", "take.mp3"], source);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readFileSync(join(dir, "take.mp3"), "utf8"), "new speech");
  assert.ok(lstatSync(join(dir, "other")).isDirectory());
});

for (const route of ["words.json", "words.json/", "middle/", "middle/."]) {
  test(
    `timing output cannot replace a link the speech folder goes through: ${route}`,
    { skip: !canLink },
    (t) => {
      const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      mkdirSync(join(dir, "assets"));
      symlinkSync("assets", join(dir, "words.json"), "dir");
      symlinkSync("words.json", join(dir, "middle"), "dir");
      symlinkSync(route, join(dir, "alias"), "dir");
      const args = ["--voice", "v1", "-o", "alias/take.mp3", "--words", "words.json"];
      const run = speak(dir, args, "");
      assert.equal(run.status, 1);
      assert.doesNotMatch(run.stderr, /speech requested/);
      assert.match(run.stderr, /--words is a folder/);
      assert.ok(lstatSync(join(dir, "words.json")).isSymbolicLink());
    },
  );
}

for (const alias of [
  "same name",
  "same file",
  "linked folder",
  "new file in linked folder",
  "folder linked during speech",
]) {
  test(
    `speech and timing files must be separate: ${alias}`,
    {
      skip: alias.includes("folder") && !canLink,
    },
    (t) => {
      const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const source = join(dir, "source.mp3");
      const narration = join(dir, "take.mp3");
      writeFileSync(source, "new speech");
      const missing = alias === "new file in linked folder";
      if (!missing) writeFileSync(narration, "previous speech");
      const late = alias === "folder linked during speech";
      if (alias === "linked folder" || missing) symlinkSync(dir, join(dir, "out"), "dir");
      if (alias === "same file") linkSync(narration, join(dir, "words.json"));
      const words = alias.includes("folder")
        ? "out/take.mp3"
        : alias === "same file"
          ? "words.json"
          : "./take.mp3";
      const run = speak(
        dir,
        ["--voice", "v1", "-o", "take.mp3", "--words", words],
        source,
        late ? "add" : "",
      );
      if (missing) assert.equal(existsSync(narration), false);
      else assert.equal(readFileSync(narration, "utf8"), "previous speech");
      assert.equal(run.status, 1);
      assert.match(run.stderr, /--words/);
      assert.equal(run.stderr.includes("speech requested"), late);
    },
  );
}

for (const exists of [false, true]) {
  test(
    `timing output cannot replace a linked speech folder: exists=${exists}`,
    { skip: !canLink },
    (t) => {
      const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const source = join(dir, "source.mp3");
      writeFileSync(source, "new speech");
      const target = exists ? dir : join(dir, "assets");
      symlinkSync(target, join(dir, "out"), "dir");
      const speech = exists ? "out/take.mp3" : "assets/take.mp3";
      const words = exists ? "out" : "out/take.mp3";
      const run = speak(dir, ["--voice", "v1", "-o", speech, "--words", words], source);
      assert.doesNotMatch(run.stderr, /speech requested/);
      assert.equal(run.status, 1);
      assert.match(run.stderr, /--words/);
      assert.ok(lstatSync(join(dir, "out")).isSymbolicLink());
      assert.equal(existsSync(join(target, "take.mp3")), false);
    },
  );
}

for (const ext of ["mp3", "wav"]) {
  test(
    `a moved speech folder cannot replace the timing file with ${ext}`,
    {
      skip: !canLink || (ext === "wav" && !hasFfmpeg),
    },
    (t) => {
      const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const source = join(dir, "source.wav");
      if (ext === "wav") {
        assert.equal(
          spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=d=0.1", source]).status,
          0,
        );
      } else writeFileSync(source, "speech");
      const words = "take." + ext;
      writeFileSync(join(dir, words), "previous timings");
      mkdirSync(join(dir, "audio"));
      symlinkSync(join(dir, "audio"), join(dir, "out"), "dir");
      const run = speak(
        dir,
        ["--voice", "v1", "-o", "out/" + words, "--words", words],
        source,
        "move",
      );
      assert.match(run.stderr, /speech requested/);
      assert.ok(readFileSync(join(dir, words)).equals(Buffer.from("previous timings")));
      assert.equal(run.status, 1);
      assert.match(run.stderr, /--words/);
    },
  );
}

for (const moved of ["speech", "words"]) {
  test(`redirecting the ${moved} folder leaves unrelated files intact`, { skip: !canLink }, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const source = join(dir, "source.mp3");
    writeFileSync(source, "new speech");
    mkdirSync(join(dir, "audio"));
    symlinkSync(join(dir, "audio"), join(dir, "out"), "dir");
    const speech = moved === "speech" ? "out/take.mp3" : "audio/take.mp3";
    const words = moved === "words" ? "out/words.json" : "audio/words.json";
    writeFileSync(join(dir, "take.mp3"), "unrelated speech");
    writeFileSync(join(dir, "words.json"), "unrelated words");
    const run = speak(dir, ["--voice", "v1", "-o", speech, "--words", words], source, "move");
    assert.match(run.stderr, /speech requested/);
    assert.equal(readFileSync(join(dir, "take.mp3"), "utf8"), "unrelated speech");
    assert.equal(readFileSync(join(dir, "words.json"), "utf8"), "unrelated words");
    assert.equal(run.status, 1);
  });
}

for (const moved of ["speech", "words"]) {
  test(`a swapped parent cannot redirect a new ${moved} folder`, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const source = join(dir, "source.mp3");
    writeFileSync(source, "new speech");
    mkdirSync(join(dir, "project"));
    mkdirSync(join(dir, "other", "exports"), { recursive: true });
    const name = moved === "speech" ? "take.mp3" : "words.json";
    writeFileSync(join(dir, "other", "exports", name), "previous file");
    const target = join("project", "exports", name);
    const args = moved === "speech" ? ["-o", target] : ["-o", "take.mp3", "--words", target];
    const run = speak(dir, ["--voice", "v1", ...args], source, "swap");
    assert.match(run.stderr, /speech requested/);
    assert.equal(readFileSync(join(dir, target), "utf8"), "previous file");
    assert.equal(run.status, 1);
  });
}

test("a swapped parent never gets a temporary speech folder", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "source.mp3");
  writeFileSync(source, "new speech");
  mkdirSync(join(dir, "project"));
  mkdirSync(join(dir, "other"));
  const run = speak(dir, ["--voice", "v1", "-o", "project/exports/take.mp3"], source, "swap");
  assert.match(run.stderr, /speech requested/);
  assert.equal(existsSync(join(dir, "project", "exports")), false);
  assert.equal(run.status, 1);
});

test("a project replaced while encoding words gets no temporary transcript", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "source.mp3");
  writeFileSync(source, "new speech");
  mkdirSync(join(dir, "project"));
  mkdirSync(join(dir, "other"));
  const run = speak(
    dir,
    ["--voice", "v1", "-o", "take.mp3", "--words", "project/words.json"],
    source,
    "serialize",
  );
  assert.match(run.stderr, /folder swapped/);
  assert.doesNotMatch(run.stderr, /staged timings/);
  assert.equal(run.status, 1);
});

test("a timing folder missing while recording its identity stops speech before the request", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "heygen-tts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "source.mp3");
  writeFileSync(source, "new speech");
  mkdirSync(join(dir, "other"));
  writeFileSync(join(dir, "other/words.json"), "previous file");
  const run = speak(
    dir,
    ["--voice", "v1", "-o", "take.mp3", "--words", "project/words.json"],
    source,
    "missing",
  );
  assert.match(run.stderr, /folder moved/);
  const folder = existsSync(join(dir, "other")) ? "other" : "project";
  assert.equal(readFileSync(join(dir, folder, "words.json"), "utf8"), "previous file");
  assert.doesNotMatch(run.stderr, /speech requested/);
  assert.equal(run.status, 1);
});
