import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  checkFiles,
  compare,
  DEFAULT_READERS,
  EDIT_ACCURACY,
  filesByPackage,
  gate,
  mergeReports,
  readManifest,
  sealedDefault,
  UNSEALED_DEFAULT,
  sealedDefaults,
  unranTests,
  verdicts,
} from "./sealed-parity.mjs";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const read = (path) => readFileSync(`${REPO}/${path}`, "utf8");
const STUDIO = DEFAULT_READERS[0].file;
const sealedStudio = (path) =>
  read(path).replace(/(\["VITE_STUDIO_OPAQUE_PREVIEW_ENABLED"\],\s*)false/, "$1true");
const unsealedStudio = (path) =>
  read(path).replace(/(\["VITE_STUDIO_OPAQUE_PREVIEW_ENABLED"\],\s*)true/, "$1false");
const unsealedRead = (path) => (path === STUDIO ? unsealedStudio(path) : read(path));

const select = { package: "studio", file: "src/a.test.ts", kind: "vitest", name: "selects" };
const rows = [
  { id: "select", behaviour: "select a layer", tests: [select] },
  { id: "thumbs", behaviour: "thumbnails", tests: [] },
];
const report = (status) => ({
  testResults: [
    {
      name: "/w/packages/studio/src/a.test.ts",
      assertionResults: [{ fullName: "selects", status }],
    },
  ],
});

test("the manifest refuses a row without a behaviour, a repeated id and an unknown kind", () => {
  const { problems } = readManifest(
    JSON.stringify({
      rows: [
        { id: "a", behaviour: "x", tests: [{ kind: "walk", package: "studio", file: "f" }] },
        { id: "a" },
      ],
    }),
  );
  assert.equal(problems.length, 3);
});

test("a row is at parity only when every test passed in both modes", () => {
  const passed = verdicts(rows, report("passed"));
  const [select, thumbs] = compare(rows, passed, verdicts(rows, report("failed")));
  assert.equal(select.verdict, "differs");
  assert.equal(thumbs.verdict, "no test");
  assert.equal(compare(rows, passed, passed)[0].verdict, "parity");
});

test("a test named by its describe block counts every test inside it", () => {
  const block = [{ id: "b", behaviour: "x", tests: [{ ...select, name: "group" }] }];
  const results = (statuses) => ({
    testResults: [
      {
        name: "/w/packages/studio/src/a.test.ts",
        assertionResults: statuses.map((status, i) => ({ fullName: `group case ${i}`, status })),
      },
    ],
  });
  assert.equal(Object.values(verdicts(block, results(["passed", "passed"])))[0], "passed");
  assert.equal(Object.values(verdicts(block, results(["passed", "failed"])))[0], "failed");
});

test("a listed name's %s is the mode, as a test.each over the modes names its cases", () => {
  const each = [{ id: "e", behaviour: "x", tests: [{ ...select, name: "a %s edit saves" }] }];
  const ran = (mode) => ({
    testResults: [
      {
        name: "/w/packages/studio/src/a.test.ts",
        assertionResults: [{ fullName: `a ${mode} edit saves`, status: "passed" }],
      },
    ],
  });
  const [row] = compare(
    each,
    verdicts(each, ran("unsealed"), "unsealed"),
    verdicts(each, ran("sealed"), "sealed"),
  );
  assert.equal(row.verdict, "parity");
  assert.equal(Object.values(verdicts(each, ran("unsealed"), "sealed"))[0], "missing");
});

test("a listed test that is skipped or did not run fails whatever the default", () => {
  const parity = compare(rows, verdicts(rows, report("passed")), verdicts(rows, report("skipped")));
  assert.deepEqual(unranTests(parity), ["row select: studio/src/a.test.ts > selects was skipped"]);
  assert.deepEqual(unranTests(compare(rows, verdicts(rows, { testResults: [] }), {})), [
    "row select: studio/src/a.test.ts > selects was missing",
  ]);
});

