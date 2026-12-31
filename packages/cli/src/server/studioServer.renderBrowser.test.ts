import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStudioServer, type StudioServer } from "./studioServer.js";
import { terminalText } from "@hyperframes/core";
import { __resetCanaryCacheForTests } from "../telemetry/canary.js";
import { addOwnProject } from "../utils/ownProjects.js";

const mocks = vi.hoisted(() => ({
  resolveRenderBrowser: vi.fn(),
  createRenderJob: vi.fn(() => ({ id: "job", perfSummary: undefined })),
  executeRenderJob: vi.fn(async () => {}),
}));

vi.mock("../browser/preflight.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../browser/preflight.js")>()),
  resolveRenderBrowser: mocks.resolveRenderBrowser,
}));

// Under vitest the module is a .ts file, which would take the dev-mode producer load.
vi.mock("../utils/env.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/env.js")>()),
  isDevMode: () => false,
}));

// Not importOriginal: loading the real producer takes longer than a wait timeout on a cold Windows runner.
vi.mock("@hyperframes/producer", () => ({
  createRenderJob: mocks.createRenderJob,
  executeRenderJob: mocks.executeRenderJob,
}));

vi.mock("./studioRenderTelemetry.js", () => ({
  emitStudioRenderComplete: vi.fn(),
  emitStudioRenderError: vi.fn(),
}));

const dirs: string[] = [];
let server: StudioServer | undefined;

