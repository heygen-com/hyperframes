/**
 * Thin S3 transport for the Lambda handler.
 *
 * The OSS distributed primitives are pure functions over local file paths;
 * the Lambda handler bridges S3 ↔ Lambda's `/tmp` filesystem on each
 * invocation. Functions here are intentionally narrow: parse a URI, download
 * an object to a local path, upload a path/directory, tar-extract a planDir,
 * tar-pack a planDir back out.
 *
 * Tar (not zip) for planDir transit:
 *   - planDirs can hold links: hard links are unpacked as separate copies,
 *     and symbolic links are left out, since they could point anywhere on
 *     the machine.
 *   - We use the `tar` npm package (pure JS over `node:zlib`) — AWS
 *     Lambda's `nodejs:22` base image ships neither `tar` nor `unzip` in
 *     `/usr/bin`, so a system-binary tar would ENOENT in the actual
 *     deployment.
 */

import {
  createWriteStream,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  constants as fsConstants,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  type CompletedPart,
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
  UploadPartCopyCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  assertSha256,
  holdsDigest,
  inspectContentAddressedObject,
  isS3NotFound,
  isS3PreconditionFailed,
  multipartUpload,
  parseS3Uri,
  putImmutableBody,
  putImmutableFile,
  sendFileBody,
  sha256File,
  singlePutLimit,
  throwImmutableObjectConflict,
  uploadFileInParts,
} from "@hyperframes/producer/s3";
import * as tar from "tar";
import {
  CONTENT_STORE_REFRESH_AFTER_DAYS,
  audioSidecarUri,
  probeFactsUri,
  contentStoreUri,
} from "./contentStore.js";

export {
  _setUploadLimitsForTests,
  formatS3Uri,
  isS3NotFound,
  isS3PreconditionFailed,
  MAX_SINGLE_PUT_BYTES,
  multipartUpload,
  type MultipartTarget,
  parseS3Uri,
  type S3Location,
  sha256File,
} from "@hyperframes/producer/s3";

/** Stream an S3 object to a local file path. Throws if the body is missing. */
export async function downloadS3ObjectToFile(
  client: S3Client,
  uri: string,
  destPath: string,
): Promise<void> {
  const { bucket, key } = parseS3Uri(uri);
  const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const body = response.Body as NodeJS.ReadableStream | undefined;
  if (!body) {
    throw new Error(`[s3Transport] s3 GetObject returned empty body for ${uri}`);
  }
  mkdirSync(dirname(destPath), { recursive: true });
  await pipeline(body, createWriteStream(destPath));
}

/** Download and verify an immutable plan-v2 artifact before materialization. */
export async function downloadS3ObjectToFileVerified(
  client: S3Client,
  uri: string,
  destPath: string,
  expectedSha256: string,
): Promise<void> {
  assertSha256(expectedSha256);
  await downloadS3ObjectToFile(client, uri, destPath);
  const actual = await sha256File(destPath);
  if (actual !== expectedSha256) {
    rmSync(destPath, { force: true });
    const error = new Error(
      `[s3Transport] PLAN_ARTIFACT_DIGEST_MISMATCH: ${uri} expected ${expectedSha256}, got ${actual}`,
    );
    error.name = "PLAN_ARTIFACT_DIGEST_MISMATCH";
    throw error;
  }
}

/**
 * Pre-sign a GET for a plan-v2 artifact, after S3 attests the object's stored
 * SHA-256 and size are the ones the manifest pins.
 */
export async function presignVerifiedS3GetUrl(
  client: S3Client,
  uri: string,
  expectedSha256: string,
  expectedSize: number,
  expiresInSeconds: number,
): Promise<string> {
  assertSha256(expectedSha256);
  const { bucket, key } = parseS3Uri(uri);
  const head = await client.send(
    new HeadObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: "ENABLED" }),
  );
  if (!holdsDigest(head, expectedSha256) || head.ContentLength !== expectedSize) {
    const error = new Error(
      `[s3Transport] PLAN_ARTIFACT_DIGEST_MISMATCH: ${uri} expected ${expectedSha256} (${expectedSize} bytes), S3 holds checksum ${String(head.ChecksumSHA256)} (${String(head.ContentLength)} bytes)`,
    );
    error.name = "PLAN_ARTIFACT_DIGEST_MISMATCH";
    throw error;
  }
  return getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), {
    expiresIn: expiresInSeconds,
  });
}

