import { readFileSync, symlinkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReferenceBackground } from "@hyperframes/producer";
import { createRenderPlan } from "./plan.js";
import {
  batchRowRenderOptions,
  executeRenderPlan,
  renderOptionsFromPlan,
  runRenderLint,
} from "./execute.js";
import * as manager from "../../browser/manager.js";
import * as system from "../../telemetry/system.js";
import { wantsDesktopHint, type RenderOptions, type SingleRenderResult } from "../render.js";

describe("renderOptionsFromPlan", () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "hf-render-execute-"));
    writeFileSync(
      join(projectDir, "index.html"),
      '<main data-composition-id="main" data-width="1920" data-height="1080" data-fps="24"></main>',
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("reserves Film (2) before rendering the first row in Docker", async () => {
    const rows = join(projectDir, "rows.json");
    writeFileSync(
      rows,
      JSON.stringify([{ title: "Film" }, { title: "Film (2)" }, { title: "Film (4)" }]),
    );
    const plan = createRenderPlan({
      dir: projectDir,
      docker: true,
      quiet: true,
      batch: rows,
      output: join(projectDir, "renders", "{title}.mp4"),
    });
    const renderDocker = vi.fn(async (_dir: string, _path: string, _options: RenderOptions) => ({
      renderTimeMs: 1,
    }));
    await executeRenderPlan(plan, {
      renderDocker,
      renderLocal: vi.fn(),
      checkResolution: async () => undefined,
    });
    expect(renderDocker.mock.calls[0]?.[2].reservedOutputIndexes).toEqual([2, 4]);
  });

  it.each(["variables", "variables-file"])("protects a JSON path passed to --%s", async (flag) => {
    const output = join(projectDir, "result.gif");
    const source = join(projectDir, "vars.json");
    writeFileSync(output, "{}");
    symlinkSync(output, source);
    const plan = createRenderPlan({ dir: projectDir, output, format: "gif", [flag]: source });
    vi.spyOn(manager, "sweepKilledInstalls").mockResolvedValue();
    const browser = vi
      .spyOn(manager, "ensureBrowser")
      .mockRejectedValue(new Error("unexpected browser"));
    await expect(executeRenderPlan(plan, {} as never)).rejects.toThrow(/input/);
    expect(browser).not.toHaveBeenCalled();
    expect(readFileSync(output, "utf8")).toBe("{}");
  });

  it.each([undefined, "off"] as const)(
    "preserves page motion blur %s for single and batch renders",
    (value) => {
      const plan = createRenderPlan({ dir: projectDir, "page-motion-blur": value });
      expect(renderOptionsFromPlan(plan, undefined, undefined).pageMotionBlur).toBe(value);
      expect(batchRowRenderOptions(plan, undefined).pageMotionBlur).toBe(value);
    },
  );

  it("carries the segmented resume flags from the plan into the render options", () => {
    // The hop that once dropped --resume / --keep-segments silently; the plan
    // -> options -> request -> config chain is otherwise only exercised by a
    // manual render gate.
    const off = renderOptionsFromPlan(createRenderPlan({ dir: projectDir }), undefined, undefined);
    expect(off.resumeSegments).toBe(false);
    expect(off.keepSegments).toBe(false);
    const on = renderOptionsFromPlan(
      createRenderPlan({ dir: projectDir, resume: true, "keep-segments": true }),
      "/usr/bin/chrome",
      { title: "x" },
    );
    expect(on.resumeSegments).toBe(true);
    expect(on.keepSegments).toBe(true);
    expect(on.browserPath).toBe("/usr/bin/chrome");
    expect(on.variables).toEqual({ title: "x" });
  });

  it("carries --strict-variables from the plan into single and batch render options", () => {
    const off = renderOptionsFromPlan(createRenderPlan({ dir: projectDir }), undefined, undefined);
    expect(off.strictVariables).toBe(false);
    expect(
      batchRowRenderOptions(createRenderPlan({ dir: projectDir }), undefined).strictVariables,
    ).toBe(false);
    const on = renderOptionsFromPlan(
      createRenderPlan({ dir: projectDir, "strict-variables": true }),
      undefined,
      { title: "x" },
    );
    expect(on.strictVariables).toBe(true);
    expect(
      batchRowRenderOptions(
        createRenderPlan({ dir: projectDir, "strict-variables": true }),
        undefined,
      ).strictVariables,
    ).toBe(true);
  });

  it("carries --refuse-outside-files from the plan into the render options", () => {
    const plan = createRenderPlan({ dir: projectDir });
    expect(renderOptionsFromPlan(plan, undefined, undefined).refuseOutsideFiles).toBeUndefined();
    const refused = createRenderPlan({ dir: projectDir, "refuse-outside-files": true });
    expect(renderOptionsFromPlan(refused, undefined, undefined).refuseOutsideFiles).toBe(true);
    expect(batchRowRenderOptions(refused, undefined).refuseOutsideFiles).toBe(true);
  });
});

