import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";

const root = join(import.meta.dirname, "..");
const workflowsDir = join(root, ".github", "workflows");
const load = (path) => parse(readFileSync(path, "utf8"));
const workflows = readdirSync(workflowsDir)
  .filter((file) => /\.ya?ml$/.test(file))
  .map((file) => ({ file, doc: load(join(workflowsDir, file)) }));
const cacheWrites = (list) =>
  list.flatMap(({ file, doc }) =>
    Object.entries(doc.jobs ?? {}).flatMap(([name, job]) =>
      (job.steps ?? [])
        .map((step) => String(step.with?.["cache-to"] ?? ""))
        .filter((to) => to.includes("type=gha"))
        .map((to) => ({ id: `${file} ${name}`, to, matrix: Boolean(job.strategy?.matrix) })),
    ),
  );

// The Actions cache holds 10 GB. Per-PR exports evicted the bun cache; every shard of a main push
// exporting its own copy of the same layers evicted the release's prebuilt ffmpeg.
test("one job of a push to main writes each image cache", () => {
  const writes = cacheWrites(workflows);
  const ids = (list) => list.map((w) => w.id);
  assert.deepEqual(ids(writes.filter((w) => !w.to.includes("github.event_name == 'push'"))), []);
  assert.deepEqual(
    ids(writes.filter((w) => w.matrix && !w.to.includes("strategy.job-index == 0"))),
    [],
  );
  const scopes = writes.map((w) => w.to.match(/scope=([\w-]+)/)?.[1]);
  assert.deepEqual(scopes, [...new Set(scopes)]);
});

test("preflight installs without downloading ffmpeg or Chrome", () => {
  const steps = load(join(root, ".github", "actions", "preflight", "action.yml")).runs.steps;
  const ffmpeg = steps.findIndex((step) => step.uses === "./.github/actions/prepare-ffmpeg-bin");
  const install = steps.findIndex((step) => /install-workspace-dependencies/.test(step.run ?? ""));
  assert.ok(install >= 0, "preflight installs through the bounded install script");
  assert.ok(ffmpeg >= 0 && ffmpeg < install, "prepare-ffmpeg-bin runs before bun install");
  assert.equal(steps[install].env?.PUPPETEER_SKIP_DOWNLOAD, "true");
});

test("typecheck restores Bun cache, skips Chrome download, and builds declarations only", () => {
  const steps = load(join(workflowsDir, "ci.yml")).jobs.typecheck.steps;
  const restore = steps.findIndex(
    (step) =>
      step.uses?.startsWith("actions/cache/restore@") &&
      String(step.with?.path ?? "").includes(".bun/install/cache"),
  );
  const install = steps.findIndex((step) => /install-workspace-dependencies/.test(step.run ?? ""));
  assert.ok(restore >= 0 && restore < install, "typecheck restores Bun cache before install");
  assert.equal(steps[install].env?.PUPPETEER_SKIP_DOWNLOAD, "true");
  assert.ok(
    steps.some((step) => step.run === "bun run build:typecheck"),
    "typecheck runs build:typecheck instead of full app bundles",
  );
  assert.equal(
    steps.some((step) => step.run === "bun run build"),
    false,
  );
});

// fails without the fix: preflight saved a ~700 MB copy of the package cache from every pull request.
test("only a push to main saves Bun's package cache", () => {
  const actionsDir = join(root, ".github", "actions");
  const files = [
    ...workflows.map(({ file, doc }) => ({ file, doc })),
    ...readdirSync(actionsDir).map((dir) => ({
      file: `actions/${dir}`,
      doc: load(join(actionsDir, dir, "action.yml")),
    })),
  ];
  const steps = files.flatMap(({ file, doc }) =>
    [...Object.values(doc.jobs ?? {}).flatMap((job) => job.steps ?? []), ...(doc.runs?.steps ?? [])]
      .filter((step) => String(step.with?.path ?? "").includes(".bun/install/cache"))
      .map((step) => ({ file, step })),
  );
  const savers = steps.filter(({ step }) => !step.uses?.startsWith("actions/cache/restore@"));
  assert.deepEqual(savers.map(({ file }) => file).sort(), ["actions/preflight"]);
  for (const { file, step } of savers) {
    assert.match(
      step.if,
      /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/,
      `${file} must save Bun's package cache only on pushes to main`,
    );
  }
});

// fails without the fix: MSYS2 tar.exe took 54-113s extracting 530 MB on C:, slower than same-drive D:.
test("windows-render skips Actions Bun cache tarballs and installs into a same-drive cache", () => {
  const doc = load(join(workflowsDir, "windows-render.yml"));
  const windowsJobs = Object.values(doc.jobs ?? {}).filter((job) =>
    String(job["runs-on"] ?? "").includes("windows"),
  );
  assert.ok(windowsJobs.length >= 2, "expected render and test Windows jobs");
  for (const job of windowsJobs) {
    const steps = job.steps ?? [];
    const bunCacheSteps = steps.filter((step) =>
      String(step.with?.path ?? "").includes(".bun/install/cache"),
    );
    assert.deepEqual(bunCacheSteps, [], "Windows jobs must not restore/save ~/.bun/install/cache");
    const install = steps.find((step) => /\bbun install\b/.test(String(step.run ?? "")));
    assert.ok(install, "expected a bun install step");
    assert.match(String(install.run), /--ignore-scripts/);
    assert.match(String(install.run), /--cache-dir\s+"\$env:RUNNER_TEMP\\bun-cache"/);
  }
});

