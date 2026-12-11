import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { transcribe } from "../dist/api.js";
import { COHERE_CJK_ALIGNMENT } from "../src/whisper/cohereMlx.ts";

const run = promisify(execFile);
const bin = fileURLToPath(new URL("../bin/hyperframes.mjs", import.meta.url));
const dir = join(process.env.RUNNER_TEMP, "cohere-smoke");
const speech = join(dir, "jfk.wav");
const long = join(dir, "multichannel.mp3");
const transcript = join(dir, "transcript.json");
const expected =
  "and so my fellow americans ask not what your country can do for you ask what you can do for your country";
const cli = async (...args) => {
  const { stdout } = await run(process.execPath, [bin, ...args, "--json"]);
  return JSON.parse(stdout);
};
const spokenText = (words) =>
  words
    .map(({ text }) => text)
    .join(" ")
    .toLowerCase()
    .replace(/[^a-z ]/g, "");
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

async function fixture(url, dest, sha256, size) {
  const response = await fetch(url);
  assert.ok(response.ok, `Fixture request failed: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (size !== undefined) assert.equal(bytes.length, size);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
  await writeFile(dest, bytes);
}

async function failure(...args) {
  try {
    await cli(...args);
  } catch (error) {
    assert.notEqual(error.code, 0);
    const result = JSON.parse(error.stdout);
    assert.equal(result.ok, false);
    return result.error.message;
  }
  assert.fail("Expected the Cohere command to fail");
}

function characterErrorRate(reference, transcript) {
  const letters = (text) =>
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]/gu) ?? [];
  const actual = letters(transcript);
  const target = letters(reference);
  let distance = Array.from({ length: actual.length + 1 }, (_, index) => index);
  for (const [index, letter] of target.entries()) {
    const row = [index + 1];
    for (const [i, heard] of actual.entries()) {
      row.push(Math.min(row[i] + 1, distance[i + 1] + 1, distance[i] + Number(letter !== heard)));
    }
    distance = row;
  }
  return distance.at(-1) / target.length;
}

async function checkLanguageSamples() {
  // CC BY 4.0: Google FLEURS (Conneau et al.), repackaged as FluidInference/fleurs-full.
  const samples = await readJson(new URL("cohere-fixtures.json", import.meta.url));
  for (const { language, url, sha256, size, reference } of samples) {
    const source = join(dir, `${language}.wav`);
    await fixture(url, source, sha256, size);
    const result = await transcribe({ input: source, engine: "cohere", language });
    assert.equal(result.engine, "cohere");
    assert.equal(result.detectedLanguage, null);
    const words = await readJson(transcript);
    assert.ok(words.length > 0 && words.at(-1).end <= result.durationSeconds + 0.05);
    assert.ok(words.every((word, index) => word.id === `w${index}`));
    const errorRate = characterErrorRate(reference, words.map((word) => word.text).join(""));
    assert.ok(errorRate <= 0.4, `${language}: ${errorRate} character error rate`);
    console.log(`${language}: ${words.length} native timings, CER ${errorRate.toFixed(3)}`);
  }
  const japanese = join(dir, "japanese-byte-fallback.wav");
  await fixture(
    "https://huggingface.co/datasets/FluidInference/fleurs-full/resolve/1cca811bb8ea4d370345f108f00518167040282c/ja_jp/ja_jp_0164.wav",
    japanese,
    "bf3c69e3b191427839b90cbc3cea54d851ff2b4779fed15f2f8de7a084cc65c8",
    355244,
  );
  await transcribe({ input: japanese, engine: "cohere", language: "ja" });
  assert.match((await readJson(transcript)).map((word) => word.text).join(""), /捨て/);
}

async function interruptCli(scratch) {
  const child = spawn(process.execPath, [bin, "transcribe", long, "--engine", "cohere", "--json"], {
    stdio: ["ignore", "ignore", "inherit"],
  });
  const closed = once(child, "close");
  for (let i = 0; i < 200 && child.exitCode === null; i++) {
    if ((await readdir(scratch)).some((name) => name.startsWith("hyperframes-audio-"))) break;
    await sleep(50);
  }
  assert.equal(child.kill("SIGINT"), true);
  assert.deepEqual(await closed, [130, null]);
}

async function checkCancellation() {
  const scratch = await mkdtemp(join(dir, "cancel-"));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = scratch;
  try {
    const controller = new AbortController();
    const pending = transcribe({
      input: long,
      engine: "cohere",
      signal: controller.signal,
      onStatus: (message) => {
        if (message.startsWith("Transcribing")) setTimeout(() => controller.abort(), 250);
      },
    });
    await assert.rejects(pending, { code: "cancelled" });
    assert.deepEqual(await readdir(scratch), []);
    await interruptCli(scratch);
    assert.deepEqual(await readdir(scratch), []);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(scratch, { recursive: true, force: true });
  }
}

async function checkRepair(setup, list, install) {
  const versionFile = join(
    setup.runtimeDir,
    "lib/python3.12/site-packages/pip-26.3.1.dist-info/METADATA",
  );
  const originalVersion = await readFile(versionFile, "utf8");
  await writeFile(versionFile, originalVersion.replace("Version: 26.3.1", "Version: 26.3.0"));
  assert.equal((await list()).installed, false);
  assert.match(await failure("transcribe", speech, "--engine", "cohere"), /needs pip==26\.3\.1/);
  const config = join(setup.modelDir, "config.json");
  const original = await readFile(config);
  await writeFile(config, Buffer.alloc(original.length, 0x20));
  const extra = join(setup.modelDir, "unexpected.safetensors");
  await writeFile(extra, "unpinned");
  assert.match(await failure("transcribe", speech, "--engine", "cohere"), /models install cohere/);
  const tokenizer = join(setup.modelDir, "alignment_tokenizer");
  await rm(tokenizer, { recursive: true });
  await writeFile(tokenizer, "not a directory");
  assert.equal((await list()).installed, false);
  const stale = `${setup.runtimeDir}.tmp-2147483647-test`;
  await mkdir(stale);
  assert.equal((await install()).changed, true);
  await assert.rejects(stat(stale), { code: "ENOENT" });
  await assert.rejects(stat(extra), { code: "ENOENT" });
  assert.deepEqual(await readFile(config), original);
  assert.equal((await list()).installed, true);
  assert.equal((await install()).changed, false);
}

async function checkCjkTokenizer(setup) {
  await run(join(setup.runtimeDir, "bin", "python"), [
    "-I",
    "-c",
    COHERE_CJK_ALIGNMENT +
      `
import sys
from tokenizers import Tokenizer
tokenizer = Tokenizer.from_file(sys.argv[1])
for language, text, byte_fallback in [("ja", "野生児は捨てられた", "捨"), ("zh", "较能顺利达成", "顺")]:
    pieces = tokenizer.encode(text, add_special_tokens=False).tokens
    decoded = [tokenizer.decode([tokenizer.token_to_id(piece) for piece in group], skip_special_tokens=False)
               for group in alignment._group_word_pieces(pieces, language)]
    assert any(alignment.BYTE_FALLBACK_PIECE.fullmatch(piece) for piece in pieces), pieces
    assert "".join(decoded) == text and byte_fallback in decoded, decoded
`,
    join(setup.modelDir, "alignment_tokenizer/tokenizer.json"),
  ]);
}

async function checkCli() {
  await fixture(
    "https://raw.githubusercontent.com/ggml-org/whisper.cpp/1cffd26ecde93c58913779ba22f66c90afc60ebd/samples/jfk.wav",
    speech,
    "59dfb9a4acb36fe2a2affc14bacbee2920ff435cb13cc314a08c13f66ba7860e",
  );
  const list = () =>
    cli("models", "list").then(({ models }) => models.find(({ engine }) => engine === "cohere"));
  assert.equal((await list()).installed, false);
  assert.match(await failure("transcribe", speech, "--engine", "cohere"), /models install cohere/);
  assert.match(
    await failure("transcribe", speech, "--engine", "cohere", "--language", "ru"),
    /does not support/,
  );
  assert.match(
    await failure("transcribe", speech, "--engine", "cohere", "--timeout", "2147483648"),
    /at most 2147483647/,
  );
  assert.match(
    await failure("transcribe", speech, "--engine", "cohere", "--timeout", "5000.5"),
    /Must be an integer/,
  );
  await assert.rejects(stat(join(process.env.HYPERFRAMES_CACHE_DIR, "cohere")), { code: "ENOENT" });
  const install = () => cli("models", "install", "cohere");
  const setup = await install();
  assert.equal(setup.changed, true);
  assert.equal((await list()).installed, true);
  assert.equal((await install()).changed, false);
  await checkRepair(setup, list, install);
  await checkCjkTokenizer(setup);

  const silent = join(dir, "silence.wav");
  await run("ffmpeg", [
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=16000:cl=mono",
    "-t",
    "5",
    silent,
  ]);
  assert.match(
    await failure("transcribe", silent, "--engine", "cohere", "--language", "en"),
    /found no spoken words/,
  );
  await assert.rejects(stat(transcript), { code: "ENOENT" });

  const quiet = join(dir, "quiet.wav");
  await run("ffmpeg", ["-loglevel", "error", "-i", speech, "-af", "volume=-36dB", quiet]);
  await run("ffmpeg", ["-loglevel", "error", "-stream_loop", "7", "-i", speech, "-ac", "2", long]);
  const result = await cli("transcribe", quiet, "--engine", "cohere", "--to", "srt");
  assert.equal(result.engine, "cohere");
  assert.equal(result.detectedLanguage, null);
  assert.equal(spokenText(await readJson(transcript)), expected);
  assert.match(await readFile(result.outputPath, "utf8"), /00:00:00,3\d\d -->/);
  const longer = await cli(
    "transcribe",
    long,
    "--engine",
    "cohere",
    "--language",
    "en",
    "--to",
    "vtt",
  );
  const words = await readJson(transcript);
  assert.equal(spokenText(words), Array(8).fill(expected).join(" "));
  assert.ok(words.at(-1).end > 86);
  assert.match(await readFile(longer.outputPath, "utf8"), /^WEBVTT/);
  const skill = fileURLToPath(
    new URL("../../../skills/media-use/scripts/transcribe.mjs", import.meta.url),
  );
  const legacyRunner = join(dir, "parakeet-mlx");
  await writeFile(legacyRunner, "#!/bin/sh\nexit 99\n", { mode: 0o700 });
  const { stdout } = await run(
    process.execPath,
    [skill, "--input", speech, "--engine", "cohere", "--json"],
    {
      env: { ...process.env, HYPERFRAMES_CLI_ENTRY: bin, HYPERFRAMES_PARAKEET: legacyRunner },
    },
  );
  assert.equal(JSON.parse(stdout).engine, "cohere");
  await checkLanguageSamples();
  await checkCancellation();
  await transcribe({ input: speech, engine: "cohere", language: "en" });
  await writeFile(join(dir, "node-words.json"), await readFile(transcript));
}

if (process.versions.electron) {
  try {
    const result = await transcribe({ input: speech, engine: "cohere", language: "en" });
    assert.equal(result.engine, "cohere");
    assert.deepEqual(await readJson(transcript), await readJson(join(dir, "node-words.json")));
    console.log(
      `Electron ${process.versions.electron}: ${result.wordCount} identical native timings`,
    );
    process.exit(0);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
} else {
  await mkdir(dir);
  await checkCli();
  console.log("Cohere macOS CLI and Node API checks passed");
}
