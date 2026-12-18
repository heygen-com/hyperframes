import { execFileSync, spawn as realSpawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { MEDIA_INPUT_ARGS } from "./mediaExtensions.js";
import os from "node:os";
import { EventEmitter, once } from "node:events";
import {
  type BigIntStats,
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir, totalmem } from "node:os";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { basename, dirname, join } from "node:path";
import { hdrToSdrToneMapFilter } from "@hyperframes/core";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contentCopyKey, sourceVersion } from "./proxyCacheKey.js";

const FFMPEG_PATH = "/usr/bin/ffmpeg";
const realFfmpeg = findFfBinary("ffmpeg");
const realFfmpegFilters = realFfmpeg
  ? spawnSync(realFfmpeg, ["-hide_banner", "-filters"], { encoding: "utf8" }).stdout
  : "";
const canToneMapForReal =
  Boolean(findFfBinary("ffprobe")) && /\szscale\s/.test(realFfmpegFilters ?? "");
const realFfmpegEncoders = realFfmpeg
  ? spawnSync(realFfmpeg, ["-hide_banner", "-encoders"], { encoding: "utf8" }).stdout
  : "";
const canEncodeVpxAlphaForReal =
  Boolean(findFfBinary("ffprobe")) &&
  /\slibvpx\s/.test(realFfmpegEncoders ?? "") &&
  /\slibvpx-vp9\s/.test(realFfmpegEncoders ?? "");

function meanLuma(path: string, filters = "", inputArgs: string[] = []): number {
  const stats = execFileSync(
    realFfmpeg!,
    [
      "-v",
      "error",
      ...inputArgs,
      "-i",
      path,
      "-frames:v",
      "1",
      "-vf",
      `${filters}signalstats,metadata=print:file=-`,
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8" },
  );
  return Number(/YAVG=([\d.]+)/.exec(stats)?.[1]);
}

// Mirrors MAX_CONCURRENT_TRANSCODES in proxyTranscoder.ts (not exported —
// this test file and the module are authored together).
const MAX_CONCURRENT = 2;
const MAX_QUEUED = 8;
// Mirrors PROXY_CHUNK_SECONDS in proxyTranscoder.ts.
const PIECE_SECONDS = 15;

type FakeProc = EventEmitter & {
  stderr: EventEmitter;
  stdout: EventEmitter;
  kill: (signal?: string) => void;
  pid?: number;
};

function createFakeProc(): FakeProc {
  const proc = new EventEmitter() as FakeProc;
  proc.stderr = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.kill = vi.fn((signal?: string) => void proc.emit("close", null, signal));
  proc.pid = 4242;
  return proc;
}

type SpawnOptions = {
  windowsHide?: boolean;
  signal?: AbortSignal;
  cwd?: string;
  stdio?: unknown[];
};
type SpawnCall = {
  command: string;
  args: string[];
  options?: SpawnOptions;
  proc: FakeProc;
  /** What the call's input file held when it started. */
  input?: string;
};
type SpawnImpl = (command: string, args: string[], options?: SpawnOptions) => FakeProc;

function readFdText(fd: number): string {
  const parts: Buffer[] = [];
  const buf = Buffer.alloc(4096);
  for (let pos = 0; ; ) {
    const n = readSync(fd, buf, 0, buf.length, pos);
    if (n <= 0) break;
    parts.push(Buffer.from(buf.subarray(0, n)));
    pos += n;
  }
  return Buffer.concat(parts).toString("utf8");
}

function createSpawnSpy(): { spawn: SpawnImpl; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  const spawn: SpawnImpl = (command, args, options) => {
    const proc = createFakeProc();
    const boundFd = Array.isArray(options?.stdio) ? options.stdio[3] : undefined;
    const inputPath = args[args.indexOf("-i") + 1];
    const input =
      typeof boundFd === "number"
        ? readFdText(boundFd)
        : inputPath && existsSync(inputPath)
          ? readFileSync(inputPath, "utf8")
          : undefined;
    calls.push({ command, args, options, proc, input });
    return proc;
  };
  return { spawn, calls };
}

/** Mimics ffmpeg writing its output file before exiting 0. */
function succeed(call: SpawnCall, contents = "fake-h264-bytes"): void {
  const outputPath = call.args.at(-1);
  if (!outputPath) throw new Error("spawn call had no output path arg");
  writeFileSync(outputPath, contents);
  call.proc.emit("close", 0);
}

function fail(call: SpawnCall, code = 1, stderr = "boom"): void {
  call.proc.stderr.emit("data", Buffer.from(stderr));
  call.proc.emit("close", code);
}

// A promise file write closes its file with a CloseReq after the write's own FSReq has answered.
const fsPending = () =>
  process.getActiveResourcesInfo().some((kind) => kind.startsWith("FSReq") || kind === "CloseReq");
// Taken before any test fakes the clock, which fakes setImmediate too.
const ioTurn = globalThis.setImmediate;

/** Lets the module run `times` promise hops, each only once every file call it started has answered. */
async function flush(times = 30): Promise<void> {
  for (let i = 0; i < times; i++) {
    await Promise.resolve();
    while (fsPending()) await new Promise((settled) => ioTurn(settled));
  }
}

/** One more source than the queue can hold, to prove a batch never overflows it. */
function batchSources(projectDir: string): Array<{ sourcePath: string; variant: "h264" }> {
  return Array.from({ length: MAX_CONCURRENT + MAX_QUEUED + 1 }, (_, i) => {
    const sourcePath = join(projectDir, `batch-${i}.mov`);
    writeFileSync(sourcePath, `source-${i}`);
    return { sourcePath, variant: "h264" };
  });
}

/** Answers every ffmpeg spawn until no new one starts. A finished copy reaches the
 * next spawn through several promise hops, hence the deep flush. */
async function answerUntilIdle(
  calls: SpawnCall[],
  answer: (call: SpawnCall) => void,
): Promise<void> {
  for (let done = 0; ; done = calls.length) {
    await flush(50);
    if (calls.length === done) return;
    calls.slice(done).forEach(answer);
  }
}

const tempDirs: string[] = [];

/** The copies in a cache folder, leaving out the small index files that find them again. */
function copiesIn(cacheDir: string): string[] {
  return readdirSync(cacheDir).filter((name) => !/^\.(?:fast|content)-/.test(name));
}

/** Where a lock-verified h264 copy of `bytes` is made: a copy is named by what it holds. */
function copyOfBytes(projectDir: string, bytes: string, version: string): string {
  const bytesHash = createHash("sha256").update(bytes).digest("hex");
  return join(
    projectDir,
    ".transcode-cache",
    `${contentCopyKey(bytesHash, version, "h264", undefined)}.mp4`,
  );
}

// The module resolves projects to their long native form; a Windows runner's temp folder is 8.3 short (RUNNER~1).
function tmpProject(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "hf-proxy-transcoder-")));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.resetModules();
  vi.restoreAllMocks();
  vi.doUnmock("node:child_process");
  vi.doUnmock("@hyperframes/parsers/ff-binaries");
  vi.doUnmock("./windowsReadLock.js");
  delete process.env.HYPERFRAMES_PROXY_MAX_CONCURRENCY;
  delete process.env.HYPERFRAMES_PROXY_MAX_QUEUE;
});

async function mockWindowsReadLock(filePath: string) {
  const bytes = readFileSync(filePath);
  return {
    bytesHash: createHash("sha256").update(bytes).digest("hex"),
    head: bytes.subarray(0, 64),
    isHeld: () => true,
    release: async () => {},
  };
}

/** The core count the next loadModule's transcoder sees; undefined is the machine's own. */
let coresForNextLoad: number | undefined;

async function loadModule(
  spawn: SpawnImpl,
  ffmpegPath: string | undefined,
  isHdr = false,
  hdrTransfer: string | null = isHdr ? "pq" : null,
  codecName?: string,
  durationSeconds?: number,
  streams?: string[],
  token: string | null = "a".repeat(64),
  audioStream?: number,
): Promise<typeof import("./proxyTranscoder.js")> {
  vi.resetModules();
  const cores = coresForNextLoad;
  if (cores === undefined) vi.doUnmock("node:os");
  else
    vi.doMock("node:os", async (importOriginal) => {
      const mocked = {
        ...(await importOriginal<typeof import("node:os")>()),
        availableParallelism: () => cores,
      };
      return { ...mocked, default: mocked };
    });
  vi.doMock("@hyperframes/core/preview-proof", () => ({ previewToken: () => token }));
  vi.doMock("./windowsReadLock.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./windowsReadLock.js")>()),
    acquireWindowsReadLock: mockWindowsReadLock,
  }));
  vi.doMock("node:child_process", () => {
    const mocked = { spawn };
    return { ...mocked, default: mocked };
  });
  vi.doMock("@hyperframes/parsers/ff-binaries", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@hyperframes/parsers/ff-binaries")>()),
    findFfBinary: () => ffmpegPath,
  }));
  vi.doMock("./mediaMetadata.js", () => ({
    probeMediaMetadata: async () => ({
      kind: "video",
      color: { isHdr, hdrTransfer, codecName },
      durationSeconds,
      streams,
      audioStream,
    }),
    probeFirstFrameColour: async () => ({}),
  }));
  return import("./proxyTranscoder.js");
}

