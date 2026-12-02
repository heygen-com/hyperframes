import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { test } from "node:test";
import {
  consumeHeygenGenerateFailure,
  generateArgv,
  heygenTtsGenerate,
  heygenVideoGenerate,
  runHyperframesGenerate,
} from "./heygen-generate.mjs";
import { discardPrivateOutput } from "./private-output.mjs";

const flag = (argv, name) =>
  argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);

// A stand-in for the CLI's `media-use generate`: records what it was asked, then answers.
function fakeGenerate(answer, { write = "ID3 voice" } = {}) {
  const calls = [];
  const run = (argv, opts) => {
    calls.push({ argv, opts });
    const out = flag(argv, "out");
    if (answer.ok && write !== null) writeFileSync(out, write);
    return answer.ok ? { ...answer, out } : answer;
  };
  return { run, calls };
}

test("a resolve voice asks generate for the line in HeyGen's first English voice unless one is named", () => {
  assert.deepEqual(generateArgv("voice", "Hello", {}, "/tmp/o.mp3"), [
    "--type=voice",
    "--script=Hello",
    "--voice=English",
    "--out=/tmp/o.mp3",
  ]);
  const named = generateArgv("avatar", "Hi", { avatarId: "look1", voiceId: "v123" }, "/tmp/o.mp4");
  assert.deepEqual(named, [
    "--type=avatar",
    "--avatar=look1",
    "--script=Hi",
    "--voice=v123",
    "--out=/tmp/o.mp4",
  ]);
});

test("a script that starts with dashes stays the script, not a flag", () => {
  assert.equal(generateArgv("voice", "--help me", {}, "/tmp/o.mp3")[1], "--script=--help me");
});

