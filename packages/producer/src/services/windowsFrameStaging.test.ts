import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRenderJob, executeRenderJob } from "./renderOrchestrator.js";
import { OrderedRenderEventPublisher } from "./render/renderEventPublisher.js";
import {
  materializeExtractedFramesForCompiledDir,
  reportStageFramesProgress,
} from "./render/shared.js";

const staging = vi.hoisted((): { requestedCopy?: boolean } => ({}));
vi.mock("@hyperframes/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/engine")>()),
  assertConfiguredFfmpegBinariesExist: () => {},
}));
vi.mock("./render/stages/compileStage.js", () => ({
  runCompileStage: async () => ({
    compiled: { html: "<div></div>" },
    composition: { width: 320, height: 180, duration: 1, videos: [], images: [], audios: [] },
    deviceScaleFactor: 1,
    outputWidth: 320,
    outputHeight: 180,
    compileOnlyMs: 0,
    forceScreenshot: true,
  }),
}));
vi.mock("./render/stages/probeStage.js", () => ({
  runProbeStage: async ({ compiled }: { compiled: object }) => ({
    compiled,
    fileServer: null,
    probeSession: null,
    lastBrowserConsole: [],
    duration: 1,
    totalFrames: 30,
    browserProbeMs: 0,
  }),
}));
vi.mock("./render/stages/extractVideosStage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./render/stages/extractVideosStage.js")>()),
  runExtractVideosStage: async ({ materializeSymlinks }: { materializeSymlinks?: boolean }) => {
    staging.requestedCopy = materializeSymlinks;
    throw new Error("staging reached");
  },
}));

const dirs: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "hf-windows-staging-"));
  dirs.push(root);
  const source = join(root, "cache");
  mkdirSync(source);
  const frame = join(source, "frame_000001.jpg");
  writeFileSync(frame, "frame bytes");
  return {
    root,
    source,
    compiled: join(root, "compiled"),
    extracted: { videoId: "clip", outputDir: source, framePaths: new Map([[0, frame]]) },
  };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("the actual local Windows renderer does not request eager frame copies", async () => {
  const { root } = fixture();
  writeFileSync(join(root, "index.html"), "<div></div>");
  const job = createRenderJob({
    fps: 30,
    quality: "standard",
    hdrMode: "force-sdr",
    logger: { info() {}, warn() {}, error() {}, debug() {} },
  });
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    await expect(executeRenderJob(job, root, join(root, "output.mp4"))).rejects.toThrow(
      "staging reached",
    );
    expect(staging.requestedCopy).not.toBe(true);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

describe.skipIf(process.platform !== "win32")("real Windows frame staging", () => {
  it("uses a real junction after a symlink privilege denial without copying frames", async () => {
    const { source, compiled, extracted } = fixture();
    const attempts: Array<string | undefined> = [];
    await materializeExtractedFramesForCompiledDir([extracted], compiled, {
      fileSystem: {
        existsSync,
        mkdirSync,
        rmSync,
        symlinkSync: (target, path, type) => {
          attempts.push(type);
          if (attempts.length === 1)
            throw Object.assign(new Error("symlink denied"), { code: "EPERM" });
          symlinkSync(target, path, type);
        },
        cpSync: () => {
          throw new Error("junction-capable local staging must not copy");
        },
      },
    });
    expect(attempts).toEqual(["dir", "junction"]);
    expect(lstatSync(extracted.outputDir).isSymbolicLink()).toBe(true);
    writeFileSync(join(source, "frame_000001.jpg"), "updated cache bytes");
    expect(readFileSync(extracted.framePaths.get(0)!, "utf8")).toBe("updated cache bytes");
    rmSync(extracted.outputDir, { recursive: true });
    expect(readFileSync(join(source, "frame_000001.jpg"), "utf8")).toBe("updated cache bytes");
  });

  it("hard-links individual frame files on Windows when both dir symlink and junction are refused", async () => {
    const { source, compiled, extracted } = fixture();
    const second = join(source, "frame_000002.jpg");
    writeFileSync(second, "second frame");
    extracted.framePaths.set(1, second);
    const linkedTargets: string[] = [];
    await materializeExtractedFramesForCompiledDir([extracted], compiled, {
      fileSystem: {
        existsSync,
        mkdirSync,
        readdirSync,
        rmSync,
        lstatSync,
        renameSync,
        writeFileSync,
        symlinkSync: () => {
          throw Object.assign(new Error("link refused"), { code: "EISDIR" });
        },
        linkSync: (existing, next) => {
          linkedTargets.push(existing);
          linkSync(existing, next);
        },
        copyFileSync: () => {
          throw new Error("hard-link-capable NTFS must not copy");
        },
        cpSync: () => {
          throw new Error("hard-link-capable NTFS must not copy");
        },
      },
    });
    expect(linkedTargets.sort()).toEqual([join(source, "frame_000001.jpg"), second].sort());
    expect(statSync(extracted.framePaths.get(0)!).ino).toBe(
      statSync(join(source, "frame_000001.jpg")).ino,
    );
    expect(statSync(extracted.framePaths.get(1)!).ino).toBe(statSync(second).ino);
  });
});

it("distributed materialization stays physically self-contained after cache removal", async () => {
  const { source, compiled, extracted } = fixture();
  await materializeExtractedFramesForCompiledDir([extracted], compiled, {
    materializeSymlinks: true,
  });
  expect(lstatSync(extracted.outputDir).isSymbolicLink()).toBe(false);
  rmSync(source, { recursive: true });
  expect(readFileSync(extracted.framePaths.get(0)!, "utf8")).toBe("frame bytes");
});

it.skipIf(process.platform === "win32")(
  "relinks over a dangling frame link left where the frames go",
  async () => {
    const { root, compiled, extracted } = fixture();
    const dest = join(compiled, "__hyperframes_video_frames", "clip");
    mkdirSync(join(compiled, "__hyperframes_video_frames"), { recursive: true });
    symlinkSync(join(root, "collected-cache"), dest, "dir");
    await materializeExtractedFramesForCompiledDir([extracted], compiled);
    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(dest, "frame_000001.jpg"), "utf8")).toBe("frame bytes");
  },
);

