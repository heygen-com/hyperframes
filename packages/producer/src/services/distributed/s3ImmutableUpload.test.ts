import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _setUploadLimitsForTests, putImmutableFile } from "./s3ImmutableUpload.js";

type Sent = { command: string; input: Record<string, unknown> };

function fakeS3(existing?: Record<string, unknown>): { client: S3Client; sent: Sent[] } {
  const sent: Sent[] = [];
  const send = async (command: {
    constructor: { name: string };
    input: Record<string, unknown>;
  }) => {
    const name = command.constructor.name;
    sent.push({ command: name, input: command.input });
    const body = command.input.Body as AsyncIterable<Buffer> | undefined;
    if (body) for await (const _chunk of body) void _chunk;
    if (name === "HeadObjectCommand") {
      if (existing) return existing;
      throw Object.assign(new Error("missing"), { name: "NotFound" });
    }
    if (name === "CreateMultipartUploadCommand") return { UploadId: "upload-1" };
    if (name === "UploadPartCommand") return { ETag: `etag-${String(command.input.PartNumber)}` };
    return {};
  };
  return { client: { send } as unknown as S3Client, sent };
}

describe("putImmutableFile", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-s3-immutable-"));
    _setUploadLimitsForTests({ singlePut: 1024, minPart: 512 });
  });
  afterEach(() => {
    _setUploadLimitsForTests(null);
    rmSync(dir, { recursive: true, force: true });
  });

  function file(bytes: number): { path: string; sha256: string } {
    const path = join(dir, `artifact-${bytes}`);
    const data = Buffer.alloc(bytes, 7);
    writeFileSync(path, data);
    return { path, sha256: createHash("sha256").update(data).digest("hex") };
  }

  it("sends a file over the single-request limit in checksummed parts, encrypted and create-only", async () => {
    const { client, sent } = fakeS3();
    const { path, sha256 } = file(2000);
    const result = await putImmutableFile(client, path, "s3://render/plan/a", sha256, {
      contentType: "video/mp4",
      serverSideEncryption: "AES256",
    });
    expect(result.outcome).toBe("uploaded");
    const create = sent.find((s) => s.command === "CreateMultipartUploadCommand")?.input;
    expect(create).toMatchObject({
      Bucket: "render",
      Key: "plan/a",
      ContentType: "video/mp4",
      ServerSideEncryption: "AES256",
      ChecksumAlgorithm: "SHA256",
      Metadata: { sha256 },
    });
    const parts = sent.filter((s) => s.command === "UploadPartCommand");
    expect(parts.map((p) => p.input.ContentLength)).toEqual([512, 512, 512, 464]);
    expect(parts.every((p) => typeof p.input.ChecksumSHA256 === "string")).toBe(true);
    const complete = sent.find((s) => s.command === "CompleteMultipartUploadCommand")?.input;
    expect(complete).toMatchObject({ IfNoneMatch: "*", MpuObjectSize: 2000 });
    expect(sent.some((s) => s.command === "PutObjectCommand")).toBe(false);
  });

  it("does not reuse an object whose digest metadata matches but whose S3 checksum does not", async () => {
    const { path, sha256 } = file(100);
    const { client, sent } = fakeS3({
      ContentLength: 100,
      Metadata: { sha256 },
      ChecksumSHA256: createHash("sha256").update("other bytes").digest("base64"),
    });
    await expect(putImmutableFile(client, path, "s3://render/plan/c", sha256)).rejects.toThrow(
      /PLAN_ARTIFACT_DIGEST_MISMATCH/,
    );
    expect(sent.map((s) => s.command)).toEqual(["HeadObjectCommand"]);
  });

  it.each([
    ["a full-object checksum", { ChecksumSHA256: "c29tZS1wYXJ0cw==", ChecksumType: "FULL_OBJECT" }],
    ["no checksum", {}],
  ])("does not reuse an object past the single-put limit with %s", async (_, checksum) => {
    const large = file(2000);
    const { client } = fakeS3({
      ContentLength: 2000,
      Metadata: { sha256: large.sha256 },
      ...checksum,
    });
    await expect(
      putImmutableFile(client, large.path, "s3://render/plan/f", large.sha256),
    ).rejects.toThrow(/PLAN_ARTIFACT_DIGEST_MISMATCH/);
  });

  it("reuses an object S3 attests: its own SHA-256, or a multipart upload whose digest was checked", async () => {
    const small = file(100);
    const single = fakeS3({
      ContentLength: 100,
      Metadata: { sha256: small.sha256 },
      ChecksumSHA256: Buffer.from(small.sha256, "hex").toString("base64"),
    });
    expect(
      (await putImmutableFile(single.client, small.path, "s3://render/plan/d", small.sha256))
        .outcome,
    ).toBe("reused");
    const large = file(2000);
    const parts = fakeS3({
      ContentLength: 2000,
      Metadata: { sha256: large.sha256 },
      ChecksumSHA256: "c29tZS1wYXJ0cw==-4",
      ChecksumType: "COMPOSITE",
    });
    expect(
      (await putImmutableFile(parts.client, large.path, "s3://render/plan/e", large.sha256))
        .outcome,
    ).toBe("reused");
    expect([...single.sent, ...parts.sent].every((s) => s.command === "HeadObjectCommand")).toBe(
      true,
    );
  });

  it("sends a file within the limit as one encrypted, create-only, checksummed put", async () => {
    const { client, sent } = fakeS3();
    const { path, sha256 } = file(100);
    await putImmutableFile(client, path, "s3://render/plan/b", sha256, {
      serverSideEncryption: "AES256",
    });
    const put = sent.find((s) => s.command === "PutObjectCommand")?.input;
    expect(put).toMatchObject({
      Key: "plan/b",
      ServerSideEncryption: "AES256",
      IfNoneMatch: "*",
      Metadata: { sha256 },
      ChecksumSHA256: Buffer.from(sha256, "hex").toString("base64"),
    });
    expect(sent.some((s) => s.command === "CreateMultipartUploadCommand")).toBe(false);
  });
});
