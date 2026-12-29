import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  _setDownloadFetchForTests,
  safeDownloadUrlIdentity,
  UrlDownloadError,
} from "../utils/urlDownloader.js";

const stubFetch = (replacement: unknown): void =>
  _setDownloadFetchForTests(replacement as Parameters<typeof _setDownloadFetchForTests>[0]);
import {
  classifyFfmpegSpawnError,
  classifyVideoExtractionError,
  extractAllVideoFrames,
} from "./videoFrameExtractor.js";

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  _setDownloadFetchForTests();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function extractionOutputDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-extraction-failure-"));
  tempDirs.push(dir);
  return dir;
}

describe("classifyFfmpegSpawnError", () => {
  it.each(["ENOENT", "EACCES", "ENOEXEC", "UNKNOWN"])(
    "keeps deterministic launch failure %s terminal",
    (code) => {
      expect(classifyFfmpegSpawnError(Object.assign(new Error(code), { code }))).toMatchObject({
        retryable: false,
      });
    },
  );

  it.each(["EAGAIN", "EMFILE", "ENFILE"])("retries known transient launch failure %s", (code) => {
    expect(classifyFfmpegSpawnError(Object.assign(new Error(code), { code }))).toMatchObject({
      kind: "ffmpeg_transient",
      retryable: true,
    });
  });
});

describe("an ffprobe the machine stops or cannot start", () => {
  const probeWith = async (spawn: () => unknown) => {
    vi.resetModules();
    vi.doMock("child_process", () => ({ spawn }));
    const { runFfprobe } = await import("../utils/ffprobe.js");
    const extractor = await import("./videoFrameExtractor.js");
    const error = await runFfprobe("/clip.mp4", []).catch((thrown: unknown) => thrown);
    return { error, classified: extractor.classifyVideoExtractionError(error) };
  };
  const endingWith = (exitCode: number | null, signal: string | null) => () => {
    const pipe = () => new EventEmitter();
    const proc = Object.assign(new EventEmitter(), { stdout: pipe(), stderr: pipe(), pid: 4242 });
    setImmediate(() => proc.emit("close", exitCode, signal));
    return proc;
  };
  const refusingToStart = (code: string) => () => {
    throw Object.assign(new Error(`spawn ${code}`), { code, syscall: "spawn" });
  };
  const failingToStart = (code: string) => () => {
    const syscall = "spawn /x/ffprobe";
    const pipe = () => new EventEmitter();
    const proc = Object.assign(new EventEmitter(), { stdout: pipe(), stderr: pipe() });
    setImmediate(() =>
      proc.emit("error", Object.assign(new Error(`${syscall} ${code}`), { code, syscall })),
    );
    return proc;
  };

  afterEach(() => {
    vi.doUnmock("child_process");
    vi.resetModules();
  });

  // fails without the fix: invalid_media or internal, retryable false, which blames the file.
  it.each([
    ["SIGKILL", endingWith(null, "SIGKILL")],
    ["SIGTERM", endingWith(null, "SIGTERM")],
    ["EAGAIN", failingToStart("EAGAIN")],
    ["ENOMEM", refusingToStart("ENOMEM")],
    ["EBUSY", refusingToStart("EBUSY")],
  ])("is an interruption to try again: %s", async (_, spawn) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { error, classified } = await probeWith(spawn);
    expect(error).toMatchObject({ code: "ENCODER_INTERRUPTED", owner: "system", retryable: true });
    expect(classified).toMatchObject({ kind: "external_interruption", retryable: true });
  });

  // Guards a file that is broken, or crashes ffprobe each time: no other try cures it.
  it.each([
    ["exit code 1", endingWith(1, null)],
    ["SIGSEGV", endingWith(null, "SIGSEGV")],
  ])("stays the file's fault: %s", async (_, spawn) => {
    const { classified } = await probeWith(spawn);
    expect(classified).toMatchObject({ kind: "invalid_media", retryable: false });
  });

  // Guards an ffprobe that may not be run: that is a broken setup, and every try meets it.
  it("ends for good when ffprobe may not be run", async () => {
    const { error, classified } = await probeWith(failingToStart("EACCES"));
    expect(error).toMatchObject({ code: "EACCES" });
    expect(classified.retryable).toBe(false);
  });
});