test("an unsealed Studio default lets a PR through with rows not at parity", () => {
  const defaults = sealedDefaults(unsealedRead);
  assert.deepEqual(
    defaults.map((d) => d.sealed),
    [false],
  );
  assert.equal(gate(compare(rows, {}, {}), defaults).ok, true);
});

test("the gate refuses a sealed Studio default while any behaviour is not at parity", () => {
  const defaults = sealedDefaults((path) => (path === STUDIO ? sealedStudio(path) : read(path)));
  assert.deepEqual(
    defaults.map((d) => d.sealed),
    [true],
  );
  const passed = verdicts(rows, report("passed"));
  const refused = gate(compare(rows, passed, passed), defaults);
  assert.equal(refused.ok, false);
  assert.match(refused.lines.at(-1), /refused: Studio preview sealed by default/);
  assert.equal(gate(compare(rows.slice(0, 1), passed, passed), defaults).ok, true);
});

test("a sealed or unreadable default counts as sealed for the required bench gate", () => {
  assert.equal(sealedDefault(sealedDefaults(unsealedRead)).sealed, false);
  const sealed = sealedDefaults((path) => (path === STUDIO ? sealedStudio(path) : read(path)));
  assert.equal(sealedDefault(sealed).sealed, true);
  const unreadable = sealedDefaults((path) =>
    path === STUDIO ? "export const X = 1;" : read(path),
  );
  assert.equal(sealedDefault(unreadable).sealed, true);
});

