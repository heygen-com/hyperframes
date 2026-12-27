import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const SCRIPT = fileURLToPath(new URL("./audio-duck.mjs", import.meta.url));

test("audio-duck leaves clip gain to the mixer", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "media-use-duck-volume-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const meta = join(dir, "voice.json");
  const composition = join(dir, "index.html");
  writeFileSync(meta, JSON.stringify({ words: [{ text: "hello", start: 1, end: 3 }] }));
  writeFileSync(composition, '<audio id="bgm" data-volume="0.6"></audio>');
  const result = JSON.parse(
    execFileSync(
      process.execPath,
      [SCRIPT, "--meta", meta, "--target", "#bgm", "--composition", composition, "--json"],
      { encoding: "utf8", env: { ...process.env, HYPERFRAMES_NO_TELEMETRY: "1" } },
    ),
  );
  assert.deepEqual(
    result.keyframes.map(({ volume }) => volume),
    [0.15, 0.6],
  );
  assert.deepEqual(
    result.lane.lanes[0].points.map(({ v }) => v),
    [1, 1, 0.25, 0.25, 1],
  );
});
