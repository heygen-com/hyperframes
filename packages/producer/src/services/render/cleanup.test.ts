/** Tests for render failure-detail construction. */

import { afterEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendPreservedVideoPath,
  buildRenderErrorDetails,
  cleanWorkDirExcept,
  hasNonEmptyFile,
} from "./cleanup.js";
import { EncoderInterruptedError } from "./encoderInterruption.js";

describe("buildRenderErrorDetails", () => {
  const baseDiagnostics = { videoExtractionFailures: 0, imageDecodeFailures: 0 };

  it("extracts message + stack from Error instances", () => {
    const err = new Error("nope");
    const result = buildRenderErrorDetails({
      error: err,
      pipelineStartMs: Date.now() - 5000,
      lastBrowserConsole: [],
      perfStages: {},
      hdrDiagnostics: baseDiagnostics,
    });
    expect(result.message).toBe("nope");
    expect(result.stack).toBeDefined();
    expect(result.elapsedMs).toBeGreaterThanOrEqual(5000);
    expect(typeof result.freeMemoryMB).toBe("number");
  });

  it("stringifies non-Error rejections", () => {
    const result = buildRenderErrorDetails({
      error: "raw string failure",
      pipelineStartMs: Date.now(),
      lastBrowserConsole: [],
      perfStages: {},
      hdrDiagnostics: baseDiagnostics,
    });
    expect(result.message).toBe("raw string failure");
    expect(result.stack).toBeUndefined();
  });

  it("includes browserConsoleTail only when buffer is non-empty (last 30 lines)", () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i}`);
    const result = buildRenderErrorDetails({
      error: new Error("x"),
      pipelineStartMs: Date.now(),
      lastBrowserConsole: lines,
      perfStages: {},
      hdrDiagnostics: baseDiagnostics,
    });
    expect(result.browserConsoleTail).toHaveLength(30);
    expect(result.browserConsoleTail?.[0]).toBe("line 20");
    expect(result.browserConsoleTail?.[29]).toBe("line 49");
  });

  it("omits browserConsoleTail when buffer is empty", () => {
    const result = buildRenderErrorDetails({
      error: new Error("x"),
      pipelineStartMs: Date.now(),
      lastBrowserConsole: [],
      perfStages: {},
      hdrDiagnostics: baseDiagnostics,
    });
    expect(result.browserConsoleTail).toBeUndefined();
  });

  it("includes perfStages snapshot only when non-empty", () => {
    const empty = buildRenderErrorDetails({
      error: new Error("x"),
      pipelineStartMs: Date.now(),
      lastBrowserConsole: [],
      perfStages: {},
      hdrDiagnostics: baseDiagnostics,
    });
    expect(empty.perfStages).toBeUndefined();

    const populated = buildRenderErrorDetails({
      error: new Error("x"),
      pipelineStartMs: Date.now(),
      lastBrowserConsole: [],
      perfStages: { compileMs: 12, captureMs: 340 },
      hdrDiagnostics: baseDiagnostics,
    });
    expect(populated.perfStages).toEqual({ compileMs: 12, captureMs: 340 });
  });

  it("includes hdrDiagnostics only when at least one failure counter > 0", () => {
    const clean = buildRenderErrorDetails({
      error: new Error("x"),
      pipelineStartMs: Date.now(),
      lastBrowserConsole: [],
      perfStages: {},
      hdrDiagnostics: baseDiagnostics,
    });
    expect(clean.hdrDiagnostics).toBeUndefined();

    const failed = buildRenderErrorDetails({
      error: new Error("x"),
      pipelineStartMs: Date.now(),
      lastBrowserConsole: [],
      perfStages: {},
      hdrDiagnostics: { videoExtractionFailures: 2, imageDecodeFailures: 0 },
    });
    expect(failed.hdrDiagnostics).toEqual({ videoExtractionFailures: 2, imageDecodeFailures: 0 });
  });
});

describe("assemble failure preservation helpers", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function freshDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "hf-cleanup-keep-"));
    roots.push(dir);
    return dir;
  }

  it("hasNonEmptyFile returns true only for existing non-empty regular files", () => {
    const dir = freshDir();
    const emptyPath = join(dir, "empty.mp4");
    const nonEmptyPath = join(dir, "video-only.mp4");
    const nestedDir = join(dir, "nested");
    writeFileSync(emptyPath, "");
    writeFileSync(nonEmptyPath, "mp4-bytes");
    mkdirSync(nestedDir);

    expect(hasNonEmptyFile(join(dir, "missing.mp4"))).toBe(false);
    expect(hasNonEmptyFile(emptyPath)).toBe(false);
    expect(hasNonEmptyFile(nestedDir)).toBe(false);
    expect(hasNonEmptyFile(nonEmptyPath)).toBe(true);
  });

  it("cleanWorkDirExcept removes sibling entries and owner.json while keeping the encoded file", () => {
    const dir = freshDir();
    const videoOnly = join(dir, "video-only.mp4");
    writeFileSync(videoOnly, "encoded-bytes");
    writeFileSync(join(dir, "owner.json"), '{"pid":1}');
    writeFileSync(join(dir, "audio.m4a"), "audio");
    mkdirSync(join(dir, "frames"));
    writeFileSync(join(dir, "frames", "0001.jpg"), "frame");

    cleanWorkDirExcept(dir, videoOnly);

    expect(readdirSync(dir)).toEqual(["video-only.mp4"]);
    expect(readFileSync(videoOnly, "utf8")).toBe("encoded-bytes");
  });

  it("cleanWorkDirExcept leaves unrelated directories untouched when keepFilePath is outside workDir", () => {
    const dir = freshDir();
    const other = freshDir();
    const sentinel = join(dir, "sentinel.txt");
    writeFileSync(sentinel, "stay");

    cleanWorkDirExcept(dir, join(other, "video-only.mp4"));

    expect(existsSync(sentinel)).toBe(true);
  });

  it("appendPreservedVideoPath preserves Error subclass, idempotency, and wraps non-Errors", () => {
    const path = "/tmp/hf-render-abc/video-only.mp4";
    const interrupted = new EncoderInterruptedError(
      "Faststart failed",
      "Faststart failed: code 255",
    );
    const annotated = appendPreservedVideoPath(interrupted, path);
    expect(annotated).toBe(interrupted);
    expect(annotated).toBeInstanceOf(EncoderInterruptedError);
    expect((annotated as Error).message).toBe(
      `Faststart failed: encoder process was interrupted by the host lifecycle (encoded video kept at ${path})`,
    );

    appendPreservedVideoPath(interrupted, path);
    expect((annotated as Error).message.split(path)).toHaveLength(2);

    const wrapped = appendPreservedVideoPath("raw failure", path);
    expect(wrapped).toBeInstanceOf(Error);
    expect((wrapped as Error).message).toBe(`raw failure (encoded video kept at ${path})`);
  });
});