describe("resolveProxy on a source that changes", () => {
  const versionOf = (path: string) => sourceVersion(statSync(path, { bigint: true }));
  /** Another file takes the name, then the original comes back: same bytes, size and modified time. */
  const moveAwayAndBack = (path: string): void => {
    const before = versionOf(path);
    // File times move in ticks of a few milliseconds.
    const giveUp = Date.now() + 1000;
    while (versionOf(path) === before) {
      if (Date.now() > giveUp) throw new Error("moving the file left its version as it was");
      renameSync(path, `${path}.away`);
      writeFileSync(path, "another file");
      unlinkSync(path);
      renameSync(`${path}.away`, path);
    }
  };
  const setUp = async (durationSeconds?: number, audioStream?: number) => {
    const { spawn, calls } = createSpawnSpy();
    const module = await loadModule(
      spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      durationSeconds,
      undefined,
      undefined,
      audioStream,
    );
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "clip.mov");
    writeFileSync(sourcePath, "source-bytes");
    const ask = (checkedSource?: BigIntStats, path = sourcePath) =>
      module
        .resolveProxy(projectDir, path, "h264", undefined, { checkedSource })
        .catch((error: unknown) => error);
    const changed = expect.objectContaining({
      message: "media changed while it was copied",
    });
    const copies = () => copiesIn(join(projectDir, ".transcode-cache"));
    const copyPathOf = (path: string) => module.getProxyCachePath(projectDir, path);
    return { calls, projectDir, sourcePath, ask, changed, copies, copyPathOf };
  };

  it("converts the bytes it checked when another file takes the name during the copy", async () => {
    const { calls, projectDir, sourcePath, ask } = await setUp();
    const made = ask();
    await flush();
    const other = join(projectDir, "other.mov");
    writeFileSync(other, "another file");
    renameSync(other, sourcePath);
    expect(calls[0]!.input).toBe("source-bytes");
    if (process.platform === "linux")
      expect(calls[0]!.args[calls[0]!.args.indexOf("-i") + 1]).toBe("/proc/self/fd/3");
    if (process.platform === "darwin")
      expect(calls[0]!.args[calls[0]!.args.indexOf("-i") + 1]).toBe("/dev/fd/3");
    succeed(calls[0]!);
    expect(readFileSync((await made) as string, "utf8")).toBe("fake-h264-bytes");
    expect(
      readdirSync(join(projectDir, ".transcode-cache")).filter((name) => name.startsWith(".in-")),
    ).toEqual([]);
  });

  // fails without the fix: a rejected close of the staged copy skipped removing its file.
  it.skipIf(process.platform === "win32")(
    "removes the staged copy even when closing it fails",
    async () => {
      vi.doMock("node:fs/promises", async (importOriginal) => {
        const real = await importOriginal<typeof import("node:fs/promises")>();
        const open = (async (...args: Parameters<typeof real.open>) => {
          const file = await real.open(...args);
          if (basename(String(args[0])).startsWith(".in-")) {
            const close = file.close.bind(file);
            file.close = async () => {
              await close();
              throw new Error("EIO on close");
            };
          }
          return file;
        }) as typeof real.open;
        return { ...real, open, default: { ...real, open } };
      });
      try {
        const { calls, projectDir, ask } = await setUp();
        const made = ask();
        await flush();
        succeed(calls[0]!);
        expect(await made).toMatchObject({ message: "EIO on close" });
        expect(
          readdirSync(join(projectDir, ".transcode-cache")).filter((n) => n.startsWith(".in-")),
        ).toEqual([]);
      } finally {
        vi.doUnmock("node:fs/promises");
      }
    },
  );

  it("neither copies nor serves a file in any state but the one the caller checked", async () => {
    const { calls, sourcePath, ask, changed, copies } = await setUp();
    const checked = statSync(sourcePath, { bigint: true });
    moveAwayAndBack(sourcePath);
    expect(await ask(checked)).toEqual(changed);
    expect(calls).toEqual([]);

    const made = ask(statSync(sourcePath, { bigint: true }));
    await answerUntilIdle(calls, (call) => succeed(call));
    expect(copies()).toEqual([basename((await made) as string)]);
    expect(await ask(checked)).toEqual(changed);
  });

  it("does not serve a finished copy for a file that changed while it was looked up", async () => {
    let onKey = (_path: string): void => {};
    vi.doMock("./proxyCacheKey.js", async (importOriginal) => {
      const real = await importOriginal<typeof import("./proxyCacheKey.js")>();
      const fastCopyKey: typeof real.fastCopyKey = (path, ...rest) => {
        onKey(path);
        return real.fastCopyKey(path, ...rest);
      };
      return { ...real, fastCopyKey };
    });
    try {
      const { calls, ask, changed } = await setUp();
      const made = ask();
      await answerUntilIdle(calls, (call) => succeed(call));
      expect(await ask()).toBe(await made);
      onKey = moveAwayAndBack;
      expect(await ask()).toEqual(changed);
    } finally {
      vi.doUnmock("./proxyCacheKey.js");
    }
  });

  it("gives another file of the same size its own copy on a drive that keeps times to the second", async () => {
    const second = { mtimeMs: 1_700_000_000_000, mtimeNs: 1_700_000_000_000_000_000n };
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const real = await importOriginal<typeof import("node:fs/promises")>();
      const coarse = <T extends object>(found: T, bigint?: boolean) =>
        Object.assign(
          found,
          bigint
            ? { mtimeNs: second.mtimeNs, ctimeNs: second.mtimeNs }
            : { mtimeMs: second.mtimeMs, ctimeMs: second.mtimeMs },
        );
      const stat = (async (path: string, options?: { bigint?: boolean }) =>
        coarse(await real.stat(path, options), options?.bigint)) as typeof real.stat;
      const open = (async (...args: Parameters<typeof real.open>) => {
        const file = await real.open(...args);
        const own = file.stat.bind(file);
        file.stat = (async (options?: { bigint?: boolean }) =>
          coarse(await own(options), options?.bigint)) as typeof file.stat;
        return file;
      }) as typeof real.open;
      return { ...real, stat, open, default: { ...real, stat, open } };
    });
    try {
      const { calls, projectDir, sourcePath, ask } = await setUp();
      const made = ask();
      await answerUntilIdle(calls, (call) => succeed(call));
      const other = join(projectDir, "other.mov");
      writeFileSync(other, "other-bytes!");
      renameSync(other, sourcePath);
      const next = ask();
      await answerUntilIdle(calls, (call) => succeed(call, "other-copy"));
      expect(await next).not.toBe(await made);
      expect(readFileSync((await next) as string, "utf8")).toBe("other-copy");
    } finally {
      vi.doUnmock("node:fs/promises");
    }
  });

  const stagedIn = (projectDir: string) => {
    const cacheDir = join(projectDir, ".transcode-cache");
    const name = readdirSync(cacheDir).find((entry) => entry.startsWith(".in-"));
    if (!name) throw new Error(`no staged .in- file in ${cacheDir}`);
    return join(cacheDir, name);
  };
  /** Another file takes the name of the copy the converter reads; `back` then puts the first one back. */
  const replaceInput = (projectDir: string, back = false): void => {
    const input = stagedIn(projectDir);
    if (back) return moveAwayAndBack(input);
    writeFileSync(`${input}.other`, "another file");
    renameSync(`${input}.other`, input);
  };

  // On Windows the staged copy is held under a deny-write, deny-rename lock, so no other file can take its name or
  // change its bytes (windowsReadLock.test.ts proves it there); these swaps can only happen elsewhere.
  const swapsStagedCopy = it.skipIf(process.platform === "win32");

  swapsStagedCopy.each([
    ["stays there", false],
    ["leaves again", true],
  ])(
    "publishes nothing when another file takes the converter's input's name and %s",
    async (_, back) => {
      const { calls, projectDir, ask, changed, copies } = await setUp();
      const made = ask();
      await flush();
      replaceInput(projectDir, back);
      succeed(calls[0]!, "a copy of another file");
      expect(await made).toEqual(changed);
      expect(copies()).toEqual([]);

      const next = ask();
      await answerUntilIdle(calls, (call) => succeed(call));
      expect(readFileSync((await next) as string, "utf8")).toBe("fake-h264-bytes");
    },
  );

  swapsStagedCopy.each([
    ["takes the name of", (path: string) => (rmSync(path), writeFileSync(path, "another file"))],
    ["is written into", (path: string) => writeFileSync(path, "another file")],
  ])("converts nothing when another file %s the copy before it is first read", async (_, put) => {
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const real = await importOriginal<typeof import("node:fs/promises")>();
      const open = (async (...args: Parameters<typeof real.open>) => {
        const file = await real.open(...args);
        const found = file.stat;
        if (String(args[0]).includes(".in-"))
          file.stat = ((options) => {
            file.stat = found;
            put(String(args[0]));
            return file.stat(options);
          }) as typeof found;
        return file;
      }) as typeof real.open;
      return { ...real, open, default: { ...real, open } };
    });
    try {
      const { calls, ask, changed } = await setUp();
      expect(await ask()).toEqual(changed);
      expect(calls).toEqual([]);
    } finally {
      vi.doUnmock("node:fs/promises");
    }
  });

  it.skipIf(process.platform === "win32")(
    "converts nothing through a link put in the copy's place, wherever it points later",
    async () => {
      const { calls, projectDir, changed, copies } = await setUp();
      const [twin, other] = ["twin.mov", "other.mov"].map((name) => join(projectDir, name));
      writeFileSync(twin!, "source-bytes");
      writeFileSync(other!, "another file");
      let staged = "";
      const pointAt = (target: string) => (rmSync(staged), symlinkSync(target, staged));
      const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      vi.doMock("node:fs/promises", () => {
        const open = (async (...args: Parameters<typeof real.open>) => {
          const isStaged = basename(String(args[0])).startsWith(".in-");
          if (isStaged && staged) pointAt(twin!);
          const file = await real.open(...args);
          if (isStaged) staged = String(args[0]);
          return file;
        }) as typeof real.open;
        return { ...real, open, default: { ...real, open } };
      });
      try {
        vi.resetModules();
        const { resolveProxy } = await import("./proxyTranscoder.js");
        const made = resolveProxy(projectDir, join(projectDir, "clip.mov"), "h264").catch(
          (error: unknown) => error,
        );
        await flush();
        pointAt(other!);
        const read = readFileSync(staged, "utf8");
        pointAt(twin!);
        if (calls[0]) succeed(calls[0], read);
        expect(await made).toEqual(changed);
        expect(copies()).toEqual([]);
      } finally {
        vi.doUnmock("node:fs/promises");
      }
    },
  );

  swapsStagedCopy(
    "keeps no piece made while another file had the converter's input's name",
    async () => {
      const { calls, projectDir, ask, changed } = await setUp(3 * PIECE_SECONDS + 5);
      const made = ask();
      await flush();
      replaceInput(projectDir);
      succeed(calls[0]!, "a piece of another file");
      await answerUntilIdle(calls, (call) => call.proc.emit("close", null, "SIGKILL"));
      const ended = await made;
      const left = readdirSync(join(projectDir, ".transcode-cache"));
      expect(left.filter((name) => name.startsWith(".part-"))).toEqual([]);
      expect(ended).toEqual(changed);
    },
  );

  swapsStagedCopy("publishes nothing when the sound was read from another file", async () => {
    const { calls, projectDir, ask, changed, copies } = await setUp(3 * PIECE_SECONDS + 5, 0);
    const made = ask();
    await answerUntilIdle(calls, (call) => {
      if (!call.args.includes("-ss") && call.args.includes("aac")) replaceInput(projectDir);
      succeed(call);
    });
    expect(calls.some((call) => call.args.includes("aac"))).toBe(true);
    expect(await made).toEqual(changed);
    expect(copies()).toEqual([]);
  });

  // fails without the fix: swapping the whole cache folder away and back left the staged file's inode and times
  // unchanged while real ffmpeg opened the imposter file at the same path and published its frames.
  it.skipIf(!realFfmpeg || process.platform === "win32")(
    "reads only the verified input via bound descriptor when the entire cache folder is swapped away and back",
    async () => {
      const projectDir = tmpProject();
      const cacheDir = join(projectDir, ".transcode-cache");
      const cacheBackup = join(projectDir, ".transcode-cache-backup");
      const sourcePath = join(projectDir, "white.mp4");
      const imposterPath = join(projectDir, "black.mp4");
      for (const [target, colour] of [
        [sourcePath, "white"],
        [imposterPath, "black"],
      ] as const) {
        execFileSync(
          realFfmpeg!,
          [
            "-y",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            `color=c=${colour}:s=64x64:r=10:d=0.5`,
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            target,
          ],
          { encoding: "utf8" },
        );
      }
      // Intercept the real ffmpeg spawn to swap the whole cache directory for an imposter right before ffmpeg opens
      // its input, and restore the real cache directory after ffmpeg finishes (before stillChecked runs).
      let swapped = false;
      vi.doMock("node:child_process", async (importOriginal) => {
        const real = await importOriginal<typeof import("node:child_process")>();
        const spawn: typeof real.spawn = ((...args: Parameters<typeof real.spawn>) => {
          const [cmd, argv] = args;
          const isEncode =
            String(cmd).includes("ffmpeg") && Array.isArray(argv) && argv.includes("-progress");
          if (isEncode && !swapped) {
            swapped = true;
            const stagedName = readdirSync(cacheDir).find((name) => name.startsWith(".in-"))!;
            const outPath = argv.at(-1)!;
            renameSync(cacheDir, cacheBackup);
            mkdirSync(cacheDir);
            cpSync(imposterPath, join(cacheDir, stagedName));
            const proc = real.spawn(...args);
            const realOut = join(cacheBackup, basename(outPath));
            const origEmit = proc.emit.bind(proc);
            proc.emit = ((event: string, ...rest: unknown[]) => {
              if (event === "close") {
                if (existsSync(outPath)) cpSync(outPath, realOut);
                rmSync(cacheDir, { recursive: true, force: true });
                renameSync(cacheBackup, cacheDir);
              }
              return origEmit(event, ...rest);
            }) as typeof proc.emit;
            return proc;
          }
          return real.spawn(...args);
        }) as typeof real.spawn;
        return { ...real, spawn, default: { ...real, spawn } };
      });
      try {
        vi.resetModules();
        vi.doUnmock("./mediaMetadata.js");
        vi.doUnmock("@hyperframes/core/preview-proof");
        const { resolveProxy } = await import("./proxyTranscoder.js");
        const proxyPath = await resolveProxy(projectDir, sourcePath, "h264");
        expect(swapped).toBe(true);
        // The verified source is bright white (luma > 200); the swapped-in imposter is pitch black (luma < 30).
        expect(meanLuma(proxyPath)).toBeGreaterThan(200);
      } finally {
        vi.doUnmock("node:child_process");
      }
    },
    30_000,
  );

  // fails without the fix: old v7 content-index entries written before verified input binding were reused.
  it("ignores a pre-existing v7 content index and re-encodes under the current cache version", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, CACHE_DIR_NAME, PROXY_PARAMS_VERSION } = await loadModule(
      spawn,
      FFMPEG_PATH,
    );
    const { contentCopyKey, contentIndexPath } = await import("./proxyCacheKey.js");
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "clip.mov");
    const bytes = "verified-source-bytes";
    writeFileSync(sourcePath, bytes);
    const bytesHash = createHash("sha256").update(bytes).digest("hex");
    const cacheDir = join(projectDir, CACHE_DIR_NAME);
    mkdirSync(cacheDir, { recursive: true });
    const legacyProxy = join(cacheDir, `${"9".repeat(64)}.mp4`);
    writeFileSync(legacyProxy, "legacy-unverified-proxy");
    const legacyIndex = contentIndexPath(
      cacheDir,
      contentCopyKey(bytesHash, "v7", "h264", undefined),
    );
    writeFileSync(legacyIndex, basename(legacyProxy));

    expect(PROXY_PARAMS_VERSION).not.toBe("v7");
    const pending = resolveProxy(projectDir, sourcePath, "h264");
    await flush();
    expect(calls).toHaveLength(1);
    succeed(calls[0]!, "fresh-verified-proxy");
    const made = await pending;
    expect(made).not.toBe(legacyProxy);
    expect(readFileSync(made, "utf8")).toBe("fresh-verified-proxy");
  });

  // fails without the fix: the sweep a finished copy starts removed that copy once the job let go of it.
  it("keeps a proxy it just made through the sweep that copy starts, even over the size budget", async () => {
    const sweeps: Promise<unknown>[] = [];
    vi.stubEnv("HYPERFRAMES_PROXY_CACHE_MAX_BYTES", "1");
    try {
      vi.doMock("./proxyCache.js", async (importOriginal) => {
        const actual = await importOriginal<typeof import("./proxyCache.js")>();
        const cleanupProxyCache: typeof actual.cleanupProxyCache = (...args) => {
          const sweep = actual.cleanupProxyCache(...args);
          sweeps.push(sweep);
          return sweep;
        };
        return { ...actual, cleanupProxyCache };
      });
      const { spawn, calls } = createSpawnSpy();
      const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH);
      const projectDir = tmpProject();
      const sourcePath = join(projectDir, "clip.mov");
      writeFileSync(sourcePath, "source-bytes");

      const pending = resolveProxy(projectDir, sourcePath, "h264");
      await flush();
      succeed(calls[0]!, "fresh-proxy-bytes");
      const made = await pending;
      await vi.waitFor(() => expect(sweeps).not.toHaveLength(0));
      await Promise.all(sweeps);

      expect(readFileSync(made, "utf8")).toBe("fresh-proxy-bytes");
    } finally {
      vi.doUnmock("./proxyCache.js");
      vi.unstubAllEnvs();
    }
  });

  // fails without the fix: a proxy another job made while this one queued went out with no hold, so a sweep took it.
  it("keeps a proxy another job made while this one waited for a slot", async () => {
    const sweeps: Promise<unknown>[] = [];
    vi.stubEnv("HYPERFRAMES_PROXY_MAX_CONCURRENCY", "1");
    vi.stubEnv("HYPERFRAMES_PROXY_CACHE_MAX_BYTES", "1");
    vi.stubEnv("HYPERFRAMES_PROXY_CACHE_SWEEP_INTERVAL_MS", "1");
    try {
      vi.doMock("./proxyCache.js", async (importOriginal) => {
        const actual = await importOriginal<typeof import("./proxyCache.js")>();
        const cleanupProxyCache: typeof actual.cleanupProxyCache = (...args) => {
          const sweep = actual.cleanupProxyCache(...args);
          sweeps.push(sweep);
          return sweep;
        };
        return { ...actual, cleanupProxyCache };
      });
      const { spawn, calls } = createSpawnSpy();
      const { resolveProxy, getProxyCachePath } = await loadModule(spawn, FFMPEG_PATH);
      const projectDir = tmpProject();
      const [first, second] = [join(projectDir, "first.mov"), join(projectDir, "second.mov")];
      writeFileSync(first, "first-bytes");
      writeFileSync(second, "second-bytes");

      const making = resolveProxy(projectDir, first, "h264");
      await flush();
      const waiting = resolveProxy(projectDir, second, "h264");
      await flush();
      const madeMeanwhile = await getProxyCachePath(projectDir, second);
      writeFileSync(madeMeanwhile, "made-by-another-job");
      utimesSync(madeMeanwhile, new Date(1_000), new Date(1_000));
      succeed(calls[0]!, "first-proxy");
      await making;
      expect(await waiting).toBe(madeMeanwhile);
      await Promise.all(sweeps);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await resolveProxy(projectDir, first, "h264");
      await Promise.all(sweeps);

      expect(calls).toHaveLength(1);
      expect(readFileSync(madeMeanwhile, "utf8")).toBe("made-by-another-job");
    } finally {
      vi.doUnmock("./proxyCache.js");
      vi.unstubAllEnvs();
    }
  });

  type FsPromises = typeof import("node:fs/promises");
  /** The module with each sweep recorded, `fake` over the file calls, and `watch` told of each cache-file check. */
  async function loadSweeping(
    fake: (real: FsPromises) => Partial<FsPromises>,
    watch: (path: string) => void = () => {},
  ) {
    const sweeps: Promise<unknown>[] = [];
    vi.stubEnv("HYPERFRAMES_PROXY_CACHE_SWEEP_INTERVAL_MS", "1");
    vi.doMock("./proxyCache.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./proxyCache.js")>();
      const cleanupProxyCache: typeof actual.cleanupProxyCache = (...args) => {
        const sweep = actual.cleanupProxyCache(...args);
        sweeps.push(sweep);
        return sweep;
      };
      return { ...actual, cleanupProxyCache };
    });
    vi.doMock("./safePath.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./safePath.js")>();
      const isProjectCacheFileAsync: typeof actual.isProjectCacheFileAsync = (root, file) => (
        watch(file), actual.isProjectCacheFileAsync(root, file)
      );
      return { ...actual, isProjectCacheFileAsync };
    });
    const real = await vi.importActual<FsPromises>("node:fs/promises");
    vi.doMock("node:fs/promises", () => {
      const faked = fake(real);
      return { ...real, ...faked, default: { ...real, ...faked } };
    });
    const { spawn, calls } = createSpawnSpy();
    const loaded = await loadModule(spawn, FFMPEG_PATH);
    let stills = 0;
    /** Makes a still of another clip, whose finish starts a sweep. */
    const sweepStarted = async (projectDir: string) => {
      const before = sweeps.length;
      const other = join(projectDir, `other-${(stills += 1)}.mov`);
      writeFileSync(other, `other-bytes-${stills}`);
      const still = loaded.resolveStill(projectDir, other, 1);
      await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0));
      await flush();
      succeed(calls.at(-1)!, "still-bytes");
      await still;
      await vi.waitFor(() => expect(sweeps.length).toBeGreaterThan(before));
    };
    return { ...loaded, calls, sweeps, sweepStarted };
  }

  const fortyDaysOld = (path: string) => {
    const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    utimesSync(path, longAgo, longAgo);
  };
  /** Moves the clock past every hand-out hold. */
  const pastHandOutHolds = () => {
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 61_000);
  };
  const unmockSweeping = () => {
    vi.doUnmock("./proxyCache.js");
    vi.doUnmock("./safePath.js");
    vi.doUnmock("node:fs/promises");
    vi.unstubAllEnvs();
  };

  // fails without the fix: a fresh copy has no hold while its job cleans up, so a sweep then removes it.
  it("a fresh copy stays held until its job has finished cleaning up", async () => {
    const gate = { reached: false, release: () => {} };
    const held = new Promise<void>((resolve) => (gate.release = resolve));
    vi.stubEnv("HYPERFRAMES_PROXY_CACHE_MAX_BYTES", "1");
    try {
      const env = await loadSweeping((real) => ({
        rm: (async (...args: Parameters<typeof real.rm>) => {
          if (basename(String(args[0])).startsWith(".lock-") && !gate.reached) {
            gate.reached = true;
            await held;
          }
          return real.rm(...args);
        }) as typeof real.rm,
      }));
      const projectDir = tmpProject();
      const source = join(projectDir, "clip.mov");
      writeFileSync(source, "clip-bytes");

      const resolving = env.resolveProxy(projectDir, source, "h264");
      await vi.waitFor(() => expect(env.calls.length).toBe(1));
      succeed(env.calls[0]!, "fresh-copy");
      await vi.waitFor(() => expect(gate.reached).toBe(true));
      pastHandOutHolds();
      await env.sweepStarted(projectDir);
      await Promise.all(env.sweeps);
      gate.release();

      expect(existsSync(await resolving)).toBe(true);
    } finally {
      unmockSweeping();
    }
  });

  // fails without the fix: one request's hand-out cleared every claim on the path, another's still in flight.
  it("one request handing out a cached proxy leaves another request's claim on it", async () => {
    const gate = { proxy: "", armed: false, holds: [] as Array<() => void> };
    try {
      const env = await loadSweeping(
        (real) => ({
          stat: (async (...args: Parameters<typeof real.stat>) => {
            if (gate.armed && gate.holds.length < 2 && String(args[0]).endsWith("hit.mov")) {
              gate.armed = false;
              await new Promise<void>((resolve) => gate.holds.push(resolve));
            }
            return real.stat(...args);
          }) as typeof real.stat,
        }),
        (path) => void (path === gate.proxy && (gate.armed = true)),
      );
      const projectDir = tmpProject();
      const hit = join(projectDir, "hit.mov");
      writeFileSync(hit, "hit-bytes");
      const cached = await env.getProxyCachePath(projectDir, hit);
      mkdirSync(dirname(cached), { recursive: true });
      writeFileSync(cached, "cached-proxy");
      fortyDaysOld(cached);
      gate.proxy = cached;

      const first = env.resolveProxy(projectDir, hit, "h264");
      await vi.waitFor(() => expect(gate.holds).toHaveLength(1));
      const second = env.resolveProxy(projectDir, hit, "h264");
      await vi.waitFor(() => expect(gate.holds).toHaveLength(2));
      gate.holds[0]!();
      expect(await first).toBe(cached);
      fortyDaysOld(cached);
      pastHandOutHolds();
      await env.sweepStarted(projectDir);
      await Promise.all(env.sweeps);
      gate.holds[1]!();

      expect(existsSync(await second)).toBe(true);
    } finally {
      unmockSweeping();
    }
  });

  // fails without the fix: the lock sees the copy as made, a sweep removes it, and the request fails.
  it("a copy removed while the lock reported it made is made again", async () => {
    const vanish = { path: "", done: false };
    vi.doMock("./proxyLock.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("./proxyLock.js")>();
      const acquireCopyLock: typeof actual.acquireCopyLock = async (...args) => {
        const release = await actual.acquireCopyLock(...args);
        if (!release && args[0] === vanish.path && !vanish.done) {
          vanish.done = true;
          rmSync(args[0]);
        }
        return release;
      };
      return { ...actual, acquireCopyLock };
    });
    try {
      const { spawn, calls } = createSpawnSpy();
      const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH);
      const projectDir = tmpProject();
      const source = join(projectDir, "clip.mov");
      writeFileSync(source, "clip-bytes");
      const first = resolveProxy(projectDir, source, "h264");
      await vi.waitFor(() => expect(calls.length).toBe(1));
      succeed(calls[0]!, "first-copy");
      const copy = await first;
      for (const name of readdirSync(dirname(copy)))
        if (name.startsWith(".fast-") || name.startsWith(".content-"))
          rmSync(join(dirname(copy), name));
      vanish.path = copy;

      const again = resolveProxy(projectDir, source, "h264");
      await vi.waitFor(() => expect(calls.length).toBe(2));
      succeed(calls[1]!, "made-again");

      expect(vanish.done).toBe(true);
      expect(readFileSync(await again, "utf8")).toBe("made-again");
    } finally {
      vi.doUnmock("./proxyLock.js");
    }
  });

  // fails without the fix: a job's claim lasted until a caller took its path, so with no taker it lasted forever.
  // The 0 ms wait runs out only once the twin's job is held at its index write, so the job is always mid-way.
  const held = { armed: false, reached: () => {}, release: () => {}, timers: { mockRestore() {} } };
  const waitOnlyOnceHeld = () => {
    held.armed = true;
    const reached = new Promise<void>((done) => (held.reached = done));
    const real = setTimeout;
    held.timers = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((fn, ms, ...args) =>
        real(
          ms === 0 ? () => void reached.then(() => fn(...args)) : fn,
          ms,
          ...args,
        )) as typeof setTimeout);
    return { waitMs: 0 };
  };
  for (const [ending, setUp] of [
    ["its caller stopped waiting", async () => waitOnlyOnceHeld()],
    [
      "it failed after finding the copy",
      async (fastIndex: string) => (mkdirSync(join(fastIndex, "x"), { recursive: true }), {}),
    ],
  ] as const) {
    it(`a job's claims end with the job when ${ending}`, async () => {
      try {
        const env = await loadSweeping((real) => ({
          chmod: async (path, mode) => {
            if (held.armed && String(path).includes(".fast-")) {
              const released = new Promise<void>((done) => (held.release = done));
              held.reached();
              await released;
            }
            return real.chmod(path, mode);
          },
        }));
        const projectDir = tmpProject();
        const [made, twin] = [join(projectDir, "made.mov"), join(projectDir, "twin.mov")];
        writeFileSync(made, "same-bytes");
        writeFileSync(twin, "same-bytes");
        const first = env.resolveProxy(projectDir, made, "h264");
        await vi.waitFor(() => expect(env.calls.length).toBe(1));
        succeed(env.calls[0]!);
        const copy = await first;
        fortyDaysOld(copy);
        const fastIndex = join(
          dirname(copy),
          `.fast-${basename(await env.getProxyCachePath(projectDir, twin), ".mp4")}`,
        );

        const options = await setUp(fastIndex);
        const settled = await env.resolveProxy(projectDir, twin, "h264", undefined, options).then(
          () => "served",
          () => "failed",
        );
        held.armed = false;
        held.release();
        await vi.waitFor(() => expect(existsSync(fastIndex) || settled === "failed").toBe(true));
        await flush();
        pastHandOutHolds();
        await env.sweepStarted(projectDir);
        await Promise.all(env.sweeps);

        expect(settled).toBe("failed");
        expect(existsSync(copy)).toBe(false);
      } finally {
        held.timers.mockRestore();
        unmockSweeping();
      }
    });
  }

  // fails without the fix: the hit was checked, then the resolver waited on its source while a sweep removed it.
  it("a cache hit paused before it hands out its proxy keeps it through a sweep", async () => {
    const sweeps: Promise<unknown>[] = [];
    const gate = { armed: false, paused: false, release: () => {} };
    const held = new Promise<void>((resolve) => (gate.release = resolve));
    let proxy = "";
    vi.stubEnv("HYPERFRAMES_PROXY_CACHE_SWEEP_INTERVAL_MS", "1");
    try {
      vi.doMock("./proxyCache.js", async (importOriginal) => {
        const actual = await importOriginal<typeof import("./proxyCache.js")>();
        const cleanupProxyCache: typeof actual.cleanupProxyCache = (...args) => {
          const sweep = actual.cleanupProxyCache(...args);
          sweeps.push(sweep);
          return sweep;
        };
        return { ...actual, cleanupProxyCache };
      });
      const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      vi.doMock("node:fs/promises", () => {
        const lstat = (async (...args: Parameters<typeof real.lstat>) => {
          if (proxy && String(args[0]) === proxy) gate.armed = true;
          return real.lstat(...args);
        }) as typeof real.lstat;
        const stat = (async (...args: Parameters<typeof real.stat>) => {
          if (gate.armed && !gate.paused && String(args[0]).endsWith("hit.mov")) {
            gate.paused = true;
            await held;
          }
          return real.stat(...args);
        }) as typeof real.stat;
        const fake = { lstat, stat };
        return { ...real, ...fake, default: { ...real, ...fake } };
      });
      const { spawn, calls } = createSpawnSpy();
      const { resolveProxy, resolveStill, getProxyCachePath } = await loadModule(
        spawn,
        FFMPEG_PATH,
      );
      const projectDir = tmpProject();
      const [hit, other] = [join(projectDir, "hit.mov"), join(projectDir, "other.mov")];
      writeFileSync(hit, "hit-bytes");
      writeFileSync(other, "other-bytes");
      const cached = await getProxyCachePath(projectDir, hit);
      mkdirSync(dirname(cached), { recursive: true });
      writeFileSync(cached, "cached-proxy");
      const longAgo = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      utimesSync(cached, longAgo, longAgo);
      proxy = cached;

      const resolving = resolveProxy(projectDir, hit, "h264");
      await vi.waitFor(() => expect(gate.paused).toBe(true));
      const still = resolveStill(projectDir, other, 1);
      await flush();
      succeed(calls.at(-1)!, "still-bytes");
      await still;
      await vi.waitFor(() => expect(sweeps).not.toHaveLength(0));
      await Promise.all(sweeps);
      gate.release();
      const served = await resolving;

      expect(existsSync(served)).toBe(true);
    } finally {
      vi.doUnmock("./proxyCache.js");
      vi.doUnmock("node:fs/promises");
      vi.unstubAllEnvs();
    }
  });

  describe("the converter's input when the cache is swept", () => {
    const HOURS = 2 * 60 * 60 * 1000;
    afterEach(() => void vi.useRealTimers());
    const running = async () => {
      const made = await setUp();
      const cacheDir = join(made.projectDir, ".transcode-cache");
      const done = made.ask();
      await answerUntilIdle(made.calls, (call) => succeed(call));
      await done;
      const other = join(made.projectDir, "long.mov");
      writeFileSync(other, "long-bytes");
      const before = made.calls.length;
      const job = made.ask(undefined, other);
      await flush();
      const call = made.calls[before]!;
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + HOURS });
      const lock = join(cacheDir, readdirSync(cacheDir).find((name) => name.startsWith(".lock-"))!);
      return { ...made, cacheDir, job, call, input: stagedIn(made.projectDir), lock };
    };
    /** A sweep by another process: it knows none of this one's jobs. */
    const sweptElsewhere = async (cacheDir: string) => {
      vi.resetModules();
      const { cleanupProxyCache } = await import("./proxyCache.js");
      return (await cleanupProxyCache(cacheDir, { minSweepIntervalMs: 0 })).removed;
    };

    it.each([
      ["with its lock", false],
      ["without one", true],
    ])("survives this process's sweep past the hour, %s", async (_, unlocked) => {
      const { ask, job, call, input, lock } = await running();
      if (unlocked) rmSync(lock);
      await ask();
      expect(existsSync(input)).toBe(true);
      succeed(call);
      expect(readFileSync((await job) as string, "utf8")).toBe("fake-h264-bytes");
      expect(existsSync(input)).toBe(false);
    });

    it("survives another process's sweep past the hour while its job runs", async () => {
      const { cacheDir, job, call, input } = await running();
      expect(await sweptElsewhere(cacheDir)).toEqual([]);
      expect(existsSync(input)).toBe(true);
      succeed(call);
      expect(readFileSync((await job) as string, "utf8")).toBe("fake-h264-bytes");
    });

    it.each([
      ["its process ended", (lock: string) => writeFileSync(lock, "2147483646")],
      ["it has no lock", (lock: string) => rmSync(lock)],
    ])("is swept once the hour is up when %s", async (_, abandon) => {
      const { cacheDir, input, lock } = await running();
      abandon(lock);
      expect(await sweptElsewhere(cacheDir)).toEqual([input]);
      expect(existsSync(input)).toBe(false);
    });

    it("is swept when abandoned, whatever its source's name ended in", async () => {
      const { cacheDir, input, lock } = await running();
      rmSync(lock);
      const odd = ["", ".mov (copy)"].map((ending) => input.replace(/\.mov$/, ending));
      for (const path of odd) cpSync(input, path);
      for (const path of odd) utimesSync(path, new Date(0), new Date(0));
      expect((await sweptElsewhere(cacheDir)).sort()).toEqual([input, ...odd].sort());
    });
  });

  describe("the converter's input while its copy has no lock", () => {
    const ended = 2147483646;
    /** The sweep in a process of its own, two hours from now. */
    const sweptByAnotherProcess = (cacheDir: string): string[] => {
      const module = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "proxyCache.ts"));
      const sweep = `const { cleanupProxyCache } = await import(${JSON.stringify(module.href)});
        const options = { minSweepIntervalMs: 0, now: Date.now() + 2 * 60 * 60 * 1000 };
        console.log(JSON.stringify((await cleanupProxyCache(${JSON.stringify(cacheDir)}, options)).removed));`;
      const ran = spawnSync("bun", ["-e", sweep], { encoding: "utf8" });
      expect(ran.stderr).toBe("");
      return JSON.parse(ran.stdout);
    };

    it.each(["write", "createReadStream", "close"] as const)(
      "survives another process's sweep past the hour held in its %s, and only abandoned ones go",
      async (phase) => {
        const { calls, projectDir } = await setUp();
        let reached = (): void => {};
        const held = new Promise<void>((done) => (reached = done));
        let letGo = (): void => {};
        const gate = new Promise<void>((done) => (letGo = done));
        const wait = () => (reached(), gate);
        const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
        vi.doMock("node:fs/promises", () => {
          const open = (async (...args: Parameters<typeof real.open>) => {
            const file = await real.open(...args);
            if (!basename(String(args[0])).startsWith(".in-")) return file;
            const was = {
              write: file.write,
              createReadStream: file.createReadStream,
              close: file.close,
            };
            if (phase === "write")
              file.write = (async (...rest: []) => (
                await wait(), was.write.apply(file, rest)
              )) as never;
            if (phase === "close" && process.platform !== "win32" && args[1] !== "r")
              file.close = async () => (await wait(), was.close.call(file));
            if (phase === "createReadStream" && process.platform !== "win32")
              file.createReadStream = ((options: object) =>
                Readable.from(
                  (async function* () {
                    await wait();
                    yield* was.createReadStream.call(file, options);
                  })(),
                )) as never;
            return file;
          }) as typeof real.open;
          return { ...real, open, default: { ...real, open } };
        });
        if (process.platform === "win32") {
          vi.doMock("./windowsReadLock.js", async (importOriginal) => ({
            ...(await importOriginal<typeof import("./windowsReadLock.js")>()),
            acquireWindowsReadLock: async (filePath: string) => {
              if (phase === "createReadStream") await wait();
              const lock = await mockWindowsReadLock(filePath);
              return {
                ...lock,
                release: async () => {
                  if (phase === "close") await wait();
                  await lock.release();
                },
              };
            },
          }));
        }
        try {
          vi.resetModules();
          const { resolveProxy } = await import("./proxyTranscoder.js");
          const cacheDir = join(projectDir, ".transcode-cache");
          const made = resolveProxy(projectDir, join(projectDir, "clip.mov"), "h264");
          const spawned = () => vi.waitFor(() => expect(calls).toHaveLength(1));
          if (phase === "close") succeed((await spawned(), calls[0]!));
          await held;
          const names = readdirSync(cacheDir);
          expect(names.filter((name) => name.startsWith(".lock-"))).toEqual([]);
          const input = join(cacheDir, names.find((name) => name.startsWith(".in-"))!);
          const abandoned = input.replace(`.in-${process.pid}-`, `.in-${ended}-`);
          if (abandoned !== input) writeFileSync(abandoned, "left behind");
          expect(sweptByAnotherProcess(cacheDir)).toEqual(abandoned === input ? [] : [abandoned]);
          expect(existsSync(input)).toBe(true);
          letGo();
          if (phase !== "close") succeed((await spawned(), calls[0]!));
          expect(readFileSync(await made, "utf8")).toBe("fake-h264-bytes");
          expect(readdirSync(cacheDir).filter((name) => name.startsWith(".in-"))).toEqual([]);
        } finally {
          letGo();
          vi.doUnmock("node:fs/promises");
        }
      },
    );
  });

  it("shares the copy in progress with another state of the file that holds the same bytes", async () => {
    const { calls, sourcePath, ask, copyPathOf } = await setUp();
    const first = ask();
    await flush();
    moveAwayAndBack(sourcePath);
    const second = ask(statSync(sourcePath, { bigint: true }));
    await flush();
    expect(calls).toHaveLength(1);
    await answerUntilIdle(calls, (call) => succeed(call));
    expect(await second).toBe(await first);
    expect(await copyPathOf(sourcePath)).toBe(await first);
  });

  it("does not file a finished copy under a file that changed while its content was read", async () => {
    process.env.HYPERFRAMES_PROXY_MAX_CONCURRENCY = "1";
    const { calls, projectDir, ask, changed } = await setUp();
    const made = ask();
    await answerUntilIdle(calls, (call) => succeed(call));
    const other = join(projectDir, "other.mov");
    writeFileSync(other, "other-bytes");
    const twin = join(projectDir, "twin.mov");
    writeFileSync(twin, "source-bytes");
    const holdsTheSlot = ask(undefined, other);
    await flush();
    const waiting = ask(undefined, twin);
    await flush();
    moveAwayAndBack(twin);
    succeed(calls.at(-1)!);
    expect(await waiting).toEqual(changed);
    await holdsTheSlot;
    expect(await ask(undefined, twin)).toBe(await made);
  });

  it("keeps its finished pieces once the file was moved away and back with the same bytes", async () => {
    const { calls, sourcePath, ask } = await setUp(3 * PIECE_SECONDS + 5);
    const first = ask();
    await flush();
    moveAwayAndBack(sourcePath);
    succeed(calls[0]!);
    await flush(50);
    calls[1]!.proc.emit("close", null, "SIGKILL");
    expect(await first).toBeInstanceOf(Error);
    const before = calls.length;

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
    const second = ask();
    await answerUntilIdle(calls, (call) => succeed(call));
    vi.useRealTimers();
    await second;
    const starts = calls.slice(before).map((call) => call.args[call.args.indexOf("-ss") + 1]);
    expect(starts).toContain(String(PIECE_SECONDS));
    expect(starts).not.toContain("0");
  });
});

