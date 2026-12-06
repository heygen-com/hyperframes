/**
 * Lambda-local render path for the regression harness.
 *
 * Drives the OSS `@hyperframes/aws-lambda` handler through the exact
 * sequence Step Functions invokes in production:
 *
 *     handler({ Action: "plan" })              → Plan v2 manifest + CAS artifacts on S3
 *     handler({ Action: "renderChunk" }) × N   → chunk artifacts on S3
 *     handler({ Action: "assemble" })          → final mp4 / mov / png-seq
 *
 * The S3 client is a filesystem-backed fake: every `s3://test-bucket/<key>`
 * URI maps to `<tempRoot>/s3/<key>`. This means the harness exercises
 * the handler's event-parsing + tar / S3 layout + dispatch logic in
 * addition to the underlying producer primitives, catching regressions
 * (event JSON drift, S3 key conventions, plan-hash boundary checks)
 * that `distributed-simulated` mode wouldn't.
 *
 * `lambda-local` is **deliberately** not a Docker / RIE invocation —
 * that would gate the producer test suite on Docker-in-Docker support
 * which most CI runners lack. Real-ZIP-via-RIE tests live in
 * `packages/aws-lambda/scripts/` (`probe:beginframe`) and the
 * maintainer-run `smoke.sh`.
 */

