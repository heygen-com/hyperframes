import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, it } from "node:test";
import { checkNoBareMkdtemp } from "./check-no-bare-mkdtemp.mjs";

const root = mkdtempSync(join(tmpdir(), "no-bare-mkdtemp.test.dist."));
after(() => rmSync(root, { recursive: true, force: true }));

function tree(files) {
  rmSync(join(root, "packages"), { recursive: true, force: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return checkNoBareMkdtemp(root);
}

const BARE = "const dir = mkdtempSync(join(projectDir, '.stage-'));";

// fails without the fix: the rule lived in core's unit suite, where walking every package timed out on a busy machine.
// Each path below is one that a looser pattern in the check (comment, tmpdir, folder, file name, call, allow list)
// would stop reporting.
it("reports mkdtemp beside a project path in any package, with its line", () => {
  assert.deepEqual(
    tree({
      "packages/cli/src/a.ts": `import x from "y";\n${BARE}`,
      "packages/engine/src/deep/b.mjs": "await mkdtemp(join(out, 'x-'));",
      "packages/engine/src/c.ts": `${BARE} // staging`,
      "packages/engine/src/testing/d.ts": BARE,
      "packages/engine/src/e.test-helpers.ts": BARE,
      "packages/engine/src/f.ts": `${BARE} /* staging */`,
      "packages/engine/src/distributed/g.ts": BARE,
      "packages/engine/src/contest/h.ts": BARE,
      "packages/engine/src/transparency-test.ts": BARE,
      "packages/engine/src/fixtures/i.ts": BARE,
      "packages/engine/src/j.fixtures.ts": BARE,
      "packages/engine/src/k.ts": "const d = await fs.mkdtemp(join(projectDir, 'x-'));",
      "packages/engine/src/server.ts": BARE,
      "packages/producer/src/render.ts": BARE,
      "packages/engine/src/fixture.ts": BARE,
      "packages/engine/src/l-fixture.ts": BARE,
      "packages/engine/src/m.fixture-data.ts": BARE,
      "packages/engine/src/redist/n.ts": BARE,
      "packages/engine/src/xnode_modules/o.ts": BARE,
      "packages/engine/src/node_modules-cache/p.ts": BARE,
      "packages/engine/src/q.ts": "const tmpDir = mkdtempSync(join(projectDir, '.stage-'));",
    }),
    [
      "cli/src/a.ts:2",
      "engine/src/c.ts:1",
      "engine/src/contest/h.ts:1",
      "engine/src/deep/b.mjs:1",
      "engine/src/distributed/g.ts:1",
      "engine/src/e.test-helpers.ts:1",
      "engine/src/f.ts:1",
      "engine/src/fixture.ts:1",
      "engine/src/fixtures/i.ts:1",
      "engine/src/j.fixtures.ts:1",
      "engine/src/k.ts:1",
      "engine/src/l-fixture.ts:1",
      "engine/src/m.fixture-data.ts:1",
      "engine/src/node_modules-cache/p.ts:1",
      "engine/src/q.ts:1",
      "engine/src/redist/n.ts:1",
      "engine/src/server.ts:1",
      "engine/src/testing/d.ts:1",
      "engine/src/transparency-test.ts:1",
      "engine/src/xnode_modules/o.ts:1",
      "producer/src/render.ts:1",
    ],
  );
});

it("leaves the system temp root, comments, tests, fixtures, allowed files and other extensions alone", () => {
  assert.deepEqual(
    tree({
      "packages/cli/src/a.ts":
        "mkdtempSync(join(tmpdir(), 'x-'));\n// mkdtempSync(join(p, 'x'))\n * mkdtemp(",
      "packages/cli/src/a.test.ts": BARE,
      "packages/cli/src/a.fixture.ts": BARE,
      "packages/cli/src/tests/b.ts": BARE,
      "packages/cli/src/test/b.ts": BARE,
      "packages/cli/src/dist/b.ts": BARE,
      "packages/core/src/atomicFile.ts": BARE,
      "packages/cli/src/c.js": BARE,
      "packages/docs/readme.ts": BARE,
    }),
    [],
  );
});

it("exits 1 naming the line, as CI reads it", () => {
  tree({ "packages/cli/src/a.ts": BARE });
  const script = join(import.meta.dirname, "check-no-bare-mkdtemp.mjs");
  const run = spawnSync(process.execPath, [script, root], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /- cli\/src\/a\.ts:1/);
});