describe("classifyVideoExtractionError download integrity", () => {
  it("keeps deterministic HTML payloads non-retryable and user-owned as invalid media", () => {
    const classified = classifyVideoExtractionError(
      new UrlDownloadError("invalid_payload", false, "HTML payload"),
    );
    expect(classified).toMatchObject({ kind: "invalid_media", retryable: false });
  });

  it.each(["range_protocol", "length_mismatch", "hash_mismatch"] as const)(
    "keeps %s retryable after the downloader's one clean refetch is exhausted",
    (kind) => {
      expect(
        classifyVideoExtractionError(new UrlDownloadError(kind, true, "integrity failure")),
      ).toMatchObject({ kind: "download_transient", retryable: true });
    },
  );
});

describe("extractAllVideoFrames download failure metadata", () => {
  it("threads a query-free fingerprint, allowlisted host, and zero used retries", async () => {
    const source =
      "https://media.customer-cdn.example/private/clip.mp4?X-Amz-Signature=super-secret#fragment";
    stubFetch(
      vi.fn().mockResolvedValue(new Response("<!doctype html><html><body>denied</body></html>")),
    );

    const result = await extractAllVideoFrames(
      [
        {
          id: "private-video-id",
          src: source,
          start: 0,
          end: 1,
          mediaStart: 0,
          playbackRate: 1,
          loop: false,
          hasAudio: false,
        },
      ],
      extractionOutputDir(),
      { fps: 30, outputDir: extractionOutputDir() },
    );

    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.group).toEqual({
      sourceFingerprint: `sha256:${safeDownloadUrlIdentity(source).urlFingerprint}`,
      host: "media.customer-cdn.example",
      statusClass: "other",
      retry: { phase: "download", used: 0, budget: 1 },
    });
    expect(JSON.stringify(result.errors[0]?.group)).not.toContain("super-secret");
    expect(JSON.stringify(result.errors[0]?.group)).not.toContain("private-video-id");
  });

  it("collapses an exhausted HTTP retry to status class and normalized host", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    stubFetch(fetchMock);

    const result = await extractAllVideoFrames(
      [
        {
          id: "v1",
          src: "https://customer-cdn.example/clip.mp4?token=secret",
          start: 0,
          end: 1,
          mediaStart: 0,
          playbackRate: 1,
          loop: false,
          hasAudio: false,
        },
      ],
      extractionOutputDir(),
      { fps: 30, outputDir: extractionOutputDir() },
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.errors[0]).toMatchObject({
      kind: "download_transient",
      retryable: true,
      group: {
        host: "customer-cdn.example",
        statusClass: "http_5xx",
        retry: { phase: "download", used: 1, budget: 1 },
      },
    });
  });

  // fails without the fix: a 429 that spent both of its waited retries reported "used 1 of 1".
  it("reports a rate-limited download's own retry budget, spent", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 429, headers: { "retry-after": "0" } }));
    stubFetch(fetchMock);

    const result = await extractAllVideoFrames(
      [
        {
          id: "v1",
          src: "https://limited-cdn.example/clip.mp4",
          start: 0,
          end: 1,
          mediaStart: 0,
          playbackRate: 1,
          loop: false,
          hasAudio: false,
        },
      ],
      extractionOutputDir(),
      { fps: 30, outputDir: extractionOutputDir() },
    );

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.errors[0]?.group?.retryAfterSeconds).toBe(0);
    expect(result.errors[0]?.group?.retry).toEqual({ phase: "download", used: 2, budget: 2 });
  });

  it("reports a rate-limited download that waited no retry against its own budget", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 429, headers: { "retry-after": "60" } }));
    stubFetch(fetchMock);

    const result = await extractAllVideoFrames(
      [
        {
          id: "v1",
          src: "https://limited-cdn.example/clip.mp4",
          start: 0,
          end: 1,
          mediaStart: 0,
          playbackRate: 1,
          loop: false,
          hasAudio: false,
        },
      ],
      extractionOutputDir(),
      { fps: 30, outputDir: extractionOutputDir() },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.errors[0]?.group?.retryAfterSeconds).toBe(60);
    expect(result.errors[0]?.group?.retry).toEqual({ phase: "download", used: 0, budget: 2 });
  });
});
