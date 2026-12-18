import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createStillImageTracker,
  decodedFrameCountFromBytes,
  probeImageBytesStillness,
  sniffImageMimeType,
} from "./imageStillness";

function ascii(text: string): number[] {
  return [...text].map((ch) => ch.charCodeAt(0));
}

function u32BE(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function u32LE(n: number): number[] {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}

function pngChunk(type: string, data: number[]): number[] {
  return [...u32BE(data.length), ...ascii(type), ...data, 0, 0, 0, 0];
}

function makePng(options: { acTLFrames?: number } = {}): Uint8Array {
  const ihdr = pngChunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  const actl =
    options.acTLFrames !== undefined
      ? pngChunk("acTL", [...u32BE(options.acTLFrames), ...u32BE(0)])
      : [];
  const idat = pngChunk("IDAT", [0]);
  const iend = pngChunk("IEND", []);
  return Uint8Array.from([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...ihdr,
    ...actl,
    ...idat,
    ...iend,
  ]);
}

function makeWebp(chunks: Array<{ fourCC: string; data: number[] }>): Uint8Array {
  const body: number[] = [...ascii("WEBP")];
  for (const chunk of chunks) {
    body.push(...ascii(chunk.fourCC), ...u32LE(chunk.data.length), ...chunk.data);
    if (chunk.data.length % 2 === 1) body.push(0);
  }
  return Uint8Array.from([...ascii("RIFF"), ...u32LE(body.length), ...body]);
}

function makeGif(frameCount: number): Uint8Array {
  const bytes: number[] = [...ascii("GIF89a"), 1, 0, 1, 0, 0x00, 0, 0];
  for (let i = 0; i < frameCount; i++) {
    bytes.push(0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00, 0x02, 0x02, 0x44, 0x01, 0x00);
  }
  bytes.push(0x3b);
  return Uint8Array.from(bytes);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("imageStillness", () => {
  it("sniffs MIME types and frame counts from image bytes, never URLs", () => {
    const stillPng = makePng();
    const apng = makePng({ acTLFrames: 3 });
    const staticWebp = makeWebp([{ fourCC: "VP8L", data: [0x2f, 0, 0, 0] }]);
    const animatedWebp = makeWebp([
      { fourCC: "VP8X", data: [0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      { fourCC: "ANIM", data: [0, 0, 0, 0, 0, 0] },
      { fourCC: "ANMF", data: new Array(16).fill(0) },
      { fourCC: "ANMF", data: new Array(16).fill(0) },
    ]);
    const stillGif = makeGif(1);
    const animatedGif = makeGif(2);
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

    expect(sniffImageMimeType(stillPng)).toBe("image/png");
    expect(decodedFrameCountFromBytes(stillPng)).toBe(1);
    expect(decodedFrameCountFromBytes(apng)).toBe(3);

    expect(sniffImageMimeType(staticWebp)).toBe("image/webp");
    expect(decodedFrameCountFromBytes(staticWebp)).toBe(1);
    expect(decodedFrameCountFromBytes(animatedWebp)).toBe(2);

    expect(sniffImageMimeType(stillGif)).toBe("image/gif");
    expect(decodedFrameCountFromBytes(stillGif)).toBe(1);
    expect(decodedFrameCountFromBytes(animatedGif)).toBe(2);

    expect(sniffImageMimeType(jpeg)).toBe("image/jpeg");
    expect(decodedFrameCountFromBytes(jpeg)).toBe(1);
  });

  it("detects animated WebP even inside a lying data:image/jpeg MIME header", () => {
    const animatedWebp = makeWebp([
      { fourCC: "VP8X", data: [0x02, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
      { fourCC: "ANMF", data: new Array(16).fill(0) },
      { fourCC: "ANMF", data: new Array(16).fill(0) },
    ]);
    const tracker = createStillImageTracker();
    const lyingDataUri = `data:image/jpeg;base64,${Buffer.from(animatedWebp).toString("base64")}`;
    expect(tracker.check(lyingDataUri)).toBe("animated");
  });

  it("prefers browser ImageDecoder frameCount when available and fails safe on unknown bytes", async () => {
    const close = vi.fn();
    class FakeImageDecoder {
      static isTypeSupported = vi.fn(async () => true);
      tracks = {
        ready: Promise.resolve(),
        selectedTrack: { frameCount: 4 },
      };
      close = close;
    }
    vi.stubGlobal("ImageDecoder", FakeImageDecoder);

    const avif = Uint8Array.from([
      ...u32BE(20),
      ...ascii("ftyp"),
      ...ascii("mif1"),
      0,
      0,
      0,
      0,
      ...ascii("avis"),
    ]);
    expect(sniffImageMimeType(avif)).toBe("image/avif");
    expect(await probeImageBytesStillness(avif)).toBe("animated");
    expect(close).toHaveBeenCalledTimes(1);

    vi.unstubAllGlobals();
    expect(await probeImageBytesStillness(avif)).toBe("unknown");
  });

  it("fails safe to unknown when fetching an HTTP image fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 403 })),
    );
    const tracker = createStillImageTracker();
    expect(tracker.check("https://example.test/media/opaque")).toBe("pending");
    await vi.waitFor(() => {
      expect(tracker.check("https://example.test/media/opaque")).toBe("unknown");
    });
  });
});