import {
  createReadStream,
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { S3Client } from "@aws-sdk/client-s3";
import { downloadS3ObjectToFile, tarDirectory, untarDirectory } from "@hyperframes/aws-lambda";
import { handler } from "@hyperframes/aws-lambda/handler";
import type {
  AssembleEvent,
  HandlerDeps,
  PlanEvent,
  PlanLambdaResult,
  RenderChunkEvent,
  RenderChunkLambdaResult,
  SerializableDistributedRenderConfig,
} from "@hyperframes/aws-lambda";
import { listSiteFiles } from "./services/distributed/projectHash.js";

export type {
  LambdaLocalRenderResult,
  RunLambdaLocalInput,
} from "./regression-harness-lambda-local-types.js";
import type {
  LambdaLocalRenderResult,
  RunLambdaLocalInput,
} from "./regression-harness-lambda-local-types.js";

const FAKE_BUCKET = "harness-lambda-local";

/** S3 URI helpers — keep the URI shape identical to what SFN uses in production. */
function uri(key: string): string {
  return `s3://${FAKE_BUCKET}/${key}`;
}

/**
 * Run plan → renderChunk × N → assemble through the OSS handler with a
 * filesystem-backed fake S3. Output lands at `input.renderedOutputPath`.
 */
export async function runLambdaLocalRender(
  input: RunLambdaLocalInput,
): Promise<LambdaLocalRenderResult> {
  const s3Root = join(input.tempRoot, "s3");
  mkdirSync(s3Root, { recursive: true });
  // The fake presigns to loopback, which the public-only proxy refuses; production reads public S3.
  // Never restored: suites run in parallel, and one finishing must not restrict another mid-render.
  process.env.PRODUCER_RESTRICT_PAGE_NETWORK = "false";
  const fakeS3 = await startFakeS3(s3Root);
  try {
    return await renderThroughHandler(input, s3Root, fakeS3);
  } finally {
    await fakeS3.close();
  }
}

async function renderThroughHandler(
  input: RunLambdaLocalInput,
  s3Root: string,
  fakeS3: FilesystemBackedFakeS3,
): Promise<LambdaLocalRenderResult> {
  // STEP 0: stage the project as a tar.gz at the fake-S3 path the Plan
  // event will reference, mirroring what `deploySite` does in prod.
  const projectKey = `sites/harness/${Date.now()}/project.tar.gz`;
  const projectS3Path = join(s3Root, projectKey);
  mkdirSync(dirname(projectS3Path), { recursive: true });
  await tarDirectory(
    input.projectDir,
    projectS3Path,
    listSiteFiles(input.projectDir, undefined, "include"),
  );

  const deps: HandlerDeps = {
    s3: fakeS3 as unknown as HandlerDeps["s3"],
    // The handler resolves a Chrome path via `@sparticuz/chromium` by
    // default; that's the Lambda-specific binary. In Dockerfile.test
    // we want the producer's already-configured Chrome instead. The
    // skip flag tells the handler not to override PRODUCER_HEADLESS_SHELL_PATH.
    skipChromeResolution: true,
    tmpRoot: join(input.tempRoot, "lambda-tmp"),
  };
  const lambdaTmpRoot = join(input.tempRoot, "lambda-tmp");
  mkdirSync(lambdaTmpRoot, { recursive: true });
  let peakObservedMaterializedBytes = measureDirectoryBytes(lambdaTmpRoot);
  const observe = async <Result>(operation: () => Promise<Result>): Promise<Result> => {
    const sample = (): void => {
      peakObservedMaterializedBytes = Math.max(
        peakObservedMaterializedBytes,
        measureDirectoryBytes(lambdaTmpRoot),
      );
    };
    sample();
    const timer = setInterval(sample, 2);
    timer.unref();
    try {
      return await operation();
    } finally {
      clearInterval(timer);
      sample();
    }
  };

  const config: SerializableDistributedRenderConfig = {
    fps: input.fps,
    width: input.width,
    height: input.height,
    format: input.format,
    ...(input.format === "mp4" && input.codec !== undefined ? { codec: input.codec } : {}),
    chunkSize: input.chunkSize,
    maxParallelChunks: input.maxParallelChunks,
    hdrMode: "force-sdr",
    // Forward `variables` through the event boundary so lambda-local mode
    // exercises the same variables-in-encoder.json path that real Lambda
    // executions take. Without this, a fixture's `renderConfig.variables`
    // would be silently dropped at the harness's serializer.
    variables: input.variables,
  };

  // STEP A: plan
  const planPrefix = `renders/harness/${Date.now()}/`;
  const planEvent: PlanEvent = {
    Action: "plan",
    PlanProtocol: "v2",
    ProjectS3Uri: uri(projectKey),
    PlanOutputS3Prefix: uri(planPrefix),
    Config: config,
  };
  const planResponse = await observe(() => handler(planEvent, deps));
  if (planResponse.Action !== "plan") {
    throw new Error(`lambda-local: plan action returned ${planResponse.Action}`);
  }
  const planResult: PlanLambdaResult = planResponse;

  // STEP B: render every chunk through the handler.
  const chunkResults: RenderChunkLambdaResult[] = [];
  const chunks: LambdaLocalRenderResult["chunks"] = [];
  for (let i = 0; i < planResult.ChunkCount; i++) {
    const shared = {
      Action: "renderChunk" as const,
      PlanHash: planResult.PlanHash,
      ChunkIndex: i,
      ChunkOutputS3Prefix: uri(planPrefix),
      Format: input.format,
    };
    const chunkEvent: RenderChunkEvent = {
      ...shared,
      PlanProtocol: "v2",
      PlanV2ManifestS3Uri: planResult.PlanV2ManifestS3Uri,
      PlanV2ArtifactS3Prefix: planResult.PlanV2ArtifactS3Prefix,
    };
    const chunkResponse = await observe(() => handler(chunkEvent, deps));
    if (chunkResponse.Action !== "renderChunk") {
      throw new Error(`lambda-local: renderChunk action returned ${chunkResponse.Action}`);
    }
    const chunkResult: RenderChunkLambdaResult = chunkResponse;
    chunkResults.push(chunkResult);
    chunks.push({
      index: i,
      path: fakeS3Path(s3Root, chunkResult.ChunkS3Uri),
      reportedSha256: chunkResult.Sha256,
    });
  }

  // STEP C: assemble
  const finalUri = uri(
    `${planPrefix}output${input.format === "png-sequence" ? ".tar.gz" : `.${input.format}`}`,
  );
  const assembleShared = {
    Action: "assemble" as const,
    ChunkResults: chunkResults,
    AudioS3Uri: planResult.AudioS3Uri,
    OutputS3Uri: finalUri,
    Format: input.format,
  };
  const assembleEvent: AssembleEvent = {
    ...assembleShared,
    PlanProtocol: "v2",
    PlanV2ManifestS3Uri: planResult.PlanV2ManifestS3Uri,
    PlanV2ArtifactS3Prefix: planResult.PlanV2ArtifactS3Prefix,
    PlanHash: planResult.PlanHash,
  };
  const assembleResponse = await observe(() => handler(assembleEvent, deps));
  if (assembleResponse.Action !== "assemble") {
    throw new Error(`lambda-local: assemble action returned ${assembleResponse.Action}`);
  }
  const transferBytes = fakeS3.transferBytes;

  // Copy the final output from fake-S3 land back out to the path the
  // harness expects. For png-sequence, untar into the dir.
  const finalKey = finalUri.slice(`s3://${FAKE_BUCKET}/`.length);
  if (input.format === "png-sequence") {
    const tarPath = join(s3Root, finalKey);
    mkdirSync(input.renderedOutputPath, { recursive: true });
    await untarDirectory(tarPath, input.renderedOutputPath);
  } else {
    await downloadS3ObjectToFile(
      fakeS3 as unknown as Parameters<typeof downloadS3ObjectToFile>[0],
      finalUri,
      input.renderedOutputPath,
    );
  }

  return {
    protocol: "v2",
    outputPath: input.renderedOutputPath,
    chunks,
    transferBytes,
    peakMaterializedBytes: peakObservedMaterializedBytes,
  };
}

function fakeS3Path(s3Root: string, s3Uri: string): string {
  const prefix = `s3://${FAKE_BUCKET}/`;
  if (!s3Uri.startsWith(prefix)) {
    throw new Error(`lambda-local: unexpected fake S3 URI ${s3Uri}`);
  }
  return join(s3Root, s3Uri.slice(prefix.length));
}

// The recursive walk is the measurement itself; extracting its two filesystem
// branches would make this small test-harness utility harder to audit.
// fallow-ignore-next-line complexity
function measureDirectoryBytes(path: string): number {
  let entries: Dirent[];
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  let bytes = 0;
  for (const entry of entries) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) {
      bytes += measureDirectoryBytes(child);
    } else if (entry.isFile()) {
      bytes += statSync(child, { throwIfNoEntry: false })?.size ?? 0;
    }
  }
  return bytes;
}