describe("resolveProxy on a long source", () => {
  // Three pieces: two full ones and a last that takes the remainder.
  const LONG_SECONDS = 3 * PIECE_SECONDS + 5;
  const startsOf = (calls: SpawnCall[]): string[] =>
    calls
      .filter((call) => call.args.includes("-ss"))
      .map((call) => call.args[call.args.indexOf("-ss") + 1]!);

  it("copies in pieces, and a stopped copy continues from its finished pieces", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, getProxyCachePath, clearFailedTranscodesForTest } = await loadModule(
      spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      LONG_SECONDS,
    );
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "long.mov");
    writeFileSync(sourcePath, "source-bytes");
    const cacheDirectory = join(projectDir, ".transcode-cache");

    const first = resolveProxy(projectDir, sourcePath).catch((error: unknown) => error);
    await flush();
    succeed(calls[0]!);
    await flush(50);
    calls[1]!.proc.emit("close", null, "SIGKILL");
    expect(await first).toBeInstanceOf(Error);
    expect(startsOf(calls)).toEqual(["0", String(PIECE_SECONDS)]);
    expect(readdirSync(cacheDirectory)).toHaveLength(1);

    clearFailedTranscodesForTest();
    const heard: Array<{ doneSeconds: number; totalSeconds?: number }> = [];
    const second = resolveProxy(projectDir, sourcePath, "h264", undefined, {
      onProgress: (progress) => heard.push(progress),
    });
    for (let answered = calls.length; ; answered = calls.length) {
      await flush(50);
      if (calls.length === answered) break;
      calls.slice(answered).forEach((call) => succeed(call));
    }

    const made = await second;
    expect(made).toBe(await getProxyCachePath(projectDir, sourcePath));
    // Only the pieces that were missing were encoded again; the last one runs to the end.
    expect(startsOf(calls)).toEqual([
      "0",
      String(PIECE_SECONDS),
      String(PIECE_SECONDS),
      String(2 * PIECE_SECONDS),
    ]);
    // The retry says at once how much the stopped run left done, then counts on from it.
    expect(heard[0]).toEqual({ doneSeconds: PIECE_SECONDS, totalSeconds: LONG_SECONDS });
    expect(heard.at(-1)).toEqual({ doneSeconds: LONG_SECONDS, totalSeconds: LONG_SECONDS });
    expect(calls.at(-1)!.args).toEqual(expect.arrayContaining(["-f", "concat", "-c", "copy"]));
    expect(copiesIn(cacheDirectory)).toEqual([basename(made)]);
  });

  const answerAll = async (calls: SpawnCall[]): Promise<void> => {
    for (let answered = 0; ; answered = calls.length) {
      await flush(50);
      if (calls.length === answered) break;
      calls.slice(answered).forEach((call) => succeed(call));
    }
  };

  /** A copy of `first` stopped after its first piece, then `second` asked: the starts of the pieces the second made. */
  const stopThenAsk = async (bytesBefore: string, then: (first: string) => string) => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(
      spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      LONG_SECONDS,
    );
    const projectDir = tmpProject();
    const first = join(projectDir, "long.mov");
    writeFileSync(first, bytesBefore);
    const stopped = resolveProxy(projectDir, first).catch((error: unknown) => error);
    await flush();
    succeed(calls[0]!);
    await flush(50);
    calls[1]!.proc.emit("close", null, "SIGKILL");
    expect(await stopped).toBeInstanceOf(Error);
    const before = calls.length;
    const second = resolveProxy(projectDir, then(first));
    await answerAll(calls);
    await second;
    return startsOf(calls.slice(before));
  };

  it("continues a stopped copy from its pieces when the same bytes come back at another path", async () => {
    const starts = await stopThenAsk("source-bytes", (first) => {
      const moved = join(dirname(first), "renamed.mov");
      cpSync(first, moved);
      rmSync(first);
      return moved;
    });
    expect(starts).toEqual([String(PIECE_SECONDS), String(2 * PIECE_SECONDS)]);
  });

  it("makes every piece again when other bytes take the stopped copy's path", async () => {
    const starts = await stopThenAsk("source-bytes", (first) => {
      writeFileSync(first, "edited-bytes");
      return first;
    });
    expect(starts).toEqual(["0", String(PIECE_SECONDS), String(2 * PIECE_SECONDS)]);
  });

  it("keeps the finished pieces of a running copy through a sweep past the hour", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(
      spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      LONG_SECONDS,
    );
    const projectDir = tmpProject();
    const [done, running] = ["done.mov", "running.mov"].map((name) => join(projectDir, name));
    writeFileSync(done!, "done-bytes");
    writeFileSync(running!, "running-bytes");
    const made = resolveProxy(projectDir, done!);
    await answerAll(calls);
    await made;
    const before = calls.length;
    const copy = resolveProxy(projectDir, running!);
    await flush();
    succeed(calls[before]!);
    await flush(50);
    const pieces = () =>
      readdirSync(join(projectDir, ".transcode-cache")).filter((name) => name.startsWith(".part-"));
    expect(pieces()).toHaveLength(1);

    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 60 * 60 * 1000 });
    try {
      await resolveProxy(projectDir, done!);
    } finally {
      vi.useRealTimers();
    }
    expect(pieces()).toHaveLength(1);
    await answerAll(calls);
    await copy;
  });

  it("joins pieces through the shared concat input, which allows only local mp4, mov or webm files", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(
      spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      LONG_SECONDS,
    );
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "long.mov");
    writeFileSync(sourcePath, "source-bytes");
    const result = resolveProxy(projectDir, sourcePath);
    await answerAll(calls);
    await result;
    const joinArgs = calls.at(-1)!.args;
    expect(joinArgs.slice(1, 15)).toEqual([
      "-copyts",
      "-xerror",
      "-protocol_whitelist",
      "file",
      "-f",
      "concat",
      "-safe",
      "0",
      "-format_whitelist",
      "concat,mov,matroska",
      "-i",
      expect.stringMatching(/\.txt$/),
      "-c",
      "copy",
    ]);
  });

  async function loadWithSound(probePiece: (signal?: AbortSignal) => unknown = () => undefined) {
    const { spawn, calls } = createSpawnSpy();
    vi.resetModules();
    vi.doMock("@hyperframes/core/preview-proof", () => ({ previewToken: () => "a".repeat(64) }));
    vi.doMock("./windowsReadLock.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./windowsReadLock.js")>()),
      acquireWindowsReadLock: mockWindowsReadLock,
    }));
    vi.doMock("node:child_process", () => ({ spawn, default: { spawn } }));
    vi.doMock("@hyperframes/parsers/ff-binaries", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@hyperframes/parsers/ff-binaries")>()),
      findFfBinary: () => FFMPEG_PATH,
    }));
    vi.doMock("./mediaMetadata.js", () => ({
      probeMediaMetadata: async (path: string, _runner?: unknown, signal?: AbortSignal) =>
        (path.includes(".part-") && probePiece(signal)) || {
          kind: "video",
          color: { isHdr: false, hdrTransfer: null },
          durationSeconds: LONG_SECONDS,
          audioStream: 0,
        },
      probeFirstFrameColour: async () => ({}),
    }));
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "talk.mov");
    writeFileSync(sourcePath, "source-bytes");
    const leftIn = () =>
      readdirSync(join(projectDir, ".transcode-cache")).filter((name) =>
        /^\.(part|tmp)-/.test(name),
      );
    return { ...(await import("./proxyTranscoder.js")), calls, projectDir, sourcePath, leftIn };
  }
  const isJoin = (call: SpawnCall) => call.args.includes("concat");

  it("makes every piece again after a join ffmpeg refuses, and leaves no picture behind", async () => {
    const { resolveProxy, getProxyCachePath, clearFailedTranscodesForTest, ...made } =
      await loadWithSound();
    const { calls, projectDir, sourcePath, leftIn } = made;

    const refused = resolveProxy(projectDir, sourcePath).catch((error: unknown) => error);
    await answerUntilIdle(calls, (call) => {
      if (!isJoin(call)) return succeed(call);
      writeFileSync(call.args.at(-1)!, "partial picture");
      fail(call, 1, "Impossible to open piece");
    });
    expect(await refused).toBeInstanceOf(Error);
    expect(leftIn()).toEqual([]);

    clearFailedTranscodesForTest();
    const piecesBefore = startsOf(calls).length;
    const answered = new Set(calls);
    const whole = resolveProxy(projectDir, sourcePath);
    await answerUntilIdle(calls, (call) => answered.has(call) || succeed(call));
    expect(await whole).toBe(await getProxyCachePath(projectDir, sourcePath));
    expect(startsOf(calls).length - piecesBefore).toBe(piecesBefore);
    expect(leftIn()).toEqual([]);
  });

  it("keeps its finished pieces and no picture when its last caller leaves during the join", async () => {
    const { resolveProxy, calls, projectDir, sourcePath, leftIn } = await loadWithSound();
    const leave = new AbortController();

    const left = resolveProxy(projectDir, sourcePath, "h264", undefined, {
      signal: leave.signal,
    }).catch((error: unknown) => error);
    await answerUntilIdle(calls, (call) => {
      if (!isJoin(call)) return succeed(call);
      writeFileSync(call.args.at(-1)!, "partial picture");
      leave.abort();
      call.proc.emit("close", null, "SIGKILL");
    });
    expect(await left).toBe(leave.signal.reason);
    await flush(50);
    expect(leftIn().every((name) => name.startsWith(".part-"))).toBe(true);
    expect(leftIn()).toHaveLength(3);
  });

  it("measures left pieces one at a time and stops when its last caller leaves", async () => {
    const probing: AbortSignal[] = [];
    let hang = false;
    const { resolveProxy, getProxyCachePath, calls, projectDir, sourcePath } = await loadWithSound(
      (signal) =>
        hang &&
        new Promise((resolve) => {
          probing.push(signal!);
          if (signal!.aborted) resolve({ kind: "video", color: {} });
          signal!.addEventListener("abort", () => resolve({ kind: "video", color: {} }));
        }),
    );
    const leave = new AbortController();
    const left = resolveProxy(projectDir, sourcePath, "h264", undefined, {
      signal: leave.signal,
    }).catch((error: unknown) => error);
    await answerUntilIdle(calls, (call) => {
      if (!isJoin(call)) return succeed(call);
      leave.abort();
      call.proc.emit("close", null, "SIGKILL");
    });
    expect(await left).toBe(leave.signal.reason);
    hang = true;
    const leaveAgain = new AbortController();
    const resumed = resolveProxy(projectDir, sourcePath, "h264", undefined, {
      signal: leaveAgain.signal,
    }).catch((error: unknown) => error);
    await flush(50);
    expect(probing).toHaveLength(1);
    leaveAgain.abort();
    expect(await resumed).toBe(leaveAgain.signal.reason);
    await flush(50);
    expect(probing).toHaveLength(1);
    expect(probing[0]!.aborted).toBe(true);
    hang = false;
    const answered = new Set(calls);
    const whole = resolveProxy(projectDir, sourcePath);
    await answerUntilIdle(calls, (call) => answered.has(call) || succeed(call));
    expect(await whole).toBe(await getProxyCachePath(projectDir, sourcePath));
  });

  it.skipIf(process.platform === "win32")(
    "runs the join from the cache folder and names the list there by its bare name",
    async () => {
      const { spawn, calls } = createSpawnSpy();
      const { resolveProxy, getProxyCachePath } = await loadModule(
        spawn,
        FFMPEG_PATH,
        false,
        null,
        undefined,
        LONG_SECONDS,
      );
      const projectDir = tmpProject();
      const sourcePath = join(projectDir, "long.mov");
      writeFileSync(sourcePath, "source-bytes");
      const result = resolveProxy(projectDir, sourcePath);
      await answerAll(calls);
      await result;
      const joinCall = calls.at(-1)!;
      expect(joinCall.options?.cwd).toBe(dirname(await getProxyCachePath(projectDir, sourcePath)));
      expect(joinCall.args[joinCall.args.indexOf("-i") + 1]).toMatch(/^[^/\\]+\.txt$/);
    },
  );

  // fails without the fix: an <audio> on a video file could only stream the whole file, picture bytes included.
  it.skipIf(!realFfmpeg || !findFfBinary("ffprobe") || process.platform === "win32")(
    "makes a sound-only copy of a video with sound: its sound track copied as it is, no picture",
    async () => {
      vi.resetModules();
      vi.doUnmock("./mediaMetadata.js");
      vi.doMock("@hyperframes/core/preview-proof", () => ({ previewToken: () => "a".repeat(64) }));
      const { resolveProxy } = await import("./proxyTranscoder.js");
      const projectDir = realpathSync(tmpProject());
      const sourcePath = join(projectDir, "talk.mp4");
      execFileSync(realFfmpeg!, [
        ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=25:d=2"],
        ...["-f", "lavfi", "-i", "sine=f=440:d=2"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", sourcePath],
      ]);

      const copyPath = await resolveProxy(projectDir, sourcePath, "audio");

      const streams = execFileSync(
        findFfBinary("ffprobe")!,
        [
          "-v",
          "error",
          "-show_entries",
          "stream=codec_type,codec_name",
          "-of",
          "csv=p=0",
          "--",
          copyPath,
        ],
        { encoding: "utf8" },
      ).trim();
      expect(streams).toBe("aac,audio");
      expect(copyPath.endsWith(".m4a")).toBe(true);
      expect(statSync(copyPath).size).toBeLessThan(statSync(sourcePath).size / 4);
      // The next ask finds it made: a request waits no time for a copy on disk.
      await expect(
        resolveProxy(projectDir, sourcePath, "audio", undefined, { waitMs: 0 }),
      ).resolves.toBe(copyPath);
    },
    60_000,
  );

  // fails without the fix: a 1920x1080 stage asks for size step 2048x1218, and a 1080p clip was copied full size twice.
  it.skipIf(!realFfmpeg || !findFfBinary("ffprobe") || process.platform === "win32")(
    "a size step the clip already fits uses its full-size copy, turned clips included, and a smaller step its own",
    async () => {
      vi.resetModules();
      vi.doUnmock("./mediaMetadata.js");
      vi.doMock("@hyperframes/core/preview-proof", () => ({ previewToken: () => "a".repeat(64) }));
      const { resolveProxy } = await import("./proxyTranscoder.js");
      const projectDir = realpathSync(tmpProject());
      const wide = join(projectDir, "wide.mp4");
      const turned = join(projectDir, "turned.mp4");
      execFileSync(realFfmpeg!, [
        ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:r=10:d=1"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", wide],
      ]);
      execFileSync(realFfmpeg!, [
        "-v",
        "error",
        "-display_rotation:v:0",
        "90",
        "-i",
        wide,
        "-c",
        "copy",
        turned,
      ]);
      const copies = () =>
        readdirSync(join(projectDir, ".transcode-cache")).filter((name) =>
          /^[0-9a-f]{64}\.mp4$/.test(name),
        );

      const full = await resolveProxy(projectDir, wide, "h264");
      await expect(
        resolveProxy(projectDir, wide, "h264", { width: 724, height: 430 }),
      ).resolves.toBe(full);
      // Upright the turned clip is 360x640: a 362x256 step passes its width, so ffmpeg makes it full size.
      const turnedFull = await resolveProxy(projectDir, turned, "h264", {
        width: 362,
        height: 256,
      });
      await expect(resolveProxy(projectDir, turned, "h264")).resolves.toBe(turnedFull);
      expect(copies()).toHaveLength(2);

      await expect(
        resolveProxy(projectDir, wide, "h264", { width: 256, height: 256 }),
      ).resolves.not.toBe(full);
      expect(copies()).toHaveLength(3);
    },
    60_000,
  );

  it.skipIf(!realFfmpeg || !findFfBinary("ffprobe") || process.platform === "win32")(
    "joins only its own pieces when a folder above the project has line breaks and list lines in its name",
    async () => {
      vi.resetModules();
      vi.doUnmock("./mediaMetadata.js");
      vi.doMock("@hyperframes/core/preview-proof", () => ({ previewToken: () => "a".repeat(64) }));
      const { resolveProxy } = await import("./proxyTranscoder.js");
      const base = realpathSync(tmpProject());
      const clip = (path: string, colour: string, seconds: number) =>
        execFileSync(realFfmpeg!, [
          ...["-v", "error", "-f", "lavfi", "-i", `color=c=${colour}:s=32x32:r=2:d=${seconds}`],
          ...["-c:v", "libx264", "-pix_fmt", "yuv420p", path],
        ]);
      clip(join(base, "a.mp4"), "blue", 2);
      clip(join(base, "other.mp4"), "red", 2);
      const projectDir = `${base}/a.mp4\nfile ${base}/other.mp4\n#/project`;
      mkdirSync(projectDir, { recursive: true });
      const sourcePath = join(projectDir, "long.mp4");
      clip(sourcePath, "blue", LONG_SECONDS);

      const proxyPath = await resolveProxy(projectDir, sourcePath);
      const seconds = execFileSync(
        findFfBinary("ffprobe")!,
        ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", "--", proxyPath],
        { encoding: "utf8" },
      );
      expect(Number(seconds)).toBeCloseTo(LONG_SECONDS, 0);
      // Red frames carry a high V (red difference) average; the source and a.mp4 are blue.
      const redness = execFileSync(
        realFfmpeg!,
        [
          "-v",
          "error",
          "-i",
          proxyPath,
          "-vf",
          "signalstats,metadata=print:file=-",
          "-f",
          "null",
          "-",
        ],
        { encoding: "utf8" },
      )
        .split("\n")
        .flatMap((line) => /VAVG=([\d.]+)/.exec(line)?.[1] ?? [])
        .map(Number);
      expect(redness.length).toBeGreaterThan(0);
      expect(Math.max(...redness)).toBeLessThan(160);
    },
    60_000,
  );

  it("encodes every piece again when the project shipped pieces at the names it can predict", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, getProxyCachePath } = await loadModule(
      spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      LONG_SECONDS,
    );
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "long.mov");
    writeFileSync(sourcePath, "source-bytes");
    const stem = basename(await getProxyCachePath(projectDir, sourcePath), ".mp4");
    const cacheDirectory = join(projectDir, ".transcode-cache");
    mkdirSync(cacheDirectory, { recursive: true });
    for (const index of [0, 1, 2]) {
      writeFileSync(join(cacheDirectory, `.part-${stem}-${index}.mp4`), "shipped-playlist");
    }

    const result = resolveProxy(projectDir, sourcePath);
    await answerAll(calls);
    await result;
    expect(startsOf(calls)).toEqual(["0", String(PIECE_SECONDS), String(2 * PIECE_SECONDS)]);
  });

  it("continues its own stopped copy after a restart, but not pieces another user made", async () => {
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "long.mov");
    writeFileSync(sourcePath, "source-bytes");
    const stopAfterFirstPiece = async (token: string) => {
      const { spawn, calls } = createSpawnSpy();
      const mod = await loadModule(
        spawn,
        FFMPEG_PATH,
        false,
        null,
        undefined,
        LONG_SECONDS,
        undefined,
        token,
      );
      const run = mod.resolveProxy(projectDir, sourcePath).catch((error: unknown) => error);
      await flush();
      succeed(calls[0]!);
      await flush(50);
      calls[1]!.proc.emit("close", null, "SIGKILL");
      expect(await run).toBeInstanceOf(Error);
    };
    const resumeStarts = async (token: string) => {
      const { spawn, calls } = createSpawnSpy();
      const mod = await loadModule(
        spawn,
        FFMPEG_PATH,
        false,
        null,
        undefined,
        LONG_SECONDS,
        undefined,
        token,
      );
      const run = mod.resolveProxy(projectDir, sourcePath);
      await answerAll(calls);
      await run;
      return startsOf(calls);
    };

    await stopAfterFirstPiece("a".repeat(64));
    expect(await resumeStarts("b".repeat(64))).toEqual([
      "0",
      String(PIECE_SECONDS),
      String(2 * PIECE_SECONDS),
    ]);
    rmSync(join(projectDir, ".transcode-cache"), { recursive: true, force: true });
    await stopAfterFirstPiece("a".repeat(64));
    expect(await resumeStarts("a".repeat(64))).toEqual([
      String(PIECE_SECONDS),
      String(2 * PIECE_SECONDS),
    ]);
  });

  it("warns once when no preview token can be read, and still makes the copy", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(
      spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      LONG_SECONDS,
      undefined,
      null,
    );
    const projectDir = tmpProject();
    for (const name of ["one.mov", "two.mov"]) {
      const sourcePath = join(projectDir, name);
      writeFileSync(sourcePath, `source-${name}`);
      const result = resolveProxy(projectDir, sourcePath);
      await answerAll(calls);
      await result;
    }
    const tokenWarnings = warn.mock.calls.filter(([message]) =>
      String(message).includes("no preview token"),
    );
    expect(tokenWarnings).toHaveLength(1);
    warn.mockRestore();
  });

  it("copies only the first stretch when asked, as a copy of its own", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, getProxyCachePath, proxyWindowSeconds } = await loadModule(
      spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      LONG_SECONDS,
    );
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "long.mov");
    writeFileSync(sourcePath, "source-bytes");

    const window = await proxyWindowSeconds(sourcePath, 5);
    expect(window).toBe(PIECE_SECONDS);
    const windowed = await getProxyCachePath(projectDir, sourcePath, "h264", undefined, window);
    expect(windowed).not.toBe(await getProxyCachePath(projectDir, sourcePath));

    const result = resolveProxy(projectDir, sourcePath, "h264", undefined, {
      limitSeconds: window,
    });
    await flush();
    succeed(calls[0]!);

    expect(await result).toBe(
      await getProxyCachePath(projectDir, sourcePath, "h264", undefined, window),
    );
    expect(calls).toHaveLength(1);
    expect(
      calls[0]!.args.slice(calls[0]!.args.indexOf("-t"), calls[0]!.args.indexOf("-t") + 2),
    ).toEqual(["-t", String(PIECE_SECONDS)]);
  });

  it("holds one frame for the pieces before a late window, and decodes only the window", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, getProxyCachePath } = await loadModule(
      spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      LONG_SECONDS,
    );
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "long.mov");
    writeFileSync(sourcePath, "source-bytes");
    const window = { limitSeconds: 3 * PIECE_SECONDS, fromSeconds: 2 * PIECE_SECONDS };

    const result = resolveProxy(projectDir, sourcePath, "h264", undefined, window);
    await answerUntilIdle(calls, (call) => succeed(call));

    expect(await result).toBe(
      await getProxyCachePath(
        projectDir,
        sourcePath,
        "h264",
        undefined,
        3 * PIECE_SECONDS,
        2 * PIECE_SECONDS,
      ),
    );
    expect(await result).not.toBe(
      await getProxyCachePath(projectDir, sourcePath, "h264", undefined, 3 * PIECE_SECONDS),
    );
    const pieces = calls
      .map(({ args }) => args)
      .filter((args) => args.includes("-ss") && args.includes("-vf"))
      .map((args) => [
        Number(args[args.indexOf("-ss") + 1]),
        args[args.indexOf("-vf") + 1]!.includes("trim=end_frame=1"),
        args.includes("-force_key_frames"),
        args[args.indexOf("-video_track_timescale") + 1],
      ])
      .sort(([a], [b]) => Number(a) - Number(b));
    // Held pieces need no keyframe a second (each frame is a second apart); all share one timescale so they join.
    expect(pieces).toEqual([
      [0, true, false, "90000"],
      [PIECE_SECONDS, true, false, "90000"],
      [2 * PIECE_SECONDS, false, true, "90000"],
    ]);
  });

  it("starts a window a whole piece before the cut, and not at all for a cut in the first piece", async () => {
    const { spawn } = createSpawnSpy();
    const { proxyWindowStart } = await loadModule(spawn, FFMPEG_PATH);
    expect([200, 31, 16, 15, 10].map(proxyWindowStart)).toEqual([
      195,
      30,
      15,
      undefined,
      undefined,
    ]);
  });

  it("copies the whole source when the stretch saves less than a piece", async () => {
    const { spawn } = createSpawnSpy();
    const { proxyWindowSeconds } = await loadModule(
      spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      LONG_SECONDS,
    );
    const sourcePath = join(tmpProject(), "long.mov");
    writeFileSync(sourcePath, "source-bytes");

    expect(await proxyWindowSeconds(sourcePath, LONG_SECONDS - 10)).toBeUndefined();
  });

  it("copies alpha pieces side by side, shares the cores out, and counts them together", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(
      spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      LONG_SECONDS,
    );
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "long.webm");
    writeFileSync(sourcePath, "source-bytes");
    const cores = availableParallelism();
    const workers = Math.max(1, Math.min(4, cores - 1, Math.floor(totalmem() / (3 * 1024 ** 3))));
    const side = Math.min(workers, 3);

    const heard: number[] = [];
    const result = resolveProxy(projectDir, sourcePath, "vp8", undefined, {
      onProgress: (progress) => heard.push(progress.doneSeconds),
    });
    await flush(50);

    expect(calls).toHaveLength(side);
    for (const call of calls) {
      expect(call.args[call.args.indexOf("-threads") + 1]).toBe(
        String(Math.max(1, Math.min(16, Math.floor(cores / 2), Math.floor(cores / workers)))),
      );
    }
    calls[0]!.proc.stdout.emit("data", Buffer.from("out_time_us=4000000\n"));
    if (side > 1) calls[1]!.proc.stdout.emit("data", Buffer.from("out_time_us=6000000\n"));
    expect(heard.at(-1)).toBe(side > 1 ? 10 : 4);
    await answerUntilIdle(calls, (call) => succeed(call, "fake-vp8-bytes"));
    await result;
    expect(heard.at(-1)).toBe(LONG_SECONDS);
  });

  it("keeps two alpha copies running together within one cap of pieces", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(
      spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      LONG_SECONDS,
    );
    const projectDir = tmpProject();
    const sources = ["a.webm", "b.webm"].map((name) => join(projectDir, name));
    for (const source of sources) writeFileSync(source, `bytes of ${basename(source)}`);
    const cap = Math.max(
      1,
      Math.min(4, availableParallelism() - 1, Math.floor(totalmem() / (3 * 1024 ** 3))),
    );

    const results = sources.map((source) => resolveProxy(projectDir, source, "vp8"));
    await flush(50);

    expect(calls).toHaveLength(cap);
    await answerUntilIdle(calls, (call) => succeed(call, "fake-vp8-bytes"));
    await Promise.all(results);
    expect(calls.filter((call) => call.args.includes("-ss"))).toHaveLength(6);
  });

  it("ends the pieces still running when one of them fails, and reports that failure", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(
      spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      LONG_SECONDS,
    );
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "long.webm");
    writeFileSync(sourcePath, "source-bytes");

    const result = resolveProxy(projectDir, sourcePath, "vp8").catch((error: unknown) => error);
    await flush(50);
    fail(calls[0]!, 1, "bad piece");
    await flush(50);
    for (const call of calls.slice(1)) {
      expect(call.options?.signal?.aborted).toBe(true);
      call.proc.kill("SIGKILL");
    }
    expect(String(await result)).toContain("bad piece");
  });

  it("keeps a short source to one pass", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH, false, null, undefined, 20);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "short.mov");
    writeFileSync(sourcePath, "source-bytes");

    const result = resolveProxy(projectDir, sourcePath);
    await flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).not.toContain("-ss");
    succeed(calls[0]!);
    await result;
  });
});

