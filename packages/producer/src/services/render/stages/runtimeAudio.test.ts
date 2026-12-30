import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "puppeteer-core";
import {
  materializeBlobAudioSources,
  materializeDataAudioSources,
  RUNTIME_AUDIO_SUBDIR,
} from "./runtimeAudio.js";

function stubPage(handler: (url: string, limit: number) => unknown): Page {
  return {
    evaluate: async (_fn: unknown, url: string, limit: number) => handler(url, limit),
  } as unknown as Page;
}

describe("materializeBlobAudioSources", () => {
  it("materializes same-origin blobs with MIME extensions and skips cross-origin blobs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-rt-blob-"));
    const sample = Buffer.from("RIFF$\x00\x00\x00WAVEfmt ", "binary");
    const evaluated: string[] = [];
    const page = stubPage((url) => {
      evaluated.push(url);
      return { ok: true, base64: sample.toString("base64"), mimeType: "audio/mpeg; codecs=mp3" };
    });
    const audios = [
      { id: "ok", src: "blob:http://127.0.0.1:4321/aaa" },
      { id: "cross-origin", src: "blob:https://other.example/bbb" },
      { id: "wrong-port", src: "blob:http://127.0.0.1:9999/ccc" },
      { id: "local", src: "assets/music.mp3" },
    ];
    try {
      await materializeBlobAudioSources({
        page,
        fileServerUrl: "http://127.0.0.1:4321/",
        audios,
        compiledDir: dir,
      });

      expect(evaluated).toEqual(["blob:http://127.0.0.1:4321/aaa"]);
      expect(audios[0]!.src).toMatch(new RegExp(`^${RUNTIME_AUDIO_SUBDIR}/[0-9a-f]{16}\\.mp3$`));
      expect(readFileSync(join(dir, audios[0]!.src)).equals(sample)).toBe(true);
      expect(audios[1]!.src).toBe("blob:https://other.example/bbb");
      expect(audios[2]!.src).toBe("blob:http://127.0.0.1:9999/ccc");
      expect(audios[3]!.src).toBe("assets/music.mp3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves src unchanged when a blob is revoked, empty, or exceeds byte limits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-rt-blob-fail-"));
    const small = Buffer.from("0123456789");
    const page = stubPage((url) => {
      if (url.endsWith("/revoked")) return { ok: false, reason: "fetch_failed" };
      if (url.endsWith("/huge")) {
        return {
          ok: true,
          base64: Buffer.alloc(32).toString("base64"),
          mimeType: "audio/wav",
        };
      }
      return {
        ok: true,
        base64: small.toString("base64"),
        mimeType: "application/octet-stream",
      };
    });
    const audios = [
      { id: "revoked", src: "blob:http://127.0.0.1:5000/revoked" },
      { id: "huge", src: "blob:http://127.0.0.1:5000/huge" },
      { id: "first", src: "blob:http://127.0.0.1:5000/first" },
      { id: "over-total", src: "blob:http://127.0.0.1:5000/second" },
    ];
    try {
      await materializeBlobAudioSources({
        page,
        fileServerUrl: "http://127.0.0.1:5000",
        audios,
        compiledDir: dir,
        limits: { maxPerClipBytes: 16, maxTotalBytes: 12 },
      });

      expect(audios[0]!.src).toBe("blob:http://127.0.0.1:5000/revoked");
      expect(audios[1]!.src).toBe("blob:http://127.0.0.1:5000/huge");
      expect(audios[2]!.src).toMatch(new RegExp(`^${RUNTIME_AUDIO_SUBDIR}/[0-9a-f]{16}\\.bin$`));
      expect(audios[3]!.src).toBe("blob:http://127.0.0.1:5000/second");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("materializeDataAudioSources", () => {
  it("preserves all 256 escaped byte values and reuses a clip at the total limit", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-rt-bytes-"));
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const src = `data:audio/mpeg,${bytes.toString("hex").replace(/../g, "%$&")}`;
    const other = "data:audio/mpeg,%00";
    const audios = [
      { id: "clip", src },
      { id: "repeat", src },
      { id: "extra", src: other },
    ];
    try {
      materializeDataAudioSources({
        audios,
        compiledDir: dir,
        limits: { maxPerClipBytes: 256, maxTotalBytes: 256 },
      });
      expect(audios[0]!.src).toEndWith(".mp3");
      expect(readFileSync(join(dir, audios[0]!.src))).toEqual(bytes);
      expect(audios[1]!.src).toBe(audios[0]!.src);
      expect(audios[2]!.src).toBe(other);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts literal UTF-8 and escaped bytes together without treating plus as space", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-rt-mixed-"));
    const payload = "é+,%00%Ff";
    const audios = [{ id: "mixed", src: `data:audio/mp4,${payload}` }];
    try {
      materializeDataAudioSources({ audios, compiledDir: dir, limits: { maxPerClipBytes: 6 } });
      expect(audios[0]!.src).toEndWith(".m4a");
      expect(readFileSync(join(dir, audios[0]!.src))).toEqual(
        Buffer.from([195, 169, 43, 44, 0, 255]),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["%", [37]],
    ["%A", [37, 65]],
    ["%0g", [37, 48, 103]],
    ["%zz%FF", [37, 122, 122, 255]],
    ["%%23#skip", [37, 35]],
  ] as const)("keeps literal percent signs in %s at the byte limit", (body, bytes) => {
    const dir = mkdtempSync(join(tmpdir(), "hf-rt-literal-"));
    const audios = [{ id: "literal", src: `data:audio/wav,${body}` }];
    try {
      materializeDataAudioSources({
        audios,
        compiledDir: dir,
        limits: { maxPerClipBytes: bytes.length },
      });
      expect(audios[0]!.src).toEndWith(".wav");
      expect(readFileSync(join(dir, audios[0]!.src))).toEqual(Buffer.from(bytes));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["data:audio/wav,AB", "data:audio/wav;base64,QUI="])(
    "ignores fragments before decoding and counting repeated clips from %s",
    (src) => {
      const dir = mkdtempSync(join(tmpdir(), "hf-rt-fragment-"));
      const audios = [
        { id: "first", src: src + "#one" },
        { id: "second", src: src + "#two" },
      ];
      try {
        materializeDataAudioSources({ audios, compiledDir: dir, limits: { maxTotalBytes: 2 } });
        expect(audios[0]!.src).toEndWith(".wav");
        expect(readFileSync(join(dir, audios[0]!.src), "utf8")).toBe("AB");
        expect(audios[1]!.src).toBe(audios[0]!.src);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["UklG%0ARg%3D%3d", "52494646"],
    ["%09%2B%2f8A%0D%0A", "fbff00"],
    ["U%20k\nlG%0CRg==", "52494646"],
    ["%41%41%3D%3D" + "%0A".repeat(12), "00"],
  ])("decodes escaped base64 %s at the exact audio byte limit", (body, hex) => {
    const dir = mkdtempSync(join(tmpdir(), "hf-rt-escaped-"));
    const src = `data:audio/wav;base64,${body}`;
    const audios = [{ id: "pulse", src }];
    const expected = Buffer.from(hex, "hex");
    try {
      materializeDataAudioSources({
        audios,
        compiledDir: dir,
        limits: { maxPerClipBytes: expected.length - 1 },
      });
      expect(readdirSync(dir)).toEqual([]);
      materializeDataAudioSources({
        audios,
        compiledDir: dir,
        limits: { maxTotalBytes: expected.length },
      });
      expect(audios[0]!.src).toEndWith(".wav");
      expect(readFileSync(join(dir, audios[0]!.src))).toEqual(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid or twice-escaped base64 without writing partial audio", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-rt-bad-b64-"));
    const audios = ["%zz", "%FF", "%A0", "%250A", "%", "%0%0A9"].map((suffix) => ({
      id: suffix,
      src: `data:audio/wav;base64,UklG${suffix}Rg==`,
    }));
    try {
      materializeDataAudioSources({ audios, compiledDir: dir });
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes no file for an empty payload or a decoded byte over the limit", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-rt-invalid-"));
    const sources = ["", "#empty", "%0g", "%zz", "a%00b", "%00é"].map(
      (body) => `data:audio/wav,${body}`,
    );
    const audios = sources.map((src, i) => ({ id: String(i), src }));
    try {
      materializeDataAudioSources({ audios, compiledDir: dir, limits: { maxPerClipBytes: 2 } });
      expect(audios.map(({ src }) => src)).toEqual(sources);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("decodes base64 and percent-encoded data URIs, deduplicates, and rejects invalid or oversized inputs", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-rt-data-"));
    const payload = Buffer.from("RIFFDATA", "ascii");
    const validUri = `data:audio/wav;base64,${payload.toString("base64")}`;
    const audios = [
      { id: "a1", src: validUri },
      { id: "a2", src: validUri },
      { id: "pct", src: "data:audio/ogg,OggS" },
      { id: "bad", src: "data:audio/wav;base64,!!!not-base64!!!" },
      { id: "empty", src: "data:audio/wav;base64," },
      { id: "big", src: `data:audio/wav;base64,${Buffer.alloc(32).toString("base64")}` },
    ];
    try {
      materializeDataAudioSources({
        audios,
        compiledDir: dir,
        limits: { maxPerClipBytes: 16, maxTotalBytes: 32 },
      });

      expect(audios[0]!.src).toMatch(new RegExp(`^${RUNTIME_AUDIO_SUBDIR}/[0-9a-f]{16}\\.wav$`));
      expect(audios[1]!.src).toBe(audios[0]!.src);
      expect(readFileSync(join(dir, audios[0]!.src)).equals(payload)).toBe(true);
      expect(audios[2]!.src).toMatch(new RegExp(`^${RUNTIME_AUDIO_SUBDIR}/[0-9a-f]{16}\\.ogg$`));
      expect(readFileSync(join(dir, audios[2]!.src), "ascii")).toBe("OggS");
      expect(audios[3]!.src).toBe("data:audio/wav;base64,!!!not-base64!!!");
      expect(audios[4]!.src).toBe("data:audio/wav;base64,");
      expect(audios[5]!.src).toStartWith("data:audio/wav;base64,");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
