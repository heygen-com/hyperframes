import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const probeMediaProfileMock = vi.hoisted(() => vi.fn());

vi.mock("@hyperframes/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hyperframes/engine")>();
  return {
    ...actual,
    probeMediaProfile: probeMediaProfileMock,
  };
});

import {
  ASSET_MEDIA_TYPE_MISMATCH,
  preflightCompositionAssetMediaTypes,
} from "./assetMediaType.js";

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i] ?? 0;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: number[]): Buffer {
  const body = Buffer.from(data);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, "ascii"), body])), 0);
  return Buffer.concat([head, body, crc]);
}

function minimalValidPng(): Buffer {
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]),
    pngChunk("IDAT", [0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01]),
    pngChunk("IEND", []),
  ]);
}

function minimalValidBmp(): Buffer {
  const bmp = Buffer.alloc(30);
  bmp.write("BM", 0, "ascii");
  bmp.writeUInt32LE(30, 2);
  bmp.writeUInt32LE(26, 10);
  return bmp;
}

describe("preflightCompositionAssetMediaTypes fast still-image verification", () => {
  const dirs: string[] = [];
  afterEach(() => {
    probeMediaProfileMock.mockReset();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("verifies PNG, JPEG, WebP, GIF, and BMP images without invoking probeMediaProfile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-fast-preflight-"));
    dirs.push(dir);
    writeFileSync(join(dir, "a.png"), minimalValidPng());
    writeFileSync(
      join(dir, "b.jpg"),
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]),
    );
    writeFileSync(
      join(dir, "c.webp"),
      Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 \x04\x00\x00\x00abcd"),
    );
    writeFileSync(
      join(dir, "d.gif"),
      Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0, 0x3b]),
    );
    writeFileSync(join(dir, "e.bmp"), minimalValidBmp());

    await expect(
      preflightCompositionAssetMediaTypes({
        projectDir: dir,
        compiledDir: dir,
        composition: {
          videos: [],
          audios: [],
          images: [
            { id: "i1", src: "a.png", start: 0, end: 1 },
            { id: "i2", src: "b.jpg", start: 0, end: 1 },
            { id: "i3", src: "c.webp", start: 0, end: 1 },
            { id: "i4", src: "d.gif", start: 0, end: 1 },
            { id: "i5", src: "e.bmp", start: 0, end: 1 },
          ],
        },
      }),
    ).resolves.toBeUndefined();

    expect(probeMediaProfileMock).not.toHaveBeenCalled();
  });

  it("rejects valid and truncated PNGs under a video element without invoking probeMediaProfile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-fast-preflight-vid-"));
    dirs.push(dir);
    const png = minimalValidPng();
    writeFileSync(join(dir, "still.png"), png);
    writeFileSync(join(dir, "cut.png"), png.subarray(0, png.length - 12));

    await expect(
      preflightCompositionAssetMediaTypes({
        projectDir: dir,
        compiledDir: dir,
        composition: {
          videos: [
            {
              id: "v1",
              src: "still.png",
              start: 0,
              end: 1,
              mediaStart: 0,
              loop: false,
              hasAudio: false,
            },
          ],
          audios: [],
          images: [],
        },
      }),
    ).rejects.toMatchObject({
      code: ASSET_MEDIA_TYPE_MISMATCH,
      mismatches: [expect.objectContaining({ expected: "video", detected: "image" })],
    });

    await expect(
      preflightCompositionAssetMediaTypes({
        projectDir: dir,
        compiledDir: dir,
        composition: {
          videos: [
            {
              id: "v2",
              src: "cut.png",
              start: 0,
              end: 1,
              mediaStart: 0,
              loop: false,
              hasAudio: false,
            },
          ],
          audios: [],
          images: [],
        },
      }),
    ).rejects.toMatchObject({
      code: ASSET_MEDIA_TYPE_MISMATCH,
      mismatches: [expect.objectContaining({ expected: "video", detected: "image" })],
    });

    expect(probeMediaProfileMock).not.toHaveBeenCalled();
  });

  it("falls back to probeMediaProfile for non-still media and truncated JPEG files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-fast-preflight-fb-"));
    dirs.push(dir);
    writeFileSync(
      join(dir, "clip.mp4"),
      Buffer.from("\x00\x00\x00\x18ftypisom\x00\x00\x00\x00isom"),
    );
    writeFileSync(
      join(dir, "bad.jpg"),
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x00, 0x00]),
    );
    probeMediaProfileMock.mockImplementation(async (filePath: string) => {
      if (filePath.endsWith("clip.mp4")) {
        return { hasVideoStream: true, hasAudioStream: false, visualKind: "moving" };
      }
      throw new Error("invalid jpeg");
    });

    await expect(
      preflightCompositionAssetMediaTypes({
        projectDir: dir,
        compiledDir: dir,
        composition: {
          videos: [
            {
              id: "v1",
              src: "clip.mp4",
              start: 0,
              end: 1,
              mediaStart: 0,
              loop: false,
              hasAudio: false,
            },
          ],
          audios: [],
          images: [{ id: "i1", src: "bad.jpg", start: 0, end: 1 }],
        },
      }),
    ).resolves.toBeUndefined();

    expect(probeMediaProfileMock).toHaveBeenCalledTimes(2);
  });
});
