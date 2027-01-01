import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("reviewExport probeVideo restricts ffprobe to local file protocol and self-contained formats", () => {
  const src = readFileSync(new URL("../src/reviewExport.mjs", import.meta.url), "utf8");
  const match = /async function probeVideo[\s\S]*?\n\}/.exec(src);
  assert.ok(match, "probeVideo function found");
  assert.match(match[0], /"-protocol_whitelist",\s*"file"/);
  assert.match(match[0], /"-format_whitelist"/);
});