describe("Windows link fallbacks", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  beforeEach(() => Object.defineProperty(process, "platform", { value: "win32" }));
  afterEach(() => Object.defineProperty(process, "platform", platform));

  it.each(["EPERM", "EACCES", "UNKNOWN", "EINVAL", "ENOSYS", "EOPNOTSUPP", "ENOTSUP"])(
    "copies only after the junction is rejected with %s",
    async (code) => {
      const { compiled, extracted } = fixture();
      const attempts: Array<string | undefined> = [];
      await materializeExtractedFramesForCompiledDir([extracted], compiled, {
        fileSystem: {
          existsSync,
          mkdirSync,
          cpSync,
          rmSync,
          symlinkSync: (_target, _path, type) => {
            attempts.push(type);
            throw Object.assign(new Error("link unavailable"), {
              code: type === "junction" ? code : "EPERM",
            });
          },
        },
      });
      expect(attempts).toEqual(["dir", "junction"]);
      expect(lstatSync(extracted.outputDir).isSymbolicLink()).toBe(false);
      expect(readFileSync(extracted.framePaths.get(0)!, "utf8")).toBe("frame bytes");
    },
  );

  it.each(["EISDIR", "EIO", "EINVAL"])(
    "copies after the drive refuses the symlink with %s and the junction too",
    async (code) => {
      const { compiled, extracted } = fixture();
      const attempts: Array<string | undefined> = [];
      await materializeExtractedFramesForCompiledDir([extracted], compiled, {
        fileSystem: {
          existsSync,
          mkdirSync,
          cpSync,
          rmSync,
          symlinkSync: (_target, _path, type) => {
            attempts.push(type);
            throw Object.assign(new Error("link refused"), { code });
          },
        },
      });
      expect(attempts).toEqual(["dir", "junction"]);
      expect(lstatSync(extracted.outputDir).isSymbolicLink()).toBe(false);
      expect(readFileSync(extracted.framePaths.get(0)!, "utf8")).toBe("frame bytes");
    },
  );

  it("does not copy onto a disk the symlink found full", async () => {
    const { compiled, extracted } = fixture();
    const copy = vi.fn();
    const attempts: Array<string | undefined> = [];
    await expect(
      materializeExtractedFramesForCompiledDir([extracted], compiled, {
        fileSystem: {
          existsSync,
          mkdirSync,
          rmSync,
          cpSync: copy,
          symlinkSync: (_target, _path, type) => {
            attempts.push(type);
            throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
          },
        },
      }),
    ).rejects.toThrow("disk full");
    expect(attempts).toEqual(["dir"]);
    expect(copy).not.toHaveBeenCalled();
  });

  it("does not hide a disk failure from the junction attempt", async () => {
    const { compiled, extracted } = fixture();
    const copy = vi.fn();
    await expect(
      materializeExtractedFramesForCompiledDir([extracted], compiled, {
        fileSystem: {
          existsSync,
          mkdirSync,
          rmSync,
          cpSync: copy,
          symlinkSync: (_target, _path, type) => {
            throw Object.assign(new Error(type === "junction" ? "disk full" : "denied"), {
              code: type === "junction" ? "ENOSPC" : "EPERM",
            });
          },
        },
      }),
    ).rejects.toThrow("disk full");
    expect(copy).not.toHaveBeenCalled();
  });

  // fails without the fix: EISDIR + junction refusal fell straight to cpSync instead of per-file hard links.
  it("hard-links each frame file instead of copying when dir symlink and junction both fail with EISDIR", async () => {
    const { source, compiled, extracted } = fixture();
    const second = join(source, "frame_000002.jpg");
    writeFileSync(second, "frame two");
    extracted.framePaths.set(1, second);
    const linkedFrom: string[] = [];
    const copy = vi.fn();
    await materializeExtractedFramesForCompiledDir([extracted], compiled, {
      fileSystem: {
        existsSync,
        mkdirSync,
        readdirSync,
        rmSync,
        lstatSync,
        renameSync,
        writeFileSync,
        symlinkSync: () => {
          throw Object.assign(new Error("EISDIR"), { code: "EISDIR" });
        },
        linkSync: (existing, next) => {
          expect(lstatSync(existing).isDirectory()).toBe(false);
          linkedFrom.push(existing);
          linkSync(existing, next);
        },
        copyFileSync: copy,
        cpSync: copy,
      },
    });
    expect(copy).not.toHaveBeenCalled();
    expect(linkedFrom.sort()).toEqual([join(source, "frame_000001.jpg"), second].sort());
    expect(statSync(extracted.framePaths.get(0)!).ino).toBe(
      statSync(join(source, "frame_000001.jpg")).ino,
    );
    expect(statSync(extracted.framePaths.get(1)!).ino).toBe(statSync(second).ino);
    rmSync(extracted.outputDir, { recursive: true });
    expect(readFileSync(join(source, "frame_000001.jpg"), "utf8")).toBe("frame bytes");
  });

  // fails without the fix: a disk-full error during per-file hard-linking must propagate without falling back to copy.
  it("does not hide a disk-full error during per-file hard-linking", async () => {
    const { compiled, extracted } = fixture();
    const copy = vi.fn();
    await expect(
      materializeExtractedFramesForCompiledDir([extracted], compiled, {
        fileSystem: {
          existsSync,
          mkdirSync,
          readdirSync,
          rmSync,
          lstatSync,
          renameSync,
          writeFileSync,
          symlinkSync: () => {
            throw Object.assign(new Error("EISDIR"), { code: "EISDIR" });
          },
          linkSync: () => {
            throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
          },
          copyFileSync: copy,
          cpSync: copy,
        },
      }),
    ).rejects.toThrow("disk full");
    expect(copy).not.toHaveBeenCalled();
  });

  // fails without the fix: copy fallback ran silent cpSync across all videos with zero progress and no abort check.
  it("reports per-file progress when hard-linking is also refused (EXDEV) and stops on abort", async () => {
    const one = fixture();
    const secondFrame = join(one.source, "frame_000002.jpg");
    writeFileSync(secondFrame, "frame two");
    one.extracted.framePaths.set(1, secondFrame);
    const twoSource = join(one.root, "cache-2");
    mkdirSync(twoSource);
    const thirdFrame = join(twoSource, "frame_000001.jpg");
    writeFileSync(thirdFrame, "video two frame");
    const extractedTwo = {
      videoId: "clip-2",
      outputDir: twoSource,
      framePaths: new Map([[0, thirdFrame]]),
    };
    const seen: Array<{ done: number; total: number }> = [];
    await materializeExtractedFramesForCompiledDir([one.extracted, extractedTwo], one.compiled, {
      fileSystem: {
        existsSync,
        mkdirSync,
        readdirSync,
        rmSync,
        lstatSync,
        renameSync,
        writeFileSync,
        copyFileSync,
        cpSync,
        symlinkSync: () => {
          throw Object.assign(new Error("EISDIR"), { code: "EISDIR" });
        },
        linkSync: () => {
          throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
        },
      },
      onProgress: (progress) => seen.push(progress),
    });
    expect(seen).toEqual([
      { done: 1, total: 3 },
      { done: 2, total: 3 },
      { done: 3, total: 3 },
    ]);
    expect(readFileSync(one.extracted.framePaths.get(1)!, "utf8")).toBe("frame two");
    expect(readFileSync(extractedTwo.framePaths.get(0)!, "utf8")).toBe("video two frame");

    // Aborting mid-copy stops immediately instead of copying remaining frames.
    const two = fixture();
    const extra = join(two.source, "frame_000002.jpg");
    writeFileSync(extra, "extra");
    two.extracted.framePaths.set(1, extra);
    let copied = 0;
    await expect(
      materializeExtractedFramesForCompiledDir([two.extracted], two.compiled, {
        fileSystem: {
          existsSync,
          mkdirSync,
          readdirSync,
          rmSync,
          lstatSync,
          renameSync,
          writeFileSync,
          cpSync,
          symlinkSync: () => {
            throw Object.assign(new Error("EISDIR"), { code: "EISDIR" });
          },
          linkSync: () => {
            throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
          },
          copyFileSync: (s, d) => {
            copied += 1;
            copyFileSync(s, d);
          },
        },
        assertNotAborted: () => {
          if (copied >= 1) throw new Error("Render aborted");
        },
      }),
    ).rejects.toThrow("Render aborted");
    expect(copied).toBe(1);
  });

  function threeFrameFixture() {
    const base = fixture();
    const frame2 = join(base.source, "frame_000002.jpg");
    const frame3 = join(base.source, "frame_000003.jpg");
    writeFileSync(frame2, "frame two");
    writeFileSync(frame3, "frame three");
    base.extracted.framePaths.set(1, frame2);
    base.extracted.framePaths.set(2, frame3);
    return base;
  }

  function copyFallbackFs(
    overrides: {
      symlinkSync?: (target: string, dest: string, type?: "dir" | "junction") => void;
      onCopy?: (src: string, dest: string) => Promise<void> | void;
    } = {},
  ) {
    const refuseLink = () => {
      throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
    };
    return {
      existsSync,
      mkdirSync,
      readdirSync,
      rmSync,
      cpSync,
      lstatSync,
      renameSync,
      writeFileSync,
      symlinkSync: overrides.symlinkSync ?? refuseLink,
      linkSync: refuseLink,
      copyFileSync,
      mkdir: fsp.mkdir,
      readdir: fsp.readdir,
      rm: fsp.rm,
      lstat: fsp.lstat,
      rename: fsp.rename,
      writeFile: fsp.writeFile,
      link: async () => refuseLink(),
      copyFile: async (src: string, dest: string) => {
        await overrides.onCopy?.(src, dest);
        await fsp.copyFile(src, dest);
      },
    };
  }

  // fails without the fix: sync copy blocked OrderedRenderEventPublisher and async abort timers.
  it("delivers progress through OrderedRenderEventPublisher and stops on async abort before the last copy", async () => {
    const { compiled, extracted } = threeFrameFixture();
    const job = createRenderJob({
      fps: 30,
      quality: "standard",
      hdrMode: "force-sdr",
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    });
    const controller = new AbortController();
    const deliveredDuringCopy: Array<{ stage: string; copiesDoneSoFar: number }> = [];
    let copiesStarted = 0;
    const publisher = new OrderedRenderEventPublisher(
      (snapshot) => {
        deliveredDuringCopy.push({ stage: snapshot.currentStage, copiesDoneSoFar: copiesStarted });
        if (deliveredDuringCopy.length === 1) {
          controller.abort(new Error("Render aborted asynchronously"));
        }
      },
      { info() {}, warn() {}, error() {}, debug() {} },
    );

    await expect(
      materializeExtractedFramesForCompiledDir([extracted], compiled, {
        fileSystem: copyFallbackFs({
          onCopy: () => {
            copiesStarted += 1;
          },
        }),
        assertNotAborted: () => {
          if (controller.signal.aborted) throw controller.signal.reason;
        },
        onProgress: ({ done, total }) => {
          reportStageFramesProgress(job, done, total, (j, msg) => publisher.publish(j, msg));
        },
      }),
    ).rejects.toThrow("Render aborted asynchronously");
    await publisher.flush();

    expect(deliveredDuringCopy.length).toBeGreaterThanOrEqual(1);
    expect(deliveredDuringCopy[0]!.stage).toBe("Copying extracted frames 1/3");
    expect(deliveredDuringCopy[0]!.copiesDoneSoFar).toBeLessThan(3);
    expect(copiesStarted).toBeLessThan(3);

    // An external abort timer (like a render deadline or stop signal) also interrupts mid-copy.
    const timed = threeFrameFixture();
    const timerAbort = new AbortController();
    let timerCopies = 0;
    let releaseFirstCopy: (() => void) | undefined;
    const firstCopyGate = new Promise<void>((resolve) => {
      releaseFirstCopy = resolve;
    });
    const stagingRun = materializeExtractedFramesForCompiledDir([timed.extracted], timed.compiled, {
      fileSystem: copyFallbackFs({
        onCopy: async () => {
          timerCopies += 1;
          if (timerCopies === 1) {
            setTimeout(() => {
              timerAbort.abort(new Error("Render deadline exceeded"));
              releaseFirstCopy?.();
            }, 0);
            await firstCopyGate;
          }
        },
      }),
      assertNotAborted: () => {
        if (timerAbort.signal.aborted) throw timerAbort.signal.reason;
      },
    });
    await expect(stagingRun).rejects.toThrow("Render deadline exceeded");
    expect(timerCopies).toBe(1);
  });

  // fails without the fix: .hf-complete and non-copied videos skewed copy totals and emitted 3/3 then 4/4.
  it("counts only copied frame files, excludes .hf-complete and linked videos, and publishes completion once", async () => {
    const one = threeFrameFixture();
    writeFileSync(join(one.source, ".hf-complete"), "");

    const linkedSource = join(one.root, "cache-linked");
    mkdirSync(linkedSource);
    const linkedFrame = join(linkedSource, "frame_000001.jpg");
    writeFileSync(linkedFrame, "linked bytes");
    const linkedExtracted = {
      videoId: "clip-linked",
      outputDir: linkedSource,
      framePaths: new Map([[0, linkedFrame]]),
    };

    const inPlaceDir = join(one.compiled, "__hyperframes_video_frames", "clip-local");
    mkdirSync(inPlaceDir, { recursive: true });
    const inPlaceFrame = join(inPlaceDir, "frame_000001.jpg");
    writeFileSync(inPlaceFrame, "local bytes");
    const inPlaceExtracted = {
      videoId: "clip-local",
      outputDir: inPlaceDir,
      framePaths: new Map([[0, inPlaceFrame]]),
    };

    const events: Array<{ done: number; total: number; copiedFiles: number; published: boolean }> =
      [];
    const expectedDest = join(one.compiled, "__hyperframes_video_frames", "clip");
    let copiedFiles = 0;
    await materializeExtractedFramesForCompiledDir(
      [inPlaceExtracted, linkedExtracted, one.extracted],
      one.compiled,
      {
        fileSystem: copyFallbackFs({
          symlinkSync: (target, dest, type) => {
            if (target === linkedSource) {
              symlinkSync(target, dest, type);
              return;
            }
            throw Object.assign(new Error("link refused"), { code: "EISDIR" });
          },
          onCopy: () => {
            copiedFiles += 1;
          },
        }),
        onProgress: ({ done, total }) =>
          events.push({
            done,
            total,
            copiedFiles,
            published: existsSync(join(expectedDest, ".hf-complete")),
          }),
      },
    );

    expect(events).toEqual([
      { done: 1, total: 3, copiedFiles: 1, published: false },
      { done: 2, total: 3, copiedFiles: 2, published: false },
      { done: 3, total: 3, copiedFiles: 3, published: true },
    ]);
    expect(existsSync(join(one.extracted.outputDir, ".hf-complete"))).toBe(true);
  });

  // fails without the fix: an aborted copy left a partial dir that a retry in the same dir accepted.
  it("never reuses a partial copy after abort or crash when retrying in the same compiled dir", async () => {
    const { compiled, extracted } = threeFrameFixture();

    // Run 1: abort after copying 1 of 3 frames.
    let copied = 0;
    const attempt1 = { ...extracted, framePaths: new Map(extracted.framePaths) };
    await expect(
      materializeExtractedFramesForCompiledDir([attempt1], compiled, {
        fileSystem: copyFallbackFs({
          onCopy: () => {
            copied += 1;
          },
        }),
        assertNotAborted: () => {
          if (copied >= 1) throw new Error("Render aborted");
        },
      }),
    ).rejects.toThrow("Render aborted");

    const finalDest = join(compiled, "__hyperframes_video_frames", "clip");
    expect(existsSync(finalDest)).toBe(false);

    // Run 2: retry in the same compiled dir completes all 3 frames.
    const attempt2 = { ...extracted, framePaths: new Map(extracted.framePaths) };
    await materializeExtractedFramesForCompiledDir([attempt2], compiled, {
      fileSystem: copyFallbackFs(),
    });
    for (const framePath of attempt2.framePaths.values()) {
      expect(existsSync(framePath)).toBe(true);
    }
    expect(existsSync(join(finalDest, ".hf-complete"))).toBe(true);

    // Hard-crash case: a partial destination directory without .hf-complete is replaced cleanly.
    rmSync(finalDest, { recursive: true, force: true });
    mkdirSync(finalDest, { recursive: true });
    writeFileSync(join(finalDest, "frame_000001.jpg"), "stale partial frame");
    const attempt3 = { ...extracted, framePaths: new Map(extracted.framePaths) };
    await materializeExtractedFramesForCompiledDir([attempt3], compiled, {
      fileSystem: copyFallbackFs(),
    });
    expect(readFileSync(attempt3.framePaths.get(0)!, "utf8")).toBe("frame bytes");
    expect(readFileSync(attempt3.framePaths.get(1)!, "utf8")).toBe("frame two");
    expect(readFileSync(attempt3.framePaths.get(2)!, "utf8")).toBe("frame three");
    expect(existsSync(join(finalDest, ".hf-complete"))).toBe(true);
  });
});
