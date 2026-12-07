import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProducerLogger } from "./logger.js";

const mockRun = vi.hoisted(() => ({
  failedPhase: "capture_streaming" as string | undefined,
  error: new Error("boom") as unknown,
}));

vi.mock("./services/renderOrchestrator.js", () => {
  class RenderCancelledError extends Error {}
  return {
    RenderCancelledError,
    createRenderJob: (config: Record<string, unknown>) => ({
      config,
      progress: 0,
      currentStage: "capture",
      framesRendered: 0,
      totalFrames: 0,
      warnings: [],
    }),
    executeRenderJob: async (job: Record<string, unknown>) => {
      if (mockRun.failedPhase !== undefined) {
        job.errorDetails = {
          message: "boom",
          elapsedMs: 12,
          freeMemoryMB: 512,
          observability: { failedPhase: mockRun.failedPhase },
        };
      }
      throw mockRun.error;
    },
  };
});

import { createRenderHandlers } from "./server.js";

function createTestLogger(): {
  logger: ProducerLogger;
  errors: Array<[string, Record<string, unknown> | undefined]>;
} {
  const errors: Array<[string, Record<string, unknown> | undefined]> = [];
  const logger: ProducerLogger = {
    error: (msg, meta) => errors.push([msg, meta]),
    warn: () => {},
    info: () => {},
    debug: () => {},
  };
  return { logger, errors };
}

function send(path: string, logger: ProducerLogger): Promise<Response> {
  const app = new Hono();
  const handlers = createRenderHandlers({
    logger,
    getRequestId: () => "failure-log-req",
    maxConcurrentRenders: 1,
  });
  app.post("/v1/render", handlers.render);
  app.post("/v1/render-stream", handlers.renderStream);
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ html: "<html><body></body></html>" }),
  });
}

describe("producer failure log structured fields", () => {
  beforeEach(() => {
    mockRun.failedPhase = "capture_streaming";
    mockRun.error = Object.assign(new Error("capture failed"), {
      code: "VIDEO_EXTRACTION_FAILED",
      retryable: true,
    });
  });

  it("includes failedPhase and errorCode on render-stream failed logs", async () => {
    const { logger, errors } = createTestLogger();
    const response = await send("/v1/render-stream", logger);
    await response.text();

    expect(errors).toHaveLength(1);
    expect(errors[0]![0]).toBe("render-stream failed");
    expect(errors[0]![1]).toMatchObject({
      requestId: "failure-log-req",
      stage: "capture",
      failedPhase: "capture_streaming",
      errorCode: "VIDEO_EXTRACTION_FAILED",
    });
  });

  it("includes failedPhase and errorCode on blocking render failed logs", async () => {
    const { logger, errors } = createTestLogger();
    const response = await send("/v1/render", logger);
    expect(response.status).toBe(500);

    expect(errors).toHaveLength(1);
    expect(errors[0]![0]).toBe("render failed");
    expect(errors[0]![1]).toMatchObject({
      requestId: "failure-log-req",
      stage: "capture",
      failedPhase: "capture_streaming",
      errorCode: "VIDEO_EXTRACTION_FAILED",
    });
  });

  it("omits failedPhase and errorCode when absent or outside the safe error code allowlist", async () => {
    mockRun.failedPhase = undefined;
    mockRun.error = Object.assign(new Error("untyped failure"), { code: "INTERNAL_UNLISTED_CODE" });
    const { logger, errors } = createTestLogger();
    const response = await send("/v1/render-stream", logger);
    await response.text();

    expect(errors).toHaveLength(1);
    expect(errors[0]![0]).toBe("render-stream failed");
    expect(errors[0]![1]).not.toHaveProperty("failedPhase");
    expect(errors[0]![1]).not.toHaveProperty("errorCode");
  });
});
