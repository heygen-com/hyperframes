import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GetObjectCommand, HeadObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { uploadContentAddressedFileToS3 } from "@hyperframes/aws-lambda";
import { type FilesystemBackedFakeS3, startFakeS3 } from "./regression-harness-lambda-local.js";

describe("lambda-local fake S3", () => {
  const roots: string[] = [];
  let fake: FilesystemBackedFakeS3 | undefined;
  afterEach(async () => {
    await fake?.close();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  // A chunk reads a deferred video through a URL presigned only after S3 attests its checksum.
  it("attests a content-addressed upload's checksum and serves it by range from a presigned URL", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-fake-s3-"));
    roots.push(root);
    const bytes = Buffer.from("0123456789abcdef");
    const source = join(root, "source.bin");
    writeFileSync(source, bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    fake = await startFakeS3(join(root, "s3"));
    const s3 = fake as unknown as S3Client;
    const target = { Bucket: "harness-lambda-local", Key: `cas/sha256/${sha256}` };

    await uploadContentAddressedFileToS3(s3, source, `s3://${target.Bucket}/${target.Key}`, sha256);

    const head = await s3.send(new HeadObjectCommand({ ...target, ChecksumMode: "ENABLED" }));
    expect(head.ChecksumSHA256).toBe(Buffer.from(sha256, "hex").toString("base64"));
    const url = await getSignedUrl(s3, new GetObjectCommand(target), { expiresIn: 60 });
    const ranged = await fetch(url, { headers: { Range: "bytes=4-9" } });
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe("456789");
    const pastEnd = await fetch(url, { headers: { Range: "bytes=99-" } });
    expect(pastEnd.status).toBe(416);
  });
});