/** A fake S3 whose objects are also served over loopback HTTP, so presigned ranged reads work. */
export async function startFakeS3(root: string): Promise<FilesystemBackedFakeS3> {
  const server = createServer((req, res) => fake.serveHttp(req, res));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const fake = new FilesystemBackedFakeS3(root, endpoint, async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  return fake;
}

/**
 * Minimum AWS-SDK-shaped fake S3 the handler's `send(...)` calls land in. Stores blobs on the
 * local filesystem under `root/<key>`. `config` and `middlewareStack` come from a real client
 * aimed at the loopback endpoint, so `getSignedUrl` presigns URLs that `serveHttp` answers.
 */
export class FilesystemBackedFakeS3 {
  private downloadedBytes = 0;
  private uploadedBytes = 0;
  private readonly metadata = new Map<string, Record<string, string>>();
  private readonly checksums = new Map<string, string>();
  readonly config: S3Client["config"];
  readonly middlewareStack: S3Client["middlewareStack"];

  constructor(
    private readonly root: string,
    endpoint: string,
    readonly close: () => Promise<void>,
  ) {
    const signer = new S3Client({
      region: "us-east-1",
      endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId: "harness", secretAccessKey: "harness" },
    });
    this.config = signer.config;
    this.middlewareStack = signer.middlewareStack;
  }

  /** Answers a presigned path-style GET (`/<bucket>/<key>`), honouring `Range` as S3 does. */
  serveHttp(req: IncomingMessage, res: ServerResponse): void {
    const key = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname).slice(
      `/${FAKE_BUCKET}/`.length,
    );
    const path = resolve(this.root, key);
    if (!path.startsWith(resolve(this.root) + sep) || !existsSync(path)) {
      res.writeHead(404).end();
      return;
    }
    const size = statSync(path).size;
    const range = byteRange(req.headers.range, size);
    if (!range) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
      return;
    }
    const { start, end } = range;
    res.writeHead(range.partial ? 206 : 200, {
      "Accept-Ranges": "bytes",
      "Content-Length": end - start + 1,
      ...(range.partial ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
    });
    this.downloadedBytes += end - start + 1;
    const body = createReadStream(path, { start, end });
    res.on("close", () => body.destroy());
    body.pipe(res);
  }

  get transferBytes(): { downloaded: number; uploaded: number } {
    return {
      downloaded: this.downloadedBytes,
      uploaded: this.uploadedBytes,
    };
  }

  async send(command: unknown): Promise<unknown> {
    const cmdName = (command as { constructor: { name: string } }).constructor.name;
    const handle = this.handlers[cmdName];
    if (!handle) throw new Error(`FakeS3: unexpected command ${cmdName}`);
    const input = (command as { input: FakeS3Input }).input;
    return handle(input, join(this.root, input.Key));
  }

  private readonly uploads = new Map<string, Map<number, Buffer>>();

  private readonly handlers: Record<
    string,
    (input: FakeS3Input, path: string) => Promise<unknown>
  > = {
    GetObjectCommand: async (input, path) => {
      const bytes = sliceRange(readExisting(input, path), input.Range);
      this.downloadedBytes += bytes.length;
      const body = Object.assign(Readable.from([bytes]), {
        transformToByteArray: async () => new Uint8Array(bytes),
      });
      return { Body: body, ContentLength: bytes.length };
    },
    HeadObjectCommand: async (input, path) => ({
      ContentLength: readExisting(input, path).length,
      LastModified: new Date(),
      Metadata: this.metadata.get(input.Key),
      ChecksumSHA256: input.ChecksumMode === "ENABLED" ? this.checksums.get(input.Key) : undefined,
    }),
    PutObjectCommand: async (input, path) => {
      const bytes = await drain(input.Body);
      this.store(path, bytes);
      if (input.Metadata) this.metadata.set(input.Key, input.Metadata);
      // Trusts the sent checksum; S3 rejects a wrong one before storing.
      if (input.ChecksumSHA256) this.checksums.set(input.Key, input.ChecksumSHA256);
      else this.checksums.delete(input.Key);
      return { ETag: `"fake-${bytes.length}"` };
    },
    CopyObjectCommand: async (input, path) => {
      this.store(path, readFileSync(this.copySourcePath(input.CopySource)));
      return { CopyObjectResult: { ETag: `"fake-copy"` } };
    },
    CreateMultipartUploadCommand: async () => {
      const uploadId = `upload-${this.uploads.size + 1}`;
      this.uploads.set(uploadId, new Map());
      return { UploadId: uploadId };
    },
    UploadPartCommand: async (input) => {
      this.partsOf(input).set(input.PartNumber!, await drain(input.Body));
      return { ETag: `"part-${input.PartNumber}"` };
    },
    UploadPartCopyCommand: async (input) => {
      const source = readFileSync(this.copySourcePath(input.CopySource));
      this.partsOf(input).set(input.PartNumber!, sliceRange(source, input.CopySourceRange));
      return { CopyPartResult: { ETag: `"part-${input.PartNumber}"` } };
    },
    CompleteMultipartUploadCommand: async (input, path) => {
      const parts = this.partsOf(input);
      const order = input.MultipartUpload?.Parts ?? [];
      this.store(path, Buffer.concat(order.map((part) => parts.get(part.PartNumber)!)));
      this.checksums.delete(input.Key);
      this.uploads.delete(input.UploadId!);
      return { ETag: `"fake-complete"` };
    },
    AbortMultipartUploadCommand: async (input) => {
      this.uploads.delete(input.UploadId ?? "");
      return {};
    },
  };

  private store(path: string, bytes: Buffer): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    this.uploadedBytes += bytes.length;
  }

  private partsOf(input: FakeS3Input): Map<number, Buffer> {
    const parts = this.uploads.get(input.UploadId ?? "");
    if (!parts) throw new Error(`FakeS3: no multipart upload ${input.UploadId}`);
    return parts;
  }

  /** `CopySource` is `<bucket>/<url-encoded key>`; this fake keys objects by key alone. */
  private copySourcePath(copySource: string | undefined): string {
    const [, ...key] = decodeURIComponent(copySource ?? "").split("/");
    return join(this.root, key.join("/"));
  }
}

