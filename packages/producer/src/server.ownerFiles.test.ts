import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";

const failure = vi.hoisted(() => ({ files: undefined as string[] | undefined }));
vi.mock("./services/renderOrchestrator.js", () => ({
  RenderCancelledError: class extends Error {},
  createRenderJob: (config: Record<string, unknown>) => ({
    config,
    progress: 0,
    currentStage: "capture",
    warnings: [],
  }),
  executeRenderJob: async () => {
    const stopped = new Error("Frame 5 shows 1 image, which failed to load.");
    Object.defineProperty(stopped, Symbol.for("hyperframes.ownerFiles"), { value: failure.files });
    throw new Error(stopped.message, { cause: stopped });
  },
}));

import { createRenderHandlers } from "./server.js";

const logged = vi.fn();
const logger = { error: logged, warn: logged, info: logged, debug: logged };

async function failedRender(path: "/v1/render" | "/v1/render-stream"): Promise<string> {
  const app = new Hono();
  const handlers = createRenderHandlers({ maxConcurrentRenders: 1, logger });
  app.post("/v1/render", handlers.render);
  app.post("/v1/render-stream", handlers.renderStream);
  const response = await app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ html: "<html><body></body></html>" }),
  });
  return response.text();
}

describe.each(["/v1/render", "/v1/render-stream"] as const)("a failure from %s", (path) => {
  afterEach(() => logged.mockClear());

  // fails without the fix: the reply had the files only inside its error text.
  it("sends the project files behind it in a field of their own, and logs none", async () => {
    failure.files = ["assets/photo.png"];
    expect(await failedRender(path)).toContain('"ownerFiles":["assets/photo.png"]');
    expect(logged).toHaveBeenCalled();
    expect(JSON.stringify(logged.mock.calls)).not.toContain("photo");
  });

  it("has no such field when no file is behind it", async () => {
    failure.files = undefined;
    const reply = await failedRender(path);
    expect(reply).toContain("failed to load");
    expect(reply).not.toContain("ownerFiles");
  });
});
