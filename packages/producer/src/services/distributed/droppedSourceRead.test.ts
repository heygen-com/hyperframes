import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FFMPEG, FFPROBE, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import { extractDeferredVideoFramesForChunk } from "./chunkFrames.js";
import {
  isPlanV2DeferredSourceArtifact,
  materializePlanV2Target,
  type PlanV2Manifest,
  planV2WithPublisher,
} from "./planV2.js";
import { plan } from "./plan.js";
import { planV2BlobPath } from "./planV2Layout.js";
import type { PlanV2ArtifactPublisher, PlanV2PublishBlob } from "./planV2Publisher.js";

const ETAG = '"9b2cf535f27731c974343645a3985328-3"';
const CONFIG = { fps: 30, width: 160, height: 90, format: "mp4" } as const;

/** What the store does with one request instead of sending the file. */
type Fault = number | "drop" | "drop midway" | "silence" | undefined;

let root: string;
let clip: Buffer;
let server: Server;
let origin: string;
let answer: (request: number, busy: number, name: string) => Fault | Promise<Fault> = () =>
  undefined;
let requests = 0;
let busy = 0;
/** Requests for each clip, by its URL's path. */
let perClip = new Map<string, number>();

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "hf-dropped-read-"));
  if (NO_FFMPEG) return;
  const path = join(root, "clip.mp4");
  const made = spawnSync(FFMPEG, [
    ...["-nostdin", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=2"],
    ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30", path],
  ]);
  if (made.status !== 0) throw new Error(made.stderr.toString());
  clip = readFileSync(path);
  server = createServer(async (req, res) => {
    const name = req.url!.split("?")[0]!;
    perClip.set(name, (perClip.get(name) ?? 0) + 1);
    busy++;
    res.on("close", () => busy--);
    const fault = await answer(++requests, busy, name);
    if (fault === "silence") return;
    if (typeof fault === "number") return void res.writeHead(fault).end();
    const [start = 0, last = clip.length - 1] = (req.headers.range?.match(/\d+/g) ?? []).map(
      Number,
    );
    res.writeHead(206, {
      "Accept-Ranges": "bytes",
      "Content-Length": last - start + 1,
      "Content-Range": `bytes ${start}-${last}/${clip.length}`,
    });
    if (fault === undefined) return void res.end(clip.subarray(start, last + 1));
    // "drop": the headers and nothing more, which every ffmpeg version tells apart from a cut-off file over http.
    if (fault === "drop midway") res.write(clip.subarray(start, start + 2_000));
    else res.flushHeaders();
    setTimeout(() => res.destroy(), 20);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server?.close();
  rmSync(root, { recursive: true, force: true });
});

class DirectoryPublisher implements PlanV2ArtifactPublisher {
  constructor(readonly dir: string) {}
  async putBlob(blob: Readonly<PlanV2PublishBlob>): Promise<void> {
    const path = planV2BlobPath(this.dir, blob.sha256);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, readFileSync(blob.sourcePath));
  }
  async referenceStoredBlob(): Promise<void> {}
  async commitManifest(manifest: string): Promise<void> {
    writeFileSync(join(this.dir, "plan.json"), manifest);
  }
  async abort(): Promise<void> {}
}

type Reported = Error & {
  code?: string;
  kind?: string;
  retryable?: boolean;
  failures?: { kind: string; count: number }[];
};
async function outcome(work: Promise<unknown>) {
  const startedAt = Date.now();
  const error = await work.then(
    () => undefined,
    (thrown: unknown) => thrown as Reported,
  );
  return { error, seconds: (Date.now() - startedAt) / 1000 };
}

let runs = 0;
function planOf(fault: typeof answer, clips = 1) {
  const dir = join(root, `run-${++runs}`);
  const projectDir = join(dir, "project");
  mkdirSync(projectDir, { recursive: true });
  const names = Array.from({ length: clips }, (_, i) => `c${i}.mp4`);
  const videos = names.map(
    (name, i) => `<video id="v${i}" src="${name}" data-start="0" data-duration="2"
      data-track-index="${i}" muted></video>`,
  );
  writeFileSync(
    join(projectDir, "index.html"),
    `<!doctype html><html><body><div data-composition-id="root" data-no-timeline data-width="160"
      data-height="90" data-duration="2">${videos.join("")}</div></body></html>`,
  );
  const remoteFiles = Object.fromEntries(
    names.map((name) => {
      const sha256 = createHash("sha256").update(`${runs}${name}`).digest("hex");
      const url = `${origin}/${runs}/${name}?signature=secret`;
      return [name, { url, sha256, sizeBytes: clip.length, etag: ETAG }];
    }),
  );
  answer = fault;
  requests = 0;
  perClip = new Map();
  const planned = planV2WithPublisher(projectDir, CONFIG, new DirectoryPublisher(join(dir, "v2")), {
    stagingParentDir: dir,
    remoteFiles,
  });
  return { dir, planned, url: remoteFiles["c0.mp4"]!.url };
}

