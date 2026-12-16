import { describe, expect, it } from "bun:test";
import { uploadUnderNewChunkKey } from "./chunkObjectKeys.js";

const target = { prefix: "s3://b/renders/r1/", chunkIndex: 3, format: "mp4" as const };
const taken = Object.assign(new Error("exists"), { taken: true });
const isTaken = (error: unknown) => (error as { taken?: boolean }).taken === true;

describe("uploadUnderNewChunkKey", () => {
  it("draws a new key when the first is taken, and names the key it wrote", async () => {
    const tried: string[] = [];
    const written = await uploadUnderNewChunkKey(
      target,
      async (uri) => {
        tried.push(uri);
        if (tried.length === 1) throw taken;
      },
      isTaken,
    );
    expect(tried).toHaveLength(2);
    expect(written.uri).toBe(tried[1]!);
    expect(written.uri).toBe(`s3://b/renders/r1/chunks/0003-${written.attempt}.mp4`);
  });

  it("does not draw again for any other upload error", async () => {
    let tries = 0;
    const failure = new Error("network down");
    await expect(
      uploadUnderNewChunkKey(
        target,
        async () => {
          tries++;
          throw failure;
        },
        isTaken,
      ),
    ).rejects.toBe(failure);
    expect(tries).toBe(1);
  });

  it("gives up after three taken keys in a row", async () => {
    let tries = 0;
    await expect(
      uploadUnderNewChunkKey(
        target,
        async () => {
          tries++;
          throw taken;
        },
        isTaken,
      ),
    ).rejects.toBe(taken);
    expect(tries).toBe(3);
  });
});
