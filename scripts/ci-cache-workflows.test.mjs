import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { PREREQ_PHASES, runPrereqPhases } from "../packages/core/scripts/build-prereqs.mjs";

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

test("setup-test-workspace restores Bun cache, skips Chrome install, caches headless shell on main, and builds runtime once", () => {
  const steps = load(join(root, ".github", "actions", "setup-test-workspace", "action.yml")).runs
    .steps;
  const bunRestore = steps.findIndex(
    (step) =>
      step.uses?.startsWith("actions/cache/restore@") &&
      String(step.with?.path ?? "").includes(".bun/install/cache"),
  );
  const install = steps.findIndex((step) => /install-workspace-dependencies/.test(step.run ?? ""));
  assert.ok(bunRestore >= 0 && bunRestore < install, "restores Bun cache before install");
  assert.equal(steps[install].env?.PUPPETEER_SKIP_DOWNLOAD, "true");
  assert.equal(
    steps.some((step) => String(step.run ?? "").includes("build:hyperframes-runtime")),
    false,
    "packages/core build already runs build:hyperframes-runtime",
  );
  const shellSave = steps.find(
    (step) =>
      step.uses?.startsWith("actions/cache/save@") &&
      String(step.with?.path ?? "").includes("headless-shell"),
  );
  assert.ok(shellSave, "saves headless-shell cache on main pushes");
  assert.match(shellSave.if, /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
});

test("setup-test-workspace pins headless-shell version once and guards empty cache restores", () => {
  const action = load(join(root, ".github", "actions", "setup-test-workspace", "action.yml"));
  const steps = action.runs.steps;
  assert.ok(action.inputs["headless-shell-version"]?.default);
  const shellRestore = steps.find((step) => step.id === "shell-cache");
  const shellInstall = steps.find((step) => step.id === "shell");
  const shellSave = steps.find((step) => step.uses?.startsWith("actions/cache/save@"));
  assert.match(shellRestore.with.key, /inputs\.headless-shell-version/);
  assert.equal(shellSave.with.key, shellRestore.with.key);
  assert.equal(shellInstall.env?.SHELL_VERSION, "${{ inputs.headless-shell-version }}");
  assert.match(shellInstall.run, /test -n "\$bin"/);
});

test("core build-prereqs finishes leaf generators before starting runtime bundlers", async () => {
  const events = [];
  await runPrereqPhases(async (script) => {
    events.push(`start:${script}`);
    await Promise.resolve();
    events.push(`end:${script}`);
    return { stdout: "", stderr: "" };
  });
  const leafScripts = ["build:svg-selector-aliases", "build:audio-fx-worklets"];
  const runtimeScripts = ["build:hyperframes-runtime", "build:audio-fx-runtime"];
  const lastLeafEnd = Math.max(...leafScripts.map((s) => events.indexOf(`end:${s}`)));
  const firstRuntimeStart = Math.min(...runtimeScripts.map((s) => events.indexOf(`start:${s}`)));
  assert.ok(lastLeafEnd >= 0 && firstRuntimeStart > lastLeafEnd);
  assert.equal(PREREQ_PHASES.flat().length, 6);
});

test("core build-prereqs stops before phase 2 when a phase 1 generator fails", async () => {
  const started = [];
  await assert.rejects(
    runPrereqPhases(async (script) => {
      started.push(script);
      if (script === "build:audio-fx-worklets") throw new Error("worklet boom");
      return { stdout: "", stderr: "" };
    }),
    /worklet boom/,
  );
  assert.equal(started.includes("build:hyperframes-runtime"), false);
  assert.equal(started.includes("build:audio-fx-runtime"), false);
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

test("Windows browser tests keep the managed shell and per-file temp folders on the runner scratch drive", () => {
  const workflow = load(join(workflowsDir, "windows-render.yml"));
  const lane = workflow.jobs["test-windows-lane"];
  const prepare = lane.steps.find((step) => step.run?.includes("prepare-process-test-browser.mjs"));
  const run = lane.steps.find((step) => step.run?.includes("bun run ${{ matrix.packages }} test"));
  const testEnv = { ...workflow.env, ...lane.env, ...run.env };
  assert.equal(prepare.env?.HYPERFRAMES_CACHE_DIR, "${{ runner.temp }}/hf-browser");
  assert.equal(testEnv.HF_TEST_TMP_BASE, "${{ runner.temp }}");
  assert.equal(
    testEnv.HYPERFRAMES_CACHE_DIR,
    undefined,
    "test homes must not share the warm-up cache",
  );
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

// fails without the fix: studio-e2e-walks ran 5 serial dev servers (258-286 s) in a single job.
test("studio-e2e-walks splits interactions and video walks into two parallel lanes with separate artifacts", () => {
  const job = load(join(workflowsDir, "ci.yml")).jobs["studio-e2e-walks"];
  assert.equal(job.strategy?.["fail-fast"], false);
  assert.deepEqual(job.strategy?.matrix?.lane, ["interactions", "video"]);
  const laneRuns = (lane) =>
    (job.steps ?? [])
      .filter((step) => String(step.if ?? "").includes(`matrix.lane == '${lane}'`))
      .map((step) => String(step.run ?? ""))
      .join("\n");
  assert.match(laneRuns("interactions"), /studio-open-counts\.mjs/);
  assert.match(laneRuns("interactions"), /fade-handles\.mjs/);
  assert.match(laneRuns("interactions"), /inline-text-caret\.mjs/);
  assert.match(laneRuns("video"), /undo-socket-pool\.mjs/);
  assert.match(laneRuns("video"), /sealed-preview-keyboard\.mjs/);
  const artifacts = (job.steps ?? [])
    .filter((step) => String(step.uses ?? "").startsWith("actions/upload-artifact@"))
    .map((step) => step.with?.name);
  assert.deepEqual(artifacts, [
    "studio-e2e-walks-evidence-interactions",
    "studio-e2e-walks-evidence-video",
  ]);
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

// fails without the fix: flake-gate ran OpenCV measure tests without restoring opencv-test-cache, failing 10/10 on CI.
test("flake-gate restores opencv-test-cache before rerunning changed test files", () => {
  const gate = load(join(workflowsDir, "ci.yml")).jobs["flake-gate"];
  assert.ok(gate, "flake-gate job must exist");
  const opencvIndex = gate.steps.findIndex(
    (step) => step.uses === "./.github/actions/opencv-test-cache",
  );
  const runIndex = gate.steps.findIndex((step) =>
    String(step.run).includes("flake-gate.mjs --base"),
  );
  assert.ok(opencvIndex >= 0, "flake-gate must invoke ./.github/actions/opencv-test-cache");
  assert.ok(opencvIndex < runIndex, "opencv-test-cache must run before flake-gate.mjs");
  assert.equal(
    gate.steps[opencvIndex].if,
    "steps.plan.outputs.any == 'true' && steps.plan.outputs.opencv == 'true'",
  );
});

// fails without the fix: test-support ran studio-server, aws-lambda, and gcp-cloud-run (~111 s)
// serially after test:scripts and 7 other packages, behind a full-history checkout and Chrome setup.
test("test-server runs server and cloud tests in parallel with test-support without Chrome or full history", () => {
  const jobs = load(join(workflowsDir, "ci.yml")).jobs;
  const support = jobs["test-support"];
  const server = jobs["test-server"];
  const rollup = jobs["test"];
  assert.ok(support, "test-support job must exist");
  assert.ok(server, "test-server sibling job must exist");
  assert.equal(server.if, support.if, "test-server must share test-support's trigger condition");
  const runsOf = (job) => job.steps.map((step) => String(step.run)).join("\n");
  assert.equal(runsOf(support).includes("studio-server"), false);
  assert.equal(
    runsOf(server).includes("@hyperframes/{studio-server,aws-lambda,gcp-cloud-run}"),
    true,
  );
  const checkout = server.steps.find((step) => String(step.uses).startsWith("actions/checkout@"));
  assert.equal(checkout.with?.["fetch-depth"], undefined, "test-server uses shallow checkout");
  const setup = server.steps.find((step) => step.uses === "./.github/actions/setup-test-workspace");
  assert.equal(setup.with, undefined, "test-server skips Chrome setup");
  assert.equal(rollup.needs.includes("test-server"), true);
  const shardGate = rollup.steps.find((step) => step.name === "Require package test shards");
  assert.match(String(shardGate.if), /needs\.test-server\.result != 'success'/);
});

// fails without the fix: studio-timeline-viewport ran both arms serially and built /tmp/studio-base eagerly.
test("studio-timeline-viewport runs default and disabled arms in parallel with lazy base preparation", () => {
  const job = load(join(workflowsDir, "ci.yml")).jobs["studio-timeline-viewport"];
  assert.ok(job, "studio-timeline-viewport job must exist");
  const arms = job.strategy.matrix.include.map((entry) => entry.arm);
  assert.deepEqual(arms, ["default", "disabled"]);
  assert.equal(job.strategy["fail-fast"], false);
  const stepNames = job.steps.map((step) => String(step.name));
  assert.equal(stepNames.includes("Build the base the viewport gate compares against"), false);
  const runs = job.steps.map((step) => String(step.run)).join("\n");
  assert.equal(runs.includes("scripts/ci/prepare-studio-viewport-base.sh"), true);
  assert.equal(runs.includes("--compare-base-from"), true);
});

// fails without the fix: all 12 Windows jobs rebuilt parsers, lint, studio-server, core, and inspector (~51 s each).
test("windows-render builds shared test prerequisites once in preflight and reuses them on Windows", () => {
  const jobs = load(join(workflowsDir, "windows-render.yml")).jobs;
  const preflight = jobs.preflight;
  const buildStep = preflight.steps.find((step) => step.name === "Build shared test prerequisites");
  assert.ok(buildStep, "preflight must build shared test prerequisites");
  assert.equal(buildStep.env.HF_SKIP_DTS, "1");
  const uploadStep = preflight.steps.find((step) =>
    String(step.uses).startsWith("actions/upload-artifact@"),
  );
  assert.equal(uploadStep.with.name, "windows-test-prereqs");

  for (const jobId of ["render-windows", "test-windows-lane"]) {
    const job = jobs[jobId];
    const dlStep = job.steps.find((step) =>
      String(step.uses).startsWith("actions/download-artifact@"),
    );
    assert.ok(dlStep, `${jobId} must download windows-test-prereqs`);
    assert.equal(dlStep.with.name, "windows-test-prereqs");
    const runs = job.steps.map((step) => String(step.run)).join("\n");
    assert.equal(runs.includes("packages/core build"), false);
    assert.equal(runs.includes("@hyperframes/{parsers,lint,studio-server}"), false);
    assert.equal(runs.includes("@hyperframes/inspector"), false);
  }
  const renderBuild = jobs["render-windows"].steps.find(
    (step) => step.name === "Build render prerequisites",
  );
  assert.equal(renderBuild.env.HF_SKIP_DTS, "1");
});

// fails without the fix: every Windows job waited for the preflight (~60-90 s) before even checking out.
test("Windows jobs set up beside the preflight and wait for it only before taking its prerequisites", () => {
  const jobs = load(join(workflowsDir, "windows-render.yml")).jobs;
  const wait = `node scripts/ci/wait-for-job.mjs "${jobs.preflight.name}"`;
  for (const jobId of ["render-windows", "test-windows-lane"]) {
    const job = jobs[jobId];
    assert.deepEqual([job.needs].flat(), ["changes"], `${jobId} starts without the preflight`);
    assert.equal(job.permissions.actions, "read", `${jobId} reads this run's jobs`);
    const waitAt = job.steps.findIndex((step) => step.run === wait);
    const downloadAt = job.steps.findIndex((step) =>
      String(step.uses).startsWith("actions/download-artifact@"),
    );
    assert.ok(waitAt >= 0, `${jobId} waits for the preflight`);
    assert.equal(downloadAt, waitAt + 1, `${jobId} downloads right after the preflight succeeded`);
  }
});

// fails without the fix: test-studio checked out with fetch-depth: 0 and lfs: true (29-106 s setup overhead).
test("test-studio checks out shallow without LFS", () => {
  const studio = load(join(workflowsDir, "ci.yml")).jobs["test-studio"];
  assert.ok(studio, "test-studio job must exist");
  const checkout = studio.steps.find((step) => String(step.uses).startsWith("actions/checkout@"));
  assert.ok(checkout, "test-studio must have a checkout step");
  assert.equal(checkout.with?.["fetch-depth"], undefined, "test-studio uses shallow checkout");
  assert.equal(checkout.with?.lfs, undefined, "test-studio skips unused Git LFS fetch");
});

// fails without the fix: preflight restored old Bun caches on main pushes, bloating the saved tarball.
test("preflight omits Bun restore-keys on main pushes so saved caches do not accumulate stale packages", () => {
  const steps = load(join(root, ".github", "actions", "preflight", "action.yml")).runs.steps;
  const restores = steps.filter(
    (step) =>
      step.uses?.startsWith("actions/cache/restore@") &&
      String(step.with?.path ?? "").includes(".bun/install/cache"),
  );
  const isMainPush = /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/;
  const mainRestore = restores.find(
    (step) => isMainPush.test(String(step.if ?? "")) && !String(step.if ?? "").includes("!"),
  );
  assert.ok(mainRestore, "preflight must have a dedicated main-push Bun cache restore step");
  assert.match(String(mainRestore.with?.key ?? ""), /^bun-v2-/);
  assert.equal(
    mainRestore.with?.["restore-keys"],
    undefined,
    "main-push restore step must omit restore-keys entirely",
  );
  for (const other of restores) {
    if (other === mainRestore) continue;
    assert.match(
      String(other.if ?? ""),
      /!\(github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'\)/,
      "fallback restore step must be excluded on main pushes",
    );
  }
  const save = steps.find(
    (step) =>
      step.uses?.startsWith("actions/cache/save@") &&
      String(step.with?.path ?? "").includes(".bun/install/cache"),
  );
  assert.ok(save, "preflight must save Bun cache");
  assert.equal(save.with?.key, `\${{ steps.${mainRestore.id}.outputs.cache-primary-key }}`);
  assert.match(
    String(save.if ?? ""),
    new RegExp(`steps\\.${mainRestore.id}\\.outputs\\.cache-hit != 'true'`),
  );
});

// fails without the fix: removing the Buildx builder at the end of the job held the regression image build ~20 s.
test("the BuildKit builder skips its end-of-job removal, which only GitHub-hosted callers may skip", () => {
  const steps = load(join(root, ".github", "actions", "buildkit-builder", "action.yml")).runs.steps;
  const buildx = steps.find((step) => String(step.uses).startsWith("docker/setup-buildx-action@"));
  assert.equal(buildx.with.cleanup, false);
  const callers = workflows.flatMap(({ file, doc }) =>
    Object.entries(doc.jobs ?? {})
      .filter(([, job]) =>
        (job.steps ?? []).some((step) => step.uses === "./.github/actions/buildkit-builder"),
      )
      .map(([name, job]) => ({ id: `${file} ${name}`, runsOn: job["runs-on"] })),
  );
  assert.ok(callers.length > 0);
  for (const { id, runsOn } of callers)
    assert.match(String(runsOn), /^(ubuntu|windows|macos)-/, `${id} runs on a discarded runner`);
});

// fails without the fix: ci.yml downloaded all 224 LFS files (650 MB), mostly output goldens.
test("ci.yml skips full LFS checkouts everywhere and pulls only needed Engine and Producer fixtures", () => {
  const jobs = load(join(workflowsDir, "ci.yml")).jobs;
  const fullLfsJobs = Object.entries(jobs)
    .filter(([, job]) =>
      (job.steps ?? []).some(
        (step) =>
          String(step.uses ?? "").startsWith("actions/checkout@") && step.with?.lfs === true,
      ),
    )
    .map(([name]) => name);
  assert.deepEqual(fullLfsJobs, [], "no ci.yml job may download all 224 LFS files on checkout");

  const lfsPullCommand = (jobName) =>
    jobs[jobName].steps.find((step) => String(step.run ?? "").includes("git lfs pull"))?.run ?? "";
  assert.match(
    lfsPullCommand("test-engine"),
    /--include="packages\/producer\/tests\/hdr-regression\/src\/hdr-photo-pq\.png"/,
  );
  const producerPull = lfsPullCommand("producer-source-tests");
  assert.match(producerPull, /--include="packages\/producer\/tests\/\*\*"/);
  assert.match(producerPull, /--exclude="packages\/producer\/tests\/\*\*\/output\/\*\*"/);
});

// fails without the fix: test-cli ran 3 shards (322-338 s) and dominated the CI critical path.
test("ci.yml shards test-cli 4-way so CLI tests stay off the CI critical path", () => {
  const job = load(join(workflowsDir, "ci.yml")).jobs["test-cli"];
  assert.deepEqual(job.strategy.matrix.shard, [1, 2, 3, 4]);
  assert.match(String(job.name ?? ""), /\/4\)$/);
  const runStep = job.steps.find((step) =>
    String(step.run ?? "").includes("bun run --filter '@hyperframes/cli' test"),
  );
  assert.ok(runStep, "test-cli must run @hyperframes/cli tests");
  assert.match(String(runStep.run ?? ""), /--shard=\$\{\{ matrix\.shard \}\}\/4/);
});

// fails without the fix: each Windows job spent 15-40 s updating Defender's signatures before checking out.
test("Windows jobs update Defender's signatures during setup and finish before the tests", () => {
  const jobs = load(join(workflowsDir, "windows-render.yml")).jobs;
  for (const jobId of ["render-windows", "test-windows-lane"]) {
    const names = jobs[jobId].steps.map((step) => step.name);
    const start = jobs[jobId].steps.find((step) => String(step.run).includes("Update-MpSignature"));
    assert.match(
      String(start.run),
      /Win32_Process -MethodName Create/,
      `${jobId} starts the update outside the step`,
    );
    assert.equal(
      names.indexOf("Wait for Defender's signature update before the tests"),
      names.indexOf("Install dependencies") + 1,
      `${jobId} waits for the update right after installing, before any test step`,
    );
  }
});

// fails without the fix: the npx shim job ran with scanning on, and a PowerShell test ran past its 20 s limit.
test("the Windows CLI shards and the npx shim job turn off Defender's scanning first", () => {
  const jobs = {
    ...load(join(workflowsDir, "windows-render.yml")).jobs,
    ...load(join(workflowsDir, "ci.yml")).jobs,
  };
  for (const [jobId, onlyIf] of [
    ["test-windows-lane", undefined],
    ["cli-npx-shim", "runner.os == 'Windows'"],
  ]) {
    const [first] = jobs[jobId].steps;
    assert.match(String(first.run), /^Set-MpPreference -DisableRealtimeMonitoring \$true$/m, jobId);
    assert.equal(first.if, onlyIf, jobId);
  }
});

// fails without the fix: 8 Windows jobs downloaded all 224 LFS files and core ran player+shader-transitions.
test("windows-render skips full LFS checkouts, pulls only Engine's HDR PNG, and keeps core lane on core alone", () => {
  const jobs = load(join(workflowsDir, "windows-render.yml")).jobs;
  for (const jobName of ["render-windows", "test-windows-lane"]) {
    const checkout = jobs[jobName].steps.find((step) =>
      String(step.uses).startsWith("actions/checkout@"),
    );
    assert.ok(checkout, `${jobName} must check out the repository`);
    assert.equal(checkout.with?.lfs, undefined, `${jobName} must not download all LFS objects`);
  }
  const lfsPull = jobs["test-windows-lane"].steps.find((step) =>
    String(step.run ?? "").includes("git lfs pull"),
  );
  assert.ok(lfsPull, "test-windows-lane must selectively pull Engine's single HDR PNG");
  assert.match(String(lfsPull.if ?? ""), /@hyperframes\/engine/);
  assert.match(
    String(lfsPull.run ?? ""),
    /--include="packages\/producer\/tests\/hdr-regression\/src\/hdr-photo-pq\.png"/,
  );

  const lanes = jobs["test-windows-lane"].strategy.matrix.include;
  const coreLane = lanes.find((entry) => entry.lane === "core");
  assert.equal(coreLane.packages, "--filter @hyperframes/core");
  const allPackages = lanes
    .map((entry) => `${entry.packages ?? ""} ${entry.extra_packages ?? ""}`)
    .join(" ");
  assert.match(allPackages, /@hyperframes\/player/);
  assert.match(allPackages, /@hyperframes\/shader-transitions/);
  const extraStep = jobs["test-windows-lane"].steps.find((step) =>
    String(step.if ?? "").includes("matrix.extra_packages"),
  );
  assert.ok(
    extraStep,
    "test-windows-lane must run matrix.extra_packages under run-with-deadline.ps1",
  );
  assert.match(String(extraStep.run ?? ""), /run-with-deadline\.ps1/);
});

// fails without the fix: player-safari ran all 9 heavy films serially (~17.5m) and rebuilt dist on macOS.
test("player-safari builds player dist once on Linux and retains it across the rerun window", () => {
  const doc = load(join(workflowsDir, "player-safari.yml"));
  const changes = doc.jobs.changes;
  assert.equal(changes["runs-on"], "ubuntu-latest");
  assert.ok(
    changes.steps.some((step) => String(step.run || "").includes("@hyperframes/player")),
    "changes job must build player dist once on Ubuntu",
  );
  const uploadDist = changes.steps.find((step) => step.with?.name === "player-safari-dist");
  assert.ok(uploadDist, "changes job must upload player-safari-dist artifact");
  assert.ok(
    Number(uploadDist.with["retention-days"]) >= 30,
    "player-safari-dist retention-days must cover GitHub's 30-day rerun window",
  );
});

test("player-safari shards heavy films 3-way with 45m budget, media cache, and attempt-scoped artifacts", () => {
  const doc = load(join(workflowsDir, "player-safari.yml"));
  const heavy = doc.jobs["heavy-films"];
  assert.equal(heavy["timeout-minutes"], 45, "heavy-films keeps its 45-minute repeat budget");
  assert.match(String(heavy.strategy.matrix.shard), /needs\.changes\.outputs\.shards/);
  assert.equal(heavy.strategy["fail-fast"], false);
  assert.ok(
    heavy.steps.some((step) => step.with?.name === "player-safari-dist"),
    "heavy-films must reuse the Linux-built player-safari-dist artifact",
  );
  assert.equal(
    heavy.steps.some((step) =>
      String(step.run || "").includes("bun run --filter @hyperframes/player build"),
    ),
    false,
    "heavy-films must not rebuild player dist on macOS",
  );
  const mediaSteps = heavy.steps.filter((step) =>
    String(step.with?.path || "").includes("fixtures/_media"),
  );
  const mediaSave = mediaSteps.find((step) =>
    String(step.uses || "").startsWith("actions/cache/save@"),
  );
  assert.equal(
    mediaSteps.length,
    2,
    "heavy-films must restore and save generated heavy media cache",
  );
  assert.match(String(mediaSave.if), /github\.event_name == 'schedule'/);
  assert.match(String(mediaSave.if), /matrix\.shard == 1/);
  const uploadResults = heavy.steps.find((step) =>
    String(step.with?.name || "").startsWith("player-safari-heavy-films-"),
  );
  assert.match(String(uploadResults.with.name), /github\.run_attempt/);
  assert.ok(
    heavy.steps.some((step) => String(step.run || "").includes("--shard")),
    "heavy-films must pass --shard to tests/perf/browsers/run.ts",
  );
});

// fails without the fix: studio build ran vite build (~61s) and tsup (~41s) serially instead of in parallel.
test("studio build stages vite app and tsup library builds concurrently before publishing dist", async () => {
  const studioPkg = JSON.parse(readFileSync(join(root, "packages/studio/package.json"), "utf8"));
  assert.equal(studioPkg.scripts.build, "node scripts/build.mjs");
  assert.match(String(studioPkg.scripts["build:app"] ?? ""), /vite build.*--emptyOutDir=false/);
  assert.equal(studioPkg.scripts["build:lib"], "tsup");

  const { BUILD_SCRIPTS, runStudioBuild } = await import("../packages/studio/scripts/build.mjs");
  assert.deepEqual(BUILD_SCRIPTS, ["build:app", "build:lib"]);

  const scratch = mkdtempSync(join(tmpdir(), "hf-studio-build-"));
  const distDir = join(scratch, "dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, "stale.txt"), "old");
  let inFlight = 0;
  let maxInFlight = 0;
  try {
    await runStudioBuild({
      distDir,
      runScript: async (script, outDir) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        writeFileSync(join(outDir, script === "build:app" ? "index.html" : "index.js"), script);
        inFlight -= 1;
        return { stdout: "", stderr: "" };
      },
    });
    assert.equal(maxInFlight, 2, "build:app and build:lib must run concurrently");
    assert.equal(readFileSync(join(distDir, "index.html"), "utf8"), "build:app");
    assert.equal(readFileSync(join(distDir, "index.js"), "utf8"), "build:lib");
    assert.equal(
      existsSync(join(distDir, "stale.txt")),
      false,
      "published dist must drop stale files",
    );
    assert.deepEqual(readdirSync(scratch), ["dist"], "staging directories must be cleaned up");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// fails without the fix: an early Vite failure removed the prior dist/index.html and left partial output.
test("studio build preserves prior dist and cleans staging when either branch fails", async () => {
  const { runStudioBuild } = await import("../packages/studio/scripts/build.mjs");
  const scratch = mkdtempSync(join(tmpdir(), "hf-studio-build-fail-"));
  const distDir = join(scratch, "dist");
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, "index.html"), "working-app");
  let settledOther = false;
  try {
    await assert.rejects(
      runStudioBuild({
        distDir,
        runScript: async (script, outDir) => {
          if (script === "build:app") throw new Error("vite boom");
          await new Promise((resolve) => setTimeout(resolve, 15));
          writeFileSync(join(outDir, "index.d.ts"), "partial");
          settledOther = true;
          return { stdout: "", stderr: "" };
        },
      }),
      /vite boom/,
    );
    assert.equal(settledOther, true, "runStudioBuild must wait for sibling script to settle");
    assert.equal(readFileSync(join(distDir, "index.html"), "utf8"), "working-app");
    assert.equal(existsSync(join(distDir, "index.d.ts")), false);
    assert.deepEqual(readdirSync(scratch), ["dist"], "failed build must clean staging directories");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

const auditJob = load(join(workflowsDir, "ci.yml")).jobs.fallow;
const auditScript = "scripts/ci/fallow-audit.sh";

test("the audit keeps full history and reserves time after checkout", () => {
  const checkout = auditJob.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
  assert.equal(checkout.with["fetch-depth"], 0);
  assert.equal(checkout.with.filter, undefined);
  assert.equal(checkout.with["sparse-checkout"], undefined);
  assert.ok(checkout["timeout-minutes"] > 5);
  assert.ok(checkout["timeout-minutes"] < auditJob["timeout-minutes"]);
});

test("local commits and CI use the same audit", () => {
  const hook = load(join(root, "lefthook.yml"))["pre-commit"].jobs.find(
    (step) => step.name === "fallow",
  );
  assert.ok(hook.run.includes(auditScript));
  assert.ok(auditJob.steps.find((step) => step.id === "audit").run.includes(auditScript));
});

test(
  "an audit removes only its own cache and preserves findings",
  { skip: process.platform === "win32" },
  (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "audit test "));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const bin = join(cwd, "node_modules/.bin");
    mkdirSync(bin, { recursive: true });
    const tmp = join(cwd, "tmp");
    const sibling = "fallow-audit-base-cache-other";
    mkdirSync(join(tmp, sibling), { recursive: true });
    const sentinel = join(tmp, sibling, "active");
    writeFileSync(sentinel, "running");
    writeFileSync(
      join(bin, "fallow"),
      '#!/bin/sh\nmkdir "$TMPDIR/fallow-audit-base-cache-test" || exit 9\necho "$@"\nexit "$RESULT"\n',
      { mode: 0o755 },
    );
    for (const status of [0, 7]) {
      const result = spawnSync("bash", [join(root, auditScript), "--format", "pr-comment-github"], {
        cwd,
        encoding: "utf8",
        env: { ...process.env, TMPDIR: tmp, RESULT: String(status) },
      });
      assert.equal(result.status, status, result.stderr);
      assert.equal(
        result.stdout.trim(),
        "audit --base origin/main --fail-on-issues --format pr-comment-github",
      );
      assert.deepEqual(readdirSync(tmp), [sibling]);
      assert.equal(readFileSync(sentinel, "utf8"), "running");
    }
  },
);
