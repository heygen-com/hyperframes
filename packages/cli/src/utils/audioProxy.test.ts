import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StaticProjectServer } from "./staticProjectServer.js";

const mocks = vi.hoisted(() => ({
  resolveProxy: vi.fn(async (..._args: unknown[]) => ""),
  // A plain H.264/AAC MP4: plays as it is, and has sound.
  probeAssetCodec: vi.fn(async (..._args: unknown[]) => ({
    codecName: "h264",
    browserHostile: false,
    representativeMime: null,
    hasAlpha: false,
    source: { width: 640, height: 360, bitDepth: 8, bitrate: 1_000_000, hasAudio: true },
  })),
}));

vi.mock("@hyperframes/studio-server/proxy-transcoder", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/studio-server/proxy-transcoder")>()),
  resolveProxy: mocks.resolveProxy,
}));
vi.mock("@hyperframes/studio-server/media-codec-map", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/studio-server/media-codec-map")>()),
  probeAssetCodec: mocks.probeAssetCodec,
}));
vi.mock("@hyperframes/studio-server/media-proxy-preview", () => ({
  injectMediaCodecMapIntoHtml: async (html: string) => html,
}));

import { serveStaticProjectHtml } from "./staticProjectServer.js";
import { registerCompositionRoute } from "../commands/play.js";

const OWN_PAGE = { headers: { "Sec-Fetch-Site": "same-origin" } };

let dir: string | undefined;
let server: StaticProjectServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  vi.clearAllMocks();
});

function projectWithSoundCopy(): string {
  dir = mkdtempSync(join(tmpdir(), "hf-audio-proxy-"));
  writeFileSync(join(dir, "clip.mp4"), "h264-aac-bytes");
  writeFileSync(join(dir, "clip.m4a"), "aac-only-bytes");
  mocks.resolveProxy.mockResolvedValue(join(dir, "clip.m4a"));
  return dir;
}

// An <audio> on a video file asks for its sound-only copy, even when the video itself plays as it is.
describe("an <audio> on a playable MP4 gets its sound-only copy", () => {
  it("from the server check and snapshot use", async () => {
    const projectDir = projectWithSoundCopy();
    server = await serveStaticProjectHtml(projectDir, "<html></html>");

    const res = await fetch(`${server.url}clip.mp4?hf-proxy=audio`, OWN_PAGE);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mp4");
    expect(await res.text()).toBe("aac-only-bytes");
  });

  it("from the server play uses", async () => {
    const projectDir = projectWithSoundCopy();
    const app = new Hono();
    await registerCompositionRoute(
      app,
      { dir: projectDir, name: "p", indexPath: join(projectDir, "index.html") },
      true,
    );

    const res = await app.request("/composition/clip.mp4?hf-proxy=audio", OWN_PAGE);

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mp4");
    expect(await res.text()).toBe("aac-only-bytes");
  });
});
