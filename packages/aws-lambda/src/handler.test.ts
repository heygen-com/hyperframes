// fallow-ignore-file complexity
/**
 * Handler dispatch unit tests.
 *
 * Asserts that:
 *   - The handler routes Action="plan" / "renderChunk" / "assemble" to the
 *     matching OSS primitive.
 *   - It unwraps Step Functions `{ Payload }` and `{ Input }` envelopes.
 *   - It rejects unknown actions with a clear message.
 *   - It plumbs S3 download/upload calls in the correct order.
 *
 * The real OSS primitives are NOT exercised here — they live in
 * `@hyperframes/producer/distributed` and have their own coverage in
 * `packages/producer`. The Lambda handler is thin glue; this file pins
 * the glue's contract.
 */

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { S3Client } from "@aws-sdk/client-s3";
import {
  PLAN_V2_MATERIALIZATION_MARKER,
  type AssembleResult,
  type ChunkResult,
  type PlanV2ArtifactPublisher,
  type PlanV2Manifest,
  type PlanV2WithPublisherOptions,
} from "@hyperframes/producer/distributed";
import { publishPlanV2FromExecutionPlan } from "../../producer/src/services/distributed/planV2.js";
import * as chunkObjectKeys from "../../producer/src/services/distributed/chunkObjectKeys.js";
import { recomputePlanHashFromPlanDir } from "../../producer/src/services/render/stages/freezePlan.js";
import type {
  AssembleEvent,
  LambdaEvent,
  PlanEvent,
  RenderChunkEvent,
  StitchPartsEvent,
} from "./events.js";
import { CHUNK_RECORD_VERSION } from "@hyperframes/producer/distributed";
import {
  handler as handleEvent,
  stitchHelper,
  unwrapEvent,
  useBundledBinaries,
} from "./handler.js";
import { _setSparticuzChromiumForTests } from "./chromium.js";
import { S3PlanV2ArtifactPublisher } from "./s3PlanV2Publisher.js";
import { resolveRestrictPageNetwork } from "../../engine/src/config.js";

interface FakeS3Op {
  kind: "download" | "upload" | "copy";
  uri: string;
  bytes?: number;
}

/**
 * In-memory S3 stand-in. Records every operation so test assertions can
 * pin the exact sequence of downloads and uploads, plus fakes the GetObject
 * stream so {@link downloadS3ObjectToFile} writes the expected bytes.
 */
class FakeS3Client {
  ops: FakeS3Op[] = [];
  // Map S3 URIs → byte buffers the fake serves.
  objects = new Map<string, Buffer>();
  metadata = new Map<string, Record<string, string>>();
  checksums = new Map<string, string>();

  // Methods called by the real S3 transport — minimal surface so the
  // handler's call sites don't need rewriting under test.
  // This fake intentionally implements the complete S3 command matrix inline so
  // handler tests exercise realistic state transitions without AWS.
  // fallow-ignore-next-line complexity
  async send(command: unknown): Promise<unknown> {
    const op = command as { input: { Bucket: string; Key: string } } & {
      constructor: { name: string };
    };
    const cmdName = op.constructor?.name ?? "";
    const uri = `s3://${op.input.Bucket}/${op.input.Key}`;
    if (cmdName === "GetObjectCommand") {
      const bytes = this.sliceRange(
        this.objects.get(uri) ?? Buffer.alloc(0),
        (command as { input: { Range?: string } }).input.Range,
      );
      this.ops.push({ kind: "download", uri, bytes: bytes.length });
      // Mock the AWS SDK stream contract just enough for pipeline() to
      // pump bytes into a write stream.
      const { Readable } = await import("node:stream");
      return {
        Body: Object.assign(Readable.from([bytes]), {
          transformToByteArray: async () => new Uint8Array(bytes),
        }),
      };
    }
    if (cmdName === "HeadObjectCommand") {
      const bytes = this.objects.get(uri);
      if (!bytes) {
        const error = new Error("not found") as Error & {
          $metadata: { httpStatusCode: number };
        };
        error.name = "NotFound";
        error.$metadata = { httpStatusCode: 404 };
        throw error;
      }
      return {
        ContentLength: bytes.length,
        Metadata: this.metadata.get(uri),
        ChecksumSHA256:
          this.checksums.get(uri) ?? createHash("sha256").update(bytes).digest("base64"),
      };
    }
    const createOnly = (command as { input: { IfNoneMatch?: string } }).input.IfNoneMatch === "*";
    if (createOnly && this.objects.has(uri)) {
      const error = new Error(
        "At least one of the pre-conditions you specified did not hold",
      ) as Error & {
        $metadata: { httpStatusCode: number };
      };
      error.name = "PreconditionFailed";
      error.$metadata = { httpStatusCode: 412 };
      throw error;
    }
    if (cmdName === "PutObjectCommand") {
      // Buffer the body so we can record how many bytes were uploaded; the
      // handler's hot path streams from disk, but tests pin the count.
      const body = (command as { input: { Body: NodeJS.ReadableStream | Buffer } }).input.Body;
      const chunks: Buffer[] = [];
      if (Buffer.isBuffer(body)) {
        chunks.push(body);
      } else if (body && typeof (body as NodeJS.ReadableStream).pipe === "function") {
        for await (const chunk of body as NodeJS.ReadableStream) {
          chunks.push(Buffer.from(chunk as Buffer));
        }
      }
      const bytes = Buffer.concat(chunks);
      this.ops.push({ kind: "upload", uri, bytes: bytes.length });
      this.objects.set(uri, bytes);
      const metadata = (command as { input: { Metadata?: Record<string, string> } }).input.Metadata;
      if (metadata) this.metadata.set(uri, metadata);
      const checksum = (command as { input: { ChecksumSHA256?: string } }).input.ChecksumSHA256;
      if (checksum) this.checksums.set(uri, checksum);
      return {};
    }
    if (cmdName === "CreateMultipartUploadCommand") return { UploadId: "upload-1" };
    if (cmdName === "UploadPartCommand") {
      const input = (command as { input: { Body: Buffer; PartNumber: number } }).input;
      this.parts.set(input.PartNumber, input.Body);
      return { ETag: `"part-${input.PartNumber}"` };
    }
    if (cmdName === "UploadPartCopyCommand") {
      const input = (
        command as { input: { CopySource: string; CopySourceRange?: string; PartNumber: number } }
      ).input;
      const source = `s3://${decodeURI(input.CopySource)}`;
      this.ops.push({ kind: "copy", uri: source });
      const bytes = this.objects.get(source) ?? Buffer.alloc(0);
      this.parts.set(input.PartNumber, this.sliceRange(bytes, input.CopySourceRange));
      return { CopyPartResult: { ETag: `"part-${input.PartNumber}"` } };
    }
    if (cmdName === "CompleteMultipartUploadCommand") {
      const parts = (command as { input: { MultipartUpload: { Parts: { PartNumber: number }[] } } })
        .input.MultipartUpload.Parts;
      this.objects.set(uri, Buffer.concat(parts.map((part) => this.parts.get(part.PartNumber)!)));
      return {};
    }
    return {};
  }

  parts = new Map<number, Buffer>();

  private sliceRange(bytes: Buffer, range?: string): Buffer {
    const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
    return match ? bytes.subarray(Number(match[1]), Number(match[2]) + 1) : bytes;
  }
}

// Without a configured concurrency, plan asks the account; tests get a refusal and the fallback.
const accountUnreadable = {
  send: async () => {
    throw new Error("unit tests do not read the AWS account");
  },
} as unknown as LambdaClient;
const handler: typeof handleEvent = (event, deps) =>
  handleEvent(event, { lambda: accountUnreadable, ...deps });
/** A real client (so it can pre-sign offline) whose requests go to the fake. */
function presigningClient(fake: FakeS3Client): S3Client {
  const client = new S3Client({
    region: "us-east-2",
    credentials: { accessKeyId: "AKIDTEST", secretAccessKey: "test-secret" },
  });
  client.send = fake.send.bind(fake) as S3Client["send"];
  return client;
}

const tmpDirs: string[] = [];

// The handler's default clients sign with the machine's credentials; a test reaching one fails.
let realAwsClients: ReturnType<typeof spyOn>[] = [];
beforeEach(() => {
  realAwsClients = [LambdaClient.prototype, S3Client.prototype].map((proto) =>
    spyOn(proto, "send").mockImplementation(async () => {
      throw new Error("a unit test reached a real AWS client");
    }),
  );
});

afterEach(() => {
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
  tmpDirs.length = 0;
  const realSends = realAwsClients.flatMap((spy) =>
    spy.mock.calls.map((call) => (call[0] as object).constructor.name),
  );
  for (const spy of realAwsClients) spy.mockRestore();
  expect(realSends).toEqual([]);
});

function makeTmpRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-lambda-test-"));
  tmpDirs.push(dir);
  return dir;
}

describe("unwrapEvent", () => {
  it("returns a bare event unchanged", () => {
    const event: PlanEvent = {
      Action: "plan",
      ProjectS3Uri: "s3://bucket/project.tar.gz",
      PlanOutputS3Prefix: "s3://bucket/renders/abc/",
      Config: { fps: 30, width: 1920, height: 1080, format: "mp4" },
    };
    expect(unwrapEvent(event).Action).toBe("plan");
  });

  it("unwraps a Step Functions { Payload } envelope", () => {
    const inner: RenderChunkEvent = {
      Action: "renderChunk",
      PlanProtocol: "v2",
      PlanV2ManifestS3Uri: "s3://bucket/v2/manifest.json",
      PlanV2ArtifactS3Prefix: "s3://bucket/v2/artifacts/sha256",
      PlanHash: "deadbeef",
      ChunkIndex: 3,
      ChunkOutputS3Prefix: "s3://bucket/renders/abc/",
      Format: "mp4",
    };
    const wrapped: LambdaEvent = { Payload: inner };
    expect(unwrapEvent(wrapped).Action).toBe("renderChunk");
  });

  it("unwraps multiple levels of envelopes", () => {
    const inner: AssembleEvent = {
      Action: "assemble",
      PlanProtocol: "v2",
      PlanV2ManifestS3Uri: "s3://bucket/v2/manifest.json",
      PlanV2ArtifactS3Prefix: "s3://bucket/v2/artifacts/sha256",
      PlanHash: "deadbeef",
      ChunkResults: [{ ChunkS3Uri: "s3://bucket/chunks/0001.mp4", CaptureMode: "beginframe" }],
      AudioS3Uri: null,
      OutputS3Uri: "s3://bucket/output.mp4",
      Format: "mp4",
    };
    const doubly: LambdaEvent = { Payload: { Input: inner } };
    expect(unwrapEvent(doubly).Action).toBe("assemble");
  });

  it("throws on unknown action", () => {
    expect(() => unwrapEvent({ Action: "doSomething" } as unknown as LambdaEvent)).toThrow(
      /no recognised Action/,
    );
  });
});

