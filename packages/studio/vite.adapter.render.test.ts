import {
  waitForRenderCancellation,
  cancelAndVerifyArtifacts,
} from "../../test-utils/renderCancellation";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import { createProjectSignatureCache, createViteAdapter } from "./vite.adapter";

const producer = vi.hoisted(() => ({
  createRenderJob: vi.fn((config: Record<string, unknown>) => ({ config })),
  executeRenderJob: vi.fn(),
}));
vi.mock("@hyperframes/producer", () => producer);
vi.mock("./vite.producer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./vite.producer")>()),
  ensureProducerDist: () => ({ built: false }),
}));

const dirs: string[] = [];
let server: ViteDevServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const RENDER_OUTSIDE_FILES = fileURLToPath(
  new URL("../cli/src/utils/renderOutsideFiles.ts", import.meta.url),
);

type RenderOptions = Parameters<ReturnType<typeof createViteAdapter>["startRender"]>[0];

async function fixture(
  extra: Partial<RenderOptions> = {},
  setup?: (dir: string, configDir: string) => void,
) {
  const dir = mkdtempSync(join(tmpdir(), "hf-vite-gif-"));
  const configDir = mkdtempSync(join(tmpdir(), "hf-vite-config-"));
  dirs.push(dir, configDir);
  vi.stubEnv("HYPERFRAMES_CONFIG_DIR", configDir);
  setup?.(dir, configDir);
  server = await createServer({
    configFile: false,
    // Without this, Vite scans the cwd for entry points in the background, and
    // that scan races the close() in afterEach and logs "Failed to scan for
    // dependencies" errors.
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, watch: null, ws: false },
  });
  // Loads the outside-files rule before the render starts, so a cold load on CI isn't timed by the waits below.
  await server.ssrLoadModule(RENDER_OUTSIDE_FILES);
  const adapter = createViteAdapter(
    dir,
    server,
    createProjectSignatureCache({ compute: () => "test" }),
  );
  const format = extra.format ?? "gif";
  const jobId = extra.jobId ?? "gif-job";
  // A directory format renders to an extensionless path, like the route builds it.
  const outputPath = join(dir, format === "png-sequence" ? jobId : `out.${format}`);
  const state = adapter.startRender({
    project: { id: "demo", dir },
    outputPath,
    format: "gif",
    gifLoop: 3,
    fps: { num: 30, den: 1 },
    quality: "draft",
    jobId,
    ...extra,
  });
  return { dir, state, outputPath, metaPath: join(dir, `${jobId}.meta.json`) };
}

function writeSequence(directory: string, frames: number): void {
  mkdirSync(directory, { recursive: true });
  for (let index = 1; index <= frames; index += 1) {
    writeFileSync(join(directory, `frame_${String(index).padStart(6, "0")}.png`), "png-bytes");
  }
  writeFileSync(join(directory, "audio.m4a"), "aac");
}

describe("Vite GIF rendering", { timeout: 30_000 }, () => {
  it("forwards loop count and writes a sidecar without overwriting the GIF", async () => {
    producer.executeRenderJob.mockImplementation(async (_job, _dir, outputPath: string) => {
      writeFileSync(outputPath, "GIF89a");
    });
    const { state, outputPath, metaPath } = await fixture();
    await vi.waitFor(() => expect(state.status, state.error).toBe("complete"));
    expect(producer.createRenderJob).toHaveBeenCalledWith(
      expect.objectContaining({ format: "gif", gifLoop: 3 }),
    );
    expect(readFileSync(outputPath, "utf8")).toBe("GIF89a");
    expect(JSON.parse(readFileSync(metaPath, "utf8"))).toMatchObject({ status: "complete" });
  });

  it.each([false, true])(
    "cleans up cancelled GIF output and metadata (late completion: %s)",
    async (lateCompletion) => {
      producer.executeRenderJob.mockImplementation(
        async (_job, _dir, outputPath: string, _progress, signal: AbortSignal) => {
          writeFileSync(outputPath, "partial-gif");
          writeFileSync(join(dirname(outputPath), "gif-job.meta.json"), "{}");
          await waitForRenderCancellation(signal, lateCompletion);
        },
      );
      const { state, outputPath, metaPath } = await fixture();
      await cancelAndVerifyArtifacts(state, outputPath, metaPath);
    },
  );
});

// vi.waitFor gives up after 1 s by default; a loaded Windows runner took longer to finish a mocked render.
const RENDER_DONE = { timeout: 20_000 };