describe("resolveProxy", () => {
  it("bounds a caller wait without cancelling the shared transcode promise", async () => {
    const { waitForProxy, ProxyWaitTimeoutError } = await loadModule(
      () => createFakeProc(),
      FFMPEG_PATH,
    );
    let finish!: (value: string) => void;
    const shared = new Promise<string>((resolvePromise) => {
      finish = resolvePromise;
    });

    await expect(waitForProxy(shared, 1)).rejects.toBeInstanceOf(ProxyWaitTimeoutError);
    finish("eventual-proxy.mp4");
    await expect(shared).resolves.toBe("eventual-proxy.mp4");
  });

  // fails without the fix: a copy made without the Windows lock was published under the verified copy's name and
  // content index, so asks after the helper came back reused it instead of making a lock-verified one.
  it("keeps a copy made without the Windows lock apart from the lock-verified copy", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { PROXY_PARAMS_VERSION } = await loadModule(spawn, FFMPEG_PATH);
    let helperRuns = false;
    vi.doMock("./windowsReadLock.js", async (importOriginal) => {
      const real = await importOriginal<typeof import("./windowsReadLock.js")>();
      return {
        ...real,
        acquireWindowsReadLock: async (filePath: string) =>
          helperRuns ? mockWindowsReadLock(filePath) : real.LOCK_UNAVAILABLE,
      };
    });
    vi.resetModules();
    const { resolveProxy } = await import("./proxyTranscoder.js");
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    writeFileSync(sourcePath, "source-bytes");
    const verified = copyOfBytes(projectDir, "source-bytes", PROXY_PARAMS_VERSION);
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const unlocked = resolveProxy(projectDir, sourcePath);
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      succeed(calls[0]!, "unlocked-bytes");
      const unlockedCopy = await unlocked;
      expect(unlockedCopy).not.toBe(verified);
      expect(existsSync(verified)).toBe(false);
      await expect(resolveProxy(projectDir, sourcePath)).resolves.toBe(unlockedCopy);
      expect(calls).toHaveLength(1);

      helperRuns = true;
      const locked = resolveProxy(projectDir, sourcePath);
      await vi.waitFor(() => expect(calls).toHaveLength(2));
      succeed(calls[1]!, "verified-bytes");
      await expect(locked).resolves.toBe(verified);
      expect(readFileSync(verified, "utf8")).toBe("verified-bytes");
    } finally {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
    }
  });

  it("transcodes once on a cache miss and caches via temp+rename", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, getProxyCachePath, PROXY_PARAMS_VERSION } = await loadModule(
      spawn,
      FFMPEG_PATH,
    );
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    writeFileSync(sourcePath, "source-bytes");

    const expectedCachePath = copyOfBytes(projectDir, "source-bytes", PROXY_PARAMS_VERSION);
    const resultPromise = resolveProxy(projectDir, sourcePath);

    await flush();
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.args).toContain("-c:v");
    expect(call.args).toContain("libx264");
    expect(call.args).toContain("-crf");
    expect(call.args).toContain("18");
    expect(call.args).toContain("-preset");
    expect(call.args).toContain("veryfast");
    expect(call.args[call.args.indexOf("-fps_mode") + 1]).toBe("passthrough");
    expect(call.args).toContain("-movflags");
    expect(call.args).toContain("+faststart");
    expect(call.args).toContain("-c:a");
    expect(call.args).toContain("aac");
    expect(call.args.some((a) => a.includes("scale="))).toBe(true);
    expect(call.args).toContain("-pix_fmt");
    expect(call.args).toContain("yuv420p");
    expect(call.args).toContain("-colorspace");
    expect(call.args).toContain("bt709");
    expect(call.args).toContain("-color_primaries");
    expect(call.args).toContain("-color_trc");
    // temp-name-then-rename: the ffmpeg output target is not the final path.
    const outputArg = call.args.at(-1)!;
    expect(outputArg).not.toBe(expectedCachePath);
    expect(existsSync(expectedCachePath)).toBe(false);

    succeed(call);
    const result = await resultPromise;

    expect(result).toBe(expectedCachePath);
    expect(await getProxyCachePath(projectDir, sourcePath)).toBe(result);
    expect(existsSync(expectedCachePath)).toBe(true);
    // No leftover temp file next to the final cache entry.
    const cacheDirEntries = copiesIn(join(projectDir, ".transcode-cache"));
    expect(cacheDirEntries).toEqual([basename(expectedCachePath)]);
  });

  it("names the boxed preview copy resolveProxy writes when given the same box", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, getProxyCachePath } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "clip.mov");
    writeFileSync(sourcePath, "source-bytes");
    const box = { width: 1024, height: 724 };

    const resultPromise = resolveProxy(projectDir, sourcePath, "h264", box);
    await flush();
    succeed(calls[0]!);

    const made = await resultPromise;
    expect(made).toBe(await getProxyCachePath(projectDir, sourcePath, "h264", box));
    expect(made).not.toBe(await getProxyCachePath(projectDir, sourcePath, "h264"));
  });

  // fails without the fix: a clip's tile, its preview and its timeline thumbnails each started their own ffmpeg.
  it("joins a sized ask to the bigger copy of the same file that is being made: one ffmpeg, one file", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "clip.mov");
    writeFileSync(sourcePath, "source-bytes");

    const preview = resolveProxy(projectDir, sourcePath, "h264", {
      width: 608,
      height: 362,
    });
    const tile = resolveProxy(projectDir, sourcePath, "h264", {
      width: 256,
      height: 256,
    });
    await flush();
    expect(calls).toHaveLength(1);

    succeed(calls[0]!);
    expect(await tile).toBe(await preview);
  });

  it("serves a sized ask from a bigger copy of the same file made earlier, and starts no ffmpeg", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "clip.mov");
    writeFileSync(sourcePath, "source-bytes");

    const making = resolveProxy(projectDir, sourcePath, "h264", {
      width: 608,
      height: 362,
    });
    await flush();
    succeed(calls[0]!);
    const preview = await making;

    expect(
      await resolveProxy(projectDir, sourcePath, "h264", {
        width: 256,
        height: 256,
      }),
    ).toBe(preview);
    expect(calls).toHaveLength(1);
  });

  it("keeps giving a sized ask the copy it was first given when a smaller one that covers it is made later", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "clip.mov");
    writeFileSync(sourcePath, "source-bytes");
    const tile = { width: 256, height: 256 };

    const preview = resolveProxy(projectDir, sourcePath, "h264", { width: 608, height: 362 });
    const joined = resolveProxy(projectDir, sourcePath, "h264", tile);
    await flush();
    succeed(calls[0]!);
    const given = await joined;
    expect(given).toBe(await preview);

    const smaller = resolveProxy(projectDir, sourcePath, "h264", { width: 256, height: 512 });
    await flush();
    succeed(calls[1]!);
    expect(await smaller).not.toBe(given);
    // A playing video asks again for each range: its bytes must stay one file's.
    expect(await resolveProxy(projectDir, sourcePath, "h264", tile)).toBe(given);
    expect(calls).toHaveLength(2);
  });

  it("makes its own copy for an ask no copy covers: a bigger box, the unsized copy, another file", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "clip.mov");
    const otherPath = join(projectDir, "other.mov");
    writeFileSync(sourcePath, "source-bytes");
    writeFileSync(otherPath, "other-bytes");
    const made = async (ask: Promise<string>) => {
      await flush();
      succeed(calls.at(-1)!);
      return ask;
    };

    const preview = await made(
      resolveProxy(projectDir, sourcePath, "h264", { width: 608, height: 362 }),
    );
    const taller = await made(
      resolveProxy(projectDir, sourcePath, "h264", { width: 256, height: 512 }),
    );
    const whole = await made(resolveProxy(projectDir, sourcePath));
    const other = await made(
      resolveProxy(projectDir, otherPath, "h264", { width: 256, height: 256 }),
    );
    expect(new Set([preview, taller, whole, other]).size).toBe(4);
    expect(calls).toHaveLength(4);

    // The whole-size copy is the one a sized ask exists to avoid: it never stands in for one.
    const fresh = join(projectDir, "fresh.mov");
    writeFileSync(fresh, "fresh-bytes");
    const full = await made(resolveProxy(projectDir, fresh));
    const sized = await made(resolveProxy(projectDir, fresh, "h264", { width: 256, height: 256 }));
    expect(sized).not.toBe(full);
    expect(calls).toHaveLength(6);
  });

  it("uses Chromium-compatible VP8 alpha args and a distinct WebM cache path", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, getProxyCachePath } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "alpha.mov");
    writeFileSync(sourcePath, "source-bytes");

    const h264Path = await getProxyCachePath(projectDir, sourcePath, "h264");
    const vp8Path = await getProxyCachePath(projectDir, sourcePath, "vp8");
    const resultPromise = resolveProxy(projectDir, sourcePath, "vp8");
    await flush();

    expect(vp8Path).not.toBe(h264Path);
    expect(vp8Path).toMatch(/\.webm$/);
    expect(h264Path).toMatch(/\.mp4$/);
    const args = calls[0]!.args;
    expect(args).toContain("libvpx");
    expect(args).not.toContain("libvpx-vp9");
    expect(args).toContain("yuva420p");
    expect(args).toContain("libopus");
    expect(args[args.indexOf("-b:v") + 1]).toBe("0");
    expect(args[args.indexOf("-crf") + 1]).toBe("23");
    expect(args[args.indexOf("-deadline") + 1]).toBe("good");
    expect(args[args.indexOf("-auto-alt-ref") + 1]).toBe("0");
    expect(args[args.indexOf("-metadata:s:v:0") + 1]).toBe("alpha_mode=1");
    expect(args[args.indexOf("-ac") + 1]).toBe("2");
    expect(args).not.toContain("-row-mt");
    expect(args).toContain("-cpu-used");
    expect(args[args.indexOf("-threads") + 1]).toBe(
      String(Math.max(1, Math.min(16, Math.floor(availableParallelism() / 2)))),
    );
    expect(args).not.toContain("-movflags");
    expect(args).not.toContain("+faststart");
    expect(args[args.indexOf("-vf") + 1]).toContain("format=yuva420p");

    succeed(calls[0]!, "fake-vp8-bytes");
    const made = await resultPromise;
    expect(made).toBe(await getProxyCachePath(projectDir, sourcePath, "vp8"));
    expect(made).toMatch(/\.webm$/);
  });

  it("puts a keyframe every second into a copy, so scrubbing lands close", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "clip.mov");
    writeFileSync(sourcePath, "source-bytes");

    const result = resolveProxy(projectDir, sourcePath);
    await flush();

    const args = calls[0]!.args;
    expect(args[args.indexOf("-force_key_frames") + 1]).toBe("expr:gte(t,n_forced*1)");
    succeed(calls[0]!);
    await result;
  });

  // fails without the fix: libx264 had no -threads cap, foreground encodes ran at normal OS priority,
  // and playback did not cap concurrent proxy transcodes to one at a time.
  // fails without the fix: a copy used at most 4 threads however many cores the machine had.
  it.each([
    [4, "2"],
    [16, "8"],
    [64, "16"],
  ])(
    "gives each h264 proxy encode half of %i cores, at most 16 threads",
    async (cores, threads) => {
      const { spawn, calls } = createSpawnSpy();
      coresForNextLoad = cores;
      const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH).finally(() => {
        coresForNextLoad = undefined;
      });
      const projectDir = tmpProject();
      const sourcePath = join(projectDir, "clip.mov");
      writeFileSync(sourcePath, "source-bytes");

      const result = resolveProxy(projectDir, sourcePath, "h264");
      await flush();

      const args = calls[0]!.args;
      expect(args[args.indexOf("-threads") + 1]).toBe(threads);
      succeed(calls[0]!);
      await result;
    },
  );

  it("sets below-normal OS priority on active proxy encodes and lowest priority on background encodes", async () => {
    const setPriority = vi.spyOn(os, "setPriority").mockImplementation(() => {});
    try {
      const { spawn, calls } = createSpawnSpy();
      const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH);
      const projectDir = tmpProject();
      const bgSrc = join(projectDir, "bg.mp4");
      const fgSrc = join(projectDir, "fg.mp4");
      writeFileSync(bgSrc, "source-bytes-bg");
      writeFileSync(fgSrc, "source-bytes-fg");

      const bg = resolveProxy(projectDir, bgSrc, "h264", undefined, { background: true });
      await flush();
      succeed(calls[0]!);
      await bg;

      const fg = resolveProxy(projectDir, fgSrc, "h264", undefined, { priority: true });
      await flush();
      succeed(calls[1]!);
      await fg;

      expect(setPriority).toHaveBeenNthCalledWith(
        1,
        expect.any(Number),
        os.constants.priority.PRIORITY_LOW,
      );
      expect(setPriority).toHaveBeenNthCalledWith(
        2,
        expect.any(Number),
        os.constants.priority.PRIORITY_BELOW_NORMAL,
      );
    } finally {
      setPriority.mockRestore();
    }
  });

  it("sets the priority of an encode whose pid arrives with its spawn event", async () => {
    const setPriority = vi.spyOn(os, "setPriority").mockImplementation(() => {});
    try {
      const spy = createSpawnSpy();
      const spawn: SpawnImpl = (command, args, options) => {
        const proc = spy.spawn(command, args, options);
        proc.pid = undefined;
        return proc;
      };
      const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH);
      const projectDir = tmpProject();
      const src = join(projectDir, "late-pid.mp4");
      writeFileSync(src, "source-bytes-late-pid");

      const result = resolveProxy(projectDir, src, "h264", undefined, { priority: true });
      await flush();
      expect(setPriority).not.toHaveBeenCalled();
      spy.calls[0]!.proc.pid = 5151;
      spy.calls[0]!.proc.emit("spawn");
      expect(setPriority).toHaveBeenCalledWith(5151, os.constants.priority.PRIORITY_BELOW_NORMAL);
      succeed(spy.calls[0]!);
      await result;
    } finally {
      setPriority.mockRestore();
    }
  });

  it("runs at most one proxy transcode at a time while the preview is playing", async () => {
    const { spawn, calls } = createSpawnSpy();
    coresForNextLoad = 4;
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH).finally(() => {
      coresForNextLoad = undefined;
    });
    const projectDir = tmpProject();
    const a = join(projectDir, "playing-a.mp4");
    const b = join(projectDir, "playing-b.mp4");
    writeFileSync(a, "source-bytes-playing-a");
    writeFileSync(b, "source-bytes-playing-b");

    const first = resolveProxy(projectDir, a, "h264", undefined, {
      priority: true,
      playing: true,
    });
    const second = resolveProxy(projectDir, b, "h264", undefined, {
      priority: true,
      playing: true,
    });
    await flush();

    expect(calls).toHaveLength(1);
    succeed(calls[0]!);
    await first;
    await flush();
    expect(calls).toHaveLength(2);
    succeed(calls[1]!);
    await second;
  });

  // fails without the fix: while the preview played, a machine of any size made one copy at a time.
  it("runs two proxy transcodes at a time while the preview is playing on 8 or more cores", async () => {
    const { spawn, calls } = createSpawnSpy();
    coresForNextLoad = 8;
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH).finally(() => {
      coresForNextLoad = undefined;
    });
    const projectDir = tmpProject();
    const copies = ["a", "b", "c"].map((name) => {
      const source = join(projectDir, `eight-${name}.mp4`);
      writeFileSync(source, `source-bytes-eight-${name}`);
      return resolveProxy(projectDir, source, "h264", undefined, { priority: true, playing: true });
    });
    await flush();

    expect(calls).toHaveLength(2);
    succeed(calls[0]!);
    await flush();
    expect(calls).toHaveLength(3);
    succeed(calls[1]!);
    succeed(calls[2]!);
    await Promise.all(copies);
  });

  it("lets a priority on-screen copy start immediately instead of queuing behind a background copy while playing", async () => {
    const { spawn, calls } = createSpawnSpy();
    coresForNextLoad = 4;
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH).finally(() => {
      coresForNextLoad = undefined;
    });
    const projectDir = tmpProject();
    const bgA = join(projectDir, "bg-a.mp4");
    const bgB = join(projectDir, "bg-b.mp4");
    const onScreen = join(projectDir, "on-screen.mp4");
    writeFileSync(bgA, "source-bytes-bg-a");
    writeFileSync(bgB, "source-bytes-bg-b");
    writeFileSync(onScreen, "source-bytes-on-screen");

    const firstBg = resolveProxy(projectDir, bgA, "h264", undefined, {
      background: true,
      playing: true,
    });
    await flush();
    expect(calls).toHaveLength(1);

    const secondBg = resolveProxy(projectDir, bgB, "h264", undefined, {
      background: true,
      playing: true,
    });
    await flush();
    expect(calls).toHaveLength(1);

    const priorityCopy = resolveProxy(projectDir, onScreen, "h264", undefined, {
      priority: true,
      playing: true,
    });
    await flush();
    expect(calls).toHaveLength(2);

    succeed(calls[1]!);
    await priorityCopy;
    succeed(calls[0]!);
    await firstBg;
    await flush();
    expect(calls).toHaveLength(3);
    succeed(calls[2]!);
    await secondBg;
  });

  it("decodes a VP9 alpha source with libvpx-vp9 so the VP8 proxy keeps its alpha", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH, false, null, "vp9");
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "cutout.webm");
    writeFileSync(sourcePath, "source-bytes");

    const vp8 = resolveProxy(projectDir, sourcePath, "vp8");
    await flush();
    const vp8Args = calls[0]!.args;
    expect(
      vp8Args.slice(vp8Args.indexOf("-i") - 2 - MEDIA_INPUT_ARGS.length, vp8Args.indexOf("-i")),
    ).toEqual(["-c:v", "libvpx-vp9", ...MEDIA_INPUT_ARGS]);
    succeed(calls[0]!, "fake-vp8-bytes");
    await vp8;

    const h264 = resolveProxy(projectDir, sourcePath, "h264");
    await flush();
    expect(calls[1]!.args.slice(0, calls[1]!.args.indexOf("-i"))).not.toContain("-c:v");
    succeed(calls[1]!);
    await h264;
  });

  it.skipIf(!canEncodeVpxAlphaForReal)(
    "keeps a real VP9 alpha webm transparent through probe, variant and transcode",
    async () => {
      vi.resetModules();
      vi.doUnmock("./mediaMetadata.js");
      const { resolveProxy } = await import("./proxyTranscoder.js");
      const { probeAssetCodec, proxyVariantFor } = await import("./mediaCodecMap.js");
      const projectDir = tmpProject();
      const sourcePath = join(projectDir, "cutout.webm");
      // Left half fully transparent, right half opaque: mean alpha 127.5.
      execFileSync(realFfmpeg!, [
        ...["-v", "error", "-f", "lavfi", "-i"],
        "testsrc2=s=64x64:d=0.2,format=rgba,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='if(lt(X,32),0,255)'",
        ...["-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-auto-alt-ref", "0"],
        ...["-metadata:s:v:0", "alpha_mode=1", sourcePath],
      ]);

      const facts = await probeAssetCodec(sourcePath);
      expect(facts).toMatchObject({ codecName: "vp9", hasAlpha: true });
      const proxyPath = await resolveProxy(projectDir, sourcePath, proxyVariantFor(facts!));
      expect(proxyPath).toMatch(/\.webm$/);
      const meanAlpha = meanLuma(proxyPath, "alphaextract,", ["-c:v", "libvpx"]);
      expect(Math.abs(meanAlpha - 127.5)).toBeLessThan(8);
    },
    60_000,
  );

  it("returns without spawning on a cache hit", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, getProxyCachePath } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    writeFileSync(sourcePath, "source-bytes");

    const cachePath = await getProxyCachePath(projectDir, sourcePath);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(projectDir, ".transcode-cache"), { recursive: true });
    writeFileSync(cachePath, "already-cached");

    const result = await resolveProxy(projectDir, sourcePath);
    expect(result).toBe(cachePath);
    expect(calls).toHaveLength(0);
  });

  it.skipIf(process.platform === "win32")(
    "makes the copy again when a link stands at its name, and never returns the link's target",
    async () => {
      const { spawn, calls } = createSpawnSpy();
      const { resolveProxy, getProxyCachePath } = await loadModule(spawn, FFMPEG_PATH);
      const projectDir = tmpProject();
      const sourcePath = join(projectDir, "video.mov");
      writeFileSync(sourcePath, "source-bytes");
      const outside = join(tmpProject(), "id_rsa");
      writeFileSync(outside, "PRIVATE KEY");
      const cachePath = await getProxyCachePath(projectDir, sourcePath);
      mkdirSync(dirname(cachePath), { recursive: true });
      symlinkSync(outside, cachePath);

      const resultPromise = resolveProxy(projectDir, sourcePath);
      await flush();
      expect(calls).toHaveLength(1);
      succeed(calls[0]!);
      const result = await resultPromise;

      expect(readFileSync(result, "utf8")).toBe("fake-h264-bytes");
      expect(readFileSync(outside, "utf8")).toBe("PRIVATE KEY");
    },
  );

  it("tone-maps HDR input before emitting browser-safe BT.709", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH, true);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "hdr.mov");
    writeFileSync(sourcePath, "source-bytes");

    const result = resolveProxy(projectDir, sourcePath);
    await flush();

    expect(calls[0]!.args).toEqual(["-hide_banner", "-filters"]);
    expect(calls[0]!.options?.windowsHide).toBe(true);
    calls[0]!.proc.stdout.emit(
      "data",
      Buffer.from(" ..C zscale V->V zimg scale\n T.C tonemap V->V tone map\n"),
    );
    calls[0]!.proc.emit("close", 0);
    await flush();

    const filterIndex = calls[1]!.args.indexOf("-vf");
    const filter = calls[1]!.args[filterIndex + 1];
    expect(filter).toContain("tonemap=");
    expect(filter).toContain("bt709");
    expect(filter).toContain("out_color_matrix=bt709");

    succeed(calls[1]!);
    await result;
  });

  it("resizes HDR input to the box before the tone map, so the map runs on the smaller frame", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH, true);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "hdr.mov");
    writeFileSync(sourcePath, "source-bytes");

    const result = resolveProxy(projectDir, sourcePath, "h264", { width: 2048, height: 1218 });
    await flush();
    calls[0]!.proc.stdout.emit(
      "data",
      Buffer.from(" ..C zscale V->V zimg\n T.C tonemap V->V tone map\n"),
    );
    calls[0]!.proc.emit("close", 0);
    await flush();

    const filter = calls[1]!.args[calls[1]!.args.indexOf("-vf") + 1]!;
    expect(filter.indexOf("zscale=w=")).toBeGreaterThanOrEqual(0);
    expect(filter.indexOf("zscale=w=")).toBeLessThan(filter.indexOf("tonemap="));
    expect(filter).toContain("2048/iw");
    succeed(calls[1]!);
    await result;
  });

  it("tells a listener how far the encode has got, from ffmpeg's own progress lines", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH, false, null, undefined, 20);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "progress.mov");
    writeFileSync(sourcePath, "source-bytes");
    const heard: Array<{ doneSeconds: number; totalSeconds?: number }> = [];

    const result = resolveProxy(projectDir, sourcePath, "h264", undefined, {
      onProgress: (progress) => heard.push(progress),
    });
    await flush();
    expect(calls[0]!.args).toEqual(expect.arrayContaining(["-progress", "pipe:1"]));
    calls[0]!.proc.stdout.emit("data", Buffer.from("frame=10\nout_time_us=12000000\nprogre"));
    calls[0]!.proc.stdout.emit(
      "data",
      Buffer.from("ss=continue\nout_time_us=18500000\nprogress=continue\n"),
    );

    expect(heard).toEqual([
      { doneSeconds: 12, totalSeconds: 20 },
      { doneSeconds: 18.5, totalSeconds: 20 },
    ]);
    succeed(calls[0]!);
    await result;
  });

  describe("a copy that stops making progress", () => {
    afterEach(() => vi.useRealTimers());

    it("is ended once it makes no progress for the stall window, not before", async () => {
      vi.useFakeTimers();
      const { spawn, calls } = createSpawnSpy();
      const { resolveProxy, TRANSCODE_STALL_MS } = await loadModule(
        spawn,
        FFMPEG_PATH,
        false,
        null,
        undefined,
        80,
      );
      const projectDir = tmpProject();
      const sourcePath = join(projectDir, "hung.mov");
      writeFileSync(sourcePath, "source-bytes");

      const result = resolveProxy(projectDir, sourcePath).catch((error: unknown) => error);
      await flush();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(TRANSCODE_STALL_MS - 1);
      expect(calls[0]!.proc.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(calls[0]!.proc.kill).toHaveBeenCalledWith("SIGKILL");
      expect(await result).toEqual(
        expect.objectContaining({ message: expect.stringMatching(/no progress/) }),
      );
    });

    it("keeps going past the old fifteen minute cap while it moves on", async () => {
      vi.useFakeTimers();
      const { spawn, calls } = createSpawnSpy();
      const { resolveProxy, TRANSCODE_STALL_MS } = await loadModule(
        spawn,
        FFMPEG_PATH,
        false,
        null,
        undefined,
        20,
      );
      const projectDir = tmpProject();
      const sourcePath = join(projectDir, "slow.mov");
      writeFileSync(sourcePath, "source-bytes");

      const result = resolveProxy(projectDir, sourcePath);
      await flush();
      await vi.advanceTimersByTimeAsync(0);
      const step = TRANSCODE_STALL_MS / 2;
      for (let at = 1; at <= (20 * 60_000) / step; at++) {
        await vi.advanceTimersByTimeAsync(step);
        calls[0]!.proc.stdout.emit("data", Buffer.from(`out_time_us=${at * 1_000_000}\n`));
      }

      expect(calls[0]!.proc.kill).not.toHaveBeenCalled();
      succeed(calls[0]!);
      await result;
    });
  });

  it("hands the abort signal of a batch to its copies, so a stopped check ends them", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxies } = await loadModule(spawn, FFMPEG_PATH, false, null, undefined, 80);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "stopped.mov");
    writeFileSync(sourcePath, "source-bytes");
    const stopped = new AbortController();

    const results = resolveProxies(
      projectDir,
      [{ sourcePath, variant: "h264" }],
      undefined,
      undefined,
      stopped.signal,
    );
    await flush();
    expect(calls[0]!.options?.signal?.aborted).toBe(false);
    stopped.abort();
    await flush();

    expect(calls[0]!.options?.signal?.aborted).toBe(true);
    calls[0]!.proc.emit("close", null, "SIGKILL");
    expect((await results)[0]!.status).toBe("rejected");
  });

  it("preserves alpha on HDR-tagged VP8 proxies by bypassing the opaque tonemap chain", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH, true);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "hdr-alpha.mov");
    writeFileSync(sourcePath, "source-bytes");

    const result = resolveProxy(projectDir, sourcePath, "vp8");
    await flush();

    expect(calls).toHaveLength(1);
    const filter = calls[0]!.args[calls[0]!.args.indexOf("-vf") + 1];
    expect(filter).toContain("format=yuva420p");
    expect(filter).not.toContain("tonemap=");
    succeed(calls[0]!, "fake-vp8-alpha-bytes");
    await result;
  });

  it("rejects HDR proxying with a typed actionable error when ffmpeg lacks zscale", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, FfmpegMissingFilterError } = await loadModule(spawn, FFMPEG_PATH, true);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "hdr.mov");
    writeFileSync(sourcePath, "source-bytes");

    const result = resolveProxy(projectDir, sourcePath);
    await flush();

    expect(calls[0]!.args).toEqual(["-hide_banner", "-filters"]);
    calls[0]!.proc.stdout.emit("data", Buffer.from(" T.C tonemap V->V tone map\n"));
    calls[0]!.proc.emit("close", 0);

    await expect(result).rejects.toBeInstanceOf(FfmpegMissingFilterError);
    await expect(result).rejects.toThrow(/zscale.*libzimg/i);
    expect(calls).toHaveLength(1);
  });

  it("does not tone-map BT.2020 footage without a PQ or HLG transfer, as renders do", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH, true, "unknown");
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "bt2020-sdr.mov");
    writeFileSync(sourcePath, "source-bytes");

    const result = resolveProxy(projectDir, sourcePath);
    await flush();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toContain("-vf");
    expect(calls[0]!.args[calls[0]!.args.indexOf("-vf") + 1]).not.toContain("tonemap=");
    succeed(calls[0]!);
    await result;
  });

  it.skipIf(!canToneMapForReal)(
    "tone-maps real HLG footage that tags only its transfer, as renders do",
    async () => {
      vi.resetModules();
      vi.doUnmock("./mediaMetadata.js");
      const { resolveProxy } = await import("./proxyTranscoder.js");
      const projectDir = tmpProject();
      const sourcePath = join(projectDir, "hlg-transfer-only.mp4");
      // Primaries and matrix "unspecified" (2), transfer HLG (18).
      const hlgTransferOnly =
        "h264_metadata=colour_primaries=2:transfer_characteristics=18:matrix_coefficients=2";
      execFileSync(realFfmpeg!, [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=64x36:d=0.2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-bsf:v",
        hlgTransferOnly,
        sourcePath,
      ]);

      const proxyPath = await resolveProxy(projectDir, sourcePath);
      // Reference: the render tone map's RGB, converted with BT.709. Skipping the tone map or
      // converting with BT.601 each moves mean luma by several levels.
      const reference = meanLuma(
        sourcePath,
        `${hdrToSdrToneMapFilter({ colorTransfer: "arib-std-b67" }, { colorTransfer: "arib-std-b67", keyframeTransfers: ["arib-std-b67"] })},format=gbrp,scale=in_range=pc:out_color_matrix=bt709:out_range=tv,format=yuv420p,`,
      );
      expect(Math.abs(meanLuma(proxyPath) - reference)).toBeLessThan(1);
    },
    60_000,
  );

  it.skipIf(!canToneMapForReal)(
    "tone-maps each frame of a real mixed HLG and PQ stream with its own transfer",
    async () => {
      vi.resetModules();
      vi.doUnmock("./mediaMetadata.js");
      const { resolveProxy } = await import("./proxyTranscoder.js");
      const projectDir = tmpProject();
      const segment = (transfer: number) =>
        execFileSync(realFfmpeg!, [
          ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=0.2"],
          // No B-frames: genpts stamps a raw stream in decode order, so reordered frames get wrong times.
          ...["-c:v", "libx264", "-bf", "0", "-pix_fmt", "yuv420p", "-bsf:v"],
          `h264_metadata=colour_primaries=9:transfer_characteristics=${transfer}:matrix_coefficients=9`,
          ...["-f", "h264", "-"],
        ]);
      const mux = (name: string, stream: Buffer) => {
        const raw = join(projectDir, `${name}.h264`);
        const path = join(projectDir, `${name}.mp4`);
        writeFileSync(raw, stream);
        execFileSync(realFfmpeg!, [
          ...["-v", "error", "-fflags", "+genpts", "-r", "25", "-f", "h264", "-i", raw],
          ...["-c", "copy", path],
        ]);
        return path;
      };
      const pq = segment(16);
      const mixedProxy = await resolveProxy(
        projectDir,
        mux("hlg-then-pq", Buffer.concat([segment(18), pq])),
      );
      const pqProxy = await resolveProxy(projectDir, mux("pq-only", pq));

      // Frame 5 is the first PQ frame: tone-mapped as PQ it lands near 42 dB, read as HLG near 30.
      const psnrAt = (n: number) => {
        const stats = spawnSync(
          realFfmpeg!,
          [
            ...["-i", mixedProxy, "-i", pqProxy, "-lavfi"],
            `[0:v]select=eq(n\\,${n}),setpts=PTS-STARTPTS[a];[1:v]select=eq(n\\,0),setpts=PTS-STARTPTS[b];[a][b]psnr`,
            ...["-frames:v", "1", "-f", "null", "-"],
          ],
          { encoding: "utf8" },
        ).stderr;
        return Number(/average:([\d.]+)/.exec(stats)?.[1] ?? 0);
      };
      expect(psnrAt(5)).toBeGreaterThan(36);
    },
    60_000,
  );

  it.skipIf(!realFfmpeg || !findFfBinary("ffprobe"))(
    "makes a preview copy that fills the shown box, never larger than the source",
    async () => {
      vi.resetModules();
      vi.doUnmock("./mediaMetadata.js");
      const { resolveProxy } = await import("./proxyTranscoder.js");
      const projectDir = tmpProject();
      const sourcePath = join(projectDir, "portrait.mp4");
      execFileSync(realFfmpeg!, [
        ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1080x1920:d=0.1"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", sourcePath],
      ]);
      const size = (path: string) =>
        execFileSync(
          findFfBinary("ffprobe")!,
          [
            ...["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height"],
            ...["-of", "csv=p=0", "--", path],
          ],
          { encoding: "utf8" },
        ).trim();

      // The width side binds: 512/1080 > 724/1920, so the height follows the source's shape.
      const boxed = await resolveProxy(projectDir, sourcePath, "h264", { width: 512, height: 724 });
      expect(size(boxed)).toBe("512,912");
      const roomy = await resolveProxy(projectDir, sourcePath, "h264", {
        width: 2048,
        height: 2048,
      });
      expect(size(roomy)).toBe("1080,1920");
      // A box the source fits makes the full-size copy, so it is that one file.
      await expect(resolveProxy(projectDir, sourcePath)).resolves.toBe(roomy);
      expect(boxed).not.toBe(roomy);
    },
    60_000,
  );

  it("dedupes two concurrent same-key calls to one spawn", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    writeFileSync(sourcePath, "source-bytes");

    const p1 = resolveProxy(projectDir, sourcePath);
    const p2 = resolveProxy(projectDir, sourcePath);
    await flush();
    expect(calls).toHaveLength(1);

    succeed(calls[0]!);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(r2);
  });

  it("respects the global concurrency bound across distinct keys", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePaths = Array.from({ length: 5 }, (_, i) => {
      const p = join(projectDir, `video-${i}.mov`);
      writeFileSync(p, `source-bytes-${i}`);
      return p;
    });

    const results = sourcePaths.map((p) => resolveProxy(projectDir, p));
    await flush();
    expect(calls).toHaveLength(MAX_CONCURRENT);

    succeed(calls[0]!);
    succeed(calls[1]!);
    await flush();
    expect(calls).toHaveLength(4);

    succeed(calls[2]!);
    succeed(calls[3]!);
    await flush();
    expect(calls).toHaveLength(5);

    succeed(calls[4]!);
    const resolved = await Promise.all(results);
    expect(new Set(resolved).size).toBe(5);
    // At no point did more than MAX_CONCURRENT spawns run unresolved at once.
    expect(calls.length).toBeLessThanOrEqual(sourcePaths.length);
  });

  it("rejects excess queued work with a typed capacity error", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, ProxyCapacityError } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePaths = Array.from({ length: MAX_CONCURRENT + MAX_QUEUED + 1 }, (_, i) => {
      const path = join(projectDir, `queued-${i}.mov`);
      writeFileSync(path, `source-${i}`);
      return path;
    });

    const accepted = sourcePaths.slice(0, -1).map((path) => resolveProxy(projectDir, path));
    await expect(resolveProxy(projectDir, sourcePaths.at(-1)!)).rejects.toBeInstanceOf(
      ProxyCapacityError,
    );
    await flush();
    expect(calls).toHaveLength(MAX_CONCURRENT);

    for (let index = 0; index < accepted.length; index += MAX_CONCURRENT) {
      calls.slice(index, index + MAX_CONCURRENT).forEach((call) => succeed(call));
      await flush();
    }
    await Promise.all(accepted);

    // A full queue is not remembered: once there is room, the same clip transcodes.
    const retry = resolveProxy(projectDir, sourcePaths.at(-1)!);
    await flush();
    expect(calls).toHaveLength(accepted.length + 1);
    succeed(calls.at(-1)!);
    await expect(retry).resolves.toBeTruthy();
  });

  it("resolves a whole project's batch past the queue cap by waiting for room, not refusing", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxies } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sources = batchSources(projectDir);

    const told: PromiseSettledResult<string>[] = [];
    const batch = resolveProxies(projectDir, sources, (index, result) => (told[index] = result));
    await answerUntilIdle(calls, (call) => succeed(call));

    const results = await batch;
    expect(results.map((result) => result.status)).toEqual(sources.map(() => "fulfilled"));
    expect(told).toEqual(results);
  });

  it("makes a batch's copy at the box it is given, under that box's own cache name", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxies, getProxyCachePath } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "clip.mov");
    writeFileSync(sourcePath, "source");
    const box = { width: 2048, height: 1448 };

    const batch = resolveProxies(projectDir, [{ sourcePath, variant: "h264", box }]);
    await answerUntilIdle(calls, (call) => succeed(call));

    const [result] = await batch;
    expect(result).toEqual({
      status: "fulfilled",
      value: await getProxyCachePath(projectDir, sourcePath, "h264", box),
    });
    expect(result.status === "fulfilled" && result.value).not.toBe(
      await getProxyCachePath(projectDir, sourcePath, "h264"),
    );
  });

  it("clears a partial copy left by a stopped process before it starts a batch, and keeps a live one", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxies } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "clip.mov");
    writeFileSync(sourcePath, "source");
    const cacheDir = join(projectDir, ".transcode-cache");
    mkdirSync(cacheDir, { recursive: true });
    const name = (id: string) => `.tmp-${id}-${"a".repeat(64)}.mp4`;
    const dead = join(cacheDir, name("11111111-1111-1111-1111-111111111111"));
    const live = join(cacheDir, name("22222222-2222-2222-2222-222222222222"));
    writeFileSync(dead, "partial");
    writeFileSync(live, "partial");
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
    utimesSync(dead, minutesAgo(11), minutesAgo(11));
    utimesSync(live, minutesAgo(1), minutesAgo(1));

    const batch = resolveProxies(projectDir, [{ sourcePath, variant: "h264" }]);
    await answerUntilIdle(calls, (call) => succeed(call));
    await batch;

    expect(existsSync(dead)).toBe(false);
    expect(existsSync(live)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "still makes a copy in a .transcode-cache that links outside the project, but never sweeps it",
    async () => {
      const { spawn, calls } = createSpawnSpy();
      const { resolveProxies } = await loadModule(spawn, FFMPEG_PATH);
      const projectDir = tmpProject();
      const sourcePath = join(projectDir, "clip.mov");
      writeFileSync(sourcePath, "source");
      const outside = mkdtempSync(join(tmpdir(), "hf-proxy-outside-"));
      const stale = join(
        outside,
        `.tmp-11111111-1111-1111-1111-111111111111-${"a".repeat(64)}.mp4`,
      );
      writeFileSync(stale, "someone else's file");
      const longAgo = new Date(Date.now() - 60 * 60_000);
      utimesSync(stale, longAgo, longAgo);
      symlinkSync(outside, join(projectDir, ".transcode-cache"));

      const batch = resolveProxies(projectDir, [{ sourcePath, variant: "h264" }]);
      await answerUntilIdle(calls, (call) => succeed(call));
      const [result] = await batch;

      expect(result?.status).toBe("fulfilled");
      expect(existsSync(stale)).toBe(true);
      rmSync(outside, { recursive: true, force: true });
    },
  );

  it("settles each request of a batch on its own when one of them fails", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxies } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sources = batchSources(projectDir);
    const failing = (call: SpawnCall) => call.input === "source-3";

    const batch = resolveProxies(projectDir, sources);
    await answerUntilIdle(calls, (call) => (failing(call) ? fail(call) : succeed(call)));

    const statuses = (await batch).map((result) => result.status);
    expect(statuses.filter((status) => status === "fulfilled")).toHaveLength(sources.length - 1);
    expect(statuses[3]).toBe("rejected");
  });

  describe("queue order and callers that leave", () => {
    // Each clip holds its own name.
    const clipOf = (call: SpawnCall) => call.input;
    const startedClips = (calls: SpawnCall[]) => calls.map(clipOf);
    const callFor = (calls: SpawnCall[], clip: string) =>
      calls.find((call) => clipOf(call) === clip)!;

    function clips(projectDir: string, names: string[]): Record<string, string> {
      return Object.fromEntries(
        names.map((name) => {
          const path = join(projectDir, `${name}.mov`);
          writeFileSync(path, name);
          return [name, path];
        }),
      );
    }

    async function askThenLeave(ask: (signal: AbortSignal) => Promise<string>): Promise<void> {
      const leaving = new AbortController();
      const left = ask(leaving.signal);
      await flush();
      leaving.abort();
      await expect(left).rejects.toBe(leaving.signal.reason);
    }

    async function oneSlot(queue = 8, slots = 1) {
      process.env.HYPERFRAMES_PROXY_MAX_CONCURRENCY = String(slots);
      process.env.HYPERFRAMES_PROXY_MAX_QUEUE = String(queue);
      const spy = createSpawnSpy();
      return { ...spy, ...(await loadModule(spy.spawn, FFMPEG_PATH)), projectDir: tmpProject() };
    }

    it("moves another project's activity mark when its ask is refused, and copies it once there is room", async () => {
      const { calls, resolveProxy, ProxyCapacityError, proxyActivityMark, projectDir } =
        await oneSlot(0);
      const busyProject = tmpProject();
      const running = resolveProxy(busyProject, clips(busyProject, ["running"]).running!);
      // Asks keep their order within one project only: the other project's must hold the slot first.
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      const target = clips(projectDir, ["target"]).target!;
      const before = await proxyActivityMark(projectDir);

      await expect(resolveProxy(projectDir, target)).rejects.toBeInstanceOf(ProxyCapacityError);
      expect(await proxyActivityMark(projectDir)).not.toBe(before);

      succeed(calls[0]!);
      await running;
      const retry = resolveProxy(projectDir, target);
      await flush();
      expect(calls.map(clipOf)).toEqual(["running", "target"]);
      succeed(calls[1]!);
      await retry;
    });

    it("starts a priority copy before queued thumbnails, even when the queue is full", async () => {
      const { calls, resolveProxy, ProxyCapacityError, projectDir } = await oneSlot(1);
      const clip = clips(projectDir, ["running", "thumb", "late", "preview"]);

      const running = resolveProxy(projectDir, clip.running!);
      // A preview's own slot could otherwise start it before this copy.
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      const thumb = resolveProxy(projectDir, clip.thumb!);
      await expect(resolveProxy(projectDir, clip.late!)).rejects.toBeInstanceOf(ProxyCapacityError);
      const preview = resolveProxy(projectDir, clip.preview!, "h264", undefined, {
        priority: true,
      });
      await flush();

      succeed(calls[0]!);
      await running;
      await flush();
      expect(clipOf(calls[1]!)).toBe("preview");
      succeed(calls[1]!);
      await preview;
      await flush();
      expect(clipOf(calls[2]!)).toBe("thumb");
      succeed(calls[2]!);
      await thumb;
    });

    // fails without the fix: two copies nobody watched (thumbnail capture pages') held both slots, and the copy the
    // preview waited on started only when one of them finished.
    it("starts the copy a viewer waits on at once, even when other copies fill every slot", async () => {
      const { calls, resolveProxy, projectDir } = await oneSlot(8, 2);
      const clip = clips(projectDir, [
        "thumb-a",
        "thumb-b",
        "preview",
        "second-preview",
        "thumb-c",
      ]);

      const thumbs = [
        resolveProxy(projectDir, clip["thumb-a"]!),
        resolveProxy(projectDir, clip["thumb-b"]!),
      ];
      const preview = resolveProxy(projectDir, clip.preview!, "h264", undefined, {
        priority: true,
      });
      const second = resolveProxy(projectDir, clip["second-preview"]!, "h264", undefined, {
        priority: true,
      });
      const thumbC = resolveProxy(projectDir, clip["thumb-c"]!);
      await flush();
      expect(startedClips(calls).sort()).toEqual(["preview", "thumb-a", "thumb-b"]);

      succeed(callFor(calls, "thumb-a"));
      await thumbs[0];
      await flush();
      expect(startedClips(calls)).toHaveLength(3);
      succeed(callFor(calls, "preview"));
      await preview;
      await flush();
      expect(startedClips(calls).slice(3)).toEqual(["second-preview"]);
      for (const name of ["thumb-b", "second-preview"]) succeed(callFor(calls, name));
      await Promise.all([thumbs[1], second]);
      await flush();
      expect(startedClips(calls).slice(4)).toEqual(["thumb-c"]);
      succeed(callFor(calls, "thumb-c"));
      await thumbC;
    });

    it("runs a background copy's encode at the lowest priority, until a viewer asks for it", async () => {
      const setPriority = vi.spyOn(os, "setPriority").mockImplementation(() => {});
      const { calls, resolveProxy, projectDir } = await oneSlot();
      const clip = clips(projectDir, ["later", "viewed"]);

      const later = resolveProxy(projectDir, clip.later!, "h264", undefined, { background: true });
      await flush();
      succeed(calls[0]!);
      await later;
      const viewed = resolveProxy(projectDir, clip.viewed!, "h264", undefined, { priority: true });
      await flush();
      succeed(calls[1]!);
      await viewed;

      expect(setPriority).toHaveBeenNthCalledWith(
        1,
        expect.any(Number),
        os.constants.priority.PRIORITY_LOW,
      );
      expect(setPriority).toHaveBeenNthCalledWith(
        2,
        expect.any(Number),
        os.constants.priority.PRIORITY_BELOW_NORMAL,
      );
      setPriority.mockRestore();
    });

    it("moves an already queued copy forward when the preview asks for it", async () => {
      const { calls, resolveProxy, projectDir } = await oneSlot();
      const clip = clips(projectDir, ["running", "first", "second"]);

      const asks = [
        resolveProxy(projectDir, clip.running!),
        resolveProxy(projectDir, clip.first!),
        resolveProxy(projectDir, clip.second!),
        resolveProxy(projectDir, clip.second!, "h264", undefined, { priority: true }),
      ];
      await flush();
      // The preview's copy takes the priority slot at once; "first" waits for the running one's slot.
      expect(startedClips(calls).sort()).toEqual(["running", "second"]);
      for (const name of ["running", "second"]) succeed(callFor(calls, name));
      await flush(12);
      expect(startedClips(calls).slice(2)).toEqual(["first"]);
      succeed(callFor(calls, "first"));
      await Promise.all(asks);
      expect(calls).toHaveLength(3);
    });

    it("drops a queued copy once its only caller leaves, without remembering a failure", async () => {
      const { calls, resolveProxy, projectDir } = await oneSlot();
      const clip = clips(projectDir, ["running", "thumb"]);
      const scrolledOff = new AbortController();

      const running = resolveProxy(projectDir, clip.running!);
      const thumb = resolveProxy(projectDir, clip.thumb!, "h264", undefined, {
        signal: scrolledOff.signal,
      });
      await flush();
      scrolledOff.abort();
      await expect(thumb).rejects.toBe(scrolledOff.signal.reason);

      succeed(calls[0]!);
      await running;
      await flush(12);
      expect(calls).toHaveLength(1);

      const again = resolveProxy(projectDir, clip.thumb!);
      await flush();
      expect(calls).toHaveLength(2);
      succeed(calls[1]!);
      await expect(again).resolves.toBeTruthy();
    });

    it.each([
      ["another caller with a signal", true],
      ["a caller without a signal", false],
    ])("keeps a shared queued copy while %s still waits", async (_label, withSignal) => {
      const { calls, resolveProxy, projectDir } = await oneSlot();
      const clip = clips(projectDir, ["running", "shared"]);

      const running = resolveProxy(projectDir, clip.running!);
      const staying = resolveProxy(
        projectDir,
        clip.shared!,
        "h264",
        undefined,
        withSignal ? { signal: new AbortController().signal } : {},
      );
      await askThenLeave((signal) =>
        resolveProxy(projectDir, clip.shared!, "h264", undefined, { signal }),
      );

      succeed(calls[0]!);
      await running;
      await flush(12);
      expect(clipOf(calls[1]!)).toBe("shared");
      succeed(calls[1]!);
      await expect(staying).resolves.toBeTruthy();
    });

    it("makes the copy asked for last first, and moves a copy to the front each time it is asked again", async () => {
      const { calls, resolveProxy, projectDir } = await oneSlot();
      const clip = clips(projectDir, ["running", "c", "d", "f"]);
      const ask = (name: string) =>
        resolveProxy(projectDir, clip[name]!, "h264", undefined, { priority: true });

      const running = resolveProxy(projectDir, clip.running!);
      await flush();
      const asks = [ask("c"), ask("d"), ask("f"), ask("c")];
      succeed(calls[0]!);
      await running;
      for (const next of ["c", "f", "d"]) {
        await flush(12);
        expect(clipOf(calls[calls.length - 1]!)).toBe(next);
        succeed(calls[calls.length - 1]!);
      }
      await expect(Promise.all(asks)).resolves.toHaveLength(4);
    });

    it("makes the copy when the preview asks in the same moment the last thumbnail leaves", async () => {
      const { calls, resolveProxy, projectDir } = await oneSlot();
      const clip = clips(projectDir, ["running", "handoff"]);
      const leaving = new AbortController();

      const running = resolveProxy(projectDir, clip.running!);
      const thumb = resolveProxy(projectDir, clip.handoff!, "h264", undefined, {
        signal: leaving.signal,
      });
      await flush();
      leaving.abort();
      const preview = resolveProxy(projectDir, clip.handoff!, "h264", undefined, {
        priority: true,
      });
      await expect(thumb).rejects.toBe(leaving.signal.reason);

      succeed(calls[0]!);
      await running;
      await flush(12);
      expect(clipOf(calls[1]!)).toBe("handoff");
      succeed(calls[1]!);
      await expect(preview).resolves.toBeTruthy();
    });

    it("keeps one copy per clip when a dropped copy settles after its replacement started", async () => {
      const { calls, resolveProxy, projectDir } = await oneSlot(8, 2);
      const clip = clips(projectDir, ["first", "second", "handoff"]);
      const leaving = new AbortController();

      const running = [
        resolveProxy(projectDir, clip.first!),
        resolveProxy(projectDir, clip.second!),
      ];
      const thumb = resolveProxy(projectDir, clip.handoff!, "h264", undefined, {
        signal: leaving.signal,
      });
      await flush();
      leaving.abort();
      const preview = resolveProxy(projectDir, clip.handoff!);
      await expect(thumb).rejects.toBe(leaving.signal.reason);
      await flush(12);
      const later = resolveProxy(projectDir, clip.handoff!);

      succeed(calls[0]!);
      succeed(calls[1]!);
      await Promise.all(running);
      await flush(12);
      expect(calls.map(clipOf).filter((name) => name === "handoff")).toHaveLength(1);
      succeed(calls[2]!);
      await expect(Promise.all([preview, later])).resolves.toHaveLength(2);
    });

    it("accepts a priority ask in the same moment a normal ask for that clip was refused", async () => {
      const { calls, resolveProxy, ProxyCapacityError, projectDir } = await oneSlot(1);
      const clip = clips(projectDir, ["running", "thumb", "late"]);

      const running = resolveProxy(projectDir, clip.running!);
      const thumb = resolveProxy(projectDir, clip.thumb!);
      const refused = resolveProxy(projectDir, clip.late!);
      const preview = resolveProxy(projectDir, clip.late!, "h264", undefined, { priority: true });
      await expect(refused).rejects.toBeInstanceOf(ProxyCapacityError);

      await vi.waitFor(() => expect(startedClips(calls).sort()).toEqual(["late", "running"]));
      succeed(callFor(calls, "running"));
      await running;
      succeed(callFor(calls, "late"));
      await expect(preview).resolves.toBeTruthy();
      await flush(12);
      expect(startedClips(calls).slice(2)).toEqual(["thumb"]);
      succeed(callFor(calls, "thumb"));
      await thumb;
    });

    it("stops a started copy once its last caller leaves, and starts afresh on the next ask", async () => {
      const { calls, resolveProxy, projectDir } = await oneSlot();
      const clip = clips(projectDir, ["running"]);

      await askThenLeave((signal) =>
        resolveProxy(projectDir, clip.running!, "h264", undefined, { signal }),
      );

      expect(calls[0]!.options?.signal?.aborted).toBe(true);
      calls[0]!.proc.emit("close", null, "SIGKILL");
      await flush(12);
      const again = resolveProxy(projectDir, clip.running!);
      await flush();
      expect(calls).toHaveLength(2);
      succeed(calls[1]!);
      await expect(again).resolves.toBeTruthy();
    });

    it("keeps a started copy while a caller without a signal still waits", async () => {
      const { calls, resolveProxy, projectDir } = await oneSlot();
      const clip = clips(projectDir, ["running"]);
      const kept = resolveProxy(projectDir, clip.running!);

      await askThenLeave((signal) =>
        resolveProxy(projectDir, clip.running!, "h264", undefined, { signal }),
      );

      expect(calls[0]!.options?.signal?.aborted).not.toBe(true);
      succeed(calls[0]!);
      await expect(kept).resolves.toBeTruthy();
      expect(calls).toHaveLength(1);
    });

    it.skipIf(process.platform === "win32")(
      "kills the running ffmpeg when its last caller leaves",
      async () => {
        let child: ChildProcess | undefined;
        const neverFinishes = (_command: string, _args: string[], options?: SpawnOptions) => {
          child = realSpawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
          return child as unknown as FakeProc;
        };
        const { resolveProxy } = await loadModule(neverFinishes, FFMPEG_PATH);
        const projectDir = tmpProject();
        const clip = clips(projectDir, ["running"]);

        await askThenLeave((signal) =>
          resolveProxy(projectDir, clip.running!, "h264", undefined, { signal }),
        );

        const [, exitSignal] = child!.exitCode === null ? await once(child!, "exit") : [];
        expect(exitSignal).toBe("SIGKILL");
      },
    );

    // fails without the fix: HDR probes had no abort signal and held the child, lock, and slot.
    it.skipIf(process.platform === "win32")(
      "kills an in-flight HDR colour probe and cleans up the staged input when its last caller leaves",
      async () => {
        let probeChild: ChildProcess | undefined;
        let probeStarted = () => {};
        const started = new Promise<void>((resolve) => (probeStarted = resolve));
        const spawnStub = (_command: string, args: string[], options?: SpawnOptions) => {
          if (args.includes("-filters")) {
            const proc = Object.assign(new EventEmitter(), {
              stdout: new EventEmitter(),
              stderr: new EventEmitter(),
              kill: vi.fn(),
            }) as FakeProc;
            queueMicrotask(() => {
              proc.stdout.emit("data", Buffer.from(" ... zscale\n ... tonemap\n"));
              proc.emit("close", 0);
            });
            return proc;
          }
          probeChild = realSpawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
          probeStarted();
          return probeChild as unknown as FakeProc;
        };
        vi.resetModules();
        vi.doMock("@hyperframes/core/preview-proof", () => ({
          previewToken: () => "a".repeat(64),
        }));
        vi.doMock("./windowsReadLock.js", async (importOriginal) => ({
          ...(await importOriginal<typeof import("./windowsReadLock.js")>()),
          acquireWindowsReadLock: mockWindowsReadLock,
        }));
        vi.doMock("node:child_process", () => ({
          spawn: spawnStub,
          default: { spawn: spawnStub },
        }));
        vi.doMock("@hyperframes/parsers/ff-binaries", async (importOriginal) => ({
          ...(await importOriginal<typeof import("@hyperframes/parsers/ff-binaries")>()),
          findFfBinary: () => FFMPEG_PATH,
        }));
        vi.doMock("./mediaMetadata.js", async (importOriginal) => {
          const actual = await importOriginal<typeof import("./mediaMetadata.js")>();
          return {
            ...actual,
            probeMediaMetadata: async () => ({
              kind: "video",
              color: {
                dynamicRange: "hdr",
                hdrTransfer: "pq",
                label: "HDR PQ",
                isHdr: true,
                codecName: "hevc",
              },
              durationSeconds: 4,
              streams: ["video:hevc"],
            }),
          };
        });
        const { resolveProxy } = await import("./proxyTranscoder.js");
        const projectDir = tmpProject();
        const clip = clips(projectDir, ["hdr"]);
        const leaving = new AbortController();
        try {
          const pending = resolveProxy(projectDir, clip.hdr!, "h264", undefined, {
            signal: leaving.signal,
          });
          await started;
          leaving.abort();
          await expect(pending).rejects.toBe(leaving.signal.reason);
          const [, exitSignal] =
            probeChild!.exitCode === null && probeChild!.signalCode === null
              ? await once(probeChild!, "exit")
              : [probeChild!.exitCode, probeChild!.signalCode];
          expect(exitSignal).toBe("SIGKILL");
          await vi.waitFor(() =>
            expect(
              readdirSync(join(projectDir, ".transcode-cache")).filter((n) => n.startsWith(".in-")),
            ).toEqual([]),
          );
        } finally {
          if (probeChild && probeChild.exitCode === null && probeChild.signalCode === null) {
            probeChild.kill("SIGKILL");
          }
        }
      },
      10_000,
    );
  });

  it("honors bounded concurrency and queue environment overrides", async () => {
    process.env.HYPERFRAMES_PROXY_MAX_CONCURRENCY = "1";
    process.env.HYPERFRAMES_PROXY_MAX_QUEUE = "0";
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, ProxyCapacityError } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const firstPath = join(projectDir, "first.mov");
    const secondPath = join(projectDir, "second.mov");
    writeFileSync(firstPath, "first");
    writeFileSync(secondPath, "second");

    const first = resolveProxy(projectDir, firstPath);
    await flush();
    expect(calls).toHaveLength(1);
    await expect(resolveProxy(projectDir, secondPath)).rejects.toBeInstanceOf(ProxyCapacityError);

    succeed(calls[0]!);
    await expect(first).resolves.toBeTruthy();
  });

  describe("finding the copy of a source", () => {
    /** Makes the copy of `sourcePath` and returns the path it was made at. */
    async function made(
      env: Awaited<ReturnType<typeof loadModule>>,
      calls: SpawnCall[],
      projectDir: string,
      sourcePath: string,
    ): Promise<string> {
      const before = calls.length;
      const result = env.resolveProxy(projectDir, sourcePath);
      await flush(80);
      for (const call of calls.slice(before)) succeed(call);
      return result;
    }

    it("reuses the copy of a file that was only touched or re-saved with the same bytes", async () => {
      const { spawn, calls } = createSpawnSpy();
      const env = await loadModule(spawn, FFMPEG_PATH);
      const projectDir = tmpProject();
      const sourcePath = join(projectDir, "video.mov");
      writeFileSync(sourcePath, "source-bytes");
      const first = await made(env, calls, projectDir, sourcePath);

      const future = new Date(Date.now() + 60_000);
      utimesSync(sourcePath, future, future);
      const again = await made(env, calls, projectDir, sourcePath);

      expect(again).toBe(first);
      expect(calls).toHaveLength(1);
      expect(await env.getProxyCachePath(projectDir, sourcePath)).toBe(first);
    });

    it("gives a copied project the copy its original has, and a symlinked clip the same one", async () => {
      const { spawn, calls } = createSpawnSpy();
      const env = await loadModule(spawn, FFMPEG_PATH);
      const original = tmpProject();
      writeFileSync(join(original, "video.mov"), "source-bytes");
      symlinkSync(join(original, "video.mov"), join(original, "linked.mov"));
      const first = await made(env, calls, original, join(original, "video.mov"));
      const copied = join(tmpProject(), "project");
      cpSync(original, copied, { recursive: true, dereference: true });
      for (const name of readdirSync(copied))
        utimesSync(join(copied, name), new Date(), new Date(Date.now() + 5_000));

      const viaLink = await made(env, calls, original, join(original, "linked.mov"));
      const inCopy = await made(env, calls, copied, join(copied, "video.mov"));

      expect(viaLink).toBe(first);
      expect(inCopy.startsWith(realpathSync(copied))).toBe(true);
      expect(calls).toHaveLength(1);
    });

    it("makes a new copy for a changed file, even one of the same size that differs in a small stretch", async () => {
      const { spawn, calls } = createSpawnSpy();
      const env = await loadModule(spawn, FFMPEG_PATH);
      const projectDir = tmpProject();
      const sourcePath = join(projectDir, "big.mov");
      const bytes = Buffer.alloc(1024 * 1024, 1);
      writeFileSync(sourcePath, bytes);
      const pinned = new Date("2026-01-01T00:00:00Z");
      utimesSync(sourcePath, pinned, pinned);
      const first = await made(env, calls, projectDir, sourcePath);

      bytes[200 * 1024] = 2;
      writeFileSync(sourcePath, bytes);
      utimesSync(sourcePath, new Date(pinned.getTime() + 1000), new Date(pinned.getTime() + 1000));
      const second = await made(env, calls, projectDir, sourcePath);

      expect(second).not.toBe(first);
      expect(calls).toHaveLength(2);
    });

    it("makes a new copy for a file of the same size copied over with its modified time kept", async () => {
      const { spawn, calls } = createSpawnSpy();
      const env = await loadModule(spawn, FFMPEG_PATH);
      const projectDir = tmpProject();
      const sourcePath = join(projectDir, "clip.mov");
      const pinned = new Date("2026-01-01T00:00:00Z");
      writeFileSync(sourcePath, "first clip");
      utimesSync(sourcePath, pinned, pinned);
      const first = await made(env, calls, projectDir, sourcePath);

      writeFileSync(sourcePath, "other clip");
      utimesSync(sourcePath, pinned, pinned);
      const second = await made(env, calls, projectDir, sourcePath);

      expect(second).not.toBe(first);
      expect(calls).toHaveLength(2);
    });

    it("makes a new copy when a link is retargeted to other bytes", async () => {
      const { spawn, calls } = createSpawnSpy();
      const env = await loadModule(spawn, FFMPEG_PATH);
      const projectDir = tmpProject();
      writeFileSync(join(projectDir, "a.mov"), "source-bytes");
      writeFileSync(join(projectDir, "b.mov"), "SOURCE-BYTES");
      symlinkSync(join(projectDir, "a.mov"), join(projectDir, "linked.mov"));
      const first = await made(env, calls, projectDir, join(projectDir, "linked.mov"));

      rmSync(join(projectDir, "linked.mov"));
      symlinkSync(join(projectDir, "b.mov"), join(projectDir, "linked.mov"));
      const second = await made(env, calls, projectDir, join(projectDir, "linked.mov"));

      expect(second).not.toBe(first);
      expect(calls).toHaveLength(2);
    });
  });

  it("produces a new cache key when size changes but mtime is pinned the same", async () => {
    const { getProxyCachePath } = await loadModule(() => createFakeProc(), FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    const pinned = new Date("2026-01-01T00:00:00Z");

    writeFileSync(sourcePath, "short");
    utimesSync(sourcePath, pinned, pinned);
    const keyBefore = await getProxyCachePath(projectDir, sourcePath);

    writeFileSync(sourcePath, "a much longer replacement payload");
    utimesSync(sourcePath, pinned, pinned);
    const keyAfter = await getProxyCachePath(projectDir, sourcePath);

    expect(keyAfter).not.toBe(keyBefore);
  });

  it("surfaces a typed error on ffmpeg failure and leaves no cache file", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, getProxyCachePath, ProxyTranscodeError } = await loadModule(
      spawn,
      FFMPEG_PATH,
    );
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    writeFileSync(sourcePath, "source-bytes");
    const cachePath = await getProxyCachePath(projectDir, sourcePath);

    const resultPromise = resolveProxy(projectDir, sourcePath);
    await flush();
    expect(calls).toHaveLength(1);
    fail(
      calls[0]!,
      1,
      [
        "Input #0, mov, from 'video.mov': unsupported codec",
        "[hevc] Error while decoding stream #0:0: Invalid data found when processing input",
        "Error submitting a packet to the muxer: No space left on device.",
        "Conversion failed!",
      ].join("\n"),
    );

    await expect(resultPromise).rejects.toBeInstanceOf(ProxyTranscodeError);
    await expect(resultPromise).rejects.toMatchObject({
      message: expect.stringContaining(
        "ffmpeg exited with code 1: [hevc] Error while decoding stream #0:0: Invalid data found when processing input; Error submitting a packet to the muxer: No space left on device (source: video,",
      ),
      exitCode: 1,
      stderrTail: expect.stringContaining("unsupported codec"),
    });

    expect(existsSync(cachePath)).toBe(false);
    const cacheDir = join(projectDir, ".transcode-cache");
    const leftover = existsSync(cacheDir) ? readdirSync(cacheDir) : [];
    expect(leftover).toEqual([]);
  });

  it("says how far the bigger copy a sized ask joined has got", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, proxyCopyProgress } = await loadModule(
      spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      20,
    );
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    writeFileSync(sourcePath, "source-bytes");
    const tile = { width: 256, height: 256 };

    const preview = resolveProxy(projectDir, sourcePath, "h264", { width: 608, height: 362 });
    await flush();
    calls[0]!.proc.stdout.emit("data", Buffer.from("out_time_us=5000000\n"));
    expect(await proxyCopyProgress(projectDir, sourcePath, "h264", tile)).toBeCloseTo(0.25);
    expect(await proxyCopyProgress(projectDir, sourcePath, "h264")).toBeUndefined();
    succeed(calls[0]!);
    await preview;
  });

  it("says how far the copy being made has got, and makes a failed one again when told to retry", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, proxyCopyProgress, retryProxyCopy } = await loadModule(
      spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      20,
    );
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    writeFileSync(sourcePath, "source-bytes");

    const first = resolveProxy(projectDir, sourcePath).catch((error: unknown) => error);
    await flush();
    expect(await proxyCopyProgress(projectDir, sourcePath, "h264")).toBeUndefined();
    calls[0]!.proc.stdout.emit("data", Buffer.from("out_time_us=5000000\n"));
    expect(await proxyCopyProgress(projectDir, sourcePath, "h264")).toBeCloseTo(0.25);
    fail(calls[0]!, 1, "boom");
    await first;
    expect(await proxyCopyProgress(projectDir, sourcePath, "h264")).toBeUndefined();

    const stillFailed = resolveProxy(projectDir, sourcePath).catch((error: unknown) => error);
    await flush();
    expect(calls).toHaveLength(1);
    await stillFailed;

    await retryProxyCopy(projectDir, sourcePath, "h264");
    const again = resolveProxy(projectDir, sourcePath);
    await flush();
    expect(calls).toHaveLength(2);
    succeed(calls[1]!);
    await again;
  });

  it("names why the output could not open, not only that it could not", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "phone.mov");
    writeFileSync(sourcePath, "source-bytes");

    const result = resolveProxy(projectDir, sourcePath).catch((error: unknown) => error);
    await flush();
    fail(
      calls[0]!,
      234,
      [
        "[out#0/mp4 @ 0x1] Output file does not contain any stream",
        "Error opening output file /project/.transcode-cache/.tmp-1-abc.mp4.",
        "Error opening output files: Invalid argument",
      ].join("\n"),
    );

    expect(String(await result)).toContain(
      "ffmpeg exited with code 234: [out#0/mp4 @ 0x1] Output file does not contain any stream; Error opening output files: Invalid argument",
    );
  });

  it("ends a failure with what the source is, without its name or folder", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH, false, null, "hevc", undefined, [
      "video:hevc[default]",
      "data:?[]",
    ]);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "Phone Clip.mov");
    writeFileSync(sourcePath, "source-bytes");

    const result = resolveProxy(projectDir, sourcePath).catch((error: unknown) => error);
    await flush();
    fail(calls[0]!, 234, "Error opening output files: Invalid argument");

    const message = String(await result);
    expect(message).toContain(
      "(source: video, hevc, no audio, streams video:hevc[default] data:?[], 0 MB, local)",
    );
    expect(message).not.toContain("Phone Clip");
    expect(message).not.toContain(projectDir);
  });

  it("keeps a spaced file or folder name out of the failure, and survives a source that vanished", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "My Project", "Screen Recording 2026.mov");
    mkdirSync(dirname(sourcePath));
    writeFileSync(sourcePath, "source-bytes");

    const result = resolveProxy(projectDir, sourcePath).catch((error: unknown) => error);
    await flush();
    rmSync(sourcePath);
    const input = calls[0]!.args[calls[0]!.args.indexOf("-i") + 1];
    fail(
      calls[0]!,
      234,
      `Error opening input file ${input}.\nError opening input files: Invalid argument`,
    );

    const message = String(await result);
    expect(message).toContain("Error opening input file <path>");
    expect(message).toContain("missing");
    expect(message).not.toMatch(/My Project|Screen Recording/);
  });

  it("remembers a failure per cache key: a second call rethrows without respawning ffmpeg", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, ProxyTranscodeError, clearFailedTranscodesForTest } = await loadModule(
      spawn,
      FFMPEG_PATH,
    );
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    writeFileSync(sourcePath, "source-bytes");

    const first = resolveProxy(projectDir, sourcePath);
    await flush();
    expect(calls).toHaveLength(1);
    fail(calls[0]!, 1, "ffmpeg: unsupported codec");
    await expect(first).rejects.toBeInstanceOf(ProxyTranscodeError);

    // Same key, remembered failure: rethrown instantly, no second spawn.
    await expect(resolveProxy(projectDir, sourcePath)).rejects.toMatchObject({
      stderrTail: expect.stringContaining("unsupported codec"),
    });
    expect(calls).toHaveLength(1);

    // The exported clear hook forgets the failure and allows a retry.
    clearFailedTranscodesForTest();
    const retry = resolveProxy(projectDir, sourcePath);
    await flush();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.options?.windowsHide).toBe(true);
    succeed(calls[1]!);
    await expect(retry).resolves.toBeTruthy();
  });

  it("expires remembered failures so transient environment errors can recover", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, ProxyTranscodeError } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    writeFileSync(sourcePath, "source-bytes");

    const first = resolveProxy(projectDir, sourcePath);
    await flush();
    fail(calls[0]!, 137, "transient OOM");
    await expect(first).rejects.toBeInstanceOf(ProxyTranscodeError);

    now.mockReturnValue(1_000 + 60_001);
    const retry = resolveProxy(projectDir, sourcePath);
    await flush();
    expect(calls).toHaveLength(2);
    succeed(calls[1]!);
    await expect(retry).resolves.toBeTruthy();
  });

  // A real ffprobe answers after a macrotask, so a failure lands after a zero wait gave up.
  async function loadWithSlowProbe(
    spawn: SpawnImpl,
    ffmpegPath: () => string | undefined,
    probe: () => Promise<unknown>,
  ): Promise<typeof import("./proxyTranscoder.js")> {
    vi.resetModules();
    vi.doMock("./windowsReadLock.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./windowsReadLock.js")>()),
      acquireWindowsReadLock: mockWindowsReadLock,
    }));
    vi.doMock("node:child_process", () => {
      const mocked = { spawn };
      return { ...mocked, default: mocked };
    });
    vi.doMock("@hyperframes/parsers/ff-binaries", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@hyperframes/parsers/ff-binaries")>()),
      findFfBinary: ffmpegPath,
    }));
    vi.doMock("./mediaMetadata.js", () => ({
      probeMediaMetadata: () =>
        new Promise((resolveProbe) => setTimeout(resolveProbe, 5)).then(probe),
    }));
    return import("./proxyTranscoder.js");
  }

  it("keeps an environment failure briefly, so an ask that stopped waiting hears it next", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const { spawn, calls } = createSpawnSpy();
    let ffmpegPath: string | undefined;
    const { resolveProxy, ProxyWaitTimeoutError } = await loadWithSlowProbe(
      spawn,
      () => ffmpegPath,
      async () => ({ kind: "video", color: { isHdr: false } }),
    );
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    writeFileSync(sourcePath, "source-bytes");

    await expect(
      resolveProxy(projectDir, sourcePath, "h264", undefined, { waitMs: 0 }),
    ).rejects.toBeInstanceOf(ProxyWaitTimeoutError);
    await vi.waitFor(() =>
      expect(
        resolveProxy(projectDir, sourcePath, "h264", undefined, { waitMs: 0 }),
      ).rejects.toThrow("ffmpeg binary not found"),
    );

    ffmpegPath = FFMPEG_PATH;
    now.mockReturnValue(1_000 + 10_001);
    const retry = resolveProxy(projectDir, sourcePath);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    succeed(calls[0]!);
    await expect(retry).resolves.toBeTruthy();
    now.mockRestore();
  });

  it("remembers a failure that is not a transcode error, so it is not retried on every ask", async () => {
    const { spawn } = createSpawnSpy();
    const probe = vi.fn(async () => {
      throw new Error("EBUSY: file locked");
    });
    const { resolveProxy, ProxyWaitTimeoutError } = await loadWithSlowProbe(
      spawn,
      () => FFMPEG_PATH,
      probe,
    );
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    writeFileSync(sourcePath, "source-bytes");

    await expect(
      resolveProxy(projectDir, sourcePath, "h264", undefined, { waitMs: 0 }),
    ).rejects.toBeInstanceOf(ProxyWaitTimeoutError);
    await vi.waitFor(() =>
      expect(
        resolveProxy(projectDir, sourcePath, "h264", undefined, { waitMs: 0 }),
      ).rejects.toThrow("EBUSY"),
    );
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("marks a project's copy as in flight, and moves the mark once it lands", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, proxyActivityMark } = await loadWithSlowProbe(
      spawn,
      () => FFMPEG_PATH,
      async () => ({ kind: "video", color: { isHdr: false } }),
    );
    const projectDir = tmpProject();
    const otherProjectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    writeFileSync(sourcePath, "source-bytes");
    const before = await proxyActivityMark(projectDir);

    const copy = resolveProxy(projectDir, sourcePath);
    await vi.waitFor(async () => expect(await proxyActivityMark(projectDir)).toBeNull());
    expect(await proxyActivityMark(otherProjectDir)).toBe(before);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    succeed(calls[0]!);
    await copy;
    expect(await proxyActivityMark(projectDir)).not.toBeNull();
    expect(await proxyActivityMark(projectDir)).not.toBe(before);
    expect(await proxyActivityMark(join(projectDir, "missing"))).not.toBeNull();
  });

  // fails without the fix: nothing could end a project's copies, so their files stayed open while its folder moved.
  it("lets go of one project's files, and leaves another project's copy running", async () => {
    const running: ChildProcess[] = [];
    const { resolveProxy, releaseProjectFiles, proxyActivityMark } = await loadModule(
      ((_file: string, _args: string[], options: SpawnOptions) => {
        const child = realSpawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
        running.push(child);
        return child;
      }) as unknown as SpawnImpl,
      FFMPEG_PATH,
    );
    const { serveWhileOpen } = await import("./servedFiles.js");
    const [moving, staying] = [tmpProject(), tmpProject()];
    const started = [moving, staying].map((dir) => {
      const clip = join(dir, "video.mov");
      writeFileSync(clip, "source-bytes");
      return resolveProxy(dir, clip).then(
        () => "made",
        () => "ended",
      );
    });
    await vi.waitFor(() => expect(running).toHaveLength(2), 10_000);
    const served = serveWhileOpen(
      join(moving, "video.mov"),
      createReadStream(join(moving, "video.mov")),
    );

    await releaseProjectFiles(moving);

    expect(await started[0]).toBe("ended");
    expect(served.closed).toBe(true);
    expect(running.map((child) => child.signalCode)).toEqual(["SIGKILL", null]);
    expect(readdirSync(join(moving, ".transcode-cache"))).toEqual([]);
    expect(await proxyActivityMark(moving)).not.toBeNull();
    expect(await proxyActivityMark(staying)).toBeNull();
    await releaseProjectFiles(staying);
    expect(await started[1]).toBe("ended");
  });

  it("rejects sources outside the project before probing or spawning", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, ProxySourceOutsideProjectError } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const outsideDir = tmpProject();
    const sourcePath = join(outsideDir, "outside.mov");
    writeFileSync(sourcePath, "source-bytes");

    await expect(resolveProxy(projectDir, sourcePath)).rejects.toBeInstanceOf(
      ProxySourceOutsideProjectError,
    );
    expect(calls).toHaveLength(0);
  });

  it("proxies an external target reached through an in-project symlink", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, getProxyCachePath } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const outsideDir = tmpProject();
    const outsidePath = join(outsideDir, "outside.mov");
    const sourcePath = join(projectDir, "linked.mov");
    writeFileSync(outsidePath, "source-bytes");
    symlinkSync(outsidePath, sourcePath);

    const result = resolveProxy(projectDir, sourcePath);
    await flush();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toBe("source-bytes");
    succeed(calls[0]!);
    const made = await result;
    expect(made).toBe(await getProxyCachePath(projectDir, sourcePath));
    expect(made.startsWith(join(realpathSync(projectDir), ".transcode-cache"))).toBe(true);
  });

  it("retries after the source file changes (its content in the cache key invalidates the remembered failure)", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, ProxyTranscodeError } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    writeFileSync(sourcePath, "source-bytes");
    const past = new Date(Date.now() - 60_000);
    utimesSync(sourcePath, past, past);

    const first = resolveProxy(projectDir, sourcePath);
    await flush();
    fail(calls[0]!, 1, "boom");
    await expect(first).rejects.toBeInstanceOf(ProxyTranscodeError);

    // Re-exported file (new bytes) → new key → a fresh transcode attempt.
    writeFileSync(sourcePath, "re-exported-bytes");
    const retry = resolveProxy(projectDir, sourcePath);
    await flush();
    expect(calls).toHaveLength(2);
    succeed(calls[1]!);
    await expect(retry).resolves.toBeTruthy();
  });

  describe("two processes sharing one cache", () => {
    it("lets only one make the copy, and gives both the finished file", async () => {
      const projectDir = tmpProject();
      const sourcePath = join(projectDir, "video.mov");
      writeFileSync(sourcePath, "source-bytes");
      const first = createSpawnSpy();
      const second = createSpawnSpy();
      const a = await loadModule(first.spawn, FFMPEG_PATH);
      const b = await loadModule(second.spawn, FFMPEG_PATH);

      const madeByA = a.resolveProxy(projectDir, sourcePath);
      await flush(50);
      const madeByB = b.resolveProxy(projectDir, sourcePath);
      await new Promise((resolveWait) => setTimeout(resolveWait, 700));
      expect(first.calls).toHaveLength(1);
      expect(second.calls).toHaveLength(0);

      succeed(first.calls[0]!);
      const paths = await Promise.all([madeByA, madeByB]);

      expect(paths[1]).toBe(paths[0]);
      expect(second.calls).toHaveLength(0);
      expect(copiesIn(join(projectDir, ".transcode-cache"))).toEqual([basename(paths[0]!)]);
    });

    it("takes over from a process that died, and clears its lock when done", async () => {
      const { spawn, calls } = createSpawnSpy();
      const { resolveProxy, PROXY_PARAMS_VERSION } = await loadModule(spawn, FFMPEG_PATH);
      const projectDir = tmpProject();
      const sourcePath = join(projectDir, "video.mov");
      writeFileSync(sourcePath, "source-bytes");
      const cachePath = copyOfBytes(projectDir, "source-bytes", PROXY_PARAMS_VERSION);
      mkdirSync(dirname(cachePath), { recursive: true });
      const lockPath = join(dirname(cachePath), `.lock-${basename(cachePath)}`);
      writeFileSync(lockPath, "99999999");

      const result = resolveProxy(projectDir, sourcePath);
      await flush(50);
      expect(calls).toHaveLength(1);
      succeed(calls[0]!);

      await expect(result).resolves.toBe(cachePath);
      expect(existsSync(lockPath)).toBe(false);
    });

    it("gives up on a lock dated ahead of the clock within the stall window, and frees its slot", async () => {
      vi.useFakeTimers();
      process.env.HYPERFRAMES_PROXY_MAX_CONCURRENCY = "1";
      const { spawn, calls } = createSpawnSpy();
      const { resolveProxy, PROXY_PARAMS_VERSION, TRANSCODE_STALL_MS } = await loadModule(
        spawn,
        FFMPEG_PATH,
      );
      const projectDir = tmpProject();
      const lockedSource = join(projectDir, "locked.mov");
      const otherSource = join(projectDir, "other.mov");
      writeFileSync(lockedSource, "locked-bytes");
      writeFileSync(otherSource, "other-bytes");
      const cachePath = copyOfBytes(projectDir, "locked-bytes", PROXY_PARAMS_VERSION);
      mkdirSync(dirname(cachePath), { recursive: true });
      const nextYear = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
      for (const name of [`.lock-${basename(cachePath)}`, `.tmp-1234-${basename(cachePath)}`]) {
        writeFileSync(join(dirname(cachePath), name), String(process.pid));
        utimesSync(join(dirname(cachePath), name), nextYear, nextYear);
      }

      try {
        const locked = resolveProxy(projectDir, lockedSource).catch((error: unknown) => error);
        const other = resolveProxy(projectDir, otherSource);
        await flush();
        await vi.advanceTimersByTimeAsync(0);
        expect(calls).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(TRANSCODE_STALL_MS + 1_000);

        expect(await locked).toEqual(
          expect.objectContaining({ message: expect.stringMatching(/no progress/) }),
        );
        await flush();
        expect(calls).toHaveLength(1);
        succeed(calls[0]!);
        await expect(other).resolves.toBeTruthy();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("throws a typed error when ffmpeg cannot be resolved, without spawning", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, ProxyTranscodeError } = await loadModule(spawn, undefined);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    writeFileSync(sourcePath, "source-bytes");

    await expect(resolveProxy(projectDir, sourcePath)).rejects.toBeInstanceOf(ProxyTranscodeError);
    expect(calls).toHaveLength(0);
  });

  it("treats an ffmpeg that cannot start as an unusable environment, not a bad source", async () => {
    const { spawn, calls } = createSpawnSpy();
    const { resolveProxy, FfmpegUnavailableError } = await loadModule(spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const sourcePath = join(projectDir, "video.mov");
    writeFileSync(sourcePath, "source-bytes");

    const result = resolveProxy(projectDir, sourcePath);
    await flush();
    calls[0]!.proc.emit("error", new Error("EACCES"));

    await expect(result).rejects.toBeInstanceOf(FfmpegUnavailableError);
  });
});

describe("resolveStill", () => {
  const canStill = Boolean(realFfmpeg) && Boolean(findFfBinary("ffprobe"));

  it("refuses a playlist named as a video without running ffmpeg", async () => {
    const { spawn, calls } = createSpawnSpy();
    vi.resetModules();
    vi.doMock("./windowsReadLock.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./windowsReadLock.js")>()),
      acquireWindowsReadLock: mockWindowsReadLock,
    }));
    vi.doMock("node:child_process", () => ({ spawn, default: { spawn } }));
    vi.doMock("@hyperframes/parsers/ff-binaries", () => ({ findFfBinary: () => FFMPEG_PATH }));
    vi.doUnmock("./mediaMetadata.js");
    const { resolveStill } = await import("./proxyTranscoder.js");
    const projectDir = tmpProject();
    const clip = join(projectDir, "clip.mp4");
    writeFileSync(clip, "ffconcat version 1.0\n#\u0001\nfile seg.ts\n");

    await expect(resolveStill(projectDir, clip, 1)).rejects.toThrow("not a media file");
    expect(calls).toHaveLength(0);
  });

  it.skipIf(!canStill)(
    "cuts one JPEG at the asked time and reuses it within the same tenth of a second",
    async () => {
      vi.resetModules();
      vi.doUnmock("./mediaMetadata.js");
      const { resolveStill } = await import("./proxyTranscoder.js");
      const projectDir = tmpProject();
      const clip = join(projectDir, "clip.mp4");
      execFileSync(realFfmpeg!, [
        ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=3"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", clip],
      ]);

      const first = await resolveStill(projectDir, clip, 1.21, { width: 160, height: 90 });
      expect(first.endsWith(".jpg")).toBe(true);
      const bytes = readFileSync(first);
      expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]);
      expect(await resolveStill(projectDir, clip, 1.29, { width: 160, height: 90 })).toBe(first);
      expect(await resolveStill(projectDir, clip, 2.5, { width: 160, height: 90 })).not.toBe(first);
    },
    60_000,
  );

  // fails without the fix: the JPEG kept the file's BT.709 values and was read as BT.601, so a still's colours were off
  // the decoded video's (green 140 showed as 179) wherever it stood in for it.
  it.skipIf(!canStill)(
    "shows the colours a browser decodes the file with",
    async () => {
      vi.resetModules();
      vi.doUnmock("./mediaMetadata.js");
      const { resolveStill } = await import("./proxyTranscoder.js");
      const projectDir = tmpProject();
      const clip = join(projectDir, "clip.mp4");
      execFileSync(realFfmpeg!, [
        ...["-v", "error", "-f", "lavfi", "-i", "color=c=0x008c00:s=320x180:r=25:d=2"],
        ...["-vf", "scale=out_color_matrix=bt709,format=yuv420p", "-c:v", "libx264", clip],
      ]);

      const still = await resolveStill(projectDir, clip, 1);
      const rgb = execFileSync(realFfmpeg!, [
        ...[
          "-v",
          "error",
          "-i",
          still,
          "-vf",
          "crop=2:2",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgb24",
          "-",
        ],
      ]);

      const off = [0, 140, 0].map((want, channel) => Math.abs(rgb[channel]! - want));
      expect(Math.max(...off), `rgb ${[...rgb.subarray(0, 3)]}`).toBeLessThanOrEqual(8);
    },
    60_000,
  );

  // fails without the fix: 1.97 s rounded up to the clip's 2.00 s end, where ffmpeg cuts no frame and the still failed.
  it.skipIf(!canStill)(
    "cuts the last frames of a clip, never a time past its end",
    async () => {
      vi.resetModules();
      vi.doUnmock("./mediaMetadata.js");
      const { resolveStill } = await import("./proxyTranscoder.js");
      const projectDir = tmpProject();
      const clip = join(projectDir, "clip.mp4");
      execFileSync(realFfmpeg!, [
        ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", clip],
      ]);

      const still = await resolveStill(projectDir, clip, 1.97);

      expect(readFileSync(still).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    },
    60_000,
  );

  // fails without the fix: a still cut before the colour fix kept its key, so the cache served its old colours.
  it.skipIf(!canStill)(
    "never serves a still cached by an older encoding",
    async () => {
      vi.resetModules();
      vi.doUnmock("./mediaMetadata.js");
      const { resolveStill, CACHE_DIR_NAME, PROXY_PARAMS_VERSION } =
        await import("./proxyTranscoder.js");
      const { fastCopyKey } = await import("./proxyCacheKey.js");
      const projectDir = tmpProject();
      const clip = join(projectDir, "clip.mp4");
      execFileSync(realFfmpeg!, [
        ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=2"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", clip],
      ]);
      mkdirSync(join(projectDir, CACHE_DIR_NAME), { recursive: true });
      const old = join(
        projectDir,
        CACHE_DIR_NAME,
        `${await fastCopyKey(realpathSync(clip), PROXY_PARAMS_VERSION, "still@1", undefined)}.jpg`,
      );
      writeFileSync(old, readFileSync(await resolveStill(projectDir, clip, 1)));

      expect(await resolveStill(projectDir, clip, 1)).not.toBe(old);
    },
    60_000,
  );

  it.skipIf(!canStill)(
    "sweeps the cache when it makes a still, so stills alone cannot grow it without bound",
    async () => {
      vi.resetModules();
      vi.doUnmock("./mediaMetadata.js");
      const { resolveStill, CACHE_DIR_NAME } = await import("./proxyTranscoder.js");
      const projectDir = tmpProject();
      const clip = join(projectDir, "clip.mp4");
      execFileSync(realFfmpeg!, [
        ...["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=2"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", clip],
      ]);
      const cacheDir = join(projectDir, CACHE_DIR_NAME);
      mkdirSync(cacheDir, { recursive: true });
      const idle = join(cacheDir, `${"a".repeat(64)}.jpg`);
      writeFileSync(idle, "old still");
      const longAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
      utimesSync(idle, longAgo, longAgo);

      const made = await resolveStill(projectDir, clip, 1);

      expect(existsSync(made)).toBe(true);
      await vi.waitFor(() => expect(existsSync(idle)).toBe(false));
    },
    60_000,
  );

  async function stillSetup() {
    const spy = createSpawnSpy();
    const { resolveStill } = await loadModule(spy.spawn, FFMPEG_PATH);
    const projectDir = tmpProject();
    const clip = join(projectDir, "clip.mp4");
    writeFileSync(clip, "clip");
    const ask = (signal?: AbortSignal) =>
      resolveStill(projectDir, clip, 1, undefined, undefined, signal);
    return { calls: spy.calls, ask };
  }

  it("ends a still's ffmpeg once the last request waiting on it leaves, and starts afresh after", async () => {
    const { calls, ask } = await stillSetup();
    const first = new AbortController();
    const second = new AbortController();
    const firstWait = ask(first.signal);
    const secondWait = ask(second.signal);
    await flush();
    expect(calls).toHaveLength(1);

    first.abort();
    await expect(firstWait).rejects.toBe(first.signal.reason);
    expect(calls[0]!.options?.signal?.aborted).toBe(false);
    second.abort();
    await expect(secondWait).rejects.toBe(second.signal.reason);
    expect(calls[0]!.options?.signal?.aborted).toBe(true);

    calls[0]!.proc.emit("close", null, "SIGKILL");
    await flush();
    const again = ask();
    await flush();
    expect(calls).toHaveLength(2);
    succeed(calls[1]!);
    await expect(again).resolves.toMatch(/\.jpg$/);
  });

  it("keeps a still's ffmpeg running while a request without a signal waits on it", async () => {
    const { calls, ask } = await stillSetup();
    const kept = ask();
    const leaving = new AbortController();
    const left = ask(leaving.signal);
    await flush();
    leaving.abort();
    await expect(left).rejects.toBe(leaving.signal.reason);

    expect(calls[0]!.options?.signal?.aborted).toBe(false);
    succeed(calls[0]!);
    await expect(kept).resolves.toMatch(/\.jpg$/);
    expect(calls).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32")(
    "kills a still's running ffmpeg when its only request leaves",
    async () => {
      let child: ChildProcess | undefined;
      const neverFinishes = (_command: string, _args: string[], options?: SpawnOptions) => {
        child = realSpawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
        return child as unknown as FakeProc;
      };
      const { resolveStill } = await loadModule(neverFinishes, FFMPEG_PATH);
      const projectDir = tmpProject();
      const clip = join(projectDir, "clip.mp4");
      writeFileSync(clip, "clip");
      const leaving = new AbortController();
      const left = resolveStill(projectDir, clip, 1, undefined, undefined, leaving.signal);
      await flush();
      leaving.abort();
      await expect(left).rejects.toBe(leaving.signal.reason);

      const [, exitSignal] = child!.exitCode === null ? await once(child!, "exit") : [];
      expect(exitSignal).toBe("SIGKILL");
    },
  );

  it("starts no ffmpeg for a still past the end of the source", async () => {
    const spy = createSpawnSpy();
    const { resolveStill, StillPastEndError } = await loadModule(
      spy.spawn,
      FFMPEG_PATH,
      false,
      null,
      undefined,
      2,
    );
    const projectDir = tmpProject();
    const clip = join(projectDir, "clip.mp4");
    writeFileSync(clip, "clip");

    await expect(resolveStill(projectDir, clip, 2.5)).rejects.toBeInstanceOf(StillPastEndError);
    expect(spy.calls).toHaveLength(0);
  });

  it("starts no ffmpeg for a request that already left", async () => {
    const { calls, ask } = await stillSetup();
    const gone = new AbortController();
    gone.abort();
    await expect(ask(gone.signal)).rejects.toBe(gone.signal.reason);
    await flush();
    expect(calls).toHaveLength(0);
  });
});

describe("sourceFolderKind", () => {
  it.each([
    ["/Users/a/Library/Mobile Documents/com~apple~CloudDocs/clip.mov", "icloud"],
    ["/Users/a/Library/CloudStorage/Dropbox/p/clip.mov", "cloud-storage"],
    ["/Users/a/Dropbox (Team)/p/clip.mov", "cloud-storage"],
    ["C:\\Users\\a\\OneDrive - Co\\p\\clip.mov", "cloud-storage"],
    ["/Volumes/Phone Backup/clip.mov", "external-volume"],
    ["/Users/a/Movies/clip.mov", "local"],
    ["/Users/a/Dropboxes/clip.mov", "local"],
  ])("tells %s apart as %s", async (path, kind) => {
    const { spawn } = createSpawnSpy();
    const { sourceFolderKind } = await loadModule(spawn, FFMPEG_PATH);
    expect(sourceFolderKind(path)).toBe(kind);
  });
});
