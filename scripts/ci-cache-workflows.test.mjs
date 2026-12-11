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

// fails without the fix: studio-timeline-viewport ran 5 unrelated E2E walks serially after both
// viewport arms, skipped Bun cache restore and PUPPETEER_SKIP_DOWNLOAD, and installed ffmpeg twice.
test("studio E2E walks run in parallel with studio-timeline-viewport using restored Bun cache", () => {
  const doc = load(join(workflowsDir, "ci.yml"));
  const viewport = doc.jobs?.["studio-timeline-viewport"];
  const walks = doc.jobs?.["studio-e2e-walks"];
  assert.ok(viewport, "studio-timeline-viewport job must exist");
  assert.ok(walks, "studio-e2e-walks sibling job must exist");
  assert.equal(walks.if, viewport.if, "both Studio E2E jobs must share the same trigger condition");

  for (const [id, job] of [
    ["studio-timeline-viewport", viewport],
    ["studio-e2e-walks", walks],
  ]) {
    const steps = job.steps ?? [];
    const bunRestore = steps.findIndex(
      (step) =>
        step.uses?.startsWith("actions/cache/restore@") &&
        String(step.with?.path ?? "").includes(".bun/install/cache"),
    );
    const install = steps.findIndex((step) =>
      /install-workspace-dependencies/.test(step.run ?? ""),
    );
    assert.ok(
      bunRestore >= 0 && bunRestore < install,
      `${id} must restore Bun cache before install`,
    );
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

  const viewportRuns = (viewport.steps ?? []).map((step) => String(step.run ?? "")).join("\n");
  assert.equal(
    viewportRuns.includes("studio-open-counts.mjs"),
    false,
    "E2E walks must not run inside studio-timeline-viewport",
  );
  assert.equal(
    (viewport.steps ?? []).some((step) => step.uses === "./.github/actions/install-ffmpeg-linux"),
    false,
    "studio-timeline-viewport does not invoke ffmpeg",
  );
  const walkFfmpegInstalls = (walks.steps ?? []).filter(
    (step) => step.uses === "./.github/actions/install-ffmpeg-linux",
  );
  assert.equal(walkFfmpegInstalls.length, 1, "studio-e2e-walks must install ffmpeg once");
  const walkRuns = (walks.steps ?? []).map((step) => String(step.run ?? "")).join("\n");
  for (const script of [
    "studio-open-counts.mjs",
    "fade-handles.mjs",
    "inline-text-caret.mjs",
    "undo-socket-pool.mjs",
    "sealed-preview-keyboard.mjs",
  ]) {
    assert.ok(walkRuns.includes(script), `studio-e2e-walks must run ${script}`);
  }
});