test("sealed-default exits 0 for today's sealed default (3 is the all-unsealed answer)", () => {
  const script = fileURLToPath(new URL("./sealed-parity.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, "sealed-default"], { encoding: "utf8" });
  assert.equal(sealedDefault(sealedDefaults(read)).sealed, true);
  assert.equal(result.status, 0);
  assert.equal(UNSEALED_DEFAULT, 3);
});

test("a default the gate can no longer read fails it", () => {
  const defaults = sealedDefaults((path) => (path === STUDIO ? "export const X = 1;" : read(path)));
  assert.equal(gate([], defaults).ok, false);
});

const bench = [{ id: "bench", behaviour: "edit accuracy", tests: [{ kind: EDIT_ACCURACY }] }];
const benchIn = (gate) => verdicts(bench, { testResults: [] }, "sealed", gate);

test("the edit accuracy bench reads each mode's gate report, and no report as not measured", () => {
  assert.deepEqual(readManifest(JSON.stringify({ rows: bench })).problems, []);
  assert.deepEqual(
    checkFiles(bench, () => false),
    [],
  );
  assert.deepEqual([...filesByPackage(bench)], []);
  const passed = benchIn({ ok: true });
  assert.equal(compare(bench, passed, passed)[0].verdict, "parity");
  assert.equal(compare(bench, passed, benchIn({ ok: false }))[0].verdict, "differs");
  const queueOnly = compare(bench, passed, benchIn(null));
  assert.equal(queueOnly[0].verdict, "not measured");
  assert.deepEqual(unranTests(queueOnly), []);
});

test("a sealed default is refused for a bench that differs, not for one this run did not measure", () => {
  const defaults = sealedDefaults((path) => (path === STUDIO ? sealedStudio(path) : read(path)));
  const passed = benchIn({ ok: true });
  assert.equal(gate(compare(bench, passed, benchIn(null)), defaults).ok, true);
  assert.equal(gate(compare(bench, passed, benchIn({ ok: false })), defaults).ok, false);
});

const scaled = [
  {
    id: "scaled",
    behaviour: "scale resize",
    tests: [{ kind: EDIT_ACCURACY, cases: "^resize-scale-" }],
  },
];
// The case ids the head's baseline.json lists.
const LISTED = ["resize-scale-a", "resize-scale-b", "move-x"];
const scaledIn = (results, grid = "full") =>
  verdicts(scaled, { testResults: [] }, "sealed", { ok: false, grid, results }, LISTED);

test("a bench row with cases reads only those cases, and passes when all of them passed", () => {
  assert.deepEqual(readManifest(JSON.stringify({ rows: scaled })).problems, []);
  const passed = scaledIn({ "resize-scale-a": true, "resize-scale-b": true, "move-x": false });
  assert.deepEqual(passed, { "edit accuracy bench > ^resize-scale-": "passed" });
  const oneFailed = scaledIn({ "resize-scale-a": true, "resize-scale-b": false, "move-x": true });
  assert.equal(compare(scaled, passed, oneFailed)[0].verdict, "differs");
  assert.equal(
    compare(
      scaled,
      passed,
      verdicts(scaled, { testResults: [] }, "sealed", { ok: false }, LISTED),
    )[0].verdict,
    "differs",
  );
  assert.equal(
    compare(scaled, passed, verdicts(scaled, { testResults: [] }, "sealed", null, LISTED))[0]
      .verdict,
    "not measured",
  );
  const bad = [{ id: "bad", behaviour: "b", tests: [{ kind: EDIT_ACCURACY, cases: "(" }] }];
  assert.deepEqual(readManifest(JSON.stringify({ rows: bad })).problems, [
    'row bad: bench cases "(" is not a pattern',
  ]);
});

test("a bench row with cases needs every case the baseline lists, and a partial grid is not measured", () => {
  const passed = scaledIn({ "resize-scale-a": true, "resize-scale-b": true });
  // A shard that did not report leaves resize-scale-b out of the report.
  const unreported = scaledIn({ "resize-scale-a": true, "move-x": true });
  assert.equal(compare(scaled, passed, unreported)[0].verdict, "differs");
  const quarantinedB = verdicts(
    scaled,
    { testResults: [] },
    "sealed",
    {
      ok: true,
      grid: "full",
      results: { "resize-scale-a": true },
      quarantined: [{ id: "resize-scale-b" }],
    },
    LISTED,
  );
  assert.deepEqual(quarantinedB, passed);
  const slice = scaledIn({ "resize-scale-a": true }, "pr");
  assert.deepEqual(slice, { "edit accuracy bench > ^resize-scale-": "not measured" });
  const nothing = [{ id: "n", behaviour: "n", tests: [{ kind: EDIT_ACCURACY, cases: "^none-" }] }];
  const none = verdicts(
    nothing,
    { testResults: [] },
    "sealed",
    { ok: true, grid: "full", results: {} },
    LISTED,
  );
  assert.deepEqual(unranTests(compare(nothing, none, none)), [
    "row n: edit accuracy bench > ^none- was missing",
  ]);
});

test("each package's test files run once, in one call per package", () => {
  const twice = [
    { id: "a", behaviour: "x", tests: [select, { ...select, name: "other" }] },
    { id: "b", behaviour: "y", tests: [{ ...select, package: "player", file: "src/p.test.ts" }] },
  ];
  assert.deepEqual(
    [...filesByPackage(twice)].map(([pkg, files]) => [pkg, [...files]]),
    [
      ["studio", ["src/a.test.ts"]],
      ["player", ["src/p.test.ts"]],
    ],
  );
});

// Without pipefail a piped step exits with its last command's code, so `gate | tee` never fails the job.
test("every CI step that runs the parity script fails the job when the script fails", () => {
  const jobs = Object.values(parse(read(".github/workflows/ci.yml")).jobs);
  const action = parse(read(".github/actions/sealed-parity/action.yml")).runs;
  const steps = [...jobs, action].flatMap((job) =>
    (job.steps ?? [])
      .filter((step) => step.run?.includes("sealed-parity.mjs"))
      .map((step) => ({ run: step.run, shell: step.shell ?? job.defaults?.run?.shell })),
  );
  assert.ok(steps.length > 0);
  const unsafe = steps.filter((s) => s.run.includes("|") && s.shell !== "bash");
  assert.deepEqual(
    unsafe.map((s) => s.run),
    [],
  );
});

test("a row that differs names each test that did not pass in both modes, with each side's verdict", () => {
  const row = {
    id: "sync",
    behaviour: "Sync",
    tests: [
      { kind: "vitest", package: "studio", file: "a.test.ts", name: "plays" },
      { kind: "vitest", package: "studio", file: "a.test.ts", name: "seeks" },
    ],
  };
  const both = { "studio/a.test.ts > plays": "passed", "studio/a.test.ts > seeks": "passed" };
  const { lines } = gate(compare([row], both, { ...both, "studio/a.test.ts > seeks": "failed" }), [
    { sealed: false },
  ]);
  assert.deepEqual(lines.slice(1, 3), [
    "  differs: sync (Sync)",
    "    studio/a.test.ts > seeks: unsealed passed, sealed failed",
  ]);
});

test("mergeReports combines sharded Vitest JSON reports and keeps both modes distinct", () => {
  const shard1 = {
    testResults: [
      {
        name: "/w/packages/studio/src/a.test.ts",
        assertionResults: [
          { fullName: "a unsealed edit saves", status: "passed" },
          { fullName: "a sealed edit saves", status: "failed" },
        ],
      },
    ],
  };
  const shard2 = {
    testResults: [
      {
        name: "/w/packages/studio/src/b.test.ts",
        assertionResults: [{ fullName: "selects", status: "passed" }],
      },
    ],
  };
  const merged = mergeReports([shard1, shard2]);
  const manifest = [
    { id: "e", behaviour: "x", tests: [{ ...select, name: "a %s edit saves" }] },
    { id: "s", behaviour: "y", tests: [{ ...select, file: "src/b.test.ts", name: "selects" }] },
  ];
  const [eRow, sRow] = compare(
    manifest,
    verdicts(manifest, merged, "unsealed"),
    verdicts(manifest, merged, "sealed"),
  );
  assert.equal(eRow.verdict, "differs");
  assert.equal(sRow.verdict, "parity");
});

test("from-reports reads nested shard artifacts and fails closed when a shard report is missing", () => {
  const script = fileURLToPath(new URL("./sealed-parity.mjs", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "sealed-parity-from-reports-"));
  try {
    const shardDir = join(dir, "reports", "studio-vitest-report-1");
    mkdirSync(shardDir, { recursive: true });
    writeFileSync(join(shardDir, "studio-shard-1.json"), JSON.stringify({ testResults: [] }));
    const unsealedOut = join(dir, "unsealed.json");
    const sealedOut = join(dir, "sealed.json");
    const parityOut = join(dir, "parity.json");
    const gateDir = join(dir, "gates");
    mkdirSync(gateDir, { recursive: true });
    const unsealedGate = join(gateDir, "unsealed.json");
    const sealedGate = join(gateDir, "sealed.json");
    writeFileSync(unsealedGate, JSON.stringify({ ok: true }));
    writeFileSync(sealedGate, JSON.stringify({ ok: false }));

    const res = spawnSync(
      process.execPath,
      [
        script,
        "from-reports",
        join(dir, "reports"),
        unsealedOut,
        sealedOut,
        "--edit-accuracy-unsealed",
        unsealedGate,
        "--edit-accuracy-sealed",
        sealedGate,
      ],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    const unsealedVerdicts = JSON.parse(readFileSync(unsealedOut, "utf8"));
    const sealedVerdicts = JSON.parse(readFileSync(sealedOut, "utf8"));
    assert.equal(unsealedVerdicts["edit accuracy bench"], "passed");
    assert.equal(sealedVerdicts["edit accuracy bench"], "failed");

    const cmp = spawnSync(
      process.execPath,
      [script, "compare", unsealedOut, sealedOut, parityOut],
      {
        encoding: "utf8",
      },
    );
    assert.notEqual(cmp.status, 0);
    assert.match(cmp.stderr, /was missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every vitest entry in the sealed-parity manifest lives in packages/studio so test-studio reports cover it", () => {
  const { rows } = readManifest(read("packages/studio/tests/sealed-parity/manifest.json"));
  assert.deepEqual([...filesByPackage(rows).keys()], ["studio"]);
});
