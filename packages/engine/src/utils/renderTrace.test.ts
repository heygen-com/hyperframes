import { afterEach, describe, expect, it, vi } from "vitest";
import { logRenderTrace, renderTraceRequested } from "./renderTrace.js";

describe("renderTraceRequested", () => {
  it("is on only for HF_DEBUG_RENDER=1", () => {
    expect(renderTraceRequested({})).toBe(false);
    expect(renderTraceRequested({ HF_DEBUG_RENDER: "0" })).toBe(false);
    expect(renderTraceRequested({ HF_DEBUG_RENDER: "1" })).toBe(true);
  });
});

describe("logRenderTrace", () => {
  afterEach(() => vi.restoreAllMocks());

  it("prints nothing on a normal run", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    logRenderTrace("[hyperframes] browserGpuMode probe → hardware", {});
    expect(error).not.toHaveBeenCalled();
  });

  it("prints the line to stderr under HF_DEBUG_RENDER=1", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    logRenderTrace("[hyperframes] browserGpuMode probe → hardware", { HF_DEBUG_RENDER: "1" });
    expect(error).toHaveBeenCalledWith("[hyperframes] browserGpuMode probe → hardware");
  });
});