/** Upload a local file to an S3 URI, streamed: one PutObject up to S3's 5 GB cap, multipart above. */
export async function uploadFileToS3(
  client: S3Client,
  localPath: string,
  uri: string,
  contentType?: string,
  { createOnly = false }: { createOnly?: boolean } = {},
): Promise<void> {
  if (!existsSync(localPath)) {
    throw new Error(`[s3Transport] upload source missing: ${localPath}`);
  }
  const { bucket, key } = parseS3Uri(uri);
  const size = statSync(localPath).size;
  if (size > singlePutLimit()) {
    const create = { Bucket: bucket, Key: key, ContentType: contentType };
    await uploadFileInParts(client, localPath, size, create, undefined, createOnly);
    return;
  }
  await sendFileBody(localPath, undefined, (body) =>
    client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        ContentLength: size,
        IfNoneMatch: createOnly ? "*" : undefined,
      }),
    ),
  );
}

/**
 * Upload one content-addressed plan-v2 artifact exactly once; S3 verifies the bytes against
 * `ChecksumSHA256`. An existing object is reused only when its digest metadata and length agree,
 * and a conflicting one is never overwritten, since a chunk may already be reading that plan.
 */
export async function uploadContentAddressedFileToS3(
  client: S3Client,
  localPath: string,
  uri: string,
  expectedSha256: string,
  contentType?: string,
): Promise<"uploaded" | "reused"> {
  return (await putImmutableFile(client, localPath, uri, expectedSha256, { contentType })).outcome;
}

export async function mapConcurrent<T>(
  values: readonly T[],
  concurrency: number,
  fn: (value: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < values.length) {
      const index = cursor++;
      await fn(values[index]!);
    }
  }
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(concurrency, values.length) }, () => worker()),
  );
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  // Do not reject while sibling workers may still be writing into invocation
  // scratch. The caller removes that directory in `finally`; draining the pool
  // first prevents late S3 streams from racing cleanup after another GET fails.
  if (failure) throw failure.reason;
}

/** Put a file into the shared content store once; reusing an aging object restarts its expiry. */
export async function putContentStoreFile(
  client: S3Client,
  localPath: string,
  bucket: string,
  sha256: string,
): Promise<"uploaded" | "reused"> {
  const uri = contentStoreUri(bucket, sha256);
  const { outcome, lastModified, size } = await putImmutableFile(client, localPath, uri, sha256);
  if (lastModified) await refreshAgingObject(client, uri, sha256, lastModified, size ?? 0);
  return outcome;
}

export async function putAudioSidecar(
  client: S3Client,
  localPath: string,
  bucket: string,
  sha256: string,
): Promise<"uploaded" | "reused"> {
  const uri = audioSidecarUri(bucket, sha256);
  if (await s3ObjectExists(client, uri)) return "reused";
  const { key } = parseS3Uri(uri);
  const size = statSync(localPath).size;
  const own = await sha256File(localPath);
  try {
    if (size > singlePutLimit()) {
      await uploadFileInParts(client, localPath, size, { Bucket: bucket, Key: key }, own);
    } else {
      await putImmutableBody(client, localPath, bucket, key, size, own, {
        contentType: "audio/mp4",
      });
    }
  } catch (error) {
    if (!isS3PreconditionFailed(error)) throw error;
    return "reused";
  }
  return "uploaded";
}

/** Confirm an object the caller never uploaded is in the content store, restarting an aging one. */
export async function ensureContentStoreObject(
  client: S3Client,
  bucket: string,
  sha256: string,
  sizeBytes: number,
): Promise<void> {
  const uri = contentStoreUri(bucket, sha256);
  const { key } = parseS3Uri(uri);
  const existing = await inspectContentAddressedObject(client, bucket, key, sizeBytes, sha256);
  if (existing.state === "matching") {
    if (existing.lastModified) {
      await refreshAgingObject(client, uri, sha256, existing.lastModified, sizeBytes);
    }
    return;
  }
  if (existing.state === "conflict") throwImmutableObjectConflict(uri);
  const error = new Error(
    `[s3Transport] PLAN_ARTIFACT_MISSING: ${uri} is not in the content store`,
  );
  error.name = "PLAN_ARTIFACT_MISSING";
  throw error;
}

export async function presignS3GetUrl(
  client: S3Client,
  uri: string,
  expiresInSeconds: number,
): Promise<string> {
  const { bucket, key } = parseS3Uri(uri);
  return getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), {
    expiresIn: expiresInSeconds,
  });
}

