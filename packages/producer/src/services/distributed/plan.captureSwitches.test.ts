import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "@hyperframes/engine";
import { plan } from "./plan.js";
import { chunkEngineConfig } from "./renderChunk.js";

// One second of plain text keeps the probe stage from launching Chrome.
const FIXTURE_HTML = `<!doctype html>
<html>
<body>
  <div data-composition-id="root" data-width="320" data-height="240" data-duration="1">
    <p>capture switches fixture</p>
  </div>
</body>
</html>`;

let runRoot: string;

beforeAll(() => {
  runRoot = mkdtempSync(join(tmpdir(), "hf-plan-switches-"));
});

afterAll(() => {
  rmSync(runRoot, { recursive: true, force: true });
});

describe("plan() and explicit capture switches", () => {
  it("locks the controller's explicit capture switches for the chunk workers", async () => {
    const dir = join(runRoot, "capture-switches");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), FIXTURE_HTML, "utf-8");
    const planDir = join(runRoot, "capture-switches-plan");
    const engineConfig = { ...resolveConfig(), captureOverrides: { seekOffsetFraction: 0.2 } };
    await plan(dir, { fps: 30, width: 320, height: 240, format: "mp4", engineConfig }, planDir);
    const meta = JSON.parse(readFileSync(join(planDir, "meta", "encoder.json"), "utf-8"));
    expect(meta.capturePlan.captureOverrides).toEqual({
      seekOffsetFraction: 0.2,
      verifyMinDb: 32,
      strictBoundarySeek: false,
      seekStep: 1 / 120,
    });
  }, 60_000);

  it("locks the default seek policy when the controller names none, so a worker's environment can't change it", async () => {
    const dir = join(runRoot, "capture-defaults");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), FIXTURE_HTML, "utf-8");
    const planDir = join(runRoot, "capture-defaults-plan");
    const engineConfig = { ...resolveConfig(), captureOverrides: undefined };
    await plan(dir, { fps: 30, width: 320, height: 240, format: "mp4", engineConfig }, planDir);
    const meta = JSON.parse(readFileSync(join(planDir, "meta", "encoder.json"), "utf-8"));
    const before = process.env.PRODUCER_RUNTIME_RENDER_SEEK_MODE;
    process.env.PRODUCER_RUNTIME_RENDER_SEEK_MODE = "strict-boundary";
    try {
      expect(chunkEngineConfig(meta, resolveConfig()).captureOverrides).toMatchObject({
        strictBoundarySeek: false,
        seekStep: 1 / 120,
        seekOffsetFraction: 0.5,
        verifyMinDb: 32,
      });
    } finally {
      if (before === undefined) delete process.env.PRODUCER_RUNTIME_RENDER_SEEK_MODE;
      else process.env.PRODUCER_RUNTIME_RENDER_SEEK_MODE = before;
    }
  }, 60_000);

  it("locks the controller's drawElement decision, so a worker that opts in captures the same way", async () => {
    const dir = join(runRoot, "drawelement-lock");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), FIXTURE_HTML, "utf-8");
    const planDir = join(runRoot, "drawelement-lock-plan");
    const engineConfig = { ...resolveConfig(), useDrawElement: false };
    await plan(
      dir,
      { fps: 30, width: 320, height: 240, format: "png-sequence", engineConfig },
      planDir,
    );
    const meta = JSON.parse(readFileSync(join(planDir, "meta", "encoder.json"), "utf-8"));
    const before = process.env.PRODUCER_EXPERIMENTAL_FAST_CAPTURE;
    process.env.PRODUCER_EXPERIMENTAL_FAST_CAPTURE = "true";
    try {
      const worker = resolveConfig();
      expect(worker.useDrawElement).toBe(true);
      expect(chunkEngineConfig(meta, worker).useDrawElement).toBe(false);
    } finally {
      if (before === undefined) delete process.env.PRODUCER_EXPERIMENTAL_FAST_CAPTURE;
      else process.env.PRODUCER_EXPERIMENTAL_FAST_CAPTURE = before;
    }
  }, 60_000);

  it("sends every capture setting to the chunk workers, so a worker's own dedup can't change a chunk", async () => {
    const dir = join(runRoot, "dedup-lock");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), FIXTURE_HTML, "utf-8");
    const planDir = join(runRoot, "dedup-lock-plan");
    const engineConfig = { ...resolveConfig(), staticFrameDedup: false };
    await plan(dir, { fps: 30, width: 320, height: 240, format: "mp4", engineConfig }, planDir);
    const meta = JSON.parse(readFileSync(join(planDir, "meta", "encoder.json"), "utf-8"));
    const worker = { ...resolveConfig(), staticFrameDedup: true, chromePath: "/worker/chrome" };
    const chunk = chunkEngineConfig(meta, worker);
    expect(chunk.staticFrameDedup).toBe(false);
    expect(chunk.chromePath).toBe("/worker/chrome");
  }, 60_000);
});
