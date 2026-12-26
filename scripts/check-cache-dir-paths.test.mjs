import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { after, it } from "node:test";
import { checkCacheDirPaths } from "./check-cache-dir-paths.mjs";

const root = mkdtempSync(join(tmpdir(), "cache-dir-paths-"));
after(() => rmSync(root, { recursive: true, force: true }));

function tree(files) {
  rmSync(join(root, "packages"), { recursive: true, force: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return checkCacheDirPaths(root);
}

// fails without the fix: the rule lived in core's unit suite, where reading every package's sources timed out on a
// busy machine; this fixture is the same rule failing in the lint step.
it("reports code that builds the cache path in any package, either way it is spelled", () => {
  assert.deepEqual(
    tree({
      "packages/cli/src/a.ts": 'const dir = join(homedir(), ".cache", "hyperframes");',
      "packages/engine/src/nested/b.mjs": "const dir = `${home}/.cache/hyperframes/fonts`;",
      "packages/studio/src/c.tsx": 'const dir = join(home, ".cache", "hyperframes");',
      "packages/studio/src/d.jsx": 'const dir = join(home, ".cache", "hyperframes");',
      "packages/studio/src/e.js": "const dir = join(home, '.cache', 'hyperframes');",
      "packages/studio/src/f.ts": 'const d = join(homedir(), ".cache", "hyperframes"); // default',
      "packages/studio/src/testing/g.ts": 'join(homedir(), ".cache", "hyperframes");',
      "packages/studio/src/cacheDir.ts": 'join(homedir(), ".cache", "hyperframes");',
      "packages/core/src/c.tsx": "const ok = hyperframesCacheDir();",
    }),
    [
      "packages/cli/src/a.ts",
      "packages/engine/src/nested/b.mjs",
      "packages/studio/src/c.tsx",
      "packages/studio/src/cacheDir.ts",
      "packages/studio/src/d.jsx",
      "packages/studio/src/e.js",
      "packages/studio/src/f.ts",
      "packages/studio/src/testing/g.ts",
    ],
  );
});

it("leaves comments, tests, the owner and packages without src alone", () => {
  assert.deepEqual(
    tree({
      "packages/cli/src/a.ts":
        '// default: join(homedir(), ".cache", "hyperframes")\n * "~/.cache/hyperframes"',
      "packages/cli/src/b.ts": '/* join(homedir(), ".cache", "hyperframes") */',
      "packages/cli/src/a.test.ts": 'join(homedir(), ".cache", "hyperframes");',
      "packages/cli/src/a.test-helpers.ts": 'join(homedir(), ".cache", "hyperframes");',
      "packages/cli/src/__tests__/b.ts": 'join(homedir(), ".cache", "hyperframes");',
      "packages/core/src/cacheDir.ts": 'join(homedir(), ".cache", "hyperframes");',
      "packages/docs/readme.ts": 'join(homedir(), ".cache", "hyperframes");',
      "packages/cli/src/folder.ts/notes.md": "a folder named like a source file",
    }),
    [],
  );
});

it("exits 1 naming the file, as CI reads it", () => {
  tree({ "packages/cli/src/a.ts": 'join(homedir(), ".cache", "hyperframes");' });
  const script = join(import.meta.dirname, "check-cache-dir-paths.mjs");
  const run = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /- packages\/cli\/src\/a\.ts/);
});
