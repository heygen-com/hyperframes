import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const SIGNED_VIDEO =
  "https://bucket.s3.amazonaws.com/clip.mp4?X-Amz-Credential=AKIATEST&X-Amz-Signature=SIGVALUE";
const REDACTED_VIDEO = "https://bucket.s3.amazonaws.com/clip.mp4?…";

const state = vi.hoisted(() => ({
  fail: false,
  jobs: [] as Array<{ warnings: Array<{ details?: { sources?: string[] } }> }>,
}));
vi.mock("./services/renderOrchestrator.js", () => ({
  RenderCancelledError: class extends Error {},
  createRenderJob: (config: Record<string, unknown>) => ({ config, progress: 0, warnings: [] }),
  executeRenderJob: async (
    job: { warnings: unknown[]; outcome?: string },
    _projectDir: string,
    outputPath: string,
  ) => {
    state.jobs.push(job as (typeof state.jobs)[number]);
    job.warnings.push({
      code: "media_load_failed",
      message: `Video failed to load: ${SIGNED_VIDEO}`,
      stage: "capture-readiness",
      details: { mediaType: "video", sources: [SIGNED_VIDEO] },
    });
    if (state.fail) throw new Error("capture failed");
    job.outcome = "completed_with_warnings";
    writeFileSync(outputPath, "fixture");
  },
}));
import { createRenderHandlers } from "./server.js";

const dir = mkdtempSync(join(tmpdir(), "hf-redacted-warnings-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  state.fail = false;
  state.jobs = [];
});

function app() {
  const handlers = createRenderHandlers({ rendersDir: dir });
  const server = new Hono();
  server.post("/render", handlers.render);
  server.post("/render/stream", handlers.renderStream);
  return server;
}

const request = () => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ html: "<html><body></body></html>" }),
});

async function streamEvent(type: string) {
  const stream = await app().request("/render/stream", request());
  return (await stream.text())
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5)))
    .find((event) => event.type === type);
}

function expectRedacted(warnings: unknown) {
  const text = JSON.stringify(warnings);
  expect(text).toContain(REDACTED_VIDEO);
  expect(text).not.toMatch(/X-Amz-Credential|X-Amz-Signature|AKIATEST|SIGVALUE/);
  expect(state.jobs[0]?.warnings[0]?.details?.sources).toEqual([SIGNED_VIDEO]);
}

describe("render responses", () => {
  it("return warnings without URL queries from the blocking route", async () => {
    const response = await app().request("/render", request());
    expect(response.status).toBe(200);
    expectRedacted((await response.json()).warnings);
  });

  it("return warnings without URL queries in the stream's complete event", async () => {
    expectRedacted((await streamEvent("complete")).warnings);
  });

  it("return warnings without URL queries in the stream's error event", async () => {
    state.fail = true;
    expectRedacted((await streamEvent("error")).warnings);
  });
});
