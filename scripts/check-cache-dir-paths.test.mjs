import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
      "packages/core/src/c.tsx": "const ok = hyperframesCacheDir();",
    }),
    [
      "packages/cli/src/a.ts",
      "packages/engine/src/nested/b.mjs",
      "packages/studio/src/c.tsx",
      "packages/studio/src/d.jsx",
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
