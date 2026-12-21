import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRenderJob as realCreateRenderJob } from "@hyperframes/producer";
import { createStudioServer, type StudioServer } from "./studioServer.js";

const mocks = vi.hoisted(() => ({
  findFFmpeg: vi.fn<() => string | undefined>(() => "/usr/bin/ffmpeg"),
  getFFmpegInstallHint: vi.fn(() => "Install FFmpeg"),
  getFFmpegInstallCommand: vi.fn(() => "brew install ffmpeg"),
  runEnvironmentChecks: vi.fn(async () => ({ outcomes: [{ name: "FFmpeg", ok: true }] })),
  resolveRenderBrowser: vi.fn(async () => ({ executablePath: "/opt/chrome", source: "cache" })),
  executeRenderJob: vi.fn<typeof import("@hyperframes/producer").executeRenderJob>(async () => {}),
}));

vi.mock("../browser/ffmpeg.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../browser/ffmpeg.js")>()),
  findFFmpeg: mocks.findFFmpeg,
  getFFmpegInstallHint: mocks.getFFmpegInstallHint,
  getFFmpegInstallCommand: mocks.getFFmpegInstallCommand,
}));

vi.mock("../browser/preflight.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../browser/preflight.js")>()),
  runEnvironmentChecks: mocks.runEnvironmentChecks,
  resolveRenderBrowser: mocks.resolveRenderBrowser,
}));

vi.mock("../utils/env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/env.js")>()),
  isDevMode: () => false,
}));

vi.mock("@hyperframes/producer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/producer")>()),
  executeRenderJob: mocks.executeRenderJob,
}));

vi.mock("./studioRenderTelemetry.js", () => ({
  emitStudioRenderComplete: vi.fn(),
  emitStudioRenderError: vi.fn(),
}));

const dirs: string[] = [];
let server: StudioServer | undefined;

function missingChunkError(chunk = "src-GLQDXP75.js"): Error {
  return Object.assign(
    new Error(
      `Cannot find module '/tmp/hyperframes/dist/${chunk}' imported from /tmp/hyperframes/dist/studioServer-YTOXAXJZ.js`,
    ),
    { code: "ERR_MODULE_NOT_FOUND" },
  );
}

function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-studio-package-swap-"));
  dirs.push(dir);
  writeFileSync(join(dir, "index.html"), '<div data-composition-id="root"></div>');
  return dir;
}

afterEach(async () => {
  await server?.shutdown();
  server = undefined;
  delete process.env.PRODUCER_HEADLESS_SHELL_PATH;
  vi.clearAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Studio render resilience when the CLI package changes on disk", () => {
  it("resolves the producer at server startup so a later render succeeds even if module loading would fail later", async () => {
    const projectDir = makeProject();
    let calls = 0;
    const loadProducer = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          createRenderJob: realCreateRenderJob,
          executeRenderJob: mocks.executeRenderJob,
        };
      }
      throw missingChunkError();
    });

    server = createStudioServer({ projectDir, projectName: "board", loadProducer });
    await vi.waitFor(() => expect(loadProducer).toHaveBeenCalledTimes(1));

    const res = await server.app.request("/api/projects/board/render", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fps: 24, quality: "draft", telemetryOptOut: true }),
    });
    expect(res.status).toBe(200);

    await vi.waitFor(() => expect(mocks.executeRenderJob).toHaveBeenCalledTimes(1));
    expect(loadProducer).toHaveBeenCalledTimes(1);
  });

  it("tells the user to restart preview and reload Studio when render preflight hits a missing CLI module", async () => {
    const projectDir = makeProject();
    mocks.findFFmpeg.mockImplementationOnce(() => {
      throw missingChunkError("ffmpeg-57CJINUQ.js");
    });

    server = createStudioServer({ projectDir, projectName: "board" });

    const res = await server.app.request("/api/projects/board/render", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fps: 24, quality: "draft", telemetryOptOut: true }),
    });

    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: string; hint?: string };
    const message = `${body.error ?? ""} ${body.hint ?? ""}`;
    expect(message).toMatch(/restart preview/i);
    expect(message).toMatch(/reload studio/i);
  });

  it("tells the user to restart preview and reload Studio when FFmpeg environment check hits a missing CLI module", async () => {
    const projectDir = makeProject();
    mocks.runEnvironmentChecks.mockRejectedValueOnce(missingChunkError("preflight-PWSSKNON.js"));

    server = createStudioServer({ projectDir, projectName: "board" });

    const res = await server.app.request("/api/environment/ffmpeg");

    expect(res.status).toBe(503);
    const body = (await res.json()) as { error?: string; hint?: string };
    const message = `${body.error ?? ""} ${body.hint ?? ""}`;
    expect(message).toMatch(/restart preview/i);
    expect(message).toMatch(/reload studio/i);
  });

  it("tells the user to restart preview and reload Studio when render job startup cannot load the producer", async () => {
    const projectDir = makeProject();
    const loadProducer = vi.fn(async () => {
      throw missingChunkError();
    });

    server = createStudioServer({ projectDir, projectName: "board", loadProducer });

    const state = server.adapter.startRender({
      project: { dir: projectDir, id: "board", title: "board" },
      outputPath: join(projectDir, "out.mp4"),
      format: "mp4",
      fps: { num: 24, den: 1 },
      quality: "draft",
      jobId: "job-missing-producer",
      telemetryOptOut: true,
    });

    await vi.waitFor(() => expect(state.status).toBe("failed"));
    expect(state.error).toMatch(/restart preview/i);
    expect(state.error).toMatch(/reload studio/i);
    expect(state.error).not.toContain("Cannot find module");
  });
});