test("heygen.tts runs generate in the project and returns its file with the job on the record", async () => {
  const project = mkdtempSync(join(tmpdir(), "hf-generate-project-"));
  const { run, calls } = fakeGenerate({
    ok: true,
    type: "voice",
    job: "job-1",
    route: "/v3/voices/speech",
    voice: { voice_id: "abc" },
    charged_credits: 2,
  });
  try {
    const made = await heygenTtsGenerate("Welcome", { projectDir: project }, run);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.cwd, project, "the job log and credit limit are the project's");
    assert.equal(flag(calls[0].argv, "type"), "voice");
    assert.equal(made.localPath, flag(calls[0].argv, "out"));
    assert.ok(
      made.localPath.startsWith(join(project, ".hyperframes") + sep),
      "generate refuses an --out outside the project, so the file is made inside it",
    );
    assert.equal(made.metadata.provider, "heygen.tts");
    assert.deepEqual(made.metadata.provenance, {
      prompt: "Welcome",
      via: "media-use generate",
      route: "/v3/voices/speech",
      job: "job-1",
      voice: "abc",
      charged_credits: 2,
    });
    discardPrivateOutput(made.localPath);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("a billing refusal makes nothing and is kept, word for word, for the miss", async () => {
  const refusal = {
    ok: false,
    error:
      "this is a HyperFrames Pro feature; nothing was charged. Run `npx hyperframes billing subscribe --skill media-use`: it opens the page and waits",
    fix: "Subscribe: https://example.test/plans",
  };
  const { run, calls } = fakeGenerate(refusal);
  const project = mkdtempSync(join(tmpdir(), "hf-generate-project-"));
  const errors = [];
  const realError = console.error;
  console.error = (line) => errors.push(line);
  try {
    assert.equal(await heygenTtsGenerate("Welcome", { projectDir: project }, run), null);
  } finally {
    console.error = realError;
  }
  rmSync(project, { recursive: true, force: true });
  const out = flag(calls[0].argv, "out");
  assert.equal(existsSync(dirname(out)), false, "the private output folder is removed");
  const failure = consumeHeygenGenerateFailure();
  assert.equal(failure.code, "heygen_generate_failed");
  assert.equal(failure.message, `HeyGen voice not made: ${refusal.error}`);
  assert.equal(failure.fix, refusal.fix);
  assert.match(errors.join("\n"), /billing subscribe/);
  const hosts = (errors.join("\n").match(/https?:\/\/\S+/g) ?? []).map((url) => new URL(url).host);
  assert.deepEqual(
    hosts.filter((host) => host === "app.heygen.com"),
    [],
  );
  assert.equal(consumeHeygenGenerateFailure(), null, "read once");
});

test("heygen.video without the person's avatar look makes nothing and names where looks are listed", async () => {
  const { run, calls } = fakeGenerate({ ok: true });
  const realError = console.error;
  console.error = () => {};
  try {
    assert.equal(await heygenVideoGenerate("Hi there", {}, run), null);
  } finally {
    console.error = realError;
  }
  assert.equal(calls.length, 0, "no generate call, so nothing is spent");
  const failure = consumeHeygenGenerateFailure();
  assert.match(failure.message, /avatar look/);
  assert.match(failure.fix, /--avatar-id/);
  assert.match(failure.fix, /media-use avatars/);
});

test("heygen.video with a look makes an Avatar 6 video through generate", async () => {
  const { run, calls } = fakeGenerate(
    { ok: true, job: "v1", route: "/v3/videos" },
    { write: "mp4" },
  );
  const project = mkdtempSync(join(tmpdir(), "hf-generate-project-"));
  const made = await heygenVideoGenerate(
    "Hi there",
    { avatarId: "look1", projectDir: project },
    run,
  );
  assert.ok(made.localPath.startsWith(join(project, ".hyperframes") + sep));
  assert.equal(flag(calls[0].argv, "type"), "avatar");
  assert.equal(flag(calls[0].argv, "avatar"), "look1");
  assert.equal(made.ext, ".mp4");
  assert.equal(made.metadata.provider, "heygen.video");
  discardPrivateOutput(made.localPath);
  rmSync(project, { recursive: true, force: true });
});

test("generate runs as the CLI that started the engine, with --json, and its failure JSON is read", () => {
  const seen = [];
  const exec = (cmd, args, opts) => {
    seen.push({ cmd, args, opts });
    const err = new Error("Command failed");
    err.stdout = '{\n "ok": false,\n "error": "out of HyperFrames credits",\n "fix": "add"\n}\n';
    throw err;
  };
  const answer = runHyperframesGenerate(["--type=voice"], {
    cwd: "/work/film",
    exec,
    env: { HYPERFRAMES_CLI_ENTRY: "/opt/hf/dist/cli.js" },
  });
  assert.deepEqual(answer, { ok: false, error: "out of HyperFrames credits", fix: "add" });
  assert.equal(seen[0].cmd, process.execPath);
  assert.deepEqual(seen[0].args, [
    "/opt/hf/dist/cli.js",
    "media-use",
    "generate",
    "--type=voice",
    "--json",
  ]);
  assert.equal(seen[0].opts.cwd, "/work/film");
});

test("without a CLI handed to the engine, generate is never looked up on PATH", () => {
  let ran = false;
  const answer = runHyperframesGenerate(["--type=voice"], {
    exec: () => {
      ran = true;
      return "{}";
    },
    env: {},
  });
  assert.equal(ran, false);
  assert.equal(answer.ok, false);
  assert.match(answer.error, /HYPERFRAMES_CLI_ENTRY/);
});

for (const [what, write] of [
  ["no file", null],
  ["an empty file", ""],
]) {
  test(`an ok answer with ${what} is a HeyGen failure, never a fall-through after the charge`, async () => {
    const project = mkdtempSync(join(tmpdir(), "hf-generate-project-"));
    const { run } = fakeGenerate({ ok: true, job: "job-9" }, { write });
    const realError = console.error;
    console.error = () => {};
    try {
      await assert.rejects(heygenTtsGenerate("Hi", { projectDir: project }, run), {
        code: "heygen_generate_failed",
        message: /job-9 finished without a file/,
      });
    } finally {
      console.error = realError;
      consumeHeygenGenerateFailure();
      rmSync(project, { recursive: true, force: true });
    }
  });
}

test("a generate that never started (no npx) is not an unread answer, so resolve falls back", async () => {
  const exec = (code) => () => {
    const err = new Error(`spawn ${code}`);
    err.code = code;
    throw err;
  };
  const env = { HYPERFRAMES_CLI_ENTRY: "/opt/hf/dist/cli.js" };
  const missing = runHyperframesGenerate(["--type=voice"], { exec: exec("ENOENT"), env });
  assert.equal(missing.unread, false);
  const crashed = runHyperframesGenerate(["--type=voice"], { exec: exec(undefined), env });
  assert.equal(crashed.unread, true);
  const project = mkdtempSync(join(tmpdir(), "hf-generate-project-"));
  const realError = console.error;
  console.error = () => {};
  try {
    assert.equal(await heygenTtsGenerate("Hi", { projectDir: project }, () => missing), null);
  } finally {
    console.error = realError;
    consumeHeygenGenerateFailure();
    rmSync(project, { recursive: true, force: true });
  }
});
