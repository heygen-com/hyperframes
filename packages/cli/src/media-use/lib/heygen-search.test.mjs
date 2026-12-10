import { strict as assert } from "node:assert";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HEYGEN_CLIENT_SOURCE_HEADERS } from "../../audio/scripts/lib/heygen.mjs";
import { HEYGEN_CLIENT_SOURCE_ARGV } from "./heygen-cli.mjs";
import { heygenSearch, heygenSounds } from "./heygen-search.mjs";

test("tags HeyGen searches with the shared media-use client source", () => {
  const dir = mkdtempSync(join(tmpdir(), "media-use-heygen-search-"));
  const capturePath = join(dir, "argv.log");
  const heygenPath = join(dir, "heygen");
  const previousPath = process.env.PATH;
  const previousCapturePath = process.env.HEYGEN_CAPTURE_PATH;

  writeFileSync(
    heygenPath,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$HEYGEN_CAPTURE_PATH"
printf '%s\\n' '{"data":[{"id":"x"}]}'
`,
  );
  chmodSync(heygenPath, 0o755);
  process.env.PATH = `${dir}:${previousPath ?? ""}`;
  process.env.HEYGEN_CAPTURE_PATH = capturePath;

  try {
    const result = heygenSearch("audio sounds list", "ocean", { limit: 1 });
    const argv = readFileSync(capturePath, "utf8").trim();

    assert.deepEqual(result, [{ id: "x" }]);
    assert.match(argv, /X-HeyGen-Client-Source: media-use/);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousCapturePath === undefined) delete process.env.HEYGEN_CAPTURE_PATH;
    else process.env.HEYGEN_CAPTURE_PATH = previousCapturePath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("keeps CLI and REST media-use client source headers in lockstep", () => {
  const [entry] = Object.entries(HEYGEN_CLIENT_SOURCE_HEADERS);
  assert.ok(entry);
  const [key, value] = entry;

  assert.equal(HEYGEN_CLIENT_SOURCE_ARGV[1], `${key}: ${value}`);
});

test("a heygen error message prints control characters as visible escapes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "media-use-heygen-search-"));
  const heygenPath = join(dir, "heygen");
  const previousPath = process.env.PATH;
  writeFileSync(
    heygenPath,
    `#!/bin/sh
printf '%s\\n' '{"error":{"message":"no match for \\u001b]0;title\\u0007\\r\\nocean"}}'
`,
  );
  chmodSync(heygenPath, 0o755);
  process.env.PATH = `${dir}:${previousPath ?? ""}`;
  const errors = [];
  t.mock.method(console, "error", (message) => errors.push(message));

  try {
    assert.equal(heygenSearch("audio sounds list", "ocean", { limit: 1 }), null);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    rmSync(dir, { recursive: true, force: true });
  }

  assert.deepEqual(errors, [
    "media-use: `heygen audio sounds list` error: no match for \\x1b]0;title\\x07\nocean",
  ]);
});

test("heygenSounds keeps only playable rows from the heygen CLI, and none playable is a miss", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "media-use-heygen-sounds-"));
  const saved = Object.fromEntries(
    [
      "PATH",
      "HEYGEN_API_KEY",
      "HYPERFRAMES_API_KEY",
      "HEYGEN_ACCESS_TOKEN",
      "HYPERFRAMES_CONFIG_DIR",
    ].map((name) => [name, process.env[name]]),
  );
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  for (const name of ["HEYGEN_API_KEY", "HYPERFRAMES_API_KEY", "HEYGEN_ACCESS_TOKEN"])
    delete process.env[name];
  process.env.HYPERFRAMES_CONFIG_DIR = dir;
  process.env.PATH = `${dir}:${saved.PATH ?? ""}`;
  const answer = (rows) => {
    writeFileSync(
      join(dir, "heygen"),
      `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ data: rows })}'\n`,
    );
    chmodSync(join(dir, "heygen"), 0o755);
  };
  const good = { id: "c", audio_url: "https://cdn.heygen.test/c.mp3" };
  answer([{ id: "a" }, { id: "b", audio_url: "https://" }, good]);
  assert.deepEqual(await heygenSounds("rain", { type: "sound_effects" }), [good]);
  answer([{ id: "a" }, { id: "b", audio_url: "https://" }]);
  assert.equal(await heygenSounds("rain", { type: "sound_effects" }), null);
});
