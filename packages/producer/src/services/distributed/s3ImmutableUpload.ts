/**
 * The S3 writes a distributed render's adapters share: an immutable, content-addressed upload that is one
 * PutObject up to S3's 5 GiB single-request limit and a checksummed multipart upload above it.
 */

import { createReadStream, existsSync, openSync, type ReadStream, statSync } from "node:fs";
import { createHash, type Hash } from "node:crypto";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  type CompletedPart,
  CreateMultipartUploadCommand,
  GetObjectAttributesCommand,
  type CreateMultipartUploadCommandInput,
  HeadObjectCommand,
  type HeadObjectCommandOutput,
  type ObjectPart,
  PutObjectCommand,
  type S3Client,
  type ServerSideEncryption,
  UploadPartCommand,
} from "@aws-sdk/client-s3";

/** S3's largest PutObject or CopyObject; bigger objects go multipart. */
export const MAX_SINGLE_PUT_BYTES = 5 * 1024 ** 3;

const MAX_PARTS = 10_000;

const MIN_FILE_PART_BYTES = 64 * 1024 * 1024;

const S3_LIMITS = { singlePut: MAX_SINGLE_PUT_BYTES, minPart: MIN_FILE_PART_BYTES };

let limits = S3_LIMITS;

export function _setUploadLimitsForTests(
  test: { singlePut: number; minPart: number } | null,
): void {
  limits = test ?? S3_LIMITS;
}

const FILE_PARTS_IN_FLIGHT = 8;

const UPLOAD_ATTEMPTS = 3;

/** Parsed `s3://bucket/key` URI. */
export interface S3Location {
  bucket: string;
  key: string;
}

/** Parse `s3://bucket/key/path` → `{ bucket, key }`. Throws on malformed input. */
export function parseS3Uri(uri: string): S3Location {
  if (!uri.startsWith("s3://")) {
    throw new Error(`[s3Transport] expected s3:// URI, got: ${JSON.stringify(uri)}`);
  }
  const rest = uri.slice("s3://".length);
  const slash = rest.indexOf("/");
  if (slash === -1) {
    throw new Error(`[s3Transport] missing key in s3 URI: ${JSON.stringify(uri)}`);
  }
  const bucket = rest.slice(0, slash);
  const key = rest.slice(slash + 1);
  if (!bucket || !key) {
    throw new Error(`[s3Transport] empty bucket or key in s3 URI: ${JSON.stringify(uri)}`);
  }
  return { bucket, key };
}

/** Build `s3://bucket/key` from a location. */
export function formatS3Uri(loc: S3Location): string {
  return `s3://${loc.bucket}/${loc.key}`;
}

// S3 keeps only a checksum of part checksums for a multipart object, so S3 does not attest its digest:
// reuse rests on the uploader's recorded digest (uploadFileInParts hashes the file before completing).
export function isDigestCheckedMultipart(
  head: HeadObjectCommandOutput,
  expectedSha256: string,
): boolean {
  return (
    head.ChecksumType === "COMPOSITE" &&
    (head.ContentLength ?? 0) > limits.singlePut &&
    head.Metadata?.sha256 === expectedSha256
  );
}

export function holdsDigest(head: HeadObjectCommandOutput, expectedSha256: string): boolean {
  const checksum = Buffer.from(expectedSha256, "hex").toString("base64");
  return head.ChecksumSHA256 === checksum || isDigestCheckedMultipart(head, expectedSha256);
}

export interface ImmutableUploadOptions {
  contentType?: string;
  serverSideEncryption?: ServerSideEncryption;
}

