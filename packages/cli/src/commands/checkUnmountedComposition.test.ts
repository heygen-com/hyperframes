import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runCommand } from "citty";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../telemetry/events.js", () => ({
  trackCheckReport: vi.fn(),
  trackCommandFailure: vi.fn(),
}));

import { checkAuditDriver } from "./check.test-helpers.js";
import { createCheckCommand, resolveCheckProject } from "./check.js";
import { consumeCommandResult } from "../utils/commandResult.js";
import { runAuditGrid, runCheckPipeline } from "../utils/checkPipeline.js";
import { lintProject } from "../utils/lintProject.js";
import type { CheckDependencies, CheckFinding } from "../utils/checkTypes.js";
import type { ProjectDir } from "../utils/project.js";

const scene = (id: string, body = "") => `<html><body>
  <div data-composition-id="${id}" data-width="1920" data-height="1080" data-start="0" data-duration="5">${body}</div>
  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script>window.__timelines = window.__timelines || {}; window.__timelines["${id}"] = gsap.timeline({ paused: true });</script>
</body></html>`;
const host = (id: string, src: string) =>
  `<div data-composition-id="${id}" data-composition-src="${src}" data-start="0" data-duration="5"></div>`;
const noTimeline =
  '<div data-composition-id="unused"><section data-composition-id="bare"></section></div>';

let dirs: string[] = [];
afterEach(() => {
  extraLintWarning = false;
  consumeCommandResult();
  vi.restoreAllMocks();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs = [];
});

function project(files: Record<string, string>): ProjectDir {
  const dir = mkdtempSync(join(tmpdir(), "hf-check-unmounted-"));
  dirs.push(dir);
  for (const [file, html] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), html);
  }
  return { dir, name: "project", indexPath: join(dir, "index.html") };
}

const dependencies: CheckDependencies = {
  lintProject: (dir, options, entry) => lintProject(dir, entry, {}, options),
  resolveMotionSpec: () => ({ kind: "none" }),
  runBrowserCheck: (_project, options, motion) => runAuditGrid(checkAuditDriver(), options, motion),
  writeSnapshot: async () => "",
  captureFindingCrops: async () => [],
  captureFindingFrames: async () => ({ written: [], inspected: [] }),
  collectMedia: async () => ({ videos: [], images: [], audios: [], html: "" }),
  inspectHdrAutoPromotion: async () => null,
  inspectAudio: async () => [],
};

let extraLintWarning = false;

async function check(
  target: ProjectDir,
  flags: string[] = [],
  runBrowserCheck = dependencies.runBrowserCheck,
) {
  vi.restoreAllMocks();
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await runCommand(
    createCheckCommand({
      resolveProject: () => target,
      runPipeline: (resolved, options) =>
        runCheckPipeline(resolved, options, {
          ...dependencies,
          runBrowserCheck,
          lintProject: async (dir, lintOptions, entry) => {
            const result = await dependencies.lintProject(dir, lintOptions, entry);
            if (!extraLintWarning) return result;
            const [first, ...rest] = result.results;
            if (!first) return result;
            const warning = {
              code: "ordinary_lint_warning",
              severity: "warning" as const,
              message: "An ordinary lint warning.",
            };
            const findings = [...first.result.findings, warning];
            return {
              ...result,
              results: [{ ...first, result: { ...first.result, findings } }, ...rest],
            };
          },
        }),
      prepareMedia: async () => [],
      withMeta: (value) => value,
    }),
    { rawArgs: ["--no-cache", "--no-contrast", "--no-craft", ...flags] },
  );
  const printed = log.mock.calls.map((call) => call.join(" ")).join("\n");
  return { printed, exitCode: consumeCommandResult().exitCode };
}

async function lintFindings(target: ProjectDir, flags: string[] = []): Promise<CheckFinding[]> {
  const { printed } = await check(target, ["--json", ...flags]);
  return JSON.parse(printed).lint.findings;
}

const unmountedCodes = (findings: CheckFinding[]) =>
  findings.filter((finding) => finding.code === "composition_unmounted");

