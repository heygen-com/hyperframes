import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { checkPluginRootDeps, packageImports } from "./check-plugin-root-deps.mjs";

/** A throwaway repo with `files` staged, and no global git config. */
function repoWith(files) {
  const dir = mkdtempSync(join(tmpdir(), "hf-plugin-deps-repo-"));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  spawnSync("git", ["init", "-q"], { cwd: dir, env });
  for (const [name, contents] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), contents);
  }
  spawnSync("git", ["add", "-A"], { cwd: dir, env });
  return dir;
}

describe("plugin root dependency check", () => {
  it("names a package import, and passes built-ins and the script's own files", () => {
    const source = [
      'import YAML from "yaml";',
      'import { join } from "node:path";',
      'import fs from "fs";',
      'import { a } from "./lib/a.mjs";',
      'export { b } from "@scope/pkg/sub";',
      'const c = await import("chalk");',
      'const d = require("child_process");',
      '// import gone from "commented-out";',
      'const text = "a phrase about giving up";',
    ].join("\n");
    assert.deepEqual(packageImports(source), ["yaml", "@scope/pkg/sub", "chalk"]);
  });

  // fails without the fix: nothing kept the plugin's scripts off root packages, which its install skips.
  it("fails a plugin script that imports a package, and ignores code outside the plugin and sample inputs", () => {
    const dir = repoWith({
      "skills/video/scripts/run.mjs": 'import YAML from "yaml";\n',
      "skills/video/scripts/ok.mjs": 'import { readFileSync } from "node:fs";\n',
      "packages/cli/src/index.ts": 'import YAML from "yaml";\n',
      "skills/convert/assets/sample/src/index.ts": 'import { Composition } from "remotion";\n',
    });
    assert.deepEqual(checkPluginRootDeps(dir), ["skills/video/scripts/run.mjs: yaml"]);
  });

  it("passes this repo", () => {
    assert.deepEqual(checkPluginRootDeps(), []);
  });
});