describe("Vite PNG-sequence rendering", () => {
  it("marks the job a directory render and caches the frame facts in a sidecar beside it", async () => {
    producer.executeRenderJob.mockImplementation(async (_job, _dir, outputPath: string) => {
      writeSequence(outputPath, 3);
    });
    const { dir, state, outputPath, metaPath } = await fixture({
      format: "png-sequence",
      jobId: "seq-job",
    });
    expect(state.kind).toBe("directory");
    await vi.waitFor(() => expect(state.status, state.error).toBe("complete"), RENDER_DONE);
    expect(producer.createRenderJob).toHaveBeenCalledWith(
      expect.objectContaining({ format: "png-sequence" }),
    );
    expect(metaPath).toBe(join(dir, "seq-job.meta.json"));
    expect(existsSync(join(outputPath, "seq-job.meta.json"))).toBe(false);
    expect(JSON.parse(readFileSync(metaPath, "utf8"))).toMatchObject({
      status: "complete",
      frameCount: 3,
      size: 3 * "png-bytes".length + "aac".length,
      audioSidecar: true,
    });
  });

  it.each([false, true])(
    "removes a cancelled frames directory and its sidecar (late completion: %s)",
    async (lateCompletion) => {
      producer.executeRenderJob.mockImplementation(
        async (_job, dir: string, outputPath: string, _progress, signal: AbortSignal) => {
          writeSequence(outputPath, 2);
          writeFileSync(join(dir, "seq-job.meta.json"), "{}");
          await waitForRenderCancellation(signal, lateCompletion);
        },
      );
      const { state, outputPath, metaPath } = await fixture({
        format: "png-sequence",
        jobId: "seq-job",
      });
      await cancelAndVerifyArtifacts(state, outputPath, metaPath);
    },
  );
});

describe("Studio dev server render jobs", { timeout: 30_000 }, () => {
  it("renders the part of the film a job asks for", async () => {
    producer.executeRenderJob.mockResolvedValue(undefined);
    const { state } = await fixture({ format: "mp4", range: { startSeconds: 2, endSeconds: 4 } });
    await vi.waitFor(() => expect(state.status, state.error).toBe("complete"), RENDER_DONE);
    expect(producer.createRenderJob).toHaveBeenCalledWith(
      expect.objectContaining({ range: { startSeconds: 2, endSeconds: 4 } }),
    );
  });

  it("hands the route's pageMotionBlur to the job, so a preview that could not blur renders unblurred", async () => {
    producer.executeRenderJob.mockResolvedValue(undefined);
    const { state } = await fixture({ format: "mp4", pageMotionBlur: "off" });
    await vi.waitFor(() => expect(state.status, state.error).toBe("complete"), RENDER_DONE);
    expect(producer.createRenderJob).toHaveBeenCalledWith(
      expect.objectContaining({ pageMotionBlur: "off" }),
    );
  });

  it("leaves the job's blur to the composition when the route sends none", async () => {
    producer.executeRenderJob.mockResolvedValue(undefined);
    const { state } = await fixture({ format: "mp4" });
    await vi.waitFor(() => expect(state.status, state.error).toBe("complete"), RENDER_DONE);
    expect(producer.createRenderJob.mock.calls[0]?.[0]).not.toHaveProperty("pageMotionBlur");
  });

  it.each([
    ["allows", "a project of your own", [] as string[], true, true],
    ["refuses", "a folder with no record that is not yours", [] as string[], false, false],
    ["refuses", "a project whose received files include HTML", ["index.html"], true, false],
  ])("%s files outside the project for %s", async (_verb, _name, received, own, allowed) => {
    producer.executeRenderJob.mockResolvedValue(undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { state } = await fixture({ format: "mp4" }, (dir, configDir) => {
      writeFileSync(join(dir, "index.html"), '<img src="../outside.png">');
      if (own) {
        const projects = { [realpathSync.native(dir)]: new Date().toISOString() };
        writeFileSync(join(configDir, "own-projects.json"), JSON.stringify({ projects }));
      }
      if (received.length === 0) return;
      mkdirSync(join(dir, ".hyperframes"));
      writeFileSync(
        join(dir, ".hyperframes", "received-files.json"),
        JSON.stringify({ files: received }),
      );
    });
    await vi.waitFor(() => expect(state.status, state.error).toBe("complete"), RENDER_DONE);
    expect(producer.createRenderJob).toHaveBeenCalledWith(
      expect.objectContaining({ allowOutsideProjectAssets: allowed }),
    );
    warn.mockRestore();
  });
});
