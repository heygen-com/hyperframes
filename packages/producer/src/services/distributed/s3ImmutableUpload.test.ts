import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { S3Client } from "@aws-sdk/client-s3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { _setUploadLimitsForTests, putImmutableFile } from "./s3ImmutableUpload.js";

type Sent = { command: string; input: Record<string, unknown> };

type Part = { Size: number; ChecksumSHA256?: string };

function partsPage(parts: Part[], marker: unknown) {
  const from = Number(marker ?? 0);
  const more = from + 2 < parts.length;
  return {
    ObjectParts: {
      Parts: parts.slice(from, from + 2),
      IsTruncated: more,
      NextPartNumberMarker: more ? String(from + 2) : undefined,
    },
  };
}

function fakeS3(
  existing?: Record<string, unknown>,
  parts: Part[] = [],
): { client: S3Client; sent: Sent[] } {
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
    if (name === "GetObjectAttributesCommand")
      return partsPage(parts, command.input.PartNumberMarker);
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
    const data = Buffer.from(Array.from({ length: bytes }, (_, i) => i % 251));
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

  function composite(sha256: string): Record<string, unknown> {
    return {
      ContentLength: 2000,
      Metadata: { sha256 },
      ChecksumSHA256: "c29tZS1wYXJ0cw==-4",
      ChecksumType: "COMPOSITE",
    };
  }

  function partsOf(path: string, partBytes: number): Part[] {
    const data = readFileSync(path);
    const parts: Part[] = [];
    for (let at = 0; at < data.length; at += partBytes) {
      const bytes = data.subarray(at, at + partBytes);
      parts.push({
        Size: bytes.length,
        ChecksumSHA256: createHash("sha256").update(bytes).digest("base64"),
      });
    }
    return parts;
  }

  it.each([
    [
      "one part's bytes differ",
      (parts: Part[]) => parts.with(2, { ...parts[2]!, ChecksumSHA256: parts[0]!.ChecksumSHA256 }),
    ],
    ["a part has no checksum", (parts: Part[]) => parts.with(1, { Size: parts[1]!.Size })],
    ["the parts stop short of the file", (parts: Part[]) => parts.slice(0, 3)],
  ])(
    "does not reuse a multipart object whose recorded digest matches when %s",
    async (_, change) => {
      const large = file(2000);
      const { client, sent } = fakeS3(composite(large.sha256), change(partsOf(large.path, 512)));
      await expect(
        putImmutableFile(client, large.path, "s3://render/plan/g", large.sha256),
      ).rejects.toThrow(/PLAN_ARTIFACT_DIGEST_MISMATCH/);
      expect(
        sent.some((s) => s.command === "PutObjectCommand" || s.command === "UploadPartCommand"),
      ).toBe(false);
    },
  );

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
    const parts = fakeS3(composite(large.sha256), partsOf(large.path, 512));
    expect(
      (await putImmutableFile(parts.client, large.path, "s3://render/plan/e", large.sha256))
        .outcome,
    ).toBe("reused");
    expect(parts.sent.filter((s) => s.command === "GetObjectAttributesCommand")).toHaveLength(2);
    expect([...single.sent, ...parts.sent].every((s) => s.command !== "PutObjectCommand")).toBe(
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
