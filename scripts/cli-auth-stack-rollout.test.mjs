import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(
  readFileSync(new URL("scripts/cli-auth-stack-rollout.json", root), "utf8"),
);

// fails without the fix: a sealed part's marker was renamed in its source and only the release verifier noticed.
test("every sealed part's file checks hold in this tree", () => {
  for (const [name, part] of Object.entries(manifest.parts)) {
    if (part.sealed !== true) continue;
    for (const { file, contains } of part.checks) {
      const path = new URL(file, root);
      assert.ok(existsSync(path), `part '${name}' missing file: ${file}`);
      if (contains) {
        assert.ok(
          readFileSync(path, "utf8").includes(contains),
          `part '${name}' missing '${contains}' in ${file}`,
        );
      }
    }
  }
});