interface FakeS3Input {
  Bucket: string;
  Key: string;
  Body?: unknown;
  Metadata?: Record<string, string>;
  ChecksumSHA256?: string;
  ChecksumMode?: string;
  Range?: string;
  UploadId?: string;
  PartNumber?: number;
  CopySource?: string;
  CopySourceRange?: string;
  MultipartUpload?: { Parts?: { PartNumber: number }[] };
}

function readExisting(input: FakeS3Input, path: string): Buffer {
  if (existsSync(path)) return readFileSync(path);
  const err = new Error(`FakeS3: no object ${input.Bucket}/${input.Key}`);
  throw Object.assign(err, { $metadata: { httpStatusCode: 404 } });
}

/** The inclusive span a `Range` header asks of `size` bytes, or null when S3 would answer 416. */
function byteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number; partial: boolean } | null {
  const match = /^bytes=(\d+)-(\d*)$/.exec(header ?? "");
  const start = match ? Number(match[1]) : 0;
  const end = Math.min(match?.[2] ? Number(match[2]) : size - 1, size - 1);
  return start <= end ? { start, end, partial: match !== null } : null;
}

function sliceRange(bytes: Buffer, range: string | undefined): Buffer {
  const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
  return match ? bytes.subarray(Number(match[1]), Number(match[2]) + 1) : bytes;
}

async function drain(body: unknown): Promise<Buffer> {
  if (typeof body === "string" || body instanceof Uint8Array) return Buffer.from(body);
  const chunks = await Array.fromAsync(body as AsyncIterable<Uint8Array>);
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}