async function chunkOf(fault: typeof answer, beforeTheChunk = () => {}) {
  const { dir, planned, url } = planOf(() => undefined);
  const manifest: PlanV2Manifest = await planned;
  const source = manifest.artifacts.find(isPlanV2DeferredSourceArtifact)!;
  const work = join(dir, "chunk");
  const remoteSources = { [source.path]: { url, etag: ETAG } };
  materializePlanV2Target(join(dir, "v2"), { role: "chunk", chunkIndex: 0 }, work, {
    remoteSources,
  });
  answer = fault;
  requests = 0;
  beforeTheChunk();
  return extractDeferredVideoFramesForChunk({
    planDir: work,
    planVideos: JSON.parse(readFileSync(join(work, "meta/videos.json"), "utf-8")),
    remoteSources,
    frames: Array.from({ length: 60 }, (_, i) => i),
    fps: { num: 30, den: 1 },
    outputRoot: join(dir, "frames"),
    cfg: { ffmpegProcessTimeout: 60_000 },
  });
}

const once = (fault: Fault) => (request: number) => (request === 1 ? fault : undefined);
/** Fails every read of the first second, since not every read of a plan is one it needs. */
const forASecond = (fault: Fault) => {
  let since: number | undefined;
  return () => (Date.now() - (since ??= Date.now()) < 1_000 ? fault : undefined);
};
const always = (fault: Fault) => () => fault;

describe.skipIf(NO_FFMPEG)("a linked file whose server fails for a moment", () => {
  // fails without the fix: the first failed answer ended the plan as a broken file.
  it.each([408, 429, 500, 503, "drop", "drop midway"] as const)(
    "is planned when the reads of its first second meet %s",
    async (fault) => {
      const { error } = await outcome(planOf(forASecond(fault)).planned);
      expect(error).toBeUndefined();
    },
    30_000,
  );

  // fails without the fix: the frames of a part ended as a file that cannot be decoded.
  it.each([429, 503, "drop", "drop midway"] as const)(
    "gives a chunk all its frames when its first read meets %s",
    async (fault) => {
      const [video] = await chunkOf(once(fault));
      expect(video!.framePaths.size).toBe(60);
    },
    30_000,
  );

  // fails without the fix: a run that lost its connection midway kept the frames it had, or failed for good.
  it("gives a chunk all its frames when a later read is refused for now", async () => {
    const midwayThenBusy = (request: number) => (["drop midway", 503, 503] as const)[request - 1];
    const [video] = await chunkOf(midwayThenBusy);
    expect(video!.framePaths.size).toBe(60);
  }, 30_000);

  // fails without the fix: every clip over the limit ended the plan as a broken file.
  it("plans more clips than the server serves at once", async () => {
    const atMostTwo = async (_: number, open: number) => {
      if (open > 2) return 503;
      await new Promise((resolve) => setTimeout(resolve, 150));
      return undefined;
    };
    const { error } = await outcome(planOf(atMostTwo, 12).planned);
    expect(error).toBeUndefined();
  }, 60_000);
});

describe.skipIf(NO_FFMPEG)("a linked file whose server keeps failing", () => {
  // fails without the fix: VIDEO_SOURCE_UNRENDERABLE with invalid_media, which no caller tries again.
  it.each([429, 503, "drop"] as const)(
    "ends the plan as a download that may work later, not as a broken file: %s",
    async (fault) => {
      const { error, seconds } = await outcome(planOf(always(fault)).planned);
      expect(error).toMatchObject({
        code: "VIDEO_EXTRACTION_FAILED",
        retryable: true,
        failures: [{ kind: "download_transient", count: 1 }],
      });
      expect(`${error!.stack}${String(error!.cause)}`).not.toContain("secret");
      expect(seconds).toBeLessThan(20);
    },
    40_000,
  );

  // Guards the limit of a whole plan: it must not grow with the number of clips.
  it("spends no longer on many clips than on one", async () => {
    const { error, seconds } = await outcome(planOf(always(503), 35).planned);
    expect(error).toMatchObject({ code: "VIDEO_EXTRACTION_FAILED", retryable: true });
    expect(perClip.size).toBe(35);
    expect(seconds).toBeLessThan(25);
  }, 60_000);

  // Guards a really broken file among clips that are only busy: it alone decides, and each clip is told by its own cause.
  it("still finds the broken file among them", async () => {
    const fault = (_: number, __: number, name: string) => (name.endsWith("/c11.mp4") ? 415 : 503);
    const { error } = await outcome(planOf(fault, 12).planned);
    expect(error).toMatchObject({
      code: "VIDEO_SOURCE_UNRENDERABLE",
      retryable: false,
      failures: [
        { kind: "download_transient", count: 11 },
        { kind: "invalid_media", count: 1 },
      ],
    });
  }, 60_000);

  // fails without the fix: the clips waited 30 s each, a few at a time.
  it("does not wait for each of many clips whose server never answers", async () => {
    const { error, seconds } = await outcome(planOf(always("silence"), 35).planned);
    expect(error).toMatchObject({ code: "VIDEO_EXTRACTION_FAILED", retryable: true });
    expect(seconds).toBeLessThan(100);
  }, 600_000);

  // fails without the fix: ffmpeg_failed, retryable false.
  it.each([429, 503, "drop"] as const)(
    "ends a chunk as a download that may work later: %s",
    async (fault) => {
      const { error, seconds } = await outcome(chunkOf(always(fault)));
      expect(error).toMatchObject({ kind: "download_transient", retryable: true });
      expect(error!.code).toBeUndefined();
      expect(`${error!.stack}${String(error!.cause)}`).not.toContain("secret");
      expect(seconds).toBeLessThan(25);
    },
    60_000,
  );
});