describe("the desktop-app line after a render", () => {
  it("comes after every render but a batch row", () => {
    expect(wantsDesktopHint({})).toBe(true);
    expect(wantsDesktopHint({ desktopHint: false })).toBe(false);
    const projectDir = mkdtempSync(join(tmpdir(), "hf-render-batch-"));
    try {
      writeFileSync(join(projectDir, "index.html"), '<main data-composition-id="main"></main>');
      const row = batchRowRenderOptions(createRenderPlan({ dir: projectDir }), undefined);
      expect(wantsDesktopHint(row)).toBe(false);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});

describe("a render on a nearly full disk", () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "hf-render-disk-"));
    writeFileSync(join(projectDir, "index.html"), '<main data-composition-id="main"></main>');
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(projectDir, { recursive: true, force: true });
  });

  // A first render downloads its browser; on a disk that fills mid-unzip, unzip waits on a prompt forever.
  it.each([
    { freeMb: 400, downloads: false },
    { freeMb: 4096, downloads: true },
  ])(
    "checks the disk before getting the browser: $freeMb MB free",
    async ({ freeMb, downloads }) => {
      const sweep = vi.spyOn(manager, "sweepKilledInstalls").mockResolvedValue();
      const freeDisk = vi.spyOn(system, "getFreeDiskMb").mockReturnValue(freeMb);
      const ensureBrowser = vi
        .spyOn(manager, "ensureBrowser")
        .mockRejectedValue(new Error("offline"));
      const plan = createRenderPlan({ dir: projectDir, quiet: true });

      await expect(executeRenderPlan(plan, {} as never)).rejects.toThrow("Command failed");

      expect(ensureBrowser).toHaveBeenCalledTimes(downloads ? 1 : 0);
      expect(sweep.mock.invocationCallOrder[0]).toBeLessThan(
        freeDisk.mock.invocationCallOrder[0] ?? 0,
      );
      const said = vi.mocked(console.error).mock.calls.flat().join("\n");
      expect(said.includes("Low disk space")).toBe(!downloads);
    },
  );

  it.each([{ cached: true }, { cached: false }])(
    "names the extracted-frame cache on the full volume: cached $cached",
    async ({ cached }) => {
      const cacheDir = join(projectDir, "extract-cache");
      if (cached) {
        mkdirSync(join(cacheDir, "hfcache-v8-entry"), { recursive: true });
        writeFileSync(join(cacheDir, "hfcache-v8-entry", "frame_00001.jpg"), Buffer.alloc(3 << 20));
      }
      vi.stubEnv("HYPERFRAMES_EXTRACT_CACHE_DIR", cacheDir);
      vi.spyOn(manager, "sweepKilledInstalls").mockResolvedValue();
      vi.spyOn(system, "getFreeDiskMb").mockReturnValue(400);
      const plan = createRenderPlan({ dir: projectDir, quiet: true });

      await expect(executeRenderPlan(plan, {} as never)).rejects.toThrow("Command failed");

      const said = vi.mocked(console.error).mock.calls.flat().join("\n");
      expect(said).toContain("Low disk space");
      expect(said.includes(`The extracted-frame cache holds 3.0 MB at ${cacheDir}`)).toBe(cached);
      expect(said.includes("npx hyperframes clean")).toBe(cached);
    },
  );
});

