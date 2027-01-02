/**
 * Handler dispatch + HTTP-shell unit tests.
 *
 * Asserts that:
 *   - `dispatch` routes Action="plan"/"renderChunk"/"assemble" to the
 *     matching OSS primitive and plumbs GCS download/upload around it.
 *   - It unwraps `{ Payload }` / `{ Input }` envelopes and rejects unknown
 *     actions.
 *   - The handler-boundary guards fire: plan-hash mismatch + bucket
 *     allowlist throw the typed, non-retryable errors.
 *   - `createApp` maps non-retryable errors → 400 and retryable → 500.
 *
 * The real OSS primitives are NOT exercised — they have their own coverage
 * in `packages/producer`. This file pins the adapter glue's contract.
 */

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as chunkObjectKeys from "../../producer/src/services/distributed/chunkObjectKeys.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  CHUNK_RECORD_VERSION,
  PLAN_V2_INTEGRITY_UNRECOVERABLE,
  type AssembleResult,
  type ChunkResult,
  type PlanV2ArtifactPublisher,
  type PlanV2Manifest,
  publishPlanV2FromExecutionPlan,
} from "@hyperframes/producer/distributed";
import { resolveRestrictPageNetwork } from "../../engine/src/config.js";
import { recomputePlanHashFromPlanDir } from "../../producer/src/services/render/stages/freezePlan.js";
import { asStorage, FakeGcs } from "./__fixtures__/fakeGcs.js";
import type { CloudRunEvent, PlanEvent, RenderChunkEvent } from "./events.js";
import { createApp, dispatch, type HandlerDeps, unwrapEvent } from "./server.js";
import { tarDirectory } from "./gcsTransport.js";

const tmpDirs: string[] = [];
function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const PLAN_HASH = "abc123planhash";

/** Build a real project tarball, seed it into the fake, return its URI. */
async function seedProjectTar(gcs: FakeGcs, uri: string): Promise<void> {
  const src = mkTmp("hf-proj-");
  writeFileSync(join(src, "index.html"), "<html></html>");
  const tarPath = join(mkTmp("hf-proj-tar-"), "project.tar.gz");
  await tarDirectory(src, tarPath);
  gcs.seedFromFile(uri, tarPath);
}

