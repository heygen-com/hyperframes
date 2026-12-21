import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ProducerLogger } from "../logger.js";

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

import { compileForRender } from "./htmlCompiler.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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
