import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { ffprobeDuration } from "./tts.mjs";

function withFakeBin(dir, name, logFile) {
  const bin = join(dir, name);
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > "${logFile}"\nprintf '1.5\\n'\n`, {
    mode: 0o755,
  });
  chmodSync(bin, 0o755);
}

test("ffprobeDuration restricts protocols and formats to local self-contained media", () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-tts-wl-"));
  const log = join(dir, "args.txt");
  const prevPath = process.env.PATH;
  try {
    withFakeBin(dir, "ffprobe", log);
    process.env.PATH = `${dir}${delimiter}${prevPath ?? ""}`;
    assert.equal(ffprobeDuration("/tmp/sample.wav"), 1.5);
    const args = readFileSync(log, "utf8").trim().split("\n");
    assert.ok(args.includes("-protocol_whitelist"), `missing -protocol_whitelist: ${args}`);
    assert.equal(args[args.indexOf("-protocol_whitelist") + 1], "file");
    assert.ok(args.includes("-format_whitelist"), `missing -format_whitelist: ${args}`);
    assert.equal(args.at(-2), "--");
  } finally {
    process.env.PATH = prevPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ffmpegDurationFallback restricts protocols and formats when ffprobe is absent", () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-tts-wl-fb-"));
  const log = join(dir, "args.txt");
  const prevPath = process.env.PATH;
  try {
    const bin = join(dir, "ffmpeg");
    writeFileSync(
      bin,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\nprintf '  Duration: 00:00:02.00, bitrate: 128 kb/s\\n' >&2\nexit 1\n`,
      { mode: 0o755 },
    );
    chmodSync(bin, 0o755);
    process.env.PATH = dir;
    assert.equal(ffprobeDuration("/tmp/sample.wav"), 2);
    const args = readFileSync(log, "utf8").trim().split("\n");
    assert.ok(args.includes("-protocol_whitelist"), `missing -protocol_whitelist: ${args}`);
    assert.equal(args[args.indexOf("-protocol_whitelist") + 1], "file");
    assert.ok(args.includes("-format_whitelist"), `missing -format_whitelist: ${args}`);
  } finally {
    process.env.PATH = prevPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transcodeToWav pins ffmpeg input with protocol and format whitelists", () => {
  const src = readFileSync(new URL("./tts.mjs", import.meta.url), "utf8");
  const match = /function transcodeToWav[\s\S]*?\n\}/.exec(src);
  assert.ok(match, "transcodeToWav function found");
  assert.match(match[0], /PROBE_INPUT|-protocol_whitelist/);
});