describe("check on compositions index.html does not mount", () => {
  it.each([
    ["cafe\u0301", "café"],
    ["café", "cafe\u0301"],
  ])("matches %s on disk to a successful load of %s", async (file, reference) => {
    const src = `compositions/${reference}.html`;
    const target = project({
      "index.html": scene("main", host("used", src)),
      [`compositions/${file}.html`]: scene("used"),
    });
    const { printed } = await check(target, ["--json"], async (project, options, motion) => ({
      ...(await dependencies.runBrowserCheck(project, options, motion)),
      loadedCompositions: [src],
    }));
    expect(unmountedCodes(JSON.parse(printed).lint.findings)).toEqual([]);
  });

  it.each(["timeout", "skipped", "partial"])(
    "keeps static warnings on a %s browser pass",
    async (state) => {
      const target = project({
        "index.html": scene("main", host("used", "compositions/used.html")),
        "compositions/used.html": scene("used"),
        "compositions/spare.html": scene("spare"),
      });
      const { printed } = await check(
        target,
        ["--json"],
        async (project, options, motion, deadline) => {
          const loadedCompositions = ["compositions/spare.html"];
          if (state === "partial") {
            deadline?.keepPartial(() => ({ loadedCompositions }));
            throw new Error("Browser timed out");
          }
          const browser = await dependencies.runBrowserCheck(project, options, motion);
          return {
            ...browser,
            loadedCompositions,
            skipped: state === "skipped",
            renderReadyTimedOut: state === "timeout",
          };
        },
      );
      expect(unmountedCodes(JSON.parse(printed).lint.findings).map((f) => f.sourceFile)).toEqual([
        "compositions/spare.html",
      ]);
    },
  );

  it("reports each one as a warning naming the file in --json", async () => {
    const target = project({
      "index.html": scene("main", host("used", "compositions/used.html")),
      "compositions/used.html": scene("used"),
      "compositions/ch01.html": scene("ch01"),
      "compositions/drafts/ch02.html": scene("ch02"),
    });

    expect(unmountedCodes(await lintFindings(target))).toEqual([
      expect.objectContaining({
        severity: "warning",
        message:
          "compositions/ch01.html is not mounted from index.html, so it is not in the video.",
        sourceFile: "compositions/ch01.html",
      }),
      expect.objectContaining({
        severity: "warning",
        message:
          "compositions/drafts/ch02.html is not mounted from index.html, so it is not in the video.",
        sourceFile: "compositions/drafts/ch02.html",
      }),
    ]);
  });

  it("reports none when every composition is mounted, directly or through a mounted one", async () => {
    const target = project({
      "index.html": scene("main", host("outer", "compositions/outer.html")),
      "compositions/outer.html": scene("outer", host("inner", "compositions/inner.html")),
      "compositions/inner.html": scene("inner"),
    });

    expect(unmountedCodes(await lintFindings(target))).toEqual([]);
  });

  it("checks the selected page when an unused scene exceeds the bundle limit", async () => {
    const target = project({
      "index.html": scene("wide"),
      "index.9x16.html": scene("tall"),
      "compositions/draft.html": scene("draft") + " ".repeat(16 * 1024 * 1024),
    });
    const browser = vi.fn(dependencies.runBrowserCheck);
    const { printed } = await check(
      resolveCheckProject(join(target.dir, "index.9x16.html")),
      ["--json"],
      browser,
    );
    expect(unmountedCodes(JSON.parse(printed).lint.findings)).toMatchObject([
      { code: "composition_unmounted", severity: "warning", sourceFile: "compositions/draft.html" },
    ]);
    expect(browser).toHaveBeenCalledOnce();
  });

  it("prints the finding and passes, with --strict too", async () => {
    const target = project({
      "index.html": scene("main"),
      "compositions/ch01.html": scene("ch01"),
    });

    const human = await check(target);
    expect(human.printed).toContain(
      "composition_unmounted: compositions/ch01.html is not mounted from index.html, so it is not in the video.",
    );
    expect(human.exitCode).toBe(0);
    expect((await check(target, ["--strict"])).exitCode).toBe(0);
  });

  it("exempts only its own warning from --strict", async () => {
    extraLintWarning = true;
    const target = project({
      "index.html": scene("main"),
      "compositions/ch01.html": scene("ch01"),
    });

    expect((await check(target)).exitCode).toBe(0);
    expect((await check(target, ["--strict"])).exitCode).toBe(1);
  });

  it("still lints them with --include-unmounted", async () => {
    const target = project({
      "index.html": scene("main"),
      "compositions/unused.html": noTimeline,
    });

    const leftOut = await lintFindings(target);
    expect(leftOut.map((finding) => finding.code)).toEqual(["composition_unmounted"]);

    const included = await lintFindings(target, ["--include-unmounted"]);
    expect(unmountedCodes(included)).toEqual([]);
    expect(included.map((finding) => finding.sourceFile)).toEqual([
      expect.stringMatching(/compositions[\\/]unused\.html$/),
    ]);
  });
});