function makeMinimalV1PlanDir(
  dir: string,
  withAudio: boolean,
  { chunkCount = 1, encoder = {} }: { chunkCount?: number; encoder?: object } = {},
): void {
  mkdirSync(join(dir, "meta"), { recursive: true });
  mkdirSync(join(dir, "compiled"), { recursive: true });
  writeFileSync(join(dir, "compiled", "index.html"), "<html>gcp v2 fixture</html>");
  const planJson = {
    planHash: "a".repeat(64),
    chunkCount,
    totalFrames: 30 * chunkCount,
    dimensions: { fpsNum: 30, fpsDen: 1, width: 640, height: 360, format: "mp4" },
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
  writeFileSync(join(dir, "meta", "encoder.json"), JSON.stringify(encoder));
  if (withAudio) writeFileSync(join(dir, "audio.m4a"), "AAC");
  planJson.planHash = recomputePlanHashFromPlanDir(dir);
  writeFileSync(join(dir, "plan.json"), JSON.stringify(planJson));
}

function chunkResultFor(outputBase: string): ChunkResult {
  return {
    outputPath: outputBase,
    outputKind: "file",
    framesEncoded: 30,
    sha256: "b".repeat(64),
    captureMode: "beginframe",
    durationMs: 0,
    planHashMs: 0,
    sessionBootMs: 0,
    captureStageMs: 0,
    encodeStageMs: 0,
    workers: 1,
    perfPath: `${outputBase}.perf.json`,
  };
}

function depsWith(
  gcs: FakeGcs,
  overrides: Partial<NonNullable<HandlerDeps["primitives"]>> = {},
): HandlerDeps {
  const renderChunk = async (_planDir: string, chunkIndex: number, outputBase: string) => {
    writeFileSync(outputBase, Buffer.from(`chunk-${chunkIndex}`));
    return {
      outputPath: outputBase,
      outputKind: "file",
      framesEncoded: 30,
      sha256: `sha-${chunkIndex}`,
      captureMode: "beginframe",
      durationMs: 0,
      planHashMs: 0,
      sessionBootMs: 0,
      captureStageMs: 0,
      encodeStageMs: 0,
      workers: 1,
      perfPath: `${outputBase}.perf.json`,
    } satisfies ChunkResult;
  };
  const assemble = async (
    _planDir: string,
    _chunkPaths: string[],
    _audio: string | null,
    finalOutput: string,
  ) => {
    writeFileSync(finalOutput, Buffer.from("final-output"));
    return { framesEncoded: 90, fileSize: 12 } satisfies AssembleResult;
  };
  return {
    storage: asStorage(gcs),
    skipChromeResolution: true,
    primitives: { renderChunk, assemble, ...overrides } as NonNullable<HandlerDeps["primitives"]>,
  };
}

describe("plan prefix length", () => {
  it("completes a real plan when the longest artifact name is GCS's 1,024 bytes, and refuses one byte more before any storage access", async () => {
    const plan = async (nameBytes: number) => {
      const gcs = new FakeGcs();
      const root = mkTmp("hf-prefix-boundary-");
      const planV2WithPublisher = async (
        _projectDir: string,
        _config: unknown,
        publisher: PlanV2ArtifactPublisher,
      ): Promise<PlanV2Manifest> => {
        const v1Dir = join(root, "v1");
        makeMinimalV1PlanDir(v1Dir, true);
        return publishPlanV2FromExecutionPlan(v1Dir, publisher);
      };
      await seedProjectTar(gcs, "gs://b/project.tar.gz");
      const opsBeforePlan = gcs.ops.length;
      const outcome = await dispatch(
        {
          Action: "plan",
          ProjectGcsUri: "gs://b/project.tar.gz",
          PlanOutputGcsPrefix: `gs://b/${"p".repeat(nameBytes)}/`,
          Config: { fps: 30, width: 640, height: 360, format: "mp4" },
        },
        depsWith(gcs, { planV2WithPublisher }),
      ).catch((error: unknown) => error);
      return { gcs, opsAfterSeed: gcs.ops.slice(opsBeforePlan), outcome };
    };

    // A plan v2 artifact name adds "/v2/artifacts/sha256/<2-hex>/<64-hex>": 88 bytes.
    const atBoundary = await plan(1024 - 88);
    expect(atBoundary.outcome).toMatchObject({
      Action: "plan",
      PlanProtocol: "v2",
      ChunkCount: 1,
    });
    const uploadedKeyBytes = atBoundary.opsAfterSeed
      .filter((op) => op.kind === "upload")
      .map((op) => Buffer.byteLength(op.uri.replace(/^gs:\/\/[^/]+\//, "")));
    expect(uploadedKeyBytes.length).toBeGreaterThan(0);
    expect(Math.max(...uploadedKeyBytes)).toBe(1024);

    const tooLong = await plan(1024 - 87);
    expect(tooLong.outcome).toMatchObject({ name: "GCS_NAME_TOO_LONG" });
    expect(tooLong.opsAfterSeed).toEqual([]);
  });
});

describe("unwrapEvent", () => {
  const plan: PlanEvent = {
    Action: "plan",
    ProjectGcsUri: "gs://b/p.tar.gz",
    PlanOutputGcsPrefix: "gs://b/out/",
    Config: { fps: 30, width: 1920, height: 1080, format: "mp4" } as PlanEvent["Config"],
  };

  it("returns a bare event unchanged", () => {
    expect(unwrapEvent(plan).Action).toBe("plan");
  });

  it("unwraps { Payload }", () => {
    expect(unwrapEvent({ Payload: plan } as CloudRunEvent).Action).toBe("plan");
  });

  it("unwraps nested { Input: { Payload } }", () => {
    expect(unwrapEvent({ Input: { Payload: plan } } as CloudRunEvent).Action).toBe("plan");
  });

  it("throws when no Action is found", () => {
    expect(() => unwrapEvent({ foo: "bar" } as unknown as CloudRunEvent)).toThrow(
      /no recognised Action/,
    );
  });
});

describe("dispatch", () => {
  it("rejects explicit Plan v1 before touching GCS", async () => {
    const gcs = new FakeGcs();
    const event = {
      Action: "plan",
      PlanProtocol: "v1",
      ProjectGcsUri: "gs://b/project.tar.gz",
      PlanOutputGcsPrefix: "gs://b/renders/r1/",
      Config: { fps: 30, width: 640, height: 360, format: "mp4" },
    } as unknown as PlanEvent;

    await expect(
      dispatch(event, { storage: asStorage(gcs), skipChromeResolution: true }),
    ).rejects.toMatchObject({ name: "PLAN_PROTOCOL_UNSUPPORTED" });
    expect(gcs.ops).toEqual([]);
  });

  it("defaults omitted plan protocol to v2 across plan → chunk → assemble", async () => {
    const gcs = new FakeGcs();
    await seedProjectTar(gcs, "gs://b/sites/v2/project.tar.gz");
    const root = mkTmp("hf-v2-e2e-");
    const planV2WithPublisher = async (
      projectDir: string,
      _config: unknown,
      publisher: PlanV2ArtifactPublisher,
      options: Readonly<{ stagingParentDir?: string }>,
    ): Promise<PlanV2Manifest> => {
      const v1Dir = join(root, "v1");
      makeMinimalV1PlanDir(v1Dir, true);
      const manifest = await publishPlanV2FromExecutionPlan(v1Dir, publisher);
      expect(options.stagingParentDir).toBe(dirname(projectDir));
      expect(existsSync(join(dirname(projectDir), "plan-v2"))).toBe(false);
      return manifest;
    };
    const renderChunk = async (
      planDir: string,
      chunkIndex: number,
      outputBase: string,
    ): Promise<ChunkResult> => {
      expect(existsSync(join(planDir, "audio.m4a"))).toBe(false);
      writeFileSync(outputBase, `chunk-${chunkIndex}`);
      return {
        outputPath: outputBase,
        outputKind: "file",
        framesEncoded: 30,
        sha256: "b".repeat(64),
        captureMode: "beginframe",
        launchCaptureMode: "beginframe",
        durationMs: 0,
        planHashMs: 0,
        sessionBootMs: 0,
        captureStageMs: 0,
        encodeStageMs: 0,
        workers: 1,
        perfPath: `${outputBase}.perf.json`,
      };
    };
    let assembledModes: unknown;
    let assembledLaunchModes: unknown;
    const assemble = async (
      _planDir: string,
      _chunks: string[],
      audioPath: string | null,
      finalOutput: string,
      options?: { chunkCaptureModes?: unknown; chunkLaunchModes?: unknown },
    ): Promise<AssembleResult> => {
      assembledModes = options?.chunkCaptureModes;
      assembledLaunchModes = options?.chunkLaunchModes;
      expect(audioPath).not.toBeNull();
      expect(readFileSync(audioPath as string, "utf8")).toBe("AAC");
      writeFileSync(finalOutput, "v2-output");
      return { framesEncoded: 30, fileSize: 9 };
    };
    const deps = depsWith(gcs, { planV2WithPublisher, renderChunk, assemble });

    const planned = await dispatch(
      {
        Action: "plan",
        ProjectGcsUri: "gs://b/sites/v2/project.tar.gz",
        PlanOutputGcsPrefix: "gs://b/renders/v2/",
        Config: { fps: 30, width: 640, height: 360, format: "mp4" },
      },
      deps,
    );
    expect(planned).toMatchObject({
      PlanProtocol: "v2",
      PlanV2ManifestGcsUri: "gs://b/renders/v2/v2/manifest.json",
      PlanV2ArtifactGcsPrefix: "gs://b/renders/v2/v2/artifacts/sha256",
      AudioGcsUri: null,
    });
    expect("PlanGcsUri" in planned).toBe(false);
    const uploadUris = gcs.ops.filter((op) => op.kind === "upload").map((op) => op.uri);
    expect(uploadUris.at(-1)).toBe("gs://b/renders/v2/v2/manifest.json");
    expect(gcs.metadata.get(uploadUris.at(-1) ?? "")?.sha256).toMatch(/^[a-f0-9]{64}$/);
    await dispatch(
      {
        Action: "plan",
        ProjectGcsUri: "gs://b/sites/v2/project.tar.gz",
        PlanOutputGcsPrefix: "gs://b/renders/v2/",
        Config: { fps: 30, width: 640, height: 360, format: "mp4" },
      },
      deps,
    );
    expect(gcs.ops.filter((op) => op.kind === "upload").map((op) => op.uri)).toEqual(uploadUris);
    if (!("PlanProtocol" in planned) || planned.PlanProtocol !== "v2") {
      throw new Error("expected v2 plan result");
    }
    expect(planned).toMatchObject({ ChunkRecordVersion: CHUNK_RECORD_VERSION });

    const beforeChunk = gcs.ops.length;
    const chunk = await dispatch(
      {
        Action: "renderChunk",
        PlanV2ManifestGcsUri: planned.PlanV2ManifestGcsUri,
        PlanV2ArtifactGcsPrefix: planned.PlanV2ArtifactGcsPrefix,
        PlanHash: planned.PlanHash,
        ChunkIndex: 0,
        ChunkOutputGcsPrefix: "gs://b/renders/v2/",
        Format: "mp4",
      },
      deps,
    );
    if (chunk.Action !== "renderChunk") throw new Error("expected chunk result");
    expect(chunk.ChunkRecordVersion).toBe(CHUNK_RECORD_VERSION);
    const audioDigest = createHash("sha256").update("AAC").digest("hex");
    const audioUri = `${planned.PlanV2ArtifactGcsPrefix}/${audioDigest.slice(0, 2)}/${audioDigest}`;
    expect(gcs.ops.slice(beforeChunk).some((operation) => operation.uri === audioUri)).toBe(false);

    await dispatch(
      {
        Action: "assemble",
        PlanV2ManifestGcsUri: planned.PlanV2ManifestGcsUri,
        PlanV2ArtifactGcsPrefix: planned.PlanV2ArtifactGcsPrefix,
        PlanHash: planned.PlanHash,
        ChunkResults: [
          {
            ChunkIndex: chunk.ChunkIndex,
            Attempt: chunk.Attempt,
            CaptureMode: chunk.CaptureMode,
            LaunchCaptureMode: chunk.LaunchCaptureMode,
            ChunkRecordVersion: chunk.ChunkRecordVersion,
          },
        ],
        ChunkOutputGcsPrefix: "gs://b/renders/v2/",
        AudioGcsUri: null,
        OutputGcsUri: "gs://b/renders/v2/output.mp4",
        Format: "mp4",
      },
      deps,
    );
    const downloads = gcs.ops.filter((op) => op.kind === "download").map((op) => op.uri);
    expect(downloads).toContain(audioUri);
    expect(downloads).toContain(chunk.ChunkGcsUri);
    expect(assembledModes).toEqual([chunk.CaptureMode]);
    expect(chunk.LaunchCaptureMode).toBe("beginframe");
    expect(assembledLaunchModes).toEqual(["beginframe"]);
  });

  it.each([
    ["chunk records out of chunk order", { order: [1, 0] }],
    [
      "a chunk record from a worker on another chunk record version",
      { version: CHUNK_RECORD_VERSION + 1 },
    ],
    ["a chunk record with no chunk record version", { version: undefined }],
    [
      "a capture mode list that disagrees with the records",
      { modes: ["beginframe", "beginframe"] },
    ],
    ["a current chunk record with no capture mode", { noMode: true }],
  ] as const)("refuses, before reading storage, %s", async (_label, change) => {
    const gcs = new FakeGcs();
    const order: readonly number[] = "order" in change ? change.order : [0, 1];
    const records = order.map((ChunkIndex, index) => ({
      ChunkIndex,
      Attempt: "AbCdEf",
      ...("noMode" in change && index === 1
        ? {}
        : { CaptureMode: "modes" in change && index === 1 ? "screenshot" : "beginframe" }),
      ChunkRecordVersion:
        index === 1 && "version" in change ? change.version : CHUNK_RECORD_VERSION,
    }));
    await expect(
      dispatch(
        {
          Action: "assemble",
          PlanV2ManifestGcsUri: "gs://b/renders/r1/v2/manifest.json",
          PlanV2ArtifactGcsPrefix: "gs://b/renders/r1/v2",
          PlanHash: "f".repeat(64),
          ChunkResults: records,
          ...("modes" in change ? { ChunkCaptureModes: [...change.modes] } : {}),
          ChunkOutputGcsPrefix: "gs://b/renders/r1",
          AudioGcsUri: null,
          OutputGcsUri: "gs://b/renders/r1/output.mp4",
          Format: "mp4",
        },
        depsWith(gcs),
      ),
    ).rejects.toMatchObject({ name: "CHUNK_RESULTS_MISMATCH" });
    expect(gcs.ops).toEqual([]);
  });

  it("never lets a timed-out chunk attempt that finishes late replace the retry's reported chunk", async () => {
    const gcs = new FakeGcs();
    await seedProjectTar(gcs, "gs://b/sites/late/project.tar.gz");
    const root = mkTmp("hf-late-attempt-");
    let releaseFirst = () => {};
    const firstHeld = new Promise<void>((release) => (releaseFirst = release));
    let firstStarted = () => {};
    const firstRendering = new Promise<void>((started) => (firstStarted = started));
    let attempts = 0;
    const deps = depsWith(gcs, {
      planV2WithPublisher: async (
        _dir: string,
        _config: unknown,
        publisher: PlanV2ArtifactPublisher,
      ) => {
        makeMinimalV1PlanDir(join(root, "v1"), false);
        return publishPlanV2FromExecutionPlan(join(root, "v1"), publisher);
      },
      renderChunk: async (_planDir: string, _index: number, outputBase: string) => {
        const mode = ++attempts === 1 ? "screenshot" : "beginframe";
        if (mode === "screenshot") {
          firstStarted();
          await firstHeld;
        }
        writeFileSync(outputBase, `${mode} bytes`);
        return { ...chunkResultFor(outputBase), captureMode: mode };
      },
    } as Partial<NonNullable<HandlerDeps["primitives"]>>);
    const planned = await dispatch(
      {
        Action: "plan",
        ProjectGcsUri: "gs://b/sites/late/project.tar.gz",
        PlanOutputGcsPrefix: "gs://b/renders/late/",
        Config: { fps: 30, width: 640, height: 360, format: "mp4" },
      },
      deps,
    );
    if (!("PlanProtocol" in planned) || planned.PlanProtocol !== "v2")
      throw new Error("expected v2");
    const chunkEvent = {
      Action: "renderChunk" as const,
      PlanV2ManifestGcsUri: planned.PlanV2ManifestGcsUri,
      PlanV2ArtifactGcsPrefix: planned.PlanV2ArtifactGcsPrefix,
      PlanHash: planned.PlanHash,
      ChunkIndex: 0,
      ChunkOutputGcsPrefix: "gs://b/renders/late/",
      Format: "mp4" as const,
    };
    const stale = dispatch(chunkEvent, deps);
    await firstRendering;
    const retry = await dispatch(chunkEvent, deps);
    releaseFirst();
    await stale;
    if (retry.Action !== "renderChunk") throw new Error("expected chunk result");
    expect(retry.CaptureMode).toBe("beginframe");
    expect(gcs.objects.get(retry.ChunkGcsUri)?.toString()).toBe("beginframe bytes");
  });
  it("stages same-basename chunks at distinct local paths", async () => {
    const gcs = new FakeGcs();
    await seedProjectTar(gcs, "gs://b/sites/v2/project.tar.gz");
    const root = mkTmp("hf-v2-chunks-");
    const planV2WithPublisher = async (
      _projectDir: string,
      _config: unknown,
      publisher: PlanV2ArtifactPublisher,
    ): Promise<PlanV2Manifest> => {
      const v1Dir = join(root, "v1");
      makeMinimalV1PlanDir(v1Dir, true);
      const planJson = JSON.parse(readFileSync(join(v1Dir, "plan.json"), "utf8"));
      planJson.chunkCount = 2;
      planJson.totalFrames = 60;
      writeFileSync(
        join(v1Dir, "meta", "chunks.json"),
        JSON.stringify([
          { index: 0, startFrame: 0, endFrame: 30 },
          { index: 1, startFrame: 30, endFrame: 60 },
        ]),
      );
      planJson.planHash = recomputePlanHashFromPlanDir(v1Dir);
      writeFileSync(join(v1Dir, "plan.json"), JSON.stringify(planJson));
      return publishPlanV2FromExecutionPlan(v1Dir, publisher);
    };
    let stagedPaths: string[] = [];
    let staged: string[] = [];
    const assemble = async (
      _planDir: string,
      chunkPaths: string[],
      _audio: string | null,
      finalOutput: string,
    ): Promise<AssembleResult> => {
      stagedPaths = [...chunkPaths];
      staged = chunkPaths.map((path) => readFileSync(path, "utf8"));
      writeFileSync(finalOutput, "v2-output");
      return { framesEncoded: 60, fileSize: 9 };
    };
    const deps = depsWith(gcs, { planV2WithPublisher, assemble });
    const planned = await dispatch(
      {
        Action: "plan",
        ProjectGcsUri: "gs://b/sites/v2/project.tar.gz",
        PlanOutputGcsPrefix: "gs://b/renders/v2/",
        Config: { fps: 30, width: 640, height: 360, format: "mp4" },
      },
      deps,
    );
    if (!("PlanProtocol" in planned) || planned.PlanProtocol !== "v2") {
      throw new Error("expected v2 plan result");
    }
    const chunks = ["a", "b"].map((prefix, index) => {
      const uri = `gs://b/${prefix}/chunks/0000.mp4`;
      gcs.seed(uri, Buffer.from(`CHUNK-${index}`));
      return uri;
    });
    await dispatch(
      {
        Action: "assemble",
        PlanV2ManifestGcsUri: planned.PlanV2ManifestGcsUri,
        PlanV2ArtifactGcsPrefix: planned.PlanV2ArtifactGcsPrefix,
        PlanHash: planned.PlanHash,
        ChunkResults: chunks.map((ChunkGcsUri, ChunkIndex) => ({
          ChunkIndex,
          Attempt: "AbCdEf",
          CaptureMode: "beginframe",
          ChunkRecordVersion: CHUNK_RECORD_VERSION,
          ChunkGcsUri,
        })),
        AudioGcsUri: null,
        OutputGcsUri: "gs://b/renders/v2/output.mp4",
        Format: "mp4",
      },
      deps,
    );
    expect(new Set(stagedPaths).size).toBe(2);
    expect(staged).toEqual(["CHUNK-0", "CHUNK-1"]);
  });

  it("two attempts of one chunk that draw the same attempt id each keep their own bytes", async () => {
    const gcs = new FakeGcs();
    await seedProjectTar(gcs, "gs://b/sites/same-id/project.tar.gz");
    const root = mkTmp("hf-same-id-");
    let renders = 0;
    const deps = depsWith(gcs, {
      planV2WithPublisher: async (
        _dir: string,
        _config: unknown,
        publisher: PlanV2ArtifactPublisher,
      ) => {
        makeMinimalV1PlanDir(join(root, "v1"), false);
        return publishPlanV2FromExecutionPlan(join(root, "v1"), publisher);
      },
      renderChunk: async (_planDir: string, _index: number, outputBase: string) => {
        writeFileSync(outputBase, `attempt ${++renders} bytes`);
        return chunkResultFor(outputBase);
      },
    } as Partial<NonNullable<HandlerDeps["primitives"]>>);
    const planned = await dispatch(
      {
        Action: "plan",
        ProjectGcsUri: "gs://b/sites/same-id/project.tar.gz",
        PlanOutputGcsPrefix: "gs://b/renders/same-id/",
        Config: { fps: 30, width: 640, height: 360, format: "mp4" },
      },
      deps,
    );
    if (!("PlanProtocol" in planned) || planned.PlanProtocol !== "v2")
      throw new Error("expected v2");
    const chunkEvent = {
      Action: "renderChunk" as const,
      PlanV2ManifestGcsUri: planned.PlanV2ManifestGcsUri,
      PlanV2ArtifactGcsPrefix: planned.PlanV2ArtifactGcsPrefix,
      PlanHash: planned.PlanHash,
      ChunkIndex: 0,
      ChunkOutputGcsPrefix: "gs://b/renders/same-id/",
      Format: "mp4" as const,
    };
    // The first two ids drawn are equal, as two 32-bit draws can be.
    const ids = ["same", "same"];
    const real = chunkObjectKeys.newChunkAttempt;
    const drawn = spyOn(chunkObjectKeys, "newChunkAttempt").mockImplementation(
      () => ids.shift() ?? real(),
    );
    try {
      const first = await dispatch(chunkEvent, deps);
      const second = await dispatch(chunkEvent, deps);
      if (first.Action !== "renderChunk" || second.Action !== "renderChunk")
        throw new Error("expected chunk results");
      expect(second.ChunkGcsUri).not.toBe(first.ChunkGcsUri);
      expect(gcs.objects.get(first.ChunkGcsUri)?.toString()).toBe("attempt 1 bytes");
      expect(gcs.objects.get(second.ChunkGcsUri)?.toString()).toBe("attempt 2 bytes");
      expect(second.ChunkGcsUri).toContain(`-${second.Attempt}.mp4`);
    } finally {
      drawn.mockRestore();
    }
  });

  it("rejects mixed v1/v2 locators at runtime", async () => {
    const event = {
      Action: "renderChunk",
      PlanProtocol: "v2",
      PlanGcsUri: "gs://b/renders/r1/plan.tar.gz",
      PlanV2ManifestGcsUri: "gs://b/renders/r1/v2/manifest.json",
      PlanV2ArtifactGcsPrefix: "gs://b/renders/r1/v2/artifacts/sha256",
      PlanHash: PLAN_HASH,
      ChunkIndex: 0,
      ChunkOutputGcsPrefix: "gs://b/renders/r1/",
      Format: "mp4",
    } as unknown as RenderChunkEvent;
    await expect(dispatch(event, depsWith(new FakeGcs()))).rejects.toMatchObject({
      name: "PLAN_PROTOCOL_UNSUPPORTED",
    });
  });

  it("rejects an unknown action", async () => {
    const gcs = new FakeGcs();
    await expect(
      dispatch({ Action: "nope" } as unknown as CloudRunEvent, depsWith(gcs)),
    ).rejects.toThrow(/no recognised Action/);
  });
});

describe("bucket allowlist guard", () => {
  it("throws GCS_URI_NOT_ALLOWED for an off-bucket URI", async () => {
    const gcs = new FakeGcs();
    const prev = process.env.HYPERFRAMES_RENDER_BUCKET;
    process.env.HYPERFRAMES_RENDER_BUCKET = "allowed-bucket";
    try {
      const event: RenderChunkEvent = {
        Action: "renderChunk",
        PlanProtocol: "v2",
        PlanV2ManifestGcsUri: "gs://evil-bucket/v2/manifest.json",
        PlanV2ArtifactGcsPrefix: "gs://allowed-bucket/v2/artifacts/sha256",
        PlanHash: PLAN_HASH,
        ChunkIndex: 0,
        ChunkOutputGcsPrefix: "gs://allowed-bucket/renders/r1/",
        Format: "mp4",
      };
      await expect(dispatch(event, depsWith(gcs))).rejects.toThrow(/GCS_URI_NOT_ALLOWED/);
    } finally {
      if (prev === undefined) delete process.env.HYPERFRAMES_RENDER_BUCKET;
      else process.env.HYPERFRAMES_RENDER_BUCKET = prev;
    }
  });

  it("checks both v2 manifest and artifact-prefix buckets", async () => {
    const prev = process.env.HYPERFRAMES_RENDER_BUCKET;
    process.env.HYPERFRAMES_RENDER_BUCKET = "allowed-bucket";
    try {
      const event: RenderChunkEvent = {
        Action: "renderChunk",
        PlanProtocol: "v2",
        PlanV2ManifestGcsUri: "gs://allowed-bucket/v2/manifest.json",
        PlanV2ArtifactGcsPrefix: "gs://evil-bucket/v2/artifacts/sha256",
        PlanHash: PLAN_HASH,
        ChunkIndex: 0,
        ChunkOutputGcsPrefix: "gs://allowed-bucket/renders/r1/",
        Format: "mp4",
      };
      await expect(dispatch(event, depsWith(new FakeGcs()))).rejects.toThrow(/GCS_URI_NOT_ALLOWED/);
    } finally {
      if (prev === undefined) delete process.env.HYPERFRAMES_RENDER_BUCKET;
      else process.env.HYPERFRAMES_RENDER_BUCKET = prev;
    }
  });

  it('treats HYPERFRAMES_RENDER_BUCKET="*" as an explicit opt-out (off-bucket allowed)', async () => {
    const gcs = new FakeGcs();
    await seedProjectTar(gcs, "gs://any-bucket/project.tar.gz");
    const prev = process.env.HYPERFRAMES_RENDER_BUCKET;
    process.env.HYPERFRAMES_RENDER_BUCKET = "*";
    try {
      const event: PlanEvent = {
        Action: "plan",
        ProjectGcsUri: "gs://any-bucket/project.tar.gz",
        PlanOutputGcsPrefix: "gs://any-bucket/renders/r1/",
        Config: { fps: 30, width: 640, height: 360, format: "mp4" },
      };
      await expect(
        dispatch(
          event,
          depsWith(gcs, {
            planV2WithPublisher: async () => {
              throw new Error("reached primitive");
            },
          }),
        ),
      ).rejects.toThrow("reached primitive");
    } finally {
      if (prev === undefined) delete process.env.HYPERFRAMES_RENDER_BUCKET;
      else process.env.HYPERFRAMES_RENDER_BUCKET = prev;
    }
  });
});

describe("render page address rules", () => {
  const unknownAction = { Action: "nope" } as unknown as CloudRunEvent;
  const before = process.env.PRODUCER_RESTRICT_PAGE_NETWORK;
  afterEach(() => {
    if (before === undefined) delete process.env.PRODUCER_RESTRICT_PAGE_NETWORK;
    else process.env.PRODUCER_RESTRICT_PAGE_NETWORK = before;
  });

  // Guards: a service whose image or deploy never set the variable rendering with the rules off.
  it("are on for a direct dispatch call and for an HTTP request when the variable is unset or blank", async () => {
    delete process.env.PRODUCER_RESTRICT_PAGE_NETWORK;
    await dispatch(unknownAction, depsWith(new FakeGcs())).catch(() => undefined);
    expect(process.env.PRODUCER_RESTRICT_PAGE_NETWORK).toBe("true");
    expect(resolveRestrictPageNetwork()).toBe(true);

    process.env.PRODUCER_RESTRICT_PAGE_NETWORK = " ";
    const app = createApp(depsWith(new FakeGcs()));
    await app.request("/", { method: "POST", body: JSON.stringify(unknownAction) });
    expect(resolveRestrictPageNetwork()).toBe(true);
  });

  // Guards: the opt-out being overridden, or a service running with the rules off and no line saying so.
  it("stay off when the variable says off, and the service says so once", async () => {
    const logged = spyOn(console, "log").mockImplementation(() => {});
    try {
      process.env.PRODUCER_RESTRICT_PAGE_NETWORK = "false";
      await dispatch(unknownAction, depsWith(new FakeGcs())).catch(() => undefined);
      await dispatch(unknownAction, depsWith(new FakeGcs())).catch(() => undefined);
      expect(resolveRestrictPageNetwork()).toBe(false);
      const said = logged.mock.calls.filter(([line]) =>
        String(line).includes('"event":"page_network_unrestricted"'),
      );
      expect(said).toHaveLength(1);
    } finally {
      logged.mockRestore();
    }
  });
});

describe("createApp HTTP mapping", () => {
  const planBody = {
    Action: "plan",
    ProjectGcsUri: "gs://b/project.tar.gz",
    PlanOutputGcsPrefix: "gs://b/renders/r1/",
    Config: { fps: 30, width: 640, height: 360, format: "mp4" },
  };

  it("returns 200 with a Plan v2 result", async () => {
    const gcs = new FakeGcs();
    await seedProjectTar(gcs, planBody.ProjectGcsUri);
    const manifest: PlanV2Manifest = {
      protocol: {
        schemaVersion: 2,
        artifactLayout: "content-addressed-plan-v2",
        hashSchema: "hyperframes-plan-manifest-hash-v2",
      },
      planHash: "a".repeat(64),
      sourcePlanV1Hash: "b".repeat(64),
      chunkCount: 1,
      totalFrames: 30,
      fps: 30,
      width: 640,
      height: 360,
      format: "mp4",
      ffmpegVersion: "6.0",
      producerVersion: "test",
      limitations: { videoDependencyMode: "source-extract" },
      artifacts: [],
    };
    const app = createApp(depsWith(gcs, { planV2WithPublisher: async () => manifest }));
    const res = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(planBody),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ Action: "plan", PlanProtocol: "v2" });
  });

  it("returns 400 for explicit Plan v1", async () => {
    const app = createApp(depsWith(new FakeGcs()));
    const res = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...planBody, PlanProtocol: "v1" }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "PLAN_PROTOCOL_UNSUPPORTED" });
  });

  it("refuses, without retry or reading storage, an older workflow's request that names chunks by URI only", async () => {
    const gcs = new FakeGcs();
    const res = await createApp(depsWith(gcs)).request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        Action: "assemble",
        PlanProtocol: "v2",
        PlanV2ManifestGcsUri: "gs://b/renders/r1/v2/manifest.json",
        PlanV2ArtifactGcsPrefix: "gs://b/renders/r1/v2/artifacts/sha256",
        PlanHash: PLAN_HASH,
        ChunkGcsUris: ["gs://b/renders/r1/chunk-0.mp4", "gs://b/renders/r1/chunk-1.mp4"],
        AudioGcsUri: null,
        OutputGcsUri: "gs://b/renders/r1/out.mp4",
        Format: "mp4",
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "WORKFLOW_OUTDATED" });
    expect(gcs.ops).toEqual([]);
  });

  const assembleRequest = (gcs: FakeGcs, fields: Record<string, unknown>) =>
    createApp(depsWith(gcs)).request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        Action: "assemble",
        PlanProtocol: "v2",
        PlanV2ManifestGcsUri: "gs://b/renders/r1/v2/manifest.json",
        PlanV2ArtifactGcsPrefix: "gs://b/renders/r1/v2/artifacts/sha256",
        PlanHash: PLAN_HASH,
        AudioGcsUri: null,
        OutputGcsUri: "gs://b/renders/r1/out.mp4",
        Format: "mp4",
        ...fields,
      }),
    });
  const receipt = (ChunkIndex: number, more: Record<string, unknown> = {}) => ({
    ChunkIndex,
    Attempt: "AbCdEf",
    CaptureMode: "beginframe",
    ChunkRecordVersion: CHUNK_RECORD_VERSION,
    ...more,
  });

  it("assembles from the full receipts renderChunk returns, without a chunk prefix", async () => {
    const gcs = new FakeGcs();
    const ChunkResults = [0, 1].map((i) =>
      receipt(i, { ChunkGcsUri: `gs://b/renders/r1/chunks/000${i}-AbCdEf.mp4` }),
    );
    const res = await assembleRequest(gcs, { ChunkResults });
    expect(await res.json()).not.toMatchObject({ error: "CHUNK_RESULTS_MISMATCH" });
  });

  it.each([
    [
      "two receipts naming one object",
      {
        ChunkResults: [0, 1].map((i) =>
          receipt(i, { ChunkGcsUri: "gs://b/renders/r1/chunks/0000-AbCdEf.mp4" }),
        ),
      },
    ],
    ["a chunk URI list that is a string as long as the list", { ChunkGcsUris: "ab" }],
    ["a numeric prefix", { ChunkOutputGcsPrefix: 7 }],
    ["a capture mode list that is a string as long as the list", { ChunkCaptureModes: "ab" }],
    ["a numeric attempt", { ChunkResults: [receipt(0, { Attempt: 123 }), receipt(1)] }],
    [
      "receipts in reverse that don't name their plan index",
      {
        ChunkOutputGcsPrefix: undefined,
        ChunkResults: [1, 0].map((i) =>
          receipt(i, {
            ChunkIndex: undefined,
            ChunkGcsUri: `gs://b/renders/r1/chunks/000${i}-AbCdEf.mp4`,
          }),
        ),
      },
    ],
    [
      "an object outside GCS",
      {
        ChunkOutputGcsPrefix: undefined,
        ChunkResults: [0, 1].map((i) =>
          receipt(i, { ChunkGcsUri: `https://b/renders/r1/chunks/000${i}-AbCdEf.mp4` }),
        ),
      },
    ],
    ["an empty prefix", { ChunkOutputGcsPrefix: "" }],
  ])("refuses %s with a typed 400, never a crash", async (_label, fields) => {
    const gcs = new FakeGcs();
    const res = await assembleRequest(gcs, {
      ChunkResults: [receipt(0), receipt(1)],
      ChunkOutputGcsPrefix: "gs://b/renders/r1",
      ...fields,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "CHUNK_RESULTS_MISMATCH" });
    expect(gcs.ops).toEqual([]);
  });

  it("refuses more receipts than the plan has chunks, before reading a chunk", async () => {
    const gcs = new FakeGcs();
    await seedProjectTar(gcs, planBody.ProjectGcsUri);
    const root = mkTmp("hf-receipt-count-");
    const deps = depsWith(gcs, {
      planV2WithPublisher: async (_projectDir, _config, publisher) => {
        makeMinimalV1PlanDir(join(root, "v1"), false);
        return publishPlanV2FromExecutionPlan(join(root, "v1"), publisher);
      },
    });
    const planned = await dispatch(planBody, deps);
    if (!("PlanProtocol" in planned) || planned.PlanProtocol !== "v2") {
      throw new Error("expected v2 plan result");
    }
    const ChunkResults = [0, 1].map((i) =>
      receipt(i, { ChunkGcsUri: `gs://b/renders/r1/chunks/000${i}-AbCdEf.mp4` }),
    );
    for (const { ChunkGcsUri } of ChunkResults) gcs.objects.set(ChunkGcsUri, Buffer.from("CHUNK"));
    const opsBefore = gcs.ops.length;
    const res = await createApp(deps).request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        Action: "assemble",
        PlanV2ManifestGcsUri: planned.PlanV2ManifestGcsUri,
        PlanV2ArtifactGcsPrefix: planned.PlanV2ArtifactGcsPrefix,
        PlanHash: planned.PlanHash,
        ChunkResults,
        AudioGcsUri: null,
        OutputGcsUri: "gs://b/renders/r1/out.mp4",
        Format: "mp4",
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "CHUNK_RESULTS_MISMATCH" });
    const chunkReads = gcs.ops
      .slice(opsBefore)
      .filter((op) => JSON.stringify(op).includes("/chunks/"));
    expect(chunkReads).toEqual([]);
  });

  it("refuses a malformed chunk record collection with a typed 400, never a crash", async () => {
    for (const ChunkResults of [[null], "chunks", {}]) {
      const gcs = new FakeGcs();
      const res = await createApp(depsWith(gcs)).request("/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          Action: "assemble",
          PlanProtocol: "v2",
          PlanV2ManifestGcsUri: "gs://b/renders/r1/v2/manifest.json",
          PlanV2ArtifactGcsPrefix: "gs://b/renders/r1/v2/artifacts/sha256",
          PlanHash: PLAN_HASH,
          ChunkResults,
          ChunkOutputGcsPrefix: "gs://b/renders/r1",
          AudioGcsUri: null,
          OutputGcsUri: "gs://b/renders/r1/out.mp4",
          Format: "mp4",
        }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "CHUNK_RESULTS_MISMATCH" });
      expect(gcs.ops).toEqual([]);
    }
  });

  it("answers a Plan v1 assemble request with the protocol error before reading its chunk records", async () => {
    const res = await createApp(depsWith(new FakeGcs())).request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        Action: "assemble",
        PlanGcsUri: "gs://b/renders/r1/plan.tar.gz",
        ChunkGcsUris: ["gs://b/renders/r1/chunk-0.mp4"],
        AudioGcsUri: null,
        OutputGcsUri: "gs://b/renders/r1/out.mp4",
        Format: "mp4",
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "PLAN_PROTOCOL_UNSUPPORTED" });
  });

  async function assembleTwoChunks(
    encoder: object,
    modes: readonly string[],
    launches: readonly (string | undefined)[],
  ) {
    const gcs = new FakeGcs();
    await seedProjectTar(gcs, "gs://b/sites/modes/project.tar.gz");
    const root = mkTmp("hf-chunk-modes-");
    const deps = depsWith(gcs, {
      planV2WithPublisher: async (
        _dir: string,
        _config: unknown,
        publisher: PlanV2ArtifactPublisher,
      ) => {
        makeMinimalV1PlanDir(join(root, "v1"), false, { chunkCount: 2, encoder });
        return publishPlanV2FromExecutionPlan(join(root, "v1"), publisher);
      },
      assemble: async (_plan: string, _chunks: string[], _audio: string | null, output: string) => {
        writeFileSync(output, "joined");
        return { framesEncoded: 60, fileSize: 6 };
      },
    } as unknown as Partial<NonNullable<HandlerDeps["primitives"]>>);
    const planned = await dispatch(
      {
        Action: "plan",
        ProjectGcsUri: "gs://b/sites/modes/project.tar.gz",
        PlanOutputGcsPrefix: "gs://b/renders/modes/",
        Config: { fps: 30, width: 640, height: 360, format: "mp4" },
      },
      deps,
    );
    if (!("PlanProtocol" in planned) || planned.PlanProtocol !== "v2")
      throw new Error("expected v2");
    const chunks = modes.map((_, index) => `gs://b/renders/modes/chunks/000${index}.mp4`);
    for (const uri of chunks) gcs.seed(uri, Buffer.from("CHUNK"));
    const opsBefore = gcs.ops.length;
    const res = await createApp(deps).request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        Action: "assemble",
        PlanProtocol: "v2",
        PlanV2ManifestGcsUri: planned.PlanV2ManifestGcsUri,
        PlanV2ArtifactGcsPrefix: planned.PlanV2ArtifactGcsPrefix,
        PlanHash: planned.PlanHash,
        ChunkResults: modes.map((CaptureMode, ChunkIndex) => ({
          ChunkIndex,
          Attempt: "AbCdEf",
          ChunkGcsUri: chunks[ChunkIndex],
          CaptureMode,
          LaunchCaptureMode: launches[ChunkIndex],
          ChunkRecordVersion: CHUNK_RECORD_VERSION,
        })),
        AudioGcsUri: null,
        OutputGcsUri: "gs://b/renders/modes/out.mp4",
        Format: "mp4",
      }),
    });
    const chunkReads = gcs.ops
      .slice(opsBefore)
      .filter((op) => JSON.stringify(op).includes("/chunks/"));
    return { res, chunkReads };
  }

  it.each([
    ["captured in different modes", ["beginframe", "screenshot"], [undefined, undefined]],
    ["launched in different modes", ["drawelement", "drawelement"], ["beginframe", "screenshot"]],
  ] as const)("refuses, without retry, to assemble chunks %s", async (_label, modes, launches) => {
    const { res, chunkReads } = await assembleTwoChunks({}, modes, launches);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "MixedCaptureModesError" });
    expect(chunkReads).toEqual([]);
  });

  it("joins a chunk that blends a shader transition with one captured in another mode", async () => {
    const blends = {
      useLayeredHdrComposite: true,
      transitionFrames: [{ startFrame: 40, endFrame: 50 }],
    };
    const modes = ["beginframe", "screenshot"];
    const { res, chunkReads } = await assembleTwoChunks(blends, modes, modes);
    expect(await res.json()).toMatchObject({ Action: "assemble", FramesEncoded: 60 });
    expect(chunkReads).toHaveLength(2);
  });

  it("does not retry a chunk whose frame shows an image that never arrived", async () => {
    const gcs = new FakeGcs();
    await seedProjectTar(gcs, planBody.ProjectGcsUri);
    const root = mkTmp("hf-image-missing-");
    const deps = depsWith(gcs, {
      planV2WithPublisher: async (_projectDir, _config, publisher) => {
        const v1Dir = join(root, "v1");
        makeMinimalV1PlanDir(v1Dir, false);
        return publishPlanV2FromExecutionPlan(v1Dir, publisher);
      },
      renderChunk: async () => {
        throw Object.assign(new Error("test"), { name: "ImageMissingFromFrameError" });
      },
    });
    const planned = await dispatch(planBody, deps);
    if (!("PlanProtocol" in planned) || planned.PlanProtocol !== "v2") {
      throw new Error("expected v2 plan result");
    }
    const res = await createApp(deps).request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        Action: "renderChunk",
        PlanV2ManifestGcsUri: planned.PlanV2ManifestGcsUri,
        PlanV2ArtifactGcsPrefix: planned.PlanV2ArtifactGcsPrefix,
        PlanHash: planned.PlanHash,
        ChunkIndex: 0,
        ChunkOutputGcsPrefix: "gs://b/renders/image-missing/",
        Format: "mp4",
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "ImageMissingFromFrameError" });
  });

  it.each([
    ["INVALID_VIDEO_METADATA", 400],
    [PLAN_V2_INTEGRITY_UNRECOVERABLE, 400],
    ["VIDEO_SOURCE_UNRENDERABLE", 400],
    ["VIDEO_EXTRACTION_FAILED", 500],
    ["FONT_FETCH_FAILED", 400],
    ["FONT_FETCH_UNAVAILABLE", 500],
    ["CHUNK_EXCEEDS_WORKER_TIMEOUT", 400],
    ["COMPOSITION_SETUP_REJECTED", 400],
    ["RENDER_BLOCKED", 400],
    ["COMPOSITION_SCRIPT_FAILED", 400],
    ["UNKNOWN_RETRYABLE", 500],
  ] as const)("routes producer code %s with HTTP %s", async (code, expectedStatus) => {
    const gcs = new FakeGcs();
    await seedProjectTar(gcs, planBody.ProjectGcsUri);
    const app = createApp(
      depsWith(gcs, {
        planV2WithPublisher: async () => {
          throw Object.assign(new Error(`test ${code}`), { name: "ProducerError", code });
        },
      }),
    );
    const res = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(planBody),
    });
    expect(res.status).toBe(expectedStatus);
    expect(await res.json()).toMatchObject({
      error: code === "UNKNOWN_RETRYABLE" ? "ProducerError" : code,
    });
  });

  it("returns 400 when the body is not JSON", async () => {
    const app = createApp(depsWith(new FakeGcs()));
    const res = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json{",
    });
    expect(res.status).toBe(400);
  });

  it("refuses a browser-sent request before dispatching it", async () => {
    let planned = false;
    const app = createApp(
      depsWith(new FakeGcs(), {
        planV2WithPublisher: async () => {
          planned = true;
          throw new Error("must not run");
        },
      }),
    );
    const res = await app.request("/", {
      method: "POST",
      headers: { "content-type": "text/plain", origin: "http://127.0.0.1:41234" },
      body: JSON.stringify(planBody),
    });
    expect(res.status).toBe(403);
    expect(planned).toBe(false);
  });

  it("healthz returns ok", async () => {
    const app = createApp(depsWith(new FakeGcs()));
    const res = await app.request("/healthz");
    expect(res.status).toBe(200);
  });
});
