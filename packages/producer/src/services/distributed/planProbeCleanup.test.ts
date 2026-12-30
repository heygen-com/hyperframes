import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    closeCaptureSession: vi.fn(async () => {}),
    closeFileServerSafely: vi.fn(() => {}),
    runProbeStage: vi.fn(),
  },
}));

vi.mock("@hyperframes/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/engine")>()),
  closeCaptureSession: mocks.closeCaptureSession,
}));
vi.mock("../fileServer.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fileServer.js")>()),
  closeFileServerSafely: mocks.closeFileServerSafely,
}));
vi.mock("../render/stages/probeStage.js", () => ({
  runProbeStage: mocks.runProbeStage,
}));

import { buildLocalExecutionPlan } from "./plan.js";

const FIXTURE_HTML = `<!doctype html>
<html><body>
  <div data-composition-id="root" data-width="320" data-height="240" data-duration="1">hi</div>
</body></html>`;

const dirs: string[] = [];
const silent = { info() {}, warn() {}, error() {}, debug() {} };

beforeEach(() => {
  mocks.closeCaptureSession.mockClear();
  mocks.closeFileServerSafely.mockClear();
  mocks.runProbeStage.mockReset();
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeProject() {
  const root = mkdtempSync(join(tmpdir(), "hf-plan-probe-cleanup-"));
  dirs.push(root);
  const projectDir = join(root, "project");
  const planDir = join(root, "plan");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "index.html"), FIXTURE_HTML);
  return { projectDir, planDir };
}

describe("plan probe resource cleanup", () => {
  it("closes probeSession and fileServer when validateDistributedDuration rejects an over-limit composition", async () => {
    const { projectDir, planDir } = makeProject();
    const fileServer = { url: "http://127.0.0.1:1234", close: vi.fn() };
    const probeSession = { page: { evaluate: vi.fn() } };
    mocks.runProbeStage.mockResolvedValueOnce({
      compiled: { html: FIXTURE_HTML, assets: [] },
      strictVariablesChecked: false,
      duration: 86_401,
      totalFrames: 86_401 * 30,
      fileServer,
      probeSession,
    });

    await expect(
      buildLocalExecutionPlan(
        projectDir,
        { fps: 30, format: "mp4", quality: "standard", logger: silent },
        planDir,
      ),
    ).rejects.toThrow(/86400|duration|limit|maximum/i);

    expect(mocks.closeFileServerSafely).toHaveBeenCalledWith(
      fileServer,
      "plan",
      expect.objectContaining({ warn: expect.any(Function) }),
    );
    expect(mocks.closeCaptureSession).toHaveBeenCalledWith(probeSession);
  });

  it("closes probeSession and fileServer when logging the probe stage throws immediately after runProbeStage", async () => {
    const { projectDir, planDir } = makeProject();
    const fileServer = { url: "http://127.0.0.1:1235", close: vi.fn() };
    const probeSession = { page: { evaluate: vi.fn() } };
    mocks.runProbeStage.mockResolvedValueOnce({
      compiled: { html: FIXTURE_HTML, assets: [] },
      strictVariablesChecked: false,
      duration: 2,
      totalFrames: 60,
      fileServer,
      probeSession,
    });
    const throwingLog = {
      ...silent,
      info(_message: string, meta?: Record<string, unknown>) {
        if (meta?.stage === "probe") throw new Error("logger sink unavailable");
      },
    };

    await expect(
      buildLocalExecutionPlan(
        projectDir,
        { fps: 30, format: "mp4", quality: "standard", logger: throwingLog },
        planDir,
      ),
    ).rejects.toThrow(/logger sink unavailable/);

    expect(mocks.closeFileServerSafely).toHaveBeenCalledWith(
      fileServer,
      "plan",
      expect.objectContaining({ warn: expect.any(Function) }),
    );
    expect(mocks.closeCaptureSession).toHaveBeenCalledWith(probeSession);
  });
});
