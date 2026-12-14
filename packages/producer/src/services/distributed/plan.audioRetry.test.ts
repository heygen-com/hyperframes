import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processCompositionAudio, type MixResult } from "@hyperframes/engine";
import { applyDistributedAudioWarningPolicy } from "./plan.js";
import { buildSyntheticRenderJob } from "./shared.js";
import { RenderQualityError } from "../renderOrchestrator.js";
import { NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";

const root = mkdtempSync(join(tmpdir(), "hf-plan-audio-retry-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function blockedCode(result: MixResult): string | undefined {
  const job = buildSyntheticRenderJob({
    fps: { num: 30, den: 1 },
    format: "mp4",
    quality: "high",
    hdrMode: "force-sdr",
    strictness: "best-effort",
    entryFile: "index.html",
  });
  try {
    applyDistributedAudioWarningPolicy(job, result.error ?? "", result.failures ?? []);
  } catch (error) {
    if (error instanceof RenderQualityError) return error.code;
    throw error;
  }
  throw new Error("the failed mix did not block the render");
}

async function mix(name: string, urlByAbsentLocalPath?: Map<string, string>): Promise<MixResult> {
  const projectDir = join(root, name);
  mkdirSync(projectDir, { recursive: true });
  const result = await processCompositionAudio(
    [
      {
        id: "clip",
        src: "voice.wav",
        start: 0,
        end: 2,
        mediaStart: 0,
        layer: 0,
        volume: 1,
        type: "audio",
      },
    ],
    projectDir,
    join(projectDir, "work"),
    join(projectDir, "out.m4a"),
    2,
    undefined,
    urlByAbsentLocalPath ? { urlByAbsentLocalPath } : undefined,
  );
  expect(result.success).toBe(false);
  return result;
}

describe("a real audio failure's retry code in a distributed plan", () => {
  it.skipIf(NO_FFMPEG)("is final for a file that is not there", async () => {
    expect(blockedCode(await mix("missing"))).toBe("RENDER_BLOCKED");
  });

  it.skipIf(NO_FFMPEG)("stays retryable for a cloud-held file whose URL answers 503", async () => {
    const server: Server = createServer((_req, res) => res.writeHead(503).end());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const local = join(root, "unreachable", "voice.wav");
      const urls = new Map([[local, `http://127.0.0.1:${port}/voice.wav`]]);
      expect(blockedCode(await mix("unreachable", urls))).toBeUndefined();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
