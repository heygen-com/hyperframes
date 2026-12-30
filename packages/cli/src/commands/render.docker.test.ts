import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const dockerRuns = vi.hoisted(() => [] as string[][]);
const container = vi.hoisted(() => ({
  exitCode: 0,
  stdout: [] as string[],
  stderr: [] as string[],
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: vi.fn(() => Buffer.from("")),
    spawn: vi.fn((command: string, args: string[]) => {
      if (command === "docker") dockerRuns.push(args);
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new EventEmitter(),
      });
      child.stdout.on("end", () => child.emit("close", container.exitCode));
      queueMicrotask(() => {
        for (const chunk of container.stderr) child.stderr.emit("data", Buffer.from(chunk));
        for (const chunk of container.stdout) child.stdout.write(chunk);
        child.stdout.end();
      });
      return child;
    }),
  };
});

const { renderDocker } = await import("./render.js");
const { renderExitDiagnostic } = await import("../ui/renderDiagnostic.js");
const { CliRuntimeError } = await import("../utils/commandResult.js");

describe("renderDocker", () => {
  const roots: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    dockerRuns.length = 0;
    Object.assign(container, { exitCode: 0, stdout: [], stderr: [] });
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  async function dockerRunFor(
    receivedFiles: string[] | undefined,
    redirect = false,
  ): Promise<string[]> {
    const root = mkdtempSync(join(tmpdir(), "hf-render-docker-"));
    roots.push(root);
    const projectDir = join(root, "scene");
    mkdirSync(projectDir);
    mkdirSync(join(root, "output"));
    writeFileSync(join(root, "output", "photo.png"), "secret");
    writeFileSync(join(projectDir, "index.html"), '<img src="../output/photo.png">');
    if (receivedFiles) {
      mkdirSync(join(root, ".hyperframes"));
      writeFileSync(
        join(root, ".hyperframes", "received-files.json"),
        JSON.stringify({ files: receivedFiles }),
      );
    }
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await renderDocker(projectDir, join(root, "output", "film.mp4"), {
      fps: { num: 30, den: 1 },
      quality: "standard",
      format: "mp4",
      gpu: false,
      hdrMode: "auto",
      quiet: true,
      embedded: true,
      reservedOutputIndexes: redirect ? [2, 4] : undefined,
    });
    if (redirect) expect(result.outputPath).toBe(join(root, "output", "film (3).mp4"));
    const run = dockerRuns.find((args) => args[0] === "run");
    if (!run) throw new Error("renderDocker started no docker run");
    return run;
  }

  it("maps a numbered render inside Docker to its sibling on the host", async () => {
    container.stderr = ["@hf-output-", "index 3\n" + "warning ".repeat(400)];
    expect(await dockerRunFor(undefined, true)).toContain(
      "HYPERFRAMES_DOCKER_RESERVED_INDEXES=2,4",
    );
  });

  it("passes the refusal into the container for a project under a record listing received code", async () => {
    expect(await dockerRunFor(["scene/index.html"])).toContain("--refuse-outside-files");
  });

  it("passes the refusal into the container for a project with no record too", async () => {
    expect(await dockerRunFor(undefined)).toContain("--refuse-outside-files");
  });

  it("keeps the container's own failure code as the render's one verdict on piped output", async () => {
    const busy = '@hf-diagnostic {"version":1,"operation":"render","code":"CAPTURE_PAGE_BUSY"}\n';
    Object.assign(container, {
      exitCode: 1,
      stdout: ["frames 10/90\n", busy.slice(0, 30), busy.slice(30)],
    });
    const root = mkdtempSync(join(tmpdir(), "hf-render-docker-"));
    roots.push(root);
    writeFileSync(join(root, "index.html"), "<html></html>");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const printed = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });

    try {
      await renderDocker(root, join(root, "film.mp4"), {
        fps: { num: 30, den: 1 },
        quality: "standard",
        format: "mp4",
        gpu: false,
        hdrMode: "auto",
        quiet: false,
      });
      expect.fail("Docker should have failed");
    } catch (error) {
      expect(error).toBeInstanceOf(CliRuntimeError);
      renderExitDiagnostic(error, "RENDER_FAILED");
    } finally {
      if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
      else Reflect.deleteProperty(process.stdout, "isTTY");
    }
    const verdicts = printed.mock.calls
      .map(([chunk]) => String(chunk))
      .join("")
      .split("\n")
      .filter((line) => line.startsWith("@hf-diagnostic "));
    expect(verdicts).toEqual([busy.trim()]);
  });
});
