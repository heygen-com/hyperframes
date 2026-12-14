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
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRenderJob, executeRenderJob } from "./renderOrchestrator.js";
import { materializeExtractedFramesForCompiledDir } from "./render/shared.js";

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
  it("uses a real junction after a symlink privilege denial without copying frames", () => {
    const { source, compiled, extracted } = fixture();
    const attempts: Array<string | undefined> = [];
    materializeExtractedFramesForCompiledDir([extracted], compiled, {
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

  it("hard-links individual frame files on Windows when both dir symlink and junction are refused", () => {
    const { source, compiled, extracted } = fixture();
    const second = join(source, "frame_000002.jpg");
    writeFileSync(second, "second frame");
    extracted.framePaths.set(1, second);
    const linkedTargets: string[] = [];
    materializeExtractedFramesForCompiledDir([extracted], compiled, {
      fileSystem: {
        existsSync,
        mkdirSync,
        readdirSync,
        rmSync,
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

it("distributed materialization stays physically self-contained after cache removal", () => {
  const { source, compiled, extracted } = fixture();
  materializeExtractedFramesForCompiledDir([extracted], compiled, { materializeSymlinks: true });
  expect(lstatSync(extracted.outputDir).isSymbolicLink()).toBe(false);
  rmSync(source, { recursive: true });
  expect(readFileSync(extracted.framePaths.get(0)!, "utf8")).toBe("frame bytes");
});

it.skipIf(process.platform === "win32")(
  "relinks over a dangling frame link left where the frames go",
  () => {
    const { root, compiled, extracted } = fixture();
    const dest = join(compiled, "__hyperframes_video_frames", "clip");
    mkdirSync(join(compiled, "__hyperframes_video_frames"), { recursive: true });
    symlinkSync(join(root, "collected-cache"), dest, "dir");
    materializeExtractedFramesForCompiledDir([extracted], compiled);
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
    (code) => {
      const { compiled, extracted } = fixture();
      const attempts: Array<string | undefined> = [];
      materializeExtractedFramesForCompiledDir([extracted], compiled, {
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
    (code) => {
      const { compiled, extracted } = fixture();
      const attempts: Array<string | undefined> = [];
      materializeExtractedFramesForCompiledDir([extracted], compiled, {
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

  it("does not copy onto a disk the symlink found full", () => {
    const { compiled, extracted } = fixture();
    const copy = vi.fn();
    const attempts: Array<string | undefined> = [];
    expect(() =>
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
    ).toThrow("disk full");
    expect(attempts).toEqual(["dir"]);
    expect(copy).not.toHaveBeenCalled();
  });

  it("does not hide a disk failure from the junction attempt", () => {
    const { compiled, extracted } = fixture();
    const copy = vi.fn();
    expect(() =>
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
    ).toThrow("disk full");
    expect(copy).not.toHaveBeenCalled();
  });

  // fails without the fix: EISDIR + junction refusal fell straight to cpSync instead of per-file hard links.
  it("hard-links each frame file instead of copying when dir symlink and junction both fail with EISDIR", () => {
    const { source, compiled, extracted } = fixture();
    const second = join(source, "frame_000002.jpg");
    writeFileSync(second, "frame two");
    extracted.framePaths.set(1, second);
    const linkedFrom: string[] = [];
    const copy = vi.fn();
    materializeExtractedFramesForCompiledDir([extracted], compiled, {
      fileSystem: {
        existsSync,
        mkdirSync,
        readdirSync,
        rmSync,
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
  it("does not hide a disk-full error during per-file hard-linking", () => {
    const { compiled, extracted } = fixture();
    const copy = vi.fn();
    expect(() =>
      materializeExtractedFramesForCompiledDir([extracted], compiled, {
        fileSystem: {
          existsSync,
          mkdirSync,
          readdirSync,
          rmSync,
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
    ).toThrow("disk full");
    expect(copy).not.toHaveBeenCalled();
  });

  // fails without the fix: copy fallback ran silent cpSync across all videos with zero progress and no abort check.
  it("reports per-file progress when hard-linking is also refused (EXDEV) and stops on abort", () => {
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
    materializeExtractedFramesForCompiledDir([one.extracted, extractedTwo], one.compiled, {
      fileSystem: {
        existsSync,
        mkdirSync,
        readdirSync,
        rmSync,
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
    expect(() =>
      materializeExtractedFramesForCompiledDir([two.extracted], two.compiled, {
        fileSystem: {
          existsSync,
          mkdirSync,
          readdirSync,
          rmSync,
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
    ).toThrow("Render aborted");
    expect(copied).toBe(1);
  });
});