// A dispatched run's cache scope is its own ref; a ref chosen by an input would run that code under main's scope.
test("no dispatched workflow checks out a ref its inputs choose", () => {
  const chosen = workflows.flatMap(({ file, doc }) => {
    const inputs = Object.keys(doc.on?.workflow_dispatch?.inputs ?? {});
    return Object.entries(doc.jobs ?? {}).flatMap(([name, job]) =>
      (job.steps ?? [])
        .filter((step) => step.uses?.startsWith("actions/checkout@"))
        .filter(
          (step) =>
            /\binputs\.|github\.event\.inputs\./.test(String(step.with?.ref ?? "")) ||
            inputs.includes("ref"),
        )
        .map(() => `${file} ${name}`),
    );
  });
  assert.deepEqual([...new Set(chosen)], []);
});

function assertStudioE2eSetup(id, job) {
  const steps = job.steps ?? [];
  const bunRestore = steps.findIndex(
    (step) =>
      step.uses?.startsWith("actions/cache/restore@") &&
      String(step.with?.path ?? "").includes(".bun/install/cache"),
  );
  const install = steps.findIndex((step) => /install-workspace-dependencies/.test(step.run ?? ""));
  assert.ok(bunRestore >= 0 && bunRestore < install, `${id} must restore Bun cache before install`);
  assert.equal(
    steps[install].env?.PUPPETEER_SKIP_DOWNLOAD,
    "true",
    `${id} must skip Puppeteer Chrome download`,
  );
  assert.equal(
    steps.some((step) => String(step.run ?? "").includes("build:hyperframes-runtime")),
    false,
    `${id} must not repeat build:hyperframes-runtime after packages/core build`,
  );
}

// fails without the fix: studio-timeline-viewport ran 5 unrelated E2E walks serially after both
// viewport arms, skipped Bun cache restore and PUPPETEER_SKIP_DOWNLOAD, and installed ffmpeg twice.
test("studio E2E walks run in parallel with studio-timeline-viewport using restored Bun cache", () => {
  const doc = load(join(workflowsDir, "ci.yml"));
  const viewport = doc.jobs?.["studio-timeline-viewport"];
  const walks = doc.jobs?.["studio-e2e-walks"];
  assert.ok(viewport, "studio-timeline-viewport job must exist");
  assert.ok(walks, "studio-e2e-walks sibling job must exist");
  assert.equal(walks.if, viewport.if, "both Studio E2E jobs must share the same trigger condition");
  assertStudioE2eSetup("studio-timeline-viewport", viewport);
  assertStudioE2eSetup("studio-e2e-walks", walks);
});

test("studio-e2e-walks owns the E2E walk scripts and installs ffmpeg once", () => {
  const doc = load(join(workflowsDir, "ci.yml"));
  const viewportSteps = doc.jobs?.["studio-timeline-viewport"]?.steps ?? [];
  const walkSteps = doc.jobs?.["studio-e2e-walks"]?.steps ?? [];
  const viewportRuns = viewportSteps.map((step) => String(step.run ?? "")).join("\n");
  const walkRuns = walkSteps.map((step) => String(step.run ?? "")).join("\n");
  assert.equal(viewportRuns.includes("studio-open-counts.mjs"), false);
  assert.equal(
    viewportSteps.filter((step) => step.uses === "./.github/actions/install-ffmpeg-linux").length,
    0,
  );
  assert.equal(
    walkSteps.filter((step) => step.uses === "./.github/actions/install-ffmpeg-linux").length,
    1,
  );
  assert.deepEqual(
    [
      "studio-open-counts.mjs",
      "fade-handles.mjs",
      "inline-text-caret.mjs",
      "undo-socket-pool.mjs",
      "sealed-preview-keyboard.mjs",
    ].filter((script) => !walkRuns.includes(script)),
    [],
  );
});

function assertRestoresBunCache(id, job, skipPuppeteer) {
  const steps = job.steps ?? [];
  const restore = steps.findIndex(
    (step) =>
      step.uses?.startsWith("actions/cache/restore@") &&
      String(step.with?.path ?? "").includes(".bun/install/cache"),
  );
  const install = steps.findIndex((step) => /install-workspace-dependencies/.test(step.run ?? ""));
  assert.ok(restore >= 0 && restore < install, `${id} must restore Bun cache before install`);
  if (skipPuppeteer) {
    assert.equal(steps[install].env?.PUPPETEER_SKIP_DOWNLOAD, "true", `${id} skips Puppeteer`);
  }
}

// fails without the fix: 13 Linux CI jobs (including 15-30 edit-accuracy shards) re-downloaded
// Bun packages without restoring ~/.bun/install/cache or setting PUPPETEER_SKIP_DOWNLOAD.
test("Linux CI jobs restore Bun cache before installing workspace dependencies", () => {
  const jobs = load(join(workflowsDir, "ci.yml")).jobs ?? {};
  const skipChromeJobs = [
    "build",
    "edit-accuracy-cli",
    "edit-accuracy-cli-base",
    "lint",
    "fallow",
    "format",
    "sdk-tests",
    "test-runtime-contract",
    "studio-edit-accuracy",
    "studio-edit-accuracy-retry",
    "smoke-global-install",
    "cli-smoke-required",
  ];
  for (const id of skipChromeJobs) assertRestoresBunCache(id, jobs[id], true);
  assertRestoresBunCache("studio-load-smoke", jobs["studio-load-smoke"], false);
  const smokeSteps = jobs["studio-load-smoke"].steps ?? [];
  assert.equal(
    smokeSteps.some((step) => String(step.run ?? "").includes("build:hyperframes-runtime")),
    false,
  );
});
