import { strict as assert } from "node:assert";
import { test } from "node:test";

import {
  ALLOWED_DELETIONS,
  catalogFontsInUse,
  classify,
  parseBase,
} from "./check-no-main-deletions.mjs";

test("a branch that only adds reports nothing", () => {
  const { deleted, renamed } = classify("A\tpackages/cli/src/new.ts\nM\tpackages/cli/src/old.ts\n");
  assert.deepEqual(deleted, []);
  assert.deepEqual(renamed, []);
});

test("a deleted file is named", () => {
  const { deleted } = classify("D\t.agents/skills/README.md\nA\tsrc/new.ts\n");
  assert.deepEqual(deleted, [".agents/skills/README.md"]);
});

test("a rename is not reported as a deletion", () => {
  // The false alarm worth avoiding: in a name-only diff a rename looks exactly
  // like loss, and a check that cried wolf on every move would be turned off.
  const { deleted, renamed } = classify("R096\tsrc/old/name.ts\tsrc/new/name.ts\n");
  assert.deepEqual(deleted, []);
  assert.deepEqual(renamed, [{ from: "src/old/name.ts", to: "src/new/name.ts" }]);
});

test("deletions and renames are separated in one diff", () => {
  const { deleted, renamed } = classify(
    "D\tdocs/gone.md\nR100\ta.ts\tb.ts\nM\tc.ts\nD\tdocs/also-gone.md\n",
  );
  assert.deepEqual(deleted, ["docs/gone.md", "docs/also-gone.md"]);
  assert.equal(renamed.length, 1);
});

test("the base ref defaults, and an explicit one is honoured", () => {
  assert.equal(parseBase([]), "origin/main");
  assert.equal(parseBase(["--base", "origin/release"]), "origin/release");
});

test("a --base with no value fails rather than silently defaulting", () => {
  // Silently falling back would diff against the wrong ref and report a pass.
  assert.throws(() => parseBase(["--base"]), /needs a ref/);
  assert.throws(() => parseBase(["--base", "--other"]), /needs a ref/);
});

test("every agreed deletion names a path and says why", () => {
  // The guard has no blanket override on purpose: a flag or an env var would
  // be reached for by the branch deleting something by accident. An entry has
  // to be written down, so the removal shows up in review.
  for (const [path, reason] of ALLOWED_DELETIONS) {
    assert.ok(path.length > 0, "an allowed deletion needs a path");
    assert.ok(
      reason && reason.length > 10,
      `${path} needs a reason, got ${JSON.stringify(reason)}`,
    );
  }
});

test("the allowlist does not silence an unrelated deletion", () => {
  const { deleted } = classify("D\tpackages/cli/src/something-else.ts\n");
  assert.deepEqual(deleted, ["packages/cli/src/something-else.ts"]);
  assert.equal(ALLOWED_DELETIONS.has("packages/cli/src/something-else.ts"), false);
});

test("the Chrome beat analyzer removal is explicitly scoped", () => {
  for (const path of [
    "packages/cli/src/beats/headlessAnalyzer.ts",
    "packages/cli/scripts/build-beat-analyzer.mjs",
  ])
    assert.match(ALLOWED_DELETIONS.get(path) ?? "", /TypeScript beat tracker/);
  assert.equal(ALLOWED_DELETIONS.has("packages/core/src/beats/beatDetection.ts"), false);
});

test("the Plan v1 cleanup allowlist is limited to samples and the rollout harness", () => {
  for (const path of [
    "examples/aws-lambda/sample-events/plan-v1.json",
    "examples/gcp-cloud-run/sample-events/plan-v1.json",
  ])
    assert.match(ALLOWED_DELETIONS.get(path) ?? "", /no longer a supported cloud transport/);

  assert.match(
    ALLOWED_DELETIONS.get("packages/producer/src/plan-parity-harness.ts") ?? "",
    /completed Plan v1-to-v2 rollout harness/,
  );
  assert.match(
    ALLOWED_DELETIONS.get("examples/aws-lambda/scripts/_semantic-compare.sh") ?? "",
    /completed Plan v1-to-v2 rollout harness/,
  );
  assert.equal(ALLOWED_DELETIONS.has("packages/producer/src/services/distributed/plan.ts"), false);
});

// A stand-in for `git grep -l -F`: the files whose text contains the needle.
const filesContaining = (files) => (needle) =>
  Object.keys(files).filter((file) => files[file].includes(needle));

const FONT = "docs/public/catalog/assets/9fca1e9095ed2949.woff2";
const LOADS_OLD = {
  "docs/public/catalog/blocks/camcorder-hud.json":
    'url("/public/catalog/assets/9fca1e9095ed2949.woff2")',
};
const LOADS_NEW = {
  "docs/public/catalog/blocks/camcorder-hud.json":
    'url("/public/catalog/fonts/9fca1e9095ed2949.woff2")',
};

test("an agreed catalog font still loaded by a payload is not let through", () => {
  // The entry is written for the publish that also rewrites the payloads; the
  // same deletion in another branch would break the blocks that load the font.
  assert.deepEqual(catalogFontsInUse([FONT], filesContaining(LOADS_OLD)), [FONT]);
});

test("an agreed catalog font goes once its last payload stops loading it", () => {
  assert.deepEqual(catalogFontsInUse([FONT], filesContaining({})), []);
});

test("the in-use check leaves agreed deletions outside the catalog assets alone", () => {
  assert.deepEqual(
    catalogFontsInUse(["docs/gone.md"], filesContaining({ "docs/a.mdx": "docs/gone.md" })),
    [],
  );
});

test("a moved catalog font is caught only while a payload still loads its old path", () => {
  // `git diff -M` reports a byte-identical move as R100, not D. The old URL
  // 404s for a payload still naming it; a payload moved to the new URL is fine.
  const { renamed } = classify(`R100\t${FONT}\tdocs/public/catalog/fonts/9fca1e9095ed2949.woff2\n`);
  const sources = renamed.map(({ from }) => from);
  assert.deepEqual(catalogFontsInUse(sources, filesContaining(LOADS_OLD)), [FONT]);
  assert.deepEqual(catalogFontsInUse(sources, filesContaining(LOADS_NEW)), []);
});
