import { runCommand } from "citty";
import { afterEach, expect, it, vi } from "vitest";
import { createCheckCommand } from "./check.js";
import {
  runCheckPipeline,
  type CheckDependencies,
  type CheckFinding,
} from "../utils/checkPipeline.js";
import { registerRootExitRequester } from "../utils/commandResult.js";

vi.mock("../telemetry/events.js", () => ({
  trackCheckReport: vi.fn(),
  trackCommandFailure: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

it("SIGTERM prints the report so far, then exits 143", async () => {
  const project = { dir: "/project", name: "project", indexPath: "/project/index.html" };
  let started!: () => void;
  const reachedBrowser = new Promise<void>((resolve) => {
    started = resolve;
  });
  const deps: CheckDependencies = {
    lintProject: async () => ({ results: [], totalErrors: 0, totalWarnings: 0, totalInfos: 0 }),
    resolveMotionSpec: () => ({ kind: "none" }),
    runBrowserCheck: () => {
      started();
      return new Promise<never>(() => undefined);
    },
    writeSnapshot: vi.fn(),
    captureFindingCrops: vi.fn(),
    collectMedia: async () => ({ videos: [], images: [], audios: [], html: "" }),
    inspectAudio: async () => [],
  };
  const order: string[] = [];
  registerRootExitRequester((code) => order.push(`exit ${code}`));
  const log = vi.spyOn(console, "log").mockImplementation((line) => {
    order.push(`print ${String(line).slice(0, 1)}`);
  });
  const command = createCheckCommand({
    resolveProject: () => project,
    runPipeline: (project, options) => runCheckPipeline(project, options, deps),
    prepareMedia: vi.fn(async () => []),
    withMeta: (value) => value,
  });

  const running = runCommand(command, { rawArgs: ["--json"] });
  await reachedBrowser;
  process.emit("SIGTERM");
  await running;
  await vi.waitFor(() => expect(order).toContain("exit 143"));

  const report = JSON.parse(String(log.mock.calls[0]?.[0]));
  expect(report.ok).toBe(false);
  expect(report.runtime.findings.map((finding: CheckFinding) => finding.message)).toContain(
    "Check stopped before finishing (SIGTERM).",
  );
  expect(order).toEqual(["print {", "exit 143"]);
});