export async function putImmutableFile(
  client: S3Client,
  localPath: string,
  uri: string,
  expectedSha256: string,
  options: ImmutableUploadOptions = {},
): Promise<{ outcome: "uploaded" | "reused"; lastModified?: Date; size?: number }> {
  assertSha256(expectedSha256);
  if (!existsSync(localPath)) {
    throw new Error(`[s3Transport] upload source missing: ${localPath}`);
  }
  const { bucket, key } = parseS3Uri(uri);
  const size = statSync(localPath).size;
  const existing = await inspectLocalCopy(client, localPath, bucket, key, size, expectedSha256);
  if (existing.state === "matching")
    return { outcome: "reused", lastModified: existing.lastModified, size };
  if (existing.state === "conflict") throwImmutableObjectConflict(uri);

  // HEAD followed by an unconditional PUT can overwrite a conflicting object published by a
  // concurrent planner. Conditional create (IfNoneMatch) makes immutable CAS and fixed-key
  // manifest publication race-safe.
  try {
    if (size > limits.singlePut) {
      const create = {
        Bucket: bucket,
        Key: key,
        ContentType: options.contentType,
        ServerSideEncryption: options.serverSideEncryption,
      };
      await uploadFileInParts(client, localPath, size, create, expectedSha256);
    } else {
      await putImmutableBody(client, localPath, bucket, key, size, expectedSha256, options);
    }
    return { outcome: "uploaded" };
  } catch (error) {
    if (!isS3PreconditionFailed(error)) throw error;
    const raced = await inspectLocalCopy(client, localPath, bucket, key, size, expectedSha256);
    if (raced.state === "matching") return { outcome: "reused" };
    if (raced.state === "conflict") throwImmutableObjectConflict(uri);
    // No winner left to verify: rethrow the service error so the orchestrator may retry.
    throw error;
  }
}

async function inspectLocalCopy(
  client: S3Client,
  localPath: string,
  bucket: string,
  key: string,
  size: number,
  sha256: string,
): Promise<ContentAddressedObjectState> {
  const state = await inspectContentAddressedObject(client, bucket, key, size, sha256);
  if (state.state !== "matching" || size <= limits.singlePut) return state;
  return (await partsMatchFile(client, bucket, key, localPath, size))
    ? state
    : { state: "conflict" };
}

// A multipart object's digest is not S3's to attest, but each part's SHA-256 is: hash the same ranges here.
async function partsMatchFile(
  client: S3Client,
  bucket: string,
  key: string,
  localPath: string,
  size: number,
): Promise<boolean> {
  let offset = 0;
  for await (const part of listParts(client, bucket, key)) {
    if (!part.Size || !part.ChecksumSHA256 || offset + part.Size > size) return false;
    if ((await sha256OfRange(localPath, offset, part.Size)) !== part.ChecksumSHA256) return false;
    offset += part.Size;
  }
  return offset === size;
}

async function* listParts(
  client: S3Client,
  bucket: string,
  key: string,
): AsyncGenerator<ObjectPart> {
  let marker: string | undefined;
  do {
    const { ObjectParts: page } = await client.send(
      new GetObjectAttributesCommand({
        Bucket: bucket,
        Key: key,
        ObjectAttributes: ["ObjectParts"],
        MaxParts: 1000,
        PartNumberMarker: marker,
      }),
    );
    yield* page?.Parts ?? [];
    marker = page?.IsTruncated ? page.NextPartNumberMarker : undefined;
  } while (marker !== undefined);
}

async function sha256OfRange(path: string, start: number, length: number): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { start, end: start + length - 1 }))
    hash.update(chunk);
  return hash.digest("base64");
}

export async function putImmutableBody(
  client: S3Client,
  localPath: string,
  bucket: string,
  key: string,
  size: number,
  expectedSha256: string,
  options: ImmutableUploadOptions = {},
): Promise<void> {
  await sendFileBody(localPath, undefined, (body) =>
    client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: options.contentType,
        ServerSideEncryption: options.serverSideEncryption,
        ContentLength: size,
        Metadata: { sha256: expectedSha256 },
        ChecksumSHA256: Buffer.from(expectedSha256, "hex").toString("base64"),
        IfNoneMatch: "*",
      }),
    ),
  );
}

export type MultipartTarget = { Bucket: string; Key: string; UploadId: string };

/**
 * Creates a multipart upload, lets `sendParts` fill it, then completes it. A failure aborts the
 * upload so no parts linger; `sendParts` must settle every part before it rejects.
 */