describe("a batch render of a project that is not the person's own", () => {
  it("leaves outside files out of every row until --include-outside-files lists the project", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-render-batch-unlisted-"));
    vi.stubEnv("HYPERFRAMES_CONFIG_DIR", join(root, "config"));
    const projectDir = join(root, "scene");
    mkdirSync(projectDir);
    mkdirSync(join(root, "outside"));
    writeFileSync(join(root, "outside", "photo.png"), "x");
    writeFileSync(
      join(projectDir, "index.html"),
      '<main data-composition-id="main"><img src="../outside/photo.png"></main>',
    );
    const rowsPath = join(root, "rows.json");
    writeFileSync(rowsPath, "[{}, {}]");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const renderLocal = vi.fn(async (_dir: string, _out: string, _options: RenderOptions) => ({
      renderTimeMs: 1,
    }));
    const batch = (extra: Record<string, unknown>) =>
      executeRenderPlan(
        createRenderPlan({
          dir: projectDir,
          quiet: true,
          batch: rowsPath,
          output: join(root, "renders", "{index}.mp4"),
          ...extra,
        }),
        { renderDocker: vi.fn(), renderLocal, checkResolution: async () => undefined },
      );
    try {
      await batch({});
      await batch({ "include-outside-files": true });
      await batch({});
      expect(renderLocal.mock.calls.map(([, , options]) => options.refuseOutsideFiles)).toEqual([
        true,
        true,
        false,
        false,
        false,
        false,
      ]);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a Docker batch render of a received project", () => {
  it("decides the received-files rule once and refuses outside files on every row", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-render-batch-received-"));
    const projectDir = join(root, "scene");
    mkdirSync(projectDir);
    mkdirSync(join(root, "output"));
    writeFileSync(join(root, "output", "photo.png"), "secret");
    writeFileSync(
      join(projectDir, "index.html"),
      '<main data-composition-id="main"><img src="../output/photo.png"></main>',
    );
    mkdirSync(join(root, ".hyperframes"));
    writeFileSync(
      join(root, ".hyperframes", "received-files.json"),
      JSON.stringify({ files: ["scene/index.html"] }),
    );
    const rowsPath = join(root, "rows.json");
    writeFileSync(rowsPath, "[{}, {}, {}]");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const renderDocker = vi.fn(async (_dir: string, _out: string, _options: RenderOptions) => ({
      renderTimeMs: 1,
    }));
    try {
      const plan = createRenderPlan({
        dir: projectDir,
        docker: true,
        quiet: true,
        batch: rowsPath,
        output: join(root, "renders", "{index}.mp4"),
      });
      await executeRenderPlan(plan, {
        renderDocker,
        renderLocal: vi.fn(),
        checkResolution: async () => undefined,
      });
      expect(renderDocker).toHaveBeenCalledTimes(3);
      expect(renderDocker.mock.calls.map(([, , options]) => options.refuseOutsideFiles)).toEqual([
        true,
        true,
        true,
      ]);
      const warnings = warn.mock.calls.flat().filter((line) => /came from someone else/.test(line));
      expect(warnings).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the machine result line after a single render", () => {
  let projectDir: string;
  const originalIsTTY = process.stdout.isTTY;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "hf-render-result-"));
    writeFileSync(join(projectDir, "index.html"), '<main data-composition-id="main"></main>');
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(manager, "sweepKilledInstalls").mockResolvedValue();
    vi.spyOn(system, "getFreeDiskMb").mockReturnValue(100_000);
    vi.spyOn(manager, "ensureBrowser").mockResolvedValue({
      executablePath: "/usr/bin/chrome",
      source: "system",
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process.stdout, "isTTY", { value: originalIsTTY, configurable: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  async function resultLines(
    outcome: SingleRenderResult | Error,
    args: { quiet?: boolean; docker?: boolean } = {},
  ): Promise<string[]> {
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    let output = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });
    const render = vi.fn(async () => {
      if (outcome instanceof Error) throw outcome;
      return outcome;
    });
    const plan = createRenderPlan({ dir: projectDir, ...args });
    const dependencies = {
      renderLocal: render,
      renderDocker: render,
      checkResolution: async () => undefined,
    };
    try {
      await executeRenderPlan(plan, dependencies);
    } catch {
      // The failure path is asserted through the absence of a result line.
    }
    expect(render).toHaveBeenCalledTimes(1);
    return output.split("\n").filter((line) => line.startsWith("@hf-result "));
  }

  it.each<ReferenceBackground>([
    { kind: "solid", rgb: [12, 34, 56] },
    { kind: "none" },
    { kind: "unsupported_non_solid" },
    { kind: "unknown" },
  ])("prints the render's reference background once: %j", async (reference) => {
    const lines = await resultLines({ renderTimeMs: 5, reference_background: reference });
    expect(lines).toHaveLength(1);
    expect(JSON.parse((lines[0] ?? "").slice("@hf-result ".length))).toEqual({
      version: 1,
      operation: "render",
      reference_background: reference,
    });
  });

  it("prints the motion blur summary beside the background", async () => {
    const lines = await resultLines({
      renderTimeMs: 5,
      reference_background: { kind: "none" },
      motionBlur: {
        tier: "capture",
        reasonCode: null,
        movers: 2,
        failedFrames: 1,
        readEvents: true,
        fingerprint: null,
      },
    });
    expect(JSON.parse((lines[0] ?? "").slice("@hf-result ".length))).toEqual({
      version: 1,
      operation: "render",
      reference_background: { kind: "none" },
      motion_blur: { tier: "capture", movers: 2, failed_frames: 1 },
    });
  });

  it("prints nothing when the render fails", async () => {
    expect(await resultLines(new Error("capture failed"))).toEqual([]);
  });

  it("prints nothing in quiet mode or when a Docker render reports no background", async () => {
    const measured: SingleRenderResult = {
      renderTimeMs: 5,
      reference_background: { kind: "none" },
    };
    expect(await resultLines(measured, { quiet: true })).toEqual([]);
    expect(await resultLines({ renderTimeMs: 5 }, { docker: true })).toEqual([]);
  });
});

it("preserves actionable strict lint diagnostics for embedded sharing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-render-invalid-"));
  try {
    writeFileSync(
      join(dir, "index.html"),
      '<main data-composition-id="main" data-width="1920" data-height="1080" data-duration="1"></main>',
    );
    const plan = createRenderPlan({ dir, strict: true, quiet: true });
    await expect(runRenderLint(plan)).rejects.toThrow(/Cannot render:.*missing_timeline_registry/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
