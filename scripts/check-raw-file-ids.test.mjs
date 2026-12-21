import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, it } from "node:test";
import { countRawFileIds, overListed } from "./check-raw-file-ids.mjs";

const root = mkdtempSync(join(tmpdir(), "raw-file-ids-"));
after(() => rmSync(root, { recursive: true, force: true }));

function tree(files) {
  rmSync(join(root, "packages"), { recursive: true, force: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return countRawFileIds(root);
}

it("counts number file ids read in any package, and leaves the owner, tests and comments out", () => {
  assert.deepEqual(
    tree({
      "packages/cli/src/a.ts": "if (a.ino === b.ino && a.dev === b.dev) keep();",
      "packages/studio-server/src/b.mjs": "const { dev, ino } = statSync(p);",
      "packages/cli/src/f.ts": "const {\n  dev,\n  ino,\n} = statSync(p);",
      "packages/cli/src/g.ts": "const { ino = 0 } = statSync(p);",
      "packages/engine/src/c.ts": "const key = { ino: s.ino };",
      "packages/cli/src/a.test.ts": "expect(a.ino).toBe(b.ino);",
      "packages/cli/src/d.ts": "// compares .ino through sameFile\nsameFile(a, b);",
      "packages/core/src/fileId.ts": "stats.ino === 0n",
      "packages/cli/src/e.ts": "const inode = casino;",
      "packages/cli/src/h.cjs": "/* guard */ if (a.ino === b.ino) keep();",
      "packages/cli/src/i.ts": "const {\n  dev, // device\n  ino,\n} = statSync(p);",
      "packages/cli/src/j.ts": "same(a, b); // a.ino rounds\n/*\n  so does b.ino\n*/",
      "packages/cli/src/k.ts": 'glob("**/*.ts", "https://x"); a.ino; /* end */',
    }),
    {
      "packages/cli/src/a.ts": 2,
      "packages/cli/src/f.ts": 1,
      "packages/cli/src/g.ts": 1,
      "packages/cli/src/h.cjs": 2,
      "packages/cli/src/i.ts": 1,
      "packages/cli/src/k.ts": 1,
      "packages/engine/src/c.ts": 2,
      "packages/studio-server/src/b.mjs": 1,
    },
  );
});

it("refuses a new raw file id compare and one more in a listed file, never fewer", () => {
  const counts = {
    "packages/cli/src/a.ts": 2,
    "packages/cli/src/new.ts": 1,
    "packages/cli/src/b.ts": 1,
  };
  const listed = { "packages/cli/src/a.ts": 1, "packages/cli/src/b.ts": 3 };
  assert.deepEqual(overListed(counts, listed), [
    "packages/cli/src/a.ts: 2 (listed 1)",
    "packages/cli/src/new.ts: 1 (listed 0)",
  ]);
});