describe("render page address rules", () => {
  it("are on for every invocation unless the function turns them off", async () => {
    const before = process.env.PRODUCER_RESTRICT_PAGE_NETWORK;
    try {
      delete process.env.PRODUCER_RESTRICT_PAGE_NETWORK;
      await handleEvent({ Action: "warm" } as never, { skipChromeResolution: true });
      expect(process.env.PRODUCER_RESTRICT_PAGE_NETWORK).toBe("true");
      expect(resolveRestrictPageNetwork()).toBe(true);

      process.env.PRODUCER_RESTRICT_PAGE_NETWORK = "false";
      await handleEvent({ Action: "warm" } as never, { skipChromeResolution: true });
      expect(resolveRestrictPageNetwork()).toBe(false);
    } finally {
      if (before === undefined) delete process.env.PRODUCER_RESTRICT_PAGE_NETWORK;
      else process.env.PRODUCER_RESTRICT_PAGE_NETWORK = before;
    }
  });
});

describe("warm check", () => {
  const CHROME_ENV = ["PRODUCER_HEADLESS_SHELL_PATH", "HYPERFRAMES_LAMBDA_CHROME_SOURCE"] as const;
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const name of CHROME_ENV) {
      saved.set(name, process.env[name]);
      delete process.env[name];
    }
  });

  afterEach(() => {
    _setSparticuzChromiumForTests(null);
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("reports the time spent getting Chrome ready", async () => {
    let now = 1_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    _setSparticuzChromiumForTests({
      args: [],
      executablePath: async () => {
        now += 4_200;
        return process.execPath;
      },
    });
    try {
      expect(await handleEvent({ Action: "warm" })).toMatchObject({ DurationMs: 4_200 });
      expect(await handleEvent({ Action: "warm" })).toMatchObject({ DurationMs: 1 });
    } finally {
      clock.mockRestore();
    }
  });

  it("fails with the error name the workflow treats as terminal when Chrome is missing", async () => {
    _setSparticuzChromiumForTests({ args: [], executablePath: async () => "" });
    await expect(handleEvent({ Action: "warm" })).rejects.toMatchObject({
      name: "ChromeBinaryUnavailableError",
    });
  });
});

