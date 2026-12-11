import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Commit checks live in lefthook.yml, which runs them the same way for people and agents.
test("the repo's agent settings run no commands of their own", () => {
  for (const file of [".claude/settings.json", ".codex/hooks.json"]) {
    const path = join(root, file);
    if (!existsSync(path)) continue;
    assert.equal(JSON.parse(readFileSync(path, "utf8")).hooks, undefined, `${file} defines hooks`);
  }
});