export async function multipartUpload(
  client: S3Client,
  create: CreateMultipartUploadCommandInput & { Bucket: string; Key: string },
  sendParts: (target: MultipartTarget) => Promise<CompletedPart[]>,
  complete: { ifNoneMatch?: "*"; objectSize?: number } = {},
): Promise<void> {
  const created = await client.send(new CreateMultipartUploadCommand(create));
  const uri = formatS3Uri({ bucket: create.Bucket, key: create.Key });
  if (!created.UploadId) throw new Error(`[s3Transport] no multipart upload id for ${uri}`);
  const target = { Bucket: create.Bucket, Key: create.Key, UploadId: created.UploadId };
  try {
    const parts = await sendParts(target);
    await client.send(
      new CompleteMultipartUploadCommand({
        ...target,
        MultipartUpload: { Parts: parts },
        IfNoneMatch: complete.ifNoneMatch,
        MpuObjectSize: complete.objectSize,
      }),
    );
  } catch (error) {
    await client.send(new AbortMultipartUploadCommand(target)).catch((abortError: unknown) => {
      console.error(
        `[s3Transport] abort failed for ${uri}; parts remain until a lifecycle rule removes them`,
        abortError,
      );
    });
    throw error;
  }
}

// Hashes each part from disk in order, then streams it from disk, so memory stays flat; S3 checks
// each part's SHA-256. With
// `expectedSha256`, the object exists only if the whole file matches it and the key is free.
export async function uploadFileInParts(
  client: S3Client,
  localPath: string,
  size: number,
  create: CreateMultipartUploadCommandInput & { Bucket: string; Key: string },
  expectedSha256?: string,
  createOnly = false,
): Promise<void> {
  const partBytes = Math.max(limits.minPart, Math.ceil(size / MAX_PARTS));
  const sendParts = async (target: MultipartTarget): Promise<CompletedPart[]> => {
    const whole = createHash("sha256");
    const parts: Promise<CompletedPart>[] = [];
    const inFlight = new Set<Promise<void>>();
    let failure: { error: unknown } | undefined;
    try {
      for (let start = 0; start < size && !failure; start += partBytes) {
        if (inFlight.size >= FILE_PARTS_IN_FLIGHT) await Promise.race(inFlight);
        const range = { start, end: Math.min(start + partBytes, size) };
        const checksum = await hashRange(localPath, range, whole);
        const sent = sendFilePart(client, target, parts.length + 1, localPath, range, checksum);
        parts.push(sent);
        const slot: Promise<void> = sent.then(
          () => void inFlight.delete(slot),
          (error: unknown) => {
            failure ??= { error };
            inFlight.delete(slot);
          },
        );
        inFlight.add(slot);
      }
    } finally {
      await Promise.all(inFlight);
    }
    if (failure) throw failure.error;
    const actual = whole.digest("hex");
    if (expectedSha256 && actual !== expectedSha256) {
      const error = new Error(
        `[s3Transport] PLAN_ARTIFACT_DIGEST_MISMATCH: ${localPath} changed: expected ${expectedSha256}, read ${actual}`,
      );
      error.name = "PLAN_ARTIFACT_DIGEST_MISMATCH";
      throw error;
    }
    return Promise.all(parts);
  };
  await multipartUpload(
    client,
    {
      ...create,
      Metadata: expectedSha256 ? { sha256: expectedSha256 } : undefined,
      ChecksumAlgorithm: "SHA256",
    },
    sendParts,
    { ifNoneMatch: expectedSha256 || createOnly ? "*" : undefined, objectSize: size },
  );
}

type ByteRange = { start: number; end: number };

/** SHA-256 (base64) of `[start, end)` of the file, also fed to `whole`. */
async function hashRange(path: string, { start, end }: ByteRange, whole: Hash): Promise<string> {
  const part = createHash("sha256");
  let read = 0;
  for await (const chunk of createReadStream(path, { start, end: end - 1 })) {
    whole.update(chunk as Buffer);
    part.update(chunk as Buffer);
    read += (chunk as Buffer).length;
  }
  if (read !== end - start) throw new Error(`[s3Transport] ${path} shrank while uploading`);
  return part.digest("base64");
}