// S3 lifecycle expiry counts from the last write, not the last read, so reuse has to write.
async function refreshAgingObject(
  client: S3Client,
  uri: string,
  sha256: string,
  lastModified: Date,
  size: number,
): Promise<void> {
  const { bucket, key } = parseS3Uri(uri);
  const ageMs = Date.now() - lastModified.getTime();
  if (ageMs < CONTENT_STORE_REFRESH_AFTER_DAYS * 86_400_000) return;
  if (size > singlePutLimit()) {
    const create = {
      Bucket: bucket,
      Key: key,
      Metadata: { sha256 },
      ChecksumAlgorithm: "SHA256" as const,
    };
    await multipartUpload(client, create, async (target) => {
      // ponytail: serial copies (a 6 GB object is two parts); parallel if refresh time matters.
      const parts: CompletedPart[] = [];
      for (let start = 0; start < size; start += singlePutLimit()) {
        const end = Math.min(start + singlePutLimit(), size);
        const PartNumber = parts.length + 1;
        const { CopyPartResult } = await client.send(
          new UploadPartCopyCommand({
            ...target,
            PartNumber,
            CopySource: `${bucket}/${key}`,
            CopySourceRange: `bytes=${start}-${end - 1}`,
          }),
        );
        if (!CopyPartResult?.ETag)
          throw new Error(`[s3Transport] copy part ${PartNumber} of ${uri} returned no ETag`);
        parts.push({
          ETag: CopyPartResult.ETag,
          PartNumber,
          ChecksumSHA256: CopyPartResult.ChecksumSHA256,
        });
      }
      return parts;
    });
    return;
  }
  await client.send(
    new CopyObjectCommand({
      Bucket: bucket,
      Key: key,
      CopySource: `${bucket}/${key}`,
      MetadataDirective: "REPLACE",
      Metadata: { sha256 },
      ChecksumAlgorithm: "SHA256",
    }),
  );
}

export async function s3ObjectExists(client: S3Client, uri: string): Promise<boolean> {
  const { bucket, key } = parseS3Uri(uri);
  try {
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (error) {
    if (isS3NotFound(error)) return false;
    throw error;
  }
}

/**
 * Pack a directory into a `.tar.gz` at `destTarball`. Uses the `tar` npm
 * package (pure JS over `node:zlib`) rather than spawning a system tar
 * binary — the AWS Lambda Node 22 base image ships a minimal set of
 * userland tools and does NOT include `tar` in `/usr/bin`.
 */
export async function tarDirectory(
  sourceDir: string,
  destTarball: string,
  files?: string[],
): Promise<void> {
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new Error(`[s3Transport] tar source must be an existing directory: ${sourceDir}`);
  }
  mkdirSync(dirname(destTarball), { recursive: true });
  // `files` (relative to `sourceDir`) packs exactly those paths, with symlinks followed.
  await tar.create(
    { gzip: true, file: destTarball, cwd: sourceDir, follow: files !== undefined },
    files ?? ["."],
  );
}

// Symbolic links could point anywhere on this machine; hard links are unpacked, then made copies.
const UNPACKED_ENTRY_TYPES: ReadonlySet<string> = new Set([
  "File",
  "OldFile",
  "ContiguousFile",
  "Directory",
  "Link",
]);

const UNPACK_LIMIT_ENV = "HYPERFRAMES_MAX_PROJECT_UNPACK_BYTES";

/** The most bytes a project archive may unpack to: the env override, else the free space where it lands. */
function unpackLimit(destDir: string): number {
  const set = process.env[UNPACK_LIMIT_ENV];
  if (!set) {
    const { bavail, bsize } = statfsSync(destDir);
    return bavail * bsize;
  }
  const bytes = Number(set);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    throw new Error(
      `[s3Transport] ${UNPACK_LIMIT_ENV} must be a whole number of bytes above 0, got "${set}"`,
    );
  }
  return bytes;
}

const ARCHIVE_WARN_LINES = 20;
const ARCHIVE_NAME_CHARS = 200;
// System errors that mean this machine cannot write the project, so no later step can succeed.
const CANNOT_WRITE_CODES: ReadonlySet<string> = new Set([
  "ENOSPC",
  "EDQUOT",
  "EIO",
  "EROFS",
  "EFBIG",
  "EMFILE",
  "ENFILE",
]);

