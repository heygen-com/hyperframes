import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { defaultLogger, type ProducerLogger } from "../logger.js";

vi.mock("../utils/urlDownloader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/urlDownloader.js")>()),
  downloadToTemp: async (_url: string, destDir: string) => {
    const dest = join(destDir, "download_voice.mp3");
    writeFileSync(dest, "fixture");
    return dest;
  },
  fetchPublicHttpsText: async () => {
    throw new Error("offline test");
  },
  fetchPublicHttpsBytes: async (url: string) => {
    throw new Error(`HTTP 403 for ${url}`);
  },
}));

vi.mock("@hyperframes/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/engine")>()),
  assertMediaPayload: async () => {},
  probeMediaProfile: async () => ({
    hasVideoStream: false,
    hasAudioStream: true,
    visualKind: "none",
  }),
}));

vi.mock("../utils/ffprobe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/ffprobe.js")>()),
  extractAudioMetadata: async () => ({ durationSeconds: 1 }),
  extractMediaMetadata: async () => ({ durationSeconds: 1, isVFR: false }),
}));

import { compileForRender, inlineExternalScripts } from "./htmlCompiler.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it("names a shortened signed audio clip without the link's signature", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-signed-audio-log-"));
  dirs.push(dir);
  const url =
    "https://cdn.example.com/media/audio/voice.mp3?Expires=1767225600&amp;Signature=SIGVALUE&amp;Key-Pair-Id=KTESTPAIR";
  const htmlPath = join(dir, "index.html");
  writeFileSync(
    htmlPath,
    `<!doctype html><html><body><main data-composition-id="root" data-start="0" data-duration="3" data-width="16" data-height="16"><audio id="voice" src="${url}" data-start="0" data-duration="3" data-track-index="0"></audio></main></body></html>`,
  );
  const warn = vi.fn();
  const log: ProducerLogger = { error: vi.fn(), warn, info: vi.fn(), debug: vi.fn() };

  await compileForRender(dir, htmlPath, join(dir, "out"), { allowSystemFontCapture: false, log });

  const shortened = warn.mock.calls
    .map(([message]) => String(message))
    .filter((message) => message.includes("so the slot is shortened"));
  expect(shortened).toHaveLength(1);
  expect(shortened[0]).toContain("https://cdn.example.com/media/audio/voice.mp3?…");
  expect(shortened[0]).not.toMatch(/Signature=|Key-Pair-Id=|Expires=/);
});

it("names a script that failed to download without the link's signature", async () => {
  const url =
    "https://cdn.example.com/lib/app.js?Expires=1767225600&Signature=SIGVALUE&Key-Pair-Id=KTESTPAIR";
  const warn = vi.spyOn(defaultLogger, "warn").mockImplementation(() => {});

  await inlineExternalScripts(`<html><body><script src="${url}"></script></body></html>`);

  const failed = warn.mock.calls
    .map(([message]) => String(message))
    .filter((message) => message.includes("Failed to download CDN script"));
  expect(failed).toHaveLength(1);
  expect(failed[0]).toContain("https://cdn.example.com/lib/app.js?…");
  expect(failed[0]).not.toMatch(/Signature=SIGVALUE|Key-Pair-Id=K|Expires=1767/);
});