async function sendFilePart(
  client: S3Client,
  target: MultipartTarget,
  partNumber: number,
  path: string,
  { start, end }: ByteRange,
  checksum: string,
): Promise<CompletedPart> {
  const result = await sendFileBody(path, { start, end }, (body) =>
    client.send(
      new UploadPartCommand({
        ...target,
        PartNumber: partNumber,
        Body: body,
        ContentLength: end - start,
        ChecksumSHA256: checksum,
      }),
    ),
  );
  if (!result.ETag) throw new Error(`[s3Transport] part ${partNumber} returned no ETag`);
  return { ETag: result.ETag, PartNumber: partNumber, ChecksumSHA256: checksum };
}

// The SDK never retries a streamed body, so each attempt opens a fresh stream. Only a transient
// failure is retried: any other S3 answer (412, BadDigest) would repeat.
export async function sendFileBody<T>(
  path: string,
  range: ByteRange | undefined,
  send: (body: ReadStream) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const openedBeforeSend = openSync(path, "r");
    const body = createReadStream(path, {
      fd: openedBeforeSend,
      ...(range && { start: range.start, end: range.end - 1 }),
    });
    try {
      return await send(body);
    } catch (error) {
      if (attempt >= UPLOAD_ATTEMPTS || !isTransientS3Error(error)) throw error;
    } finally {
      body.destroy();
    }
  }
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

export function assertSha256(value: string): void {
  if (!/^[a-f0-9]{64}$/.test(value)) {
    throw new Error(
      `[s3Transport] expected lowercase SHA-256 digest, got ${JSON.stringify(value)}`,
    );
  }
}

export type ContentAddressedObjectState =
  | { state: "missing" | "conflict" }
  | { state: "matching"; lastModified?: Date };

export async function inspectContentAddressedObject(
  client: S3Client,
  bucket: string,
  key: string,
  expectedSize: number,
  expectedSha256: string,
): Promise<ContentAddressedObjectState> {
  try {
    const existing = await client.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: "ENABLED" }),
    );
    return existing.ContentLength === expectedSize &&
      existing.Metadata?.sha256 === expectedSha256 &&
      holdsDigest(existing, expectedSha256)
      ? { state: "matching", lastModified: existing.LastModified }
      : { state: "conflict" };
  } catch (error) {
    if (isS3NotFound(error)) return { state: "missing" };
    throw error;
  }
}

export function throwImmutableObjectConflict(uri: string): never {
  const error = new Error(
    `[s3Transport] PLAN_ARTIFACT_DIGEST_MISMATCH: immutable object ${uri} already exists with a different checksum, digest metadata or size`,
  );
  error.name = "PLAN_ARTIFACT_DIGEST_MISMATCH";
  throw error;
}

export function isS3NotFound(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const metadata = isRecord(error.$metadata) ? error.$metadata : undefined;
  return (
    error.name === "NotFound" || error.name === "NoSuchKey" || metadata?.httpStatusCode === 404
  );
}

export function isS3PreconditionFailed(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const metadata = isRecord(error.$metadata) ? error.$metadata : undefined;
  return error.name === "PreconditionFailed" || metadata?.httpStatusCode === 412;
}

// The AWS SDK's own transient codes; S3 sends RequestTimeout as HTTP 400.
const TRANSIENT_S3_ERRORS = new Set(["TimeoutError", "RequestTimeout", "RequestTimeoutException"]);

/** A dropped connection (no HTTP status), a timeout, throttling (429) or a 5xx. */
function isTransientS3Error(error: unknown): boolean {
  if (!isRecord(error)) return false;
  if (typeof error.name === "string" && TRANSIENT_S3_ERRORS.has(error.name)) return true;
  const status = isRecord(error.$metadata) ? error.$metadata.httpStatusCode : undefined;
  return typeof status !== "number" || status === 429 || status >= 500;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The single-request upload limit in force (S3's, unless a test lowered it). */
export function singlePutLimit(): number {
  return limits.singlePut;
}