describe.skipIf(NO_FFMPEG || process.platform === "win32")("an ffprobe the machine kills", () => {
  const ENV = "HYPERFRAMES_FFPROBE_PATH";
  const configured = process.env[ENV];
  const INTERRUPTED = { code: "ENCODER_INTERRUPTED", retryable: true };
  afterEach(() => {
    if (configured === undefined) delete process.env[ENV];
    else process.env[ENV] = configured;
  });

  const killProbes = (signal = "KILL") => {
    const path = join(root, "killed-ffprobe");
    const probe = `case "$*" in *-version*) exec "${FFPROBE}" "$@";; *) kill -${signal} $$;; esac`;
    writeFileSync(path, `#!/bin/sh\n${probe}\n`, { mode: 0o755 });
    process.env[ENV] = path;
  };

  // fails without the fix: an error with no code whose words are those of a broken file.
  it.each([
    ["KILL", 'data-duration="2"'],
    ["TERM", 'data-duration="2"'],
    ["KILL", ""],
  ])("ends the plan of a packed clip as an interruption: SIG%s %s", async (signal, duration) => {
    const dir = join(root, `run-${++runs}`);
    mkdirSync(dir);
    copyFileSync(join(root, "clip.mp4"), join(dir, "clip.mp4"));
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><body><div data-composition-id="root" data-no-timeline data-width="160"
        data-height="90" data-duration="2"><video id="v" src="clip.mp4" data-start="0" ${duration}
        data-track-index="0" muted></video></div></body></html>`,
    );
    killProbes(signal);
    const { error } = await outcome(plan(dir, CONFIG, `${dir}-plan`));
    expect(error).toMatchObject(INTERRUPTED);
  });

  // fails without the fix: VIDEO_SOURCE_UNRENDERABLE with invalid_media, which no caller tries again.
  it("ends the plan of a linked clip as an interruption", async () => {
    killProbes();
    const { error } = await outcome(planOf(always(undefined)).planned);
    expect(error).toMatchObject(INTERRUPTED);
  });

  // fails without the fix: invalid_media, retryable false.
  it("ends a chunk as an interruption", async () => {
    const { error } = await outcome(chunkOf(always(undefined), killProbes));
    expect(error).toMatchObject({ kind: "external_interruption", retryable: true });
  });
});

describe.skipIf(NO_FFMPEG)("a failure that no retry can cure", () => {
  // Guards the codes callers already act on, and that none of them waits.
  it.each([
    [403, "SOURCE_URL_REFUSED"],
    [404, "SOURCE_FILE_MISSING"],
    [412, "SOURCE_FILE_CHANGED"],
  ] as const)("keeps its code and is not waited for: %s", async (status, code) => {
    const plan = await outcome(planOf(always(status)).planned);
    expect(plan.error).toMatchObject({ code, retryable: false });
    expect(plan.seconds).toBeLessThan(5);
    const chunk = await outcome(chunkOf(always(status)));
    expect(chunk.error).toMatchObject({ code, retryable: false });
  });

  // Guards a file that is broken: cut short, some containers end in the words a lost connection ends in.
  it.each(["text", "cut.mp4", "cut.mkv"])("stays a broken file: %s", async (name) => {
    const whole = clip;
    try {
      if (name === "text") clip = Buffer.alloc(4_000, "not a video ");
      else {
        const path = join(root, name);
        const container =
          name === "cut.mkv" ? ["-c", "copy"] : ["-c", "copy", "-movflags", "+faststart"];
        const made = spawnSync(FFMPEG, [
          "-nostdin",
          "-y",
          "-i",
          join(root, "clip.mp4"),
          ...container,
          path,
        ]);
        if (made.status !== 0) throw new Error(made.stderr.toString());
        clip = readFileSync(path).subarray(0, 700);
      }
      const { error } = await outcome(planOf(always(undefined)).planned);
      expect(error).toMatchObject({
        code: "VIDEO_SOURCE_UNRENDERABLE",
        retryable: false,
        failures: [{ kind: "invalid_media", count: 1 }],
      });
      expect(perClip.size).toBe(1);
    } finally {
      clip = whole;
    }
  });
});