describe("useBundledBinaries", () => {
  function taskRoot(...binaries: string[]): string {
    const root = mkdtempSync(join(tmpdir(), "hf-lambda-task-"));
    mkdirSync(join(root, "bin"));
    for (const name of binaries) writeFileSync(join(root, "bin", name), "");
    return root;
  }

  it("names the bundled ffmpeg and ffprobe by path, since the task root is the working directory", () => {
    const root = taskRoot("ffmpeg", "ffprobe");
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    try {
      useBundledBinaries(root, env);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    expect(env).toEqual({
      PATH: `${join(root, "bin")}:/usr/bin`,
      HYPERFRAMES_FFMPEG_PATH: join(root, "bin", "ffmpeg"),
      HYPERFRAMES_FFPROBE_PATH: join(root, "bin", "ffprobe"),
    });
  });

  it("keeps an override already set and skips a binary the bundle lacks", () => {
    const root = taskRoot("ffprobe");
    const env: NodeJS.ProcessEnv = { HYPERFRAMES_FFPROBE_PATH: "/opt/ffprobe" };
    try {
      useBundledBinaries(root, env);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    expect(env.HYPERFRAMES_FFPROBE_PATH).toBe("/opt/ffprobe");
    expect(env.HYPERFRAMES_FFMPEG_PATH).toBeUndefined();
  });

  it("changes nothing without a bundled bin folder", () => {
    const env: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
    useBundledBinaries(join(tmpdir(), "hf-lambda-no-such-task"), env);

    expect(env).toEqual({ PATH: "/usr/bin" });
  });
});

describe("handler dispatch", () => {
  it("answers a warm event without touching S3 or the project", async () => {
    const s3 = new FakeS3Client();
    expect(
      await handleEvent(
        { Action: "warm" },
        { s3: s3 as unknown as import("@aws-sdk/client-s3").S3Client, skipChromeResolution: true },
      ),
    ).toEqual({
      Action: "warm",
      ChunkRecordVersion: CHUNK_RECORD_VERSION,
      DurationMs: expect.any(Number),
    });
    expect(s3.ops).toEqual([]);
  });

  it("rejects explicit Plan v1 before touching S3", async () => {
    const s3 = new FakeS3Client();
    const event = {
      Action: "plan",
      PlanProtocol: "v1",
      ProjectS3Uri: "s3://bucket/project.tar.gz",
      PlanOutputS3Prefix: "s3://bucket/renders/abc/",
      Config: { fps: 30, width: 1920, height: 1080, format: "mp4" },
    } as unknown as PlanEvent;

    await expect(
      handler(event, {
        s3: s3 as unknown as import("@aws-sdk/client-s3").S3Client,
        skipChromeResolution: true,
      }),
    ).rejects.toMatchObject({ name: "PLAN_PROTOCOL_UNSUPPORTED" });
    expect(s3.ops).toEqual([]);
  });

  it("plans with a prefix whose longest generated key is S3's 1,024 bytes, and refuses one byte more before reading anything", async () => {
    const plan = (keyBytes: number) => {
      const s3 = new FakeS3Client();
      const run = handler(
        {
          Action: "plan",
          ProjectS3Uri: "s3://bucket/project.tar.gz",
          PlanOutputS3Prefix: `s3://bucket/${"p".repeat(keyBytes)}/`,
          Config: { fps: 30, width: 1920, height: 1080, format: "mp4" },
        },
        { s3: s3 as unknown as import("@aws-sdk/client-s3").S3Client, skipChromeResolution: true },
      ).catch((error: unknown) => error);
      return { s3, run };
    };
    // An mp4 chunk key adds "/chunks/0000-" + a 6-character attempt + ".mp4": 23 bytes.
    const fits = plan(1024 - 23);
    expect(await fits.run).not.toMatchObject({ name: "S3_KEY_TOO_LONG" });
    const tooLong = plan(1024 - 22);
    expect(await tooLong.run).toMatchObject({ name: "S3_KEY_TOO_LONG" });
    expect(tooLong.s3.ops).toEqual([]);
  });

  it("never lets an overlapping chunk attempt that finishes late replace the reported chunk", async () => {
    const tmpRoot = makeTmpRoot();
    const s3 = new FakeS3Client();
    s3.objects.set("s3://bucket/project.tar.gz", await makeMinimalProjectTar());
    let releaseFirst = () => {};
    const firstHeld = new Promise<void>((release) => (releaseFirst = release));
    let firstStarted = () => {};
    const firstRendering = new Promise<void>((started) => (firstStarted = started));
    let attempts = 0;
    const deps = {
      s3: s3 as unknown as import("@aws-sdk/client-s3").S3Client,
      primitives: {
        planV2WithPublisher: (async (
          _dir: string,
          _config: unknown,
          publisher: PlanV2ArtifactPublisher,
        ) => {
          const v1Dir = join(tmpRoot, "v1");
          makeMinimalV1PlanDir(v1Dir, false);
          return publishPlanV2FromExecutionPlan(v1Dir, publisher);
        }) as unknown as typeof import("@hyperframes/producer/distributed").planV2WithPublisher,
        renderChunk: (async (
          _planDir: string,
          _index: number,
          outputPath: string,
        ): Promise<ChunkResult> => {
          const mode = ++attempts === 1 ? "screenshot" : "beginframe";
          if (mode === "screenshot") {
            firstStarted();
            await firstHeld;
          }
          writeFileSync(outputPath, `${mode} bytes`);
          return {
            outputPath,
            outputKind: "file",
            framesEncoded: 30,
            sha256: "b".repeat(64),
            durationMs: 1,
            planHashMs: 0,
            sessionBootMs: 0,
            captureStageMs: 1,
            encodeStageMs: 0,
            workers: 1,
            captureMode: mode,
            perfPath: `${outputPath}.perf.json`,
          };
        }) as unknown as typeof import("@hyperframes/producer/distributed").renderChunk,
      },
      tmpRoot,
      skipChromeResolution: true,
    };
    const planned = await handler(
      {
        Action: "plan",
        ProjectS3Uri: "s3://bucket/project.tar.gz",
        PlanOutputS3Prefix: "s3://bucket/renders/late/",
        Config: { fps: 30, width: 640, height: 360, format: "mp4" },
      },
      deps,
    );
    if (!("PlanProtocol" in planned) || planned.PlanProtocol !== "v2")
      throw new Error("expected v2");
    const chunkEvent = {
      Action: "renderChunk" as const,
      PlanV2ManifestS3Uri: planned.PlanV2ManifestS3Uri,
      PlanV2ArtifactS3Prefix: planned.PlanV2ArtifactS3Prefix,
      PlanHash: planned.PlanHash,
      ChunkIndex: 0,
      ChunkOutputS3Prefix: "s3://bucket/renders/late/",
      Format: "mp4" as const,
    };
    const stale = handler(chunkEvent, deps);
    await firstRendering;
    const retry = await handler(chunkEvent, deps);
    releaseFirst();
    await stale;
    if (retry.Action !== "renderChunk") throw new Error("expected chunk result");
    expect(retry.CaptureMode).toBe("beginframe");
    expect(s3.objects.get(retry.ChunkS3Uri)?.toString()).toBe("beginframe bytes");
  });

  it("two attempts of one chunk that draw the same attempt id each keep their own bytes", async () => {
    const tmpRoot = makeTmpRoot();
    const s3 = new FakeS3Client();
    s3.objects.set("s3://bucket/project.tar.gz", await makeMinimalProjectTar());
    let renders = 0;
    const deps = {
      s3: s3 as unknown as import("@aws-sdk/client-s3").S3Client,
      primitives: {
        planV2WithPublisher: (async (
          _dir: string,
          _config: unknown,
          publisher: PlanV2ArtifactPublisher,
        ) => {
          const v1Dir = join(tmpRoot, "v1");
          makeMinimalV1PlanDir(v1Dir, false);
          return publishPlanV2FromExecutionPlan(v1Dir, publisher);
        }) as unknown as typeof import("@hyperframes/producer/distributed").planV2WithPublisher,
        renderChunk: (async (_planDir: string, _index: number, outputPath: string) => {
          writeFileSync(outputPath, `attempt ${++renders} bytes`);
          return {
            outputPath,
            outputKind: "file",
            framesEncoded: 30,
            sha256: "b".repeat(64),
            durationMs: 1,
            planHashMs: 0,
            sessionBootMs: 0,
            captureStageMs: 1,
            encodeStageMs: 0,
            workers: 1,
            captureMode: "screenshot",
            perfPath: `${outputPath}.perf.json`,
          };
        }) as unknown as typeof import("@hyperframes/producer/distributed").renderChunk,
      },
      tmpRoot,
      skipChromeResolution: true,
    };
    const planned = await handler(
      {
        Action: "plan",
        ProjectS3Uri: "s3://bucket/project.tar.gz",
        PlanOutputS3Prefix: "s3://bucket/renders/same-id/",
        Config: { fps: 30, width: 640, height: 360, format: "mp4" },
      },
      deps,
    );
    if (!("PlanProtocol" in planned) || planned.PlanProtocol !== "v2")
      throw new Error("expected v2");
    const chunkEvent = {
      Action: "renderChunk" as const,
      PlanV2ManifestS3Uri: planned.PlanV2ManifestS3Uri,
      PlanV2ArtifactS3Prefix: planned.PlanV2ArtifactS3Prefix,
      PlanHash: planned.PlanHash,
      ChunkIndex: 0,
      ChunkOutputS3Prefix: "s3://bucket/renders/same-id/",
      Format: "mp4" as const,
    };
    // The first two ids drawn are equal, as two 32-bit draws can be.
    const ids = ["same", "same"];
    const real = chunkObjectKeys.newChunkAttempt;
    const drawn = spyOn(chunkObjectKeys, "newChunkAttempt").mockImplementation(
      () => ids.shift() ?? real(),
    );
    try {
      const first = await handler(chunkEvent, deps);
      const second = await handler(chunkEvent, deps);
      if (first.Action !== "renderChunk" || second.Action !== "renderChunk")
        throw new Error("expected chunk results");
      expect(second.ChunkS3Uri).not.toBe(first.ChunkS3Uri);
      expect(s3.objects.get(first.ChunkS3Uri)?.toString()).toBe("attempt 1 bytes");
      expect(s3.objects.get(second.ChunkS3Uri)?.toString()).toBe("attempt 2 bytes");
      expect(second.ChunkS3Uri).toContain(`-${second.Attempt}.mp4`);
    } finally {
      drawn.mockRestore();
    }
  });

  it("refuses, before uploading it, a chunk whose renderer reports no capture mode", async () => {
    const tmpRoot = makeTmpRoot();
    const s3 = new FakeS3Client();
    s3.objects.set("s3://bucket/project.tar.gz", await makeMinimalProjectTar());
    const deps = {
      s3: s3 as unknown as import("@aws-sdk/client-s3").S3Client,
      primitives: {
        planV2WithPublisher: (async (
          _dir: string,
          _config: unknown,
          publisher: PlanV2ArtifactPublisher,
        ) => {
          const v1Dir = join(tmpRoot, "v1");
          makeMinimalV1PlanDir(v1Dir, false);
          return publishPlanV2FromExecutionPlan(v1Dir, publisher);
        }) as unknown as typeof import("@hyperframes/producer/distributed").planV2WithPublisher,
        renderChunk: (async (_planDir: string, _index: number, outputPath: string) => {
          writeFileSync(outputPath, "bytes");
          return {
            outputPath,
            outputKind: "file",
            framesEncoded: 30,
            sha256: "b".repeat(64),
            durationMs: 1,
            planHashMs: 0,
            sessionBootMs: 0,
            captureStageMs: 1,
            encodeStageMs: 0,
            workers: 1,
            perfPath: `${outputPath}.perf.json`,
          };
        }) as unknown as typeof import("@hyperframes/producer/distributed").renderChunk,
      },
      tmpRoot,
      skipChromeResolution: true,
    };
    const planned = await handler(
      {
        Action: "plan",
        ProjectS3Uri: "s3://bucket/project.tar.gz",
        PlanOutputS3Prefix: "s3://bucket/renders/nomode/",
        Config: { fps: 30, width: 640, height: 360, format: "mp4" },
      },
      deps,
    );
    if (!("PlanProtocol" in planned)) throw new Error("expected a plan");
    const chunk = handler(
      {
        Action: "renderChunk",
        PlanV2ManifestS3Uri: planned.PlanV2ManifestS3Uri,
        PlanV2ArtifactS3Prefix: planned.PlanV2ArtifactS3Prefix,
        PlanHash: planned.PlanHash,
        ChunkIndex: 0,
        ChunkOutputS3Prefix: "s3://bucket/renders/nomode/",
        Format: "mp4",
      },
      deps,
    );
    await expect(chunk).rejects.toMatchObject({ name: "CHUNK_RESULTS_MISMATCH" });
    expect([...s3.objects.keys()].filter((uri) => uri.includes("/chunks/"))).toEqual([]);
  });

  it("defaults omitted plan protocol to v2 across plan → chunk → assemble", async () => {
    const tmpRoot = makeTmpRoot();
    const s3 = new FakeS3Client();
    s3.objects.set("s3://bucket/project.tar.gz", await makeMinimalProjectTar());

    const planV2WithPublisherMock = mock(
      async (
        projectDir: string,
        _config: unknown,
        publisher: PlanV2ArtifactPublisher,
        options: Readonly<{ stagingParentDir?: string }>,
      ): Promise<PlanV2Manifest> => {
        const v1Dir = join(tmpRoot, `v1-${Date.now()}`);
        makeMinimalV1PlanDir(v1Dir, true);
        const manifest = await publishPlanV2FromExecutionPlan(v1Dir, publisher);
        expect(options.stagingParentDir).toBe(dirname(projectDir));
        expect(existsSync(join(dirname(projectDir), "plan-v2"))).toBe(false);
        return manifest;
      },
    );
    const renderChunkMock = mock(
      async (planDir: string, _chunkIndex: number, outputPath: string): Promise<ChunkResult> => {
        expect(existsSync(join(planDir, "audio.m4a"))).toBe(false);
        writeFileSync(outputPath, "V2-CHUNK");
        return {
          outputPath,
          outputKind: "file",
          framesEncoded: 30,
          sha256: "b".repeat(64),
          durationMs: 1,
          planHashMs: 0,
          sessionBootMs: 0,
          captureStageMs: 1,
          encodeStageMs: 0,
          workers: 1,
          captureMode: "beginframe",
          launchCaptureMode: "beginframe",
          perfPath: `${outputPath}.perf.json`,
        };
      },
    );
    const assembleMock = mock(
      async (
        _planDir: string,
        _chunks: readonly string[],
        audioPath: string | null,
        outputPath: string,
        _options?: unknown,
      ): Promise<AssembleResult> => {
        expect(audioPath).not.toBeNull();
        expect(readFileSync(audioPath as string, "utf-8")).toBe("AAC");
        writeFileSync(outputPath, "V2-OUTPUT");
        return { outputPath, durationMs: 1, framesEncoded: 30, fileSize: 9 };
      },
    );
    const deps = {
      s3: s3 as unknown as import("@aws-sdk/client-s3").S3Client,
      primitives: {
        plan: mock(async () => {
          throw new Error("v1 plan should not be called");
        }) as unknown as typeof import("@hyperframes/producer/distributed").plan,
        planV2WithPublisher:
          planV2WithPublisherMock as unknown as typeof import("@hyperframes/producer/distributed").planV2WithPublisher,
        renderChunk:
          renderChunkMock as unknown as typeof import("@hyperframes/producer/distributed").renderChunk,
        assemble:
          assembleMock as unknown as typeof import("@hyperframes/producer/distributed").assemble,
      },
      tmpRoot,
      skipChromeResolution: true,
    };

    const logged: string[] = [];
    const logSpy = spyOn(console, "log").mockImplementation((line: string) => {
      logged.push(line);
    });
    const planned = await handler(
      {
        Action: "plan",
        ProjectS3Uri: "s3://bucket/project.tar.gz",
        PlanOutputS3Prefix: "s3://bucket/renders/v2/",
        Config: { fps: 30, width: 640, height: 360, format: "mp4" },
      },
      deps,
    ).finally(() => logSpy.mockRestore());
    const stageLines = logged
      .filter((line) => line.includes('"plan_stage"'))
      .map((line) => JSON.parse(line) as { stage?: string; ms?: unknown });
    expect(stageLines.map((line) => line.stage)).toEqual(["download", "untar"]);
    expect(stageLines.every((line) => typeof line.ms === "number")).toBe(true);
    expect(planned).toMatchObject({
      PlanProtocol: "v2",
      PlanV2ManifestS3Uri: "s3://bucket/renders/v2/v2/manifest.json",
      PlanV2ArtifactS3Prefix: "s3://bucket/cas/sha256",
    });
    expect("PlanS3Uri" in planned).toBe(false);
    if (!("PlanProtocol" in planned) || planned.PlanProtocol !== "v2") {
      throw new Error("expected v2 plan result");
    }
    const planUploads = s3.ops.filter((operation) => operation.kind === "upload");
    expect(planUploads.at(-1)?.uri).toBe(planned.PlanV2ManifestS3Uri);
    expect(
      planUploads
        .slice(0, -1)
        .every((operation) => operation.uri.startsWith(`${planned.PlanV2ArtifactS3Prefix}/`)),
    ).toBe(true);

    const beforeChunk = s3.ops.length;
    const chunk = await handler(
      {
        Action: "renderChunk",
        PlanV2ManifestS3Uri: planned.PlanV2ManifestS3Uri,
        PlanV2ArtifactS3Prefix: planned.PlanV2ArtifactS3Prefix,
        PlanHash: planned.PlanHash,
        ChunkIndex: 0,
        ChunkOutputS3Prefix: "s3://bucket/renders/v2/",
        Format: "mp4",
      },
      deps,
    );
    if (chunk.Action !== "renderChunk") throw new Error("expected chunk result");
    expect(chunk.CaptureMode).toBe("beginframe");
    expect(chunk.LaunchCaptureMode).toBe("beginframe");
    const audioDigest = createHash("sha256").update("AAC").digest("hex");
    const audioUri = `${planned.PlanV2ArtifactS3Prefix}/${audioDigest.slice(0, 2)}/${audioDigest}`;
    expect(s3.ops.slice(beforeChunk).some((operation) => operation.uri === audioUri)).toBe(false);

    await handler(
      {
        Action: "assemble",
        PlanV2ManifestS3Uri: planned.PlanV2ManifestS3Uri,
        PlanV2ArtifactS3Prefix: planned.PlanV2ArtifactS3Prefix,
        PlanHash: planned.PlanHash,
        ChunkResults: [chunk],
        AudioS3Uri: null,
        OutputS3Uri: "s3://bucket/renders/v2/output.mp4",
        Format: "mp4",
      },
      deps,
    );
    expect(
      s3.ops.some((operation) => operation.kind === "download" && operation.uri === audioUri),
    ).toBe(true);
    expect(assembleMock.mock.calls[0]![4]).toMatchObject({ chunkLaunchModes: ["beginframe"] });
  });

  it("hands a chunk its deferred video as a pre-signed URL and downloads the rest", async () => {
    const tmpRoot = makeTmpRoot();
    const fake = new FakeS3Client();
    const s3 = presigningClient(fake);
    const v1Dir = join(tmpRoot, "v1");
    makeMinimalV1PlanDir(v1Dir, true, { withDeferredVideo: true });
    const publisher = new S3PlanV2ArtifactPublisher({
      s3,
      planOutputS3Prefix: "s3://bucket/renders/deferred/",
      temporaryRoot: tmpRoot,
    });
    const manifest = await publishPlanV2FromExecutionPlan(v1Dir, publisher);
    const video = manifest.artifacts.find((artifact) => artifact.path === "compiled/clip.mp4")!;
    expect(video.chunks).toEqual([0]);
    const blobUri = (digest: string) =>
      `${publisher.artifactPrefix}/${digest.slice(0, 2)}/${digest}`;

    let marker: { remoteSources?: Record<string, string> } = {};
    const renderChunkMock = mock(
      async (planDir: string, _chunkIndex: number, outputPath: string): Promise<ChunkResult> => {
        expect(existsSync(join(planDir, "compiled", "clip.mp4"))).toBe(false);
        marker = JSON.parse(readFileSync(join(planDir, PLAN_V2_MATERIALIZATION_MARKER), "utf-8"));
        writeFileSync(outputPath, "CHUNK");
        return {
          outputPath,
          outputKind: "file",
          framesEncoded: 30,
          sha256: "c".repeat(64),
          durationMs: 1,
          planHashMs: 0,
          sessionBootMs: 0,
          captureStageMs: 1,
          encodeStageMs: 0,
          workers: 1,
          captureMode: "beginframe",
          perfPath: `${outputPath}.perf.json`,
        };
      },
    );
    const beforeChunk = fake.ops.length;
    const chunk = await handler(
      {
        Action: "renderChunk",
        PlanV2ManifestS3Uri: publisher.manifestUri,
        PlanV2ArtifactS3Prefix: publisher.artifactPrefix,
        PlanHash: manifest.planHash,
        ChunkIndex: 0,
        ChunkOutputS3Prefix: "s3://bucket/renders/deferred/",
        Format: "mp4",
      },
      {
        s3,
        primitives: {
          plan: mock() as unknown as typeof import("@hyperframes/producer/distributed").plan,
          renderChunk:
            renderChunkMock as unknown as typeof import("@hyperframes/producer/distributed").renderChunk,
          assemble:
            mock() as unknown as typeof import("@hyperframes/producer/distributed").assemble,
        },
        tmpRoot,
        skipChromeResolution: true,
      },
    );

    const downloads = fake.ops
      .slice(beforeChunk)
      .filter((operation) => operation.kind === "download")
      .map((operation) => operation.uri);
    const expectedDownloads = manifest.artifacts
      .filter((artifact) => artifact.chunks === "all")
      .map((artifact) => blobUri(artifact.sha256));
    expect(new Set(downloads)).toEqual(new Set([publisher.manifestUri, ...expectedDownloads]));
    expect(chunk).toMatchObject({ ChunkRecordVersion: CHUNK_RECORD_VERSION });
    const url = new URL(marker.remoteSources?.["compiled/clip.mp4"] ?? "");
    expect(url.protocol).toBe("https:");
    expect(url.pathname).toEndWith(`/${video.sha256}`);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[a-f0-9]{64}$/);
  });

  it.each([
    ["CompositionSetupError", "COMPOSITION_SETUP_REJECTED"],
    ["RenderQualityError", "RENDER_BLOCKED"],
    ["RenderQualityError", "COMPOSITION_SCRIPT_FAILED"],
  ])(
    "a plan that fails as %s with %s reaches Step Functions under that code",
    async (name, code) => {
      const s3 = new FakeS3Client();
      s3.objects.set("s3://bucket/project.tar.gz", await makeMinimalProjectTar());
      const planMock = mock(async () => {
        throw Object.assign(new Error("setup rejected"), { name, code });
      });

      await expect(
        handler(
          {
            Action: "plan",
            ProjectS3Uri: "s3://bucket/project.tar.gz",
            PlanOutputS3Prefix: "s3://bucket/renders/rejected/",
            Config: { fps: 30, width: 640, height: 360, format: "mp4" },
          },
          {
            s3: s3 as unknown as import("@aws-sdk/client-s3").S3Client,
            primitives: {
              planV2WithPublisher:
                planMock as unknown as typeof import("@hyperframes/producer/distributed").planV2WithPublisher,
            },
            tmpRoot: makeTmpRoot(),
            skipChromeResolution: true,
          },
        ),
      ).rejects.toMatchObject({ name: code, message: "setup rejected" });
      expect(planMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["CaptureStageError", "COMPOSITION_SETUP_REJECTED"],
    ["RenderQualityError", "RENDER_BLOCKED"],
    ["RenderQualityError", "COMPOSITION_SCRIPT_FAILED"],
  ])(
    "a chunk that fails as %s with %s reaches Step Functions under that code",
    async (name, code) => {
      const { planned, deps } = await planStitched(1);
      const renderChunk = mock(async () => {
        throw Object.assign(new Error("setup rejected"), { name, code });
      }) as unknown as typeof import("@hyperframes/producer/distributed").renderChunk;
      await expect(
        handler(
          {
            Action: "renderChunk",
            PlanV2ManifestS3Uri: planned.PlanV2ManifestS3Uri,
            PlanV2ArtifactS3Prefix: planned.PlanV2ArtifactS3Prefix,
            PlanHash: planned.PlanHash,
            ChunkIndex: 0,
            ChunkOutputS3Prefix: "s3://bucket/renders/f/",
            Format: "mp4",
          },
          { ...deps, primitives: { ...deps.primitives, renderChunk } },
        ),
      ).rejects.toMatchObject({ name: code, message: "setup rejected" });
    },
  );

  async function planStitched(
    chunkCount: number,
    separateAudio = false,
    workerConcurrency?: number,
    format: "mp4" | "webm" | "mov" = "mp4",
    encoder: object = {},
  ) {
    const tmpRoot = makeTmpRoot();
    const s3 = new FakeS3Client();
    s3.objects.set("s3://bucket/project.tar.gz", await makeMinimalProjectTar());
    const assembleMock = mock(
      async (_p: string, _c: readonly string[], _a: string | null, outputPath: string) => {
        writeFileSync(outputPath, "LOCAL-JOIN");
        return { outputPath, durationMs: 1, framesEncoded: 30 * chunkCount, fileSize: 10 };
      },
    );
    const planV2WithPublisherMock = mock(
      async (_dir: string, _config: unknown, publisher: PlanV2ArtifactPublisher) => {
        const v1Dir = join(tmpRoot, "v1");
        makeMinimalV1PlanDir(v1Dir, !separateAudio, {
          chunkCount,
          chunksCarryAudio: !separateAudio && format === "mp4",
          separateAudio,
          format,
          encoder,
        });
        return publishPlanV2FromExecutionPlan(v1Dir, publisher);
      },
    );
    const deps = {
      s3: s3 as unknown as import("@aws-sdk/client-s3").S3Client,
      primitives: {
        planV2WithPublisher:
          planV2WithPublisherMock as unknown as typeof import("@hyperframes/producer/distributed").planV2WithPublisher,
        assemble:
          assembleMock as unknown as typeof import("@hyperframes/producer/distributed").assemble,
      },
      tmpRoot,
      skipChromeResolution: true,
    };
    const planned = await handler(
      {
        Action: "plan",
        ProjectS3Uri: "s3://bucket/project.tar.gz",
        PlanOutputS3Prefix: "s3://bucket/renders/f/",
        Config: { fps: 30, width: 640, height: 360, format, workerConcurrency },
      },
      deps,
    );
    if (!("PlanProtocol" in planned) || planned.PlanProtocol !== "v2")
      throw new Error("expected v2");
    const assemble = (
      chunkS3Uris: string[] | undefined,
      audioS3Uri: string | null = null,
      chunkResults?: {
        ChunkS3Uri?: string;
        ChunkIndex?: number;
        Attempt?: string;
        CaptureMode?: "beginframe" | "screenshot" | "drawelement";
        LaunchCaptureMode?: "beginframe" | "screenshot" | "drawelement" | null;
        ChunkRecordVersion?: number;
      }[],
      chunkOutputS3Prefix?: string,
    ) =>
      handler(
        {
          Action: "assemble",
          ChunkResults: (
            chunkResults ??
            chunkS3Uris?.map((ChunkS3Uri) => ({ ChunkS3Uri, CaptureMode: "beginframe" as const }))
          )?.map((chunk, ChunkIndex) => ({
            ChunkRecordVersion: CHUNK_RECORD_VERSION,
            ChunkIndex,
            ...chunk,
          })),
          ChunkOutputS3Prefix: chunkOutputS3Prefix,
          PlanV2ManifestS3Uri: planned.PlanV2ManifestS3Uri,
          PlanV2ArtifactS3Prefix: planned.PlanV2ArtifactS3Prefix,
          PlanHash: planned.PlanHash,
          ChunkS3Uris: chunkS3Uris,
          AudioS3Uri: audioS3Uri,
          OutputS3Uri: `s3://bucket/renders/f/output.${format}`,
          Format: format,
        },
        deps,
      );
    return { s3, assembleMock, assemble, planV2WithPublisherMock, planned, deps };
  }

  it("keeps a worker free for the audio task, and keeps the audio in a plan with one worker", async () => {
    const planOptions = (run: Awaited<ReturnType<typeof planStitched>>) =>
      (run.planV2WithPublisherMock.mock.calls[0] as unknown[])[3];
    const four = await planStitched(8, true, 4);
    expect(planOptions(four)).toMatchObject({ deferAudio: true });
    expect([four.planned.SeparateAudio, four.planned.MaxChunkConcurrency]).toEqual([true, 3]);
    const one = await planStitched(8, false, 1);
    expect(planOptions(one)).toMatchObject({ deferAudio: false });
    expect([one.planned.SeparateAudio, one.planned.MaxChunkConcurrency]).toEqual([false, 1]);
    for (const [reserved, separate, chunks] of [
      ["2", true, 1],
      ["1", false, 1],
    ] as const) {
      process.env.HYPERFRAMES_LAMBDA_RESERVED_CONCURRENCY = reserved;
      try {
        const run = await planStitched(8, separate, undefined);
        expect(planOptions(run)).toMatchObject({ deferAudio: separate });
        expect([run.planned.SeparateAudio, run.planned.MaxChunkConcurrency]).toEqual([
          separate,
          chunks,
        ]);
      } finally {
        delete process.env.HYPERFRAMES_LAMBDA_RESERVED_CONCURRENCY;
      }
    }
  });

  const chunkReads = (s3: FakeS3Client, opsBefore: number) =>
    s3.ops
      .slice(opsBefore)
      .map((operation) => operation.uri)
      .filter((uri) => uri.includes("/chunks/"));

  it("hands over a chunk that blends a shader transition beside one captured in another mode", async () => {
    const { s3, assembleMock, assemble } = await planStitched(2, false, undefined, "webm", {
      useLayeredHdrComposite: true,
      transitionFrames: [{ startFrame: 40, endFrame: 50 }],
    });
    const chunks = [
      "s3://bucket/renders/f/chunks/0000.webm",
      "s3://bucket/renders/f/chunks/0001.webm",
    ];
    for (const uri of chunks) s3.objects.set(uri, Buffer.from("CHUNK"));
    await assemble(chunks, null, [
      { ChunkS3Uri: chunks[0], CaptureMode: "beginframe" },
      { ChunkS3Uri: chunks[1], CaptureMode: "screenshot" },
    ]);
    expect(assembleMock).toHaveBeenCalledTimes(1);
  });

  it("refuses, without reading a chunk, to assemble chunks captured in different modes", async () => {
    const { s3, assembleMock, assemble } = await planStitched(2);
    const opsBefore = s3.ops.length;
    const chunks = [
      "s3://bucket/renders/f/chunks/0000.mp4",
      "s3://bucket/renders/f/chunks/0001.mp4",
    ];
    const results = [
      { ChunkS3Uri: chunks[0], CaptureMode: "beginframe" as const },
      { ChunkS3Uri: chunks[1], CaptureMode: "screenshot" as const },
    ];
    await expect(assemble(chunks, null, results)).rejects.toMatchObject({
      name: "MixedCaptureModesError",
    });
    expect(assembleMock).not.toHaveBeenCalled();
    expect(chunkReads(s3, opsBefore)).toEqual([]);
  });

  it("refuses, without reading a chunk, drawelement chunks whose browsers launched in different modes", async () => {
    const { s3, assembleMock, assemble } = await planStitched(2);
    const opsBefore = s3.ops.length;
    const chunks = [
      "s3://bucket/renders/f/chunks/0000.mp4",
      "s3://bucket/renders/f/chunks/0001.mp4",
    ];
    const results = [
      {
        ChunkS3Uri: chunks[0],
        CaptureMode: "drawelement" as const,
        LaunchCaptureMode: "beginframe" as const,
      },
      {
        ChunkS3Uri: chunks[1],
        CaptureMode: "drawelement" as const,
        LaunchCaptureMode: "screenshot" as const,
      },
    ];
    await expect(assemble(chunks, null, results)).rejects.toMatchObject({
      name: "MixedCaptureModesError",
    });
    expect(assembleMock).not.toHaveBeenCalled();
    expect(chunkReads(s3, opsBefore)).toEqual([]);
  });

  it("refuses, without reading a chunk, a current chunk record with an unknown launch mode", async () => {
    const { s3, assembleMock, assemble } = await planStitched(2);
    const opsBefore = s3.ops.length;
    const chunks = [
      "s3://bucket/renders/f/chunks/0000.mp4",
      "s3://bucket/renders/f/chunks/0001.mp4",
    ];
    const records = chunks.map((ChunkS3Uri) => ({
      ChunkS3Uri,
      CaptureMode: "drawelement" as const,
      LaunchCaptureMode: "gpu" as unknown as "beginframe",
    }));
    await expect(assemble(chunks, null, records)).rejects.toMatchObject({
      name: "CHUNK_RESULTS_MISMATCH",
    });
    expect(assembleMock).not.toHaveBeenCalled();
    expect(s3.ops.length).toBe(opsBefore);
  });

  it("refuses, without reading a chunk, a current chunk record with no capture mode", async () => {
    const { s3, assembleMock, assemble } = await planStitched(2);
    const opsBefore = s3.ops.length;
    const chunks = [
      "s3://bucket/renders/f/chunks/0000.mp4",
      "s3://bucket/renders/f/chunks/0001.mp4",
    ];
    const records = [
      { ChunkS3Uri: chunks[0], CaptureMode: "beginframe" as const },
      { ChunkS3Uri: chunks[1] },
    ];
    await expect(assemble(chunks, null, records)).rejects.toMatchObject({
      name: "CHUNK_RESULTS_MISMATCH",
    });
    expect(assembleMock).not.toHaveBeenCalled();
    expect(s3.ops.length).toBe(opsBefore);
  });

  const namedChunks = [
    { ChunkS3Uri: "s3://bucket/renders/f/chunks/0000-a1.mp4", CaptureMode: "beginframe" as const },
    { ChunkS3Uri: "s3://bucket/renders/f/chunks/0001-b2.mp4", CaptureMode: "beginframe" as const },
  ];

  it("reads the chunk objects its checked records name, in their order, when it gets only records", async () => {
    const { s3, assemble } = await planStitched(2);
    const opsBefore = s3.ops.length;
    await assemble(undefined, null, namedChunks).catch(() => undefined);
    const read = s3.ops
      .slice(opsBefore)
      .map((operation) => operation.uri)
      .filter((uri) => uri.includes("/chunks/"));
    expect([...new Set(read)]).toEqual(namedChunks.map((chunk) => chunk.ChunkS3Uri));
  });

  it("reads each chunk at the key its index and attempt name under the chunk prefix", async () => {
    const { s3, assemble } = await planStitched(2);
    const opsBefore = s3.ops.length;
    const records = [
      { ChunkIndex: 0, Attempt: "AbCdEf", CaptureMode: "beginframe" as const },
      { ChunkIndex: 1, Attempt: "Gh-_12", CaptureMode: "beginframe" as const },
    ];
    await assemble(undefined, null, records, "s3://bucket/renders/f/").catch(() => undefined);
    const read = s3.ops
      .slice(opsBefore)
      .map((operation) => operation.uri)
      .filter((uri) => uri.includes("/chunks/"));
    expect([...new Set(read)]).toEqual([
      "s3://bucket/renders/f/chunks/0000-AbCdEf.mp4",
      "s3://bucket/renders/f/chunks/0001-Gh-_12.mp4",
    ]);
  });

  it("refuses, without reading a chunk, records from a chunk worker on another chunk record version", async () => {
    const { s3, assemble } = await planStitched(2);
    const opsBefore = s3.ops.length;
    for (const ChunkRecordVersion of [undefined, CHUNK_RECORD_VERSION + 1]) {
      const records = namedChunks.map((chunk, index) =>
        index === 1 ? { ...chunk, ChunkRecordVersion } : chunk,
      );
      await expect(assemble(undefined, null, records)).rejects.toMatchObject({
        name: "CHUNK_RESULTS_MISMATCH",
      });
    }
    expect(s3.ops.length).toBe(opsBefore);
  });

  it("refuses, without reading a chunk, an older workflow's request that names chunks by URI only", async () => {
    const { s3, assembleMock, planned, deps } = await planStitched(2);
    const chunks = [
      "s3://bucket/renders/f/chunks/0000.mp4",
      "s3://bucket/renders/f/chunks/0001.mp4",
    ];
    for (const uri of chunks) s3.objects.set(uri, Buffer.from("CHUNK"));
    const opsBefore = s3.ops.length;
    const legacy = {
      Action: "assemble",
      PlanV2ManifestS3Uri: planned.PlanV2ManifestS3Uri,
      PlanV2ArtifactS3Prefix: planned.PlanV2ArtifactS3Prefix,
      PlanHash: planned.PlanHash,
      ChunkS3Uris: chunks,
      AudioS3Uri: null,
      OutputS3Uri: "s3://bucket/renders/f/output.mp4",
      Format: "mp4",
    } as unknown as AssembleEvent;
    await expect(handler(legacy, deps)).rejects.toMatchObject({ name: "WORKFLOW_OUTDATED" });
    expect(assembleMock).not.toHaveBeenCalled();
    expect(s3.ops.length).toBe(opsBefore);
  });

  it("refuses, without reading a chunk, two receipts that name the same chunk object", async () => {
    const { s3, assembleMock, assemble } = await planStitched(2);
    const opsBefore = s3.ops.length;
    const first = {
      ChunkS3Uri: "s3://bucket/renders/f/chunks/0000-a1.mp4",
      CaptureMode: "beginframe" as const,
    };
    await expect(assemble(undefined, null, [first, first])).rejects.toMatchObject({
      name: "CHUNK_RESULTS_MISMATCH",
    });
    expect(assembleMock).not.toHaveBeenCalled();
    expect(s3.ops.length).toBe(opsBefore);
  });

  it("refuses a receipt whose own object differs from the one its index and attempt name", async () => {
    const { assemble } = await planStitched(2);
    const receipts = [
      {
        ChunkIndex: 0,
        Attempt: "AbCdEf",
        ChunkS3Uri: "s3://bucket/renders/f/chunks/0001-AbCdEf.mp4",
      },
      { ChunkIndex: 1, Attempt: "Gh-_12" },
    ].map((receipt) => ({ ...receipt, CaptureMode: "beginframe" as const }));
    await expect(
      assemble(undefined, null, receipts, "s3://bucket/renders/f/"),
    ).rejects.toMatchObject({
      name: "CHUNK_RESULTS_MISMATCH",
    });
  });

  it("refuses, without reading a chunk, reversed receipts that don't name their plan index", async () => {
    const { s3, assembleMock, assemble } = await planStitched(2);
    for (const chunk of namedChunks) s3.objects.set(chunk.ChunkS3Uri, Buffer.from("CHUNK"));
    const opsBefore = s3.ops.length;
    const reversed = [...namedChunks]
      .reverse()
      .map((chunk) => ({ ...chunk, ChunkIndex: undefined }));
    await expect(assemble(undefined, null, reversed)).rejects.toMatchObject({
      name: "CHUNK_RESULTS_MISMATCH",
    });
    expect(assembleMock).not.toHaveBeenCalled();
    expect(s3.ops.length).toBe(opsBefore);
  });

  it("refuses a receipt naming an object outside S3 as a mismatch, before reading anything", async () => {
    const { s3, assemble } = await planStitched(2);
    const opsBefore = s3.ops.length;
    const outside = namedChunks.map((chunk) => ({
      ...chunk,
      ChunkS3Uri: chunk.ChunkS3Uri.replace("s3://", "https://"),
    }));
    await expect(assemble(undefined, null, outside)).rejects.toMatchObject({
      name: "CHUNK_RESULTS_MISMATCH",
    });
    expect(s3.ops.length).toBe(opsBefore);
  });

  it.each(["mp4", "webm"] as const)(
    "refuses fewer receipts than the plan has chunks, as a mismatch, before reading a chunk (%s)",
    async (format) => {
      const { s3, assembleMock, assemble } = await planStitched(2, false, undefined, format);
      for (const chunk of namedChunks) s3.objects.set(chunk.ChunkS3Uri, Buffer.from("CHUNK"));
      const opsBefore = s3.ops.length;
      await expect(assemble(undefined, null, [namedChunks[0]])).rejects.toMatchObject({
        name: "CHUNK_RESULTS_MISMATCH",
      });
      expect(assembleMock).not.toHaveBeenCalled();
      const chunkReads = s3.ops.slice(opsBefore).filter((op) => op.uri.includes("/chunks/"));
      expect(chunkReads).toEqual([]);
    },
  );

  it.each([
    ["a chunk URI list that is a string as long as the list", { ChunkS3Uris: "ab" }],
    ["a numeric prefix", { ChunkOutputS3Prefix: 7 }],
    ["a numeric attempt", { attempt: 123 }],
    ["an empty prefix", { ChunkOutputS3Prefix: "" }],
  ])("refuses %s as a mismatch, never a TypeError", async (_label, shape) => {
    const { planned, deps, assembleMock } = await planStitched(2);
    const { attempt = "AbCdEf", ...fields } = shape as { attempt?: unknown } & Record<
      string,
      unknown
    >;
    const receipts = [0, 1].map((ChunkIndex) => ({
      ChunkIndex,
      Attempt: attempt,
      CaptureMode: "beginframe",
      ChunkRecordVersion: CHUNK_RECORD_VERSION,
    }));
    const request = {
      Action: "assemble",
      PlanV2ManifestS3Uri: planned.PlanV2ManifestS3Uri,
      PlanV2ArtifactS3Prefix: planned.PlanV2ArtifactS3Prefix,
      PlanHash: planned.PlanHash,
      ChunkResults: receipts,
      ChunkOutputS3Prefix: "s3://bucket/renders/f/",
      AudioS3Uri: null,
      OutputS3Uri: "s3://bucket/renders/f/output.mp4",
      Format: "mp4",
      ...fields,
    } as unknown as AssembleEvent;
    await expect(handler(request, deps)).rejects.toMatchObject({ name: "CHUNK_RESULTS_MISMATCH" });
    expect(assembleMock).not.toHaveBeenCalled();
  });

  it("refuses a malformed chunk record collection as a mismatch, never a TypeError", async () => {
    const { s3, assembleMock, planned, deps } = await planStitched(2);
    const opsBefore = s3.ops.length;
    for (const ChunkResults of [[null], "chunks", {}]) {
      const malformed = {
        Action: "assemble",
        PlanV2ManifestS3Uri: planned.PlanV2ManifestS3Uri,
        PlanV2ArtifactS3Prefix: planned.PlanV2ArtifactS3Prefix,
        PlanHash: planned.PlanHash,
        ChunkResults,
        ChunkOutputS3Prefix: "s3://bucket/renders/f/",
        AudioS3Uri: null,
        OutputS3Uri: "s3://bucket/renders/f/output.mp4",
        Format: "mp4",
      } as unknown as AssembleEvent;
      await expect(handler(malformed, deps)).rejects.toMatchObject({
        name: "CHUNK_RESULTS_MISMATCH",
      });
    }
    expect(assembleMock).not.toHaveBeenCalled();
    expect(s3.ops.length).toBe(opsBefore);
  });

  it("answers a Plan v1 assemble request with the protocol error before reading its chunk records", async () => {
    const { deps } = await planStitched(2);
    const v1 = {
      Action: "assemble",
      PlanS3Uri: "s3://bucket/renders/f/plan.tar.gz",
      ChunkS3Uris: ["s3://bucket/renders/f/chunks/0000.mp4"],
      AudioS3Uri: null,
      OutputS3Uri: "s3://bucket/renders/f/output.mp4",
      Format: "mp4",
    } as unknown as AssembleEvent;
    await expect(handler(v1, deps)).rejects.toMatchObject({ name: "PLAN_PROTOCOL_UNSUPPORTED" });
  });

  it("refuses, without reading a chunk, records out of chunk order", async () => {
    const { s3, assemble } = await planStitched(2);
    const opsBefore = s3.ops.length;
    const records = [
      { ChunkIndex: 1, Attempt: "AbCdEf", CaptureMode: "beginframe" as const },
      { ChunkIndex: 0, Attempt: "Gh-_12", CaptureMode: "beginframe" as const },
    ];
    await expect(
      assemble(undefined, null, records, "s3://bucket/renders/f/"),
    ).rejects.toMatchObject({
      name: "CHUNK_RESULTS_MISMATCH",
    });
    expect(s3.ops.length).toBe(opsBefore);
  });

  it("refuses, without reading a chunk, chunk URIs that differ from its checked records", async () => {
    const { s3, assemble } = await planStitched(2);
    const opsBefore = s3.ops.length;
    const swapped = [namedChunks[1]!.ChunkS3Uri, namedChunks[0]!.ChunkS3Uri];
    await expect(assemble(swapped, null, namedChunks)).rejects.toMatchObject({
      name: "CHUNK_RESULTS_MISMATCH",
    });
    expect(s3.ops.length).toBe(opsBefore);
  });

  it.skipIf(spawnSync("ffmpeg", ["-version"]).status !== 0)(
    "stitches mp4 chunks inside S3 instead of joining them locally",
    async () => {
      const { s3, assembleMock, assemble } = await planStitched(2);
      const chunks = [0, 1].map((index) => {
        const path = join(makeTmpRoot(), "chunk.mp4");
        const lavfi = ["testsrc2=size=64x48:rate=30:duration=1", "sine=duration=1"];
        const muxed = spawnSync("ffmpeg", [
          ...["-nostdin", "-loglevel", "error", "-f", "lavfi", "-i", lavfi[0]!],
          ...["-f", "lavfi", "-i", lavfi[1]!, "-c:v", "libx264", "-bf", "0", "-c:a", "aac"],
          ...["-shortest", "-y", path],
        ]);
        if (muxed.status !== 0) throw new Error(String(muxed.stderr));
        const uri = `s3://bucket/renders/f/chunks/000${index}.mp4`;
        s3.objects.set(uri, readFileSync(path));
        return uri;
      });
      const result = await assemble(chunks);
      const output = s3.objects.get("s3://bucket/renders/f/output.mp4")!;
      expect(output.toString("latin1", 4, 8)).toBe("ftyp");
      expect(
        output.toString("latin1", output.readUInt32BE(0) + 4, output.readUInt32BE(0) + 8),
      ).toBe("moov");
      expect(result).toMatchObject({ FramesEncoded: 60, FileSize: output.length });
      expect(assembleMock).not.toHaveBeenCalled();
    },
  );

  it.skipIf(spawnSync("ffmpeg", ["-version"]).status !== 0)(
    "stitches the audio task's track in when the plan left its audio out",
    async () => {
      const { s3, assemble, planV2WithPublisherMock } = await planStitched(2, true);
      expect((planV2WithPublisherMock.mock.calls[0] as unknown[])[3]).toMatchObject({
        chunksCarryAudio: true,
        deferAudio: true,
      });
      const ffmpeg = (args: string[], path: string) => {
        const run = spawnSync("ffmpeg", ["-nostdin", "-loglevel", "error", ...args, "-y", path]);
        if (run.status !== 0) throw new Error(String(run.stderr));
        return readFileSync(path);
      };
      const chunks = [0, 1].map((index) => {
        const uri = `s3://bucket/renders/f/chunks/000${index}.mp4`;
        const lavfi = ["-f", "lavfi", "-i", "testsrc2=size=64x48:rate=30:duration=1"];
        s3.objects.set(
          uri,
          ffmpeg([...lavfi, "-c:v", "libx264", "-bf", "0"], join(makeTmpRoot(), "chunk.mp4")),
        );
        return uri;
      });
      const audioUri = "s3://bucket/renders/f/audio/audio.m4a";
      s3.objects.set(
        audioUri,
        ffmpeg(
          ["-f", "lavfi", "-i", "sine=duration=2", "-c:a", "aac"],
          join(makeTmpRoot(), "a.m4a"),
        ),
      );
      await assemble(chunks, audioUri);
      const outputPath = join(makeTmpRoot(), "out.mp4");
      writeFileSync(outputPath, s3.objects.get("s3://bucket/renders/f/output.mp4")!);
      const probe = spawnSync(
        "ffprobe",
        ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", "--", outputPath],
        { encoding: "utf-8" },
      );
      expect(probe.stdout.trim().split("\n").sort()).toEqual(["audio", "video"]);
    },
  );

  it.each(["webm", "mov"] as const)(
    "joins %s chunks with the audio task's track when the plan left its audio out",
    async (format) => {
      const { s3, assembleMock, assemble, planned } = await planStitched(2, true, 4, format);
      expect(planned.SeparateAudio).toBe(true);
      const audioUri = "s3://bucket/renders/f/audio/audio.m4a";
      s3.objects.set(audioUri, Buffer.from("AAC-FROM-AUDIO-TASK"));
      let audio: string | null = null;
      assembleMock.mockImplementationOnce(async (_p, _c, audioPath, outputPath) => {
        audio = audioPath && readFileSync(audioPath, "utf-8");
        writeFileSync(outputPath, "LOCAL-JOIN");
        return { outputPath, durationMs: 1, framesEncoded: 60, fileSize: 10 };
      });
      const chunks = [0, 1].map((index) => {
        const uri = `s3://bucket/renders/f/chunks/000${index}.${format}`;
        s3.objects.set(uri, Buffer.from("CHUNK"));
        return uri;
      });
      await assemble(chunks, audioUri);
      expect(assembleMock).toHaveBeenCalledTimes(1);
      expect(audio).toBe("AAC-FROM-AUDIO-TASK");
      expect(assembleMock.mock.calls[0]![4]).toMatchObject({
        chunkCaptureModes: ["beginframe", "beginframe"],
      });
    },
  );

  it("stages same-basename chunks at distinct local paths", async () => {
    const { s3, assembleMock, assemble } = await planStitched(2, true, 4, "webm");
    const audioUri = "s3://bucket/renders/f/audio/audio.m4a";
    s3.objects.set(audioUri, Buffer.from("AAC-FROM-AUDIO-TASK"));
    const chunks = ["a", "b"].map((prefix, index) => {
      const uri = `s3://bucket/${prefix}/chunks/0000.webm`;
      s3.objects.set(uri, Buffer.from(`CHUNK-${index}`));
      return uri;
    });
    let stagedPaths: string[] = [];
    let staged: string[] = [];
    assembleMock.mockImplementationOnce(async (_p, chunkPaths, _a, outputPath) => {
      stagedPaths = [...chunkPaths];
      staged = chunkPaths.map((path) => readFileSync(path, "utf-8"));
      writeFileSync(outputPath, "LOCAL-JOIN");
      return { outputPath, durationMs: 1, framesEncoded: 60, fileSize: 10 };
    });
    await assemble(chunks, audioUri);
    expect(new Set(stagedPaths).size).toBe(2);
    expect(staged).toEqual(["CHUNK-0", "CHUNK-1"]);
  });

  it("refuses an audio URI for a v2 plan that ships its own audio", async () => {
    const { assemble } = await planStitched(1);
    await expect(
      assemble(["s3://bucket/renders/f/chunks/0000.mp4"], "s3://bucket/renders/f/audio/audio.m4a"),
    ).rejects.toMatchObject({ name: "PLAN_PROTOCOL_UNSUPPORTED" });
  });

  it("rejects unknown plan protocol values", async () => {
    const tmpRoot = makeTmpRoot();
    const s3 = new FakeS3Client();

    await expect(
      handler(
        {
          Action: "plan",
          PlanProtocol: "v3",
          ProjectS3Uri: "s3://bucket/project.tar.gz",
          PlanOutputS3Prefix: "s3://bucket/renders/invalid/",
          Config: { fps: 30, width: 640, height: 360, format: "mp4" },
        } as unknown as LambdaEvent,
        {
          s3: s3 as unknown as import("@aws-sdk/client-s3").S3Client,
          tmpRoot,
          skipChromeResolution: true,
        },
      ),
    ).rejects.toMatchObject({ name: "PLAN_PROTOCOL_UNSUPPORTED" });
    expect(s3.ops).toHaveLength(0);
  });

  it("rejects mixed v1/v2 plan locators at runtime", async () => {
    const tmpRoot = makeTmpRoot();
    const s3 = new FakeS3Client();

    await expect(
      handler(
        {
          Action: "renderChunk",
          PlanS3Uri: "s3://bucket/plan.tar.gz",
          PlanHash: "fakehash",
          ChunkIndex: 0,
          ChunkOutputS3Prefix: "s3://bucket/renders/mixed/",
          Format: "mp4",
        } as unknown as LambdaEvent,
        {
          s3: s3 as unknown as import("@aws-sdk/client-s3").S3Client,
          tmpRoot,
          skipChromeResolution: true,
        },
      ),
    ).rejects.toMatchObject({
      name: "PLAN_PROTOCOL_UNSUPPORTED",
      message: expect.stringContaining("mixed or missing plan locators"),
    });
    expect(s3.ops).toHaveLength(0);
  });

  it("rejects unknown actions", async () => {
    const tmpRoot = makeTmpRoot();
    await expect(
      handler({ Action: "doSomething" } as unknown as LambdaEvent, {
        s3: new FakeS3Client() as unknown as import("@aws-sdk/client-s3").S3Client,
        tmpRoot,
        skipChromeResolution: true,
      }),
    ).rejects.toThrow(/no recognised Action/);
  });
});

describe("handler — audio", () => {
  async function runAudio(config: Record<string, unknown>) {
    const tmpRoot = makeTmpRoot();
    const s3 = new FakeS3Client();
    s3.objects.set("s3://bucket/project.tar.gz", await makeMinimalProjectTar());
    const buildPlanAudio = mock(
      async (_project: string, _config: unknown, _work: string, outputPath: string) => {
        writeFileSync(outputPath, "AAC");
        return { hasAudio: true };
      },
    );
    const result = await handler(
      {
        Action: "audio",
        ProjectS3Uri: "s3://bucket/project.tar.gz",
        PlanOutputS3Prefix: "s3://bucket/renders/f/",
        Config: { fps: 30, width: 640, height: 360, format: "mp4", ...config },
      } as LambdaEvent,
      {
        s3: s3 as unknown as import("@aws-sdk/client-s3").S3Client,
        primitives: { buildPlanAudio } as unknown as NonNullable<
          Parameters<typeof handler>[1]
        >["primitives"],
        tmpRoot,
        skipChromeResolution: true,
      },
    );
    return { result, s3, buildPlanAudio };
  }

  it("mixes a plan's deferred audio and uploads it beside the plan", async () => {
    const { result, s3, buildPlanAudio } = await runAudio({});
    expect(result).toMatchObject({
      Action: "audio",
      HasAudio: true,
      AudioS3Uri: "s3://bucket/renders/f/audio/audio.m4a",
    });
    expect(s3.objects.get("s3://bucket/renders/f/audio/audio.m4a")?.toString()).toBe("AAC");
    expect(buildPlanAudio).toHaveBeenCalledTimes(1);
  });

  it.each(["webm", "mov"])(
    "mixes %s audio too, so one function makes every audio byte",
    async (format) => {
      const { result, buildPlanAudio } = await runAudio({ format });
      expect(result).toMatchObject({ Action: "audio", HasAudio: true });
      expect(buildPlanAudio).toHaveBeenCalledTimes(1);
    },
  );

  it.each([{ cfr: true }, { format: "png-sequence" }])(
    "leaves the audio to the plan for %o",
    async (config) => {
      const { result, s3, buildPlanAudio } = await runAudio(config);
      expect(result).toMatchObject({ Action: "audio", HasAudio: false, AudioS3Uri: null });
      expect(buildPlanAudio).not.toHaveBeenCalled();
      expect(s3.ops).toHaveLength(0);
    },
  );
});

/** A real client (so it can pre-sign offline) whose requests go to the fake. */
function presigningClient(fake: FakeS3Client): import("@aws-sdk/client-s3").S3Client {
  const client = new S3Client({
    region: "us-east-2",
    credentials: { accessKeyId: "AKIDTEST", secretAccessKey: "test-secret" },
  });
  client.send = fake.send.bind(fake) as S3Client["send"];
  return client;
}

describe("handler — plan from a deployed site", () => {
  function storeSiteFile(s3: FakeS3Client, bytes: string): string {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const uri = `s3://bucket/cas/sha256/${sha256.slice(0, 2)}/${sha256}`;
    s3.objects.set(uri, Buffer.from(bytes));
    s3.metadata.set(uri, { sha256 });
    return sha256;
  }

  function planEvent(): PlanEvent {
    return {
      Action: "plan",
      ProjectS3Uri: "s3://bucket/sites/site1/files.json",
      PlanOutputS3Prefix: "s3://bucket/renders/r1/",
      Config: { fps: 30, width: 640, height: 360, format: "mp4" },
    };
  }

  it("plans a site's video in place: never downloads, never uploads its bytes", async () => {
    const s3 = new FakeS3Client();
    const html = storeSiteFile(s3, "<html></html>");
    const media = storeSiteFile(s3, "VIDEO-BYTES");
    s3.objects.set(
      "s3://bucket/sites/site1/files.json",
      Buffer.from(
        JSON.stringify({
          files: [
            { path: "assets/bg.mp4", sha256: media, sizeBytes: 11 },
            { path: "index.html", sha256: html, sizeBytes: 13 },
          ],
        }),
      ),
    );
    const planV2WithPublisher = mock(
      async (
        projectDir: string,
        _config: unknown,
        publisher: PlanV2ArtifactPublisher,
        options: PlanV2WithPublisherOptions,
      ) => {
        expect(readFileSync(join(projectDir, "index.html"), "utf-8")).toBe("<html></html>");
        expect(existsSync(join(projectDir, "assets", "bg.mp4"))).toBe(false);
        const remote = options.remoteFiles?.["assets/bg.mp4"];
        expect(remote).toMatchObject({ sha256: media, sizeBytes: 11 });
        expect(remote?.url).toContain(`/cas/sha256/${media.slice(0, 2)}/${media}?`);
        expect(remote?.url).toContain("X-Amz-Signature=");
        await publisher.referenceStoredBlob!({ sha256: media, sizeBytes: 11 });
        const manifest = {
          planHash: "c".repeat(64),
          chunkCount: 1,
          totalFrames: 30,
          fps: 30,
          width: 640,
          height: 360,
          format: "mp4",
          ffmpegVersion: "test",
          producerVersion: "test",
          artifacts: [{ path: "compiled/assets/bg.mp4", sha256: media, sizeBytes: 11 }],
        };
        await publisher.commitManifest(JSON.stringify(manifest));
        return manifest as unknown as PlanV2Manifest;
      },
    );

    const result = await handler(planEvent(), {
      s3: presigningClient(s3),
      primitives: {
        plan: mock() as unknown as typeof import("@hyperframes/producer/distributed").plan,
        planV2WithPublisher:
          planV2WithPublisher as unknown as typeof import("@hyperframes/producer/distributed").planV2WithPublisher,
        renderChunk:
          mock() as unknown as typeof import("@hyperframes/producer/distributed").renderChunk,
        assemble: mock() as unknown as typeof import("@hyperframes/producer/distributed").assemble,
      },
      tmpRoot: makeTmpRoot(),
      skipChromeResolution: true,
    });

    expect(result).toMatchObject({ PlanV2ArtifactS3Prefix: "s3://bucket/cas/sha256" });
    expect(planV2WithPublisher).toHaveBeenCalledTimes(1);
    expect(s3.ops.filter((op) => op.kind === "upload").map((op) => op.uri)).toEqual([
      "s3://bucket/renders/r1/v2/manifest.json",
    ]);
    expect(s3.ops.some((op) => op.uri.endsWith(".tar.gz"))).toBe(false);
    const mediaKey = `s3://bucket/cas/sha256/${media.slice(0, 2)}/${media}`;
    expect(s3.ops.filter((op) => op.uri === mediaKey && op.kind === "download")).toEqual([]);
  });

  it("refuses a site manifest path that escapes the project", async () => {
    const s3 = new FakeS3Client();
    const sha256 = storeSiteFile(s3, "x");
    s3.objects.set(
      "s3://bucket/sites/site1/files.json",
      Buffer.from(JSON.stringify({ files: [{ path: "../escape", sha256, sizeBytes: 1 }] })),
    );
    const planV2WithPublisher = mock();
    await expect(
      handler(planEvent(), {
        s3: s3 as unknown as import("@aws-sdk/client-s3").S3Client,
        primitives: {
          plan: mock() as unknown as typeof import("@hyperframes/producer/distributed").plan,
          planV2WithPublisher:
            planV2WithPublisher as unknown as typeof import("@hyperframes/producer/distributed").planV2WithPublisher,
          renderChunk:
            mock() as unknown as typeof import("@hyperframes/producer/distributed").renderChunk,
          assemble:
            mock() as unknown as typeof import("@hyperframes/producer/distributed").assemble,
        },
        tmpRoot: makeTmpRoot(),
        skipChromeResolution: true,
      }),
    ).rejects.toMatchObject({ name: "SITE_MANIFEST_INVALID" });
    expect(planV2WithPublisher).not.toHaveBeenCalled();
  });
});

describe("handler — S3 URI allowlist (security: F-004)", () => {
  let prevBucket: string | undefined;

  beforeEach(() => {
    prevBucket = process.env.HYPERFRAMES_RENDER_BUCKET;
  });

  afterEach(() => {
    if (prevBucket === undefined) {
      delete process.env.HYPERFRAMES_RENDER_BUCKET;
    } else {
      process.env.HYPERFRAMES_RENDER_BUCKET = prevBucket;
    }
  });

  it("rejects a plan event whose ProjectS3Uri is outside the allowed bucket", async () => {
    process.env.HYPERFRAMES_RENDER_BUCKET = "good-bucket";
    const tmpRoot = makeTmpRoot();
    const s3 = new FakeS3Client();

    const event: PlanEvent = {
      Action: "plan",
      ProjectS3Uri: "s3://evil-bucket/project.tar.gz",
      PlanOutputS3Prefix: "s3://good-bucket/renders/abc/",
      Config: { fps: 30, width: 1920, height: 1080, format: "mp4" },
    };
    const deps = {
      s3: s3 as unknown as import("@aws-sdk/client-s3").S3Client,
      tmpRoot,
      skipChromeResolution: true,
    };

    await expect(handler(event, deps)).rejects.toMatchObject({
      name: "S3_URI_NOT_ALLOWED",
      message: expect.stringContaining("evil-bucket"),
    });
    expect(s3.ops).toHaveLength(0);
  });

  it("rejects an assemble event with a cross-bucket chunk URI", async () => {
    process.env.HYPERFRAMES_RENDER_BUCKET = "good-bucket";
    const tmpRoot = makeTmpRoot();
    const s3 = new FakeS3Client();

    const event: AssembleEvent = {
      Action: "assemble",
      PlanProtocol: "v2",
      PlanV2ManifestS3Uri: "s3://good-bucket/plan/v2/manifest.json",
      PlanV2ArtifactS3Prefix: "s3://good-bucket/plan/v2/artifacts/sha256",
      PlanHash: "a".repeat(64),
      ChunkResults: ["s3://good-bucket/chunks/0001.mp4", "s3://evil-bucket/chunks/0002.mp4"].map(
        (ChunkS3Uri, ChunkIndex) => ({
          ChunkS3Uri,
          ChunkIndex,
          CaptureMode: "beginframe",
          ChunkRecordVersion: CHUNK_RECORD_VERSION,
        }),
      ),
      AudioS3Uri: null,
      OutputS3Uri: "s3://good-bucket/renders/abc/output.mp4",
      Format: "mp4",
    };
    const deps = {
      s3: s3 as unknown as import("@aws-sdk/client-s3").S3Client,
      tmpRoot,
      skipChromeResolution: true,
    };

    await expect(handler(event, deps)).rejects.toMatchObject({ name: "S3_URI_NOT_ALLOWED" });
    expect(s3.ops).toHaveLength(0);
  });

  it("rejects a stitchParts range outside the allowed bucket", async () => {
    process.env.HYPERFRAMES_RENDER_BUCKET = "good-bucket";
    const s3 = new FakeS3Client();
    const event: StitchPartsEvent = {
      Action: "stitchParts",
      Bucket: "good-bucket",
      Key: "renders/abc/output.mp4",
      UploadId: "upload-1",
      Parts: [{ partNumber: 2, ranges: [{ uri: "s3://evil-bucket/secret", start: 0, end: 4 }] }],
    };
    await expect(
      handler(event, { s3: s3 as unknown as S3Client, skipChromeResolution: true }),
    ).rejects.toMatchObject({ name: "S3_URI_NOT_ALLOWED" });
    expect(s3.ops).toHaveLength(0);
  });

  it("rejects a stitchParts Bucket containing a slash or invalid characters", async () => {
    process.env.HYPERFRAMES_RENDER_BUCKET = "good-bucket";
    const s3 = new FakeS3Client();
    const event: StitchPartsEvent = {
      Action: "stitchParts",
      Bucket: "good-bucket/extra-prefix",
      Key: "renders/abc/output.mp4",
      UploadId: "upload-1",
      Parts: [{ partNumber: 1, ranges: [{ uri: "s3://good-bucket/chunk", start: 0, end: 4 }] }],
    };
    await expect(
      handler(event, { s3: s3 as unknown as S3Client, skipChromeResolution: true }),
    ).rejects.toMatchObject({ name: "S3_URI_NOT_ALLOWED" });
    expect(s3.ops).toHaveLength(0);
  });
});

describe("handler — stitch helpers", () => {
  const event = (uri: string): StitchPartsEvent => ({
    Action: "stitchParts",
    Bucket: "bucket",
    Key: "renders/abc/output.mp4",
    UploadId: "upload-1",
    Parts: [
      { partNumber: 3, ranges: [{ uri, start: 1, end: 4 }] },
      {
        partNumber: 4,
        ranges: [
          { uri, start: 0, end: 2 },
          { uri, start: 4, end: 6 },
        ],
      },
    ],
  });

  it("builds the parts a stitchParts call names and returns their ETags in order", async () => {
    const s3 = new FakeS3Client();
    s3.objects.set("s3://bucket/chunks/0.mp4", Buffer.from("abcdef"));
    const result = await handler(event("s3://bucket/chunks/0.mp4"), {
      s3: s3 as unknown as S3Client,
      skipChromeResolution: true,
    });
    expect(result).toEqual({ Action: "stitchParts", ETags: ['"part-3"', '"part-4"'] });
    expect([s3.parts.get(3)?.toString(), s3.parts.get(4)?.toString()]).toEqual(["bcd", "abef"]);
  });

  it("the stitch helper invokes the function the stack names and fails with its error", async () => {
    const prev = process.env.HYPERFRAMES_STITCH_FUNCTION;
    const prevReserved = process.env.HYPERFRAMES_LAMBDA_RESERVED_CONCURRENCY;
    delete process.env.HYPERFRAMES_STITCH_FUNCTION;
    expect(stitchHelper()).toBeUndefined();
    process.env.HYPERFRAMES_STITCH_FUNCTION = "proj-video";
    try {
      // A reservation of 8 leaves 7 slots once this assemble holds one.
      process.env.HYPERFRAMES_LAMBDA_RESERVED_CONCURRENCY = "8";
      expect(stitchHelper()!.maxInvocations).toBe(7);
      process.env.HYPERFRAMES_LAMBDA_RESERVED_CONCURRENCY = "-1";
      expect(stitchHelper()!.maxInvocations).toBe(Infinity);
      const s3 = new FakeS3Client();
      s3.objects.set("s3://bucket/chunks/0.mp4", Buffer.from("abcdef"));
      const invoked: string[] = [];
      const lambda = {
        send: async (command: { input: { FunctionName: string; Payload: string } }) => {
          invoked.push(command.input.FunctionName);
          const sent = JSON.parse(command.input.Payload) as StitchPartsEvent;
          if (sent.Parts[0]!.ranges[0]!.uri.endsWith("missing")) {
            const payload = JSON.stringify({ errorMessage: "NoSuchKey", errorType: "NoSuchKey" });
            return { FunctionError: "Unhandled", Payload: new TextEncoder().encode(payload) };
          }
          const out = await handler(sent, { s3: s3 as unknown as S3Client });
          return { Payload: new TextEncoder().encode(JSON.stringify(out)) };
        },
      } as unknown as LambdaClient;
      const { send } = stitchHelper(lambda)!;
      const target = { Bucket: "bucket", Key: "renders/abc/output.mp4", UploadId: "upload-1" };
      expect(await send(target, event("s3://bucket/chunks/0.mp4").Parts)).toEqual([
        '"part-3"',
        '"part-4"',
      ]);
      await expect(send(target, event("s3://bucket/missing").Parts)).rejects.toMatchObject({
        name: "NoSuchKey",
        message: expect.stringContaining("stitchParts on proj-video failed: NoSuchKey"),
      });
      expect(invoked).toEqual(["proj-video", "proj-video"]);
    } finally {
      if (prev === undefined) delete process.env.HYPERFRAMES_STITCH_FUNCTION;
      else process.env.HYPERFRAMES_STITCH_FUNCTION = prev;
      if (prevReserved === undefined) delete process.env.HYPERFRAMES_LAMBDA_RESERVED_CONCURRENCY;
      else process.env.HYPERFRAMES_LAMBDA_RESERVED_CONCURRENCY = prevReserved;
    }
  });
});

// ── helpers ─────────────────────────────────────────────────────────────────

/**
 * Build the smallest valid `.tar.gz` the handler's untar step accepts: a
 * single file inside an archive. Uses the npm `tar` package (same as
 * `s3Transport.ts`) so the fixture builder runs cross-platform — Windows
 * doesn't ship GNU tar in `/usr/bin/tar`, and bare Alpine containers
 * don't ship `tar` at all. Keeps the test runnable everywhere the rest
 * of the suite runs.
 */
async function makeMinimalProjectTar(): Promise<Buffer> {
  const tar = await import("tar");
  const { mkdtempSync: mk, readFileSync, rmSync: rm, writeFileSync: wf } = await import("node:fs");
  const dir = mk(join(tmpdir(), "hf-lambda-mktar-"));
  try {
    wf(join(dir, "index.html"), "<!doctype html><title>test</title>");
    const tarPath = join(dir, "out.tar.gz");
    await tar.create({ gzip: true, file: tarPath, cwd: dir }, ["index.html"]);
    return readFileSync(tarPath);
  } finally {
    rm(dir, { recursive: true, force: true });
  }
}

function makeMinimalV1PlanDir(
  dir: string,
  withAudio: boolean,
  options: {
    chunkCount?: number;
    chunksCarryAudio?: boolean;
    separateAudio?: boolean;
    withDeferredVideo?: boolean;
    format?: string;
    encoder?: object;
  } = {},
): void {
  const chunkCount = options.chunkCount ?? 1;
  mkdirSync(join(dir, "meta"), { recursive: true });
  mkdirSync(join(dir, "compiled"), { recursive: true });
  writeFileSync(join(dir, "compiled", "index.html"), "<html>aws v2 fixture</html>");
  const planJson = {
    planHash: "a".repeat(64),
    chunkCount,
    totalFrames: 30 * chunkCount,
    dimensions: {
      fpsNum: 30,
      fpsDen: 1,
      width: 640,
      height: 360,
      format: options.format ?? "mp4",
    },
    ffmpegVersion: "6.0",
    producerVersion: "test",
    fontSnapshotSha: "font-snapshot-test",
  };
  writeFileSync(join(dir, "plan.json"), JSON.stringify(planJson));
  writeFileSync(
    join(dir, "meta", "chunks.json"),
    JSON.stringify(
      Array.from({ length: chunkCount }, (_, index) => ({
        index,
        startFrame: index * 30,
        endFrame: (index + 1) * 30,
      })),
    ),
  );
  writeFileSync(
    join(dir, "meta", "encoder.json"),
    JSON.stringify({
      ...(options.chunksCarryAudio ? { chunksCarryAudio: true } : {}),
      ...(options.separateAudio ? { separateAudio: true } : {}),
      ...options.encoder,
    }),
  );
  if (withAudio) writeFileSync(join(dir, "audio.m4a"), "AAC");
  if (options.withDeferredVideo) writeDeferredVideo(dir);
  planJson.planHash = recomputePlanHashFromPlanDir(dir);
  writeFileSync(join(dir, "plan.json"), JSON.stringify(planJson));
}

/** One clip the chunk extracts from `compiled/clip.mp4` itself. */
function writeDeferredVideo(dir: string): void {
  writeFileSync(join(dir, "compiled", "clip.mp4"), "VIDEO-BYTES");
  const metadata = {
    durationSeconds: 1,
    videoStreamDurationSeconds: 1,
    width: 640,
    height: 360,
    fps: 30,
    videoCodec: "h264",
    hasAudio: false,
    isVFR: false,
    hasAlpha: false,
    colorSpace: null,
  };
  const videos = {
    videos: [
      {
        id: "clip",
        src: "clip.mp4",
        start: 0,
        end: 1,
        mediaStart: 0,
        loop: false,
        hasAudio: false,
      },
    ],
    extracted: [
      {
        videoId: "clip",
        srcPath: "/planner/clip.mp4",
        framePattern: "frame_%05d.jpg",
        fps: 30,
        totalFrames: 30,
        metadata,
        deferredRange: {
          sourcePath: "compiled/clip.mp4",
          startTime: 0,
          durationSeconds: 1,
          format: "jpg",
        },
      },
    ],
  };
  writeFileSync(join(dir, "meta", "videos.json"), JSON.stringify(videos));
}