afterEach(async () => {
  await server?.shutdown();
  server = undefined;
  delete process.env.PRODUCER_HEADLESS_SHELL_PATH;
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function startStudioRender(
  extra: Record<string, unknown> = {},
  receivedFiles?: string[],
  entry = `<div data-composition-src="scene.html"></div>`,
) {
  const dir = mkdtempSync(join(tmpdir(), "hf-studio-render-browser-"));
  dirs.push(dir);
  writeFileSync(join(dir, "index.html"), entry);
  writeFileSync(join(dir, "scene.html"), "<div></div>");
  writeFileSync(join(dir, "other.html"), "<div></div>");
  if (receivedFiles) {
    mkdirSync(join(dir, ".hyperframes"));
    writeFileSync(
      join(dir, ".hyperframes", "received-files.json"),
      JSON.stringify({ files: receivedFiles }),
    );
  }
  server = createStudioServer({ projectDir: dir });
  return server.adapter.startRender({
    project: { dir, id: "p", title: "p" },
    outputPath: join(dir, "out.mp4"),
    format: "mp4",
    fps: { num: 30, den: 1 },
    quality: "draft",
    jobId: "job",
    ...extra,
  } as never);
}

describe("Studio render browser resolution", () => {
  it("refuses the render with the resolver's message instead of continuing without a browser", async () => {
    mocks.resolveRenderBrowser.mockRejectedValue(
      new Error("Chrome not found Chrome Headless Shell is required for local rendering."),
    );

    const state = startStudioRender();
    await vi.waitFor(() => expect(state.status).toBe("failed"), { timeout: 10_000 });

    expect(state.error).toBe(
      "Chrome not found Chrome Headless Shell is required for local rendering.",
    );
    expect(mocks.createRenderJob).not.toHaveBeenCalled();
  });

  it("hands the resolved browser to the producer before the job is created", async () => {
    mocks.resolveRenderBrowser.mockResolvedValue({
      executablePath: "/opt/chrome",
      source: "cache",
    });

    startStudioRender();
    await vi.waitFor(() => expect(mocks.createRenderJob).toHaveBeenCalledTimes(1), {
      timeout: 10_000,
    });

    expect(process.env.PRODUCER_HEADLESS_SHELL_PATH).toBe("/opt/chrome");
  });
});

describe("Studio render GPU encoding", () => {
  it("creates the job with useGpu when the request asks for GPU encoding", async () => {
    mocks.resolveRenderBrowser.mockResolvedValue({
      executablePath: "/opt/chrome",
      source: "cache",
    });

    startStudioRender({ useGpu: true });
    await vi.waitFor(() => expect(mocks.createRenderJob).toHaveBeenCalledTimes(1), {
      timeout: 10_000,
    });

    expect(mocks.createRenderJob).toHaveBeenCalledWith(expect.objectContaining({ useGpu: true }));
  });
});

describe("Studio render sound copies", () => {
  it.each([
    ["on", true],
    ["off", false],
    ["", undefined],
  ])("hands an opted-out install's job only a forced choice: '%s'", async (half, soundCopy) => {
    mocks.resolveRenderBrowser.mockResolvedValue({
      executablePath: "/opt/chrome",
      source: "cache",
    });
    vi.stubEnv("HYPERFRAMES_NO_TELEMETRY", "1");
    vi.stubEnv("HF_CANARY_SOUND_COPY", half);
    __resetCanaryCacheForTests();

    startStudioRender();
    await vi.waitFor(() => expect(mocks.createRenderJob).toHaveBeenCalledTimes(1), {
      timeout: 10_000,
    });

    expect(mocks.createRenderJob).toHaveBeenCalledWith(expect.objectContaining({ soundCopy }));
  });
});

describe("Studio render motion blur", () => {
  it("hands the route's pageMotionBlur to the job", async () => {
    mocks.resolveRenderBrowser.mockResolvedValue({
      executablePath: "/opt/chrome",
      source: "cache",
    });

    startStudioRender({ pageMotionBlur: "off" });
    await vi.waitFor(() => expect(mocks.createRenderJob).toHaveBeenCalledTimes(1), {
      timeout: 10_000,
    });

    expect(mocks.createRenderJob).toHaveBeenCalledWith(
      expect.objectContaining({ pageMotionBlur: "off" }),
    );
  });

  it("sends none when the route sent none", async () => {
    mocks.resolveRenderBrowser.mockResolvedValue({
      executablePath: "/opt/chrome",
      source: "cache",
    });

    startStudioRender();
    await vi.waitFor(() => expect(mocks.createRenderJob).toHaveBeenCalledTimes(1), {
      timeout: 10_000,
    });

    expect(mocks.createRenderJob).not.toHaveBeenCalledWith(
      expect.objectContaining({ pageMotionBlur: expect.anything() }),
    );
  });
});

describe("Studio render of a received composition", () => {
  it.each([
    { name: "a received entry", extra: {}, files: ["index.html"], allowed: false },
    {
      name: "a received composition picked to render",
      extra: { composition: "scene.html" },
      files: ["scene.html"],
      allowed: false,
    },
    {
      name: "the person's own entry playing a received composition",
      extra: {},
      files: ["scene.html"],
      allowed: false,
    },
    {
      name: "a record listing a file the render never opens",
      extra: {},
      files: ["other.html"],
      allowed: false,
    },
    { name: "a record listing no files", extra: {}, files: [], allowed: false },
  ])("brings in outside files for $name: $allowed", async ({ extra, files, allowed }) => {
    mocks.resolveRenderBrowser.mockResolvedValue({
      executablePath: "/opt/chrome",
      source: "cache",
    });

    startStudioRender(extra, files);
    await vi.waitFor(() => expect(mocks.createRenderJob).toHaveBeenCalledTimes(1), {
      timeout: 10_000,
    });

    expect(mocks.createRenderJob).toHaveBeenCalledWith(
      expect.objectContaining({ allowOutsideProjectAssets: allowed }),
    );
  });

  it("leaves out the outside files of a folder with no record until it is the person's own", async () => {
    mocks.resolveRenderBrowser.mockResolvedValue({
      executablePath: "/opt/chrome",
      source: "cache",
    });
    const root = mkdtempSync(join(tmpdir(), "hf-studio-render-own-"));
    dirs.push(root);
    vi.stubEnv("HYPERFRAMES_CONFIG_DIR", join(root, "config"));
    const dir = join(root, "downloaded");
    mkdirSync(dir);
    mkdirSync(join(root, "outside"));
    writeFileSync(join(root, "outside", "photo.png"), "png");
    writeFileSync(join(dir, "index.html"), `<img src="../outside/photo.png">`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { app } = (server = createStudioServer({ projectDir: dir, projectName: "film" }));
    const render = async () => {
      mocks.createRenderJob.mockClear();
      const answer = await app.request("/api/projects/film/render", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ format: "mp4" }),
      });
      expect(answer.status).toBe(200);
      await vi.waitFor(() => expect(mocks.createRenderJob).toHaveBeenCalledTimes(1), {
        timeout: 10_000,
      });
    };

    await render();
    expect(mocks.createRenderJob).toHaveBeenCalledWith(
      expect.objectContaining({ allowOutsideProjectAssets: false }),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("../outside/photo.png"));

    warn.mockClear();
    expect(addOwnProject(dir)).toBe(true);
    await render();
    expect(mocks.createRenderJob).toHaveBeenCalledWith(
      expect.objectContaining({ allowOutsideProjectAssets: true }),
    );
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("../outside/photo.png"));
    warn.mockRestore();
  });

  it("logs the references it leaves out without their control characters", async () => {
    mocks.resolveRenderBrowser.mockResolvedValue({
      executablePath: "/opt/chrome",
      source: "cache",
    });
    const outside = mkdtempSync(join(tmpdir(), "hf-studio-render-outside-"));
    dirs.push(outside);
    writeFileSync(join(outside, "pic.png"), "png");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    startStudioRender({}, ["index.html"], `<img src="${outside}/pic.png?\u001b[2K\u001b[1A">`);
    await vi.waitFor(() => expect(mocks.createRenderJob).toHaveBeenCalledTimes(1), {
      timeout: 10_000,
    });

    const lines = warn.mock.calls
      .map(([line]) => String(line))
      .filter((l) => l.includes("/pic.png"));
    warn.mockRestore();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("/pic.png?\\x1b[2K\\x1b[1A");
    expect(lines[0]).toBe(terminalText(lines[0]!));
  });
});