const archiveName = (name: string): string =>
  JSON.stringify(name.length > ARCHIVE_NAME_CHARS ? `${name.slice(0, ARCHIVE_NAME_CHARS)}…` : name);

/** What one unpack leaves out, logged up to a limit, and the first write this machine could not make. */
export function archiveWarnings() {
  let lines = 0;
  let cannotWrite: Error | undefined;
  const note = (line: string): void => {
    lines += 1;
    if (lines <= ARCHIVE_WARN_LINES) console.warn(`[s3Transport] ${line}`);
  };
  return {
    leftOut: (name: string, type: string): void =>
      note(`archive entry ${archiveName(name)} left out: ${type}`),
    onwarn: (code: string, message: string, data: Record<string, unknown>): void => {
      const name = (data.entry as { path?: string } | undefined)?.path;
      note(
        name === undefined
          ? `archive: ${message} (${code})`
          : `archive entry ${archiveName(name)}: ${message} (${code})`,
      );
      if (typeof data.code === "string" && CANNOT_WRITE_CODES.has(data.code)) {
        cannotWrite ??= new Error(`[s3Transport] could not write the project: ${message}`);
      }
    },
    finish: (): void => {
      if (lines > ARCHIVE_WARN_LINES)
        console.warn(`[s3Transport] and ${lines - ARCHIVE_WARN_LINES} more archive warnings`);
      if (cannotWrite) throw cannotWrite;
    },
  };
}

function hardLinkedFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) hardLinkedFiles(path, found);
    else if (entry.isFile() && lstatSync(path).nlink > 1) found.push(path);
  }
  return found;
}

function copyHardLinkedFiles(destDir: string): void {
  for (const path of hardLinkedFiles(destDir)) {
    if (lstatSync(path).nlink === 1) continue;
    const copy = join(dirname(path), `.unlink-${randomUUID()}`);
    try {
      copyFileSync(path, copy, fsConstants.COPYFILE_EXCL);
      renameSync(copy, path);
    } catch (err) {
      try {
        rmSync(copy, { force: true });
      } catch {
        // Report the copy failure, not a failed cleanup.
      }
      throw err;
    }
  }
}

/**
 * Extract a `.tar.gz` produced by {@link tarDirectory} into `destDir`.
 * The directory is created (or cleared) before extraction so a retried
 * invocation doesn't observe stale files from a prior run on the same
 * warm Lambda container.
 */
export async function untarDirectory(tarballPath: string, destDir: string): Promise<void> {
  if (!existsSync(tarballPath)) {
    throw new Error(`[s3Transport] tarball missing: ${tarballPath}`);
  }
  // Wipe target so the warm container's prior planDir doesn't bleed into
  // the new invocation. Lambda re-uses /tmp across invocations on the same
  // container.
  if (existsSync(destDir)) {
    rmSync(destDir, { recursive: true, force: true });
  }
  mkdirSync(destDir, { recursive: true });
  const limit = unpackLimit(destDir);
  let unpacked = 0;
  let sawHardLink = false;
  const warnings = archiveWarnings();
  await tar.extract({
    file: tarballPath,
    cwd: destDir,
    filter: (name, entry) => {
      if (!("type" in entry)) return false;
      if (!UNPACKED_ENTRY_TYPES.has(entry.type)) {
        warnings.leftOut(name, entry.type);
        return false;
      }
      sawHardLink ||= entry.type === "Link";
      unpacked += entry.size;
      if (unpacked > limit) {
        throw new Error(
          `[s3Transport] project archive unpacks past ${limit} bytes (${unpacked} so far); set ${UNPACK_LIMIT_ENV} to raise it`,
        );
      }
      return true;
    },
    maxDecompressionRatio: Infinity,
    onwarn: warnings.onwarn,
  });
  warnings.finish();
  if (sawHardLink) copyHardLinkedFiles(destDir);
}

export async function putProbeFacts(
  client: S3Client,
  localPath: string,
  bucket: string,
  sha256: string,
): Promise<"uploaded" | "reused"> {
  const uri = probeFactsUri(bucket, sha256);
  if (await s3ObjectExists(client, uri)) return "reused";
  const { key } = parseS3Uri(uri);
  const size = statSync(localPath).size;
  try {
    await putImmutableBody(client, localPath, bucket, key, size, await sha256File(localPath), {
      contentType: "application/json",
    });
  } catch (error) {
    if (!isS3PreconditionFailed(error)) throw error;
    return "reused";
  }
  return "uploaded";
}
