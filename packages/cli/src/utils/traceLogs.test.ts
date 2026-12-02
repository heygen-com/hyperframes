import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fontTraceLogger,
  producerLogLevel,
  requestTraceLogs,
  traceLogsRequested,
} from "./traceLogs.js";

describe("producerLogLevel", () => {
  it("keeps trace lines out unless --debug or HF_DEBUG_RENDER=1 asks for them", () => {
    expect(producerLogLevel({}, {})).toBe("warn");
    expect(producerLogLevel({ debug: true }, {})).toBe("debug");
    expect(producerLogLevel({}, { HF_DEBUG_RENDER: "1" })).toBe("debug");
    expect(producerLogLevel({}, { HF_DEBUG_RENDER: "0" })).toBe("warn");
  });

  it("reads HF_DEBUG_RENDER only when it is exactly 1", () => {
    expect(traceLogsRequested({ HF_DEBUG_RENDER: "true" })).toBe(false);
    expect(traceLogsRequested({ HF_DEBUG_RENDER: "1" })).toBe(true);
  });
});

describe("requestTraceLogs", () => {
  it("sets HF_DEBUG_RENDER for the engine only when --debug was passed", () => {
    const quiet: NodeJS.ProcessEnv = {};
    requestTraceLogs({}, quiet);
    expect(quiet.HF_DEBUG_RENDER).toBeUndefined();
    const debug: NodeJS.ProcessEnv = {};
    requestTraceLogs({ debug: true }, debug);
    expect(debug.HF_DEBUG_RENDER).toBe("1");
  });
});

describe("fontTraceLogger", () => {
  afterEach(() => vi.restoreAllMocks());

  it("drops the font fetch info lines on a normal run but keeps warnings", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = fontTraceLogger({});
    log.info('[Compiler] Fetched 9 font face(s) for "Outfit" from Google Fonts');
    log.warn("Font family not resolved: Foo");
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("[WARN] Font family not resolved: Foo");
  });

  it("prints the info lines under HF_DEBUG_RENDER=1", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    fontTraceLogger({ HF_DEBUG_RENDER: "1" }).info("[Compiler] Fetched 9 font face(s)");
    expect(error).toHaveBeenCalledWith("[INFO] [Compiler] Fetched 9 font face(s)");
  });
});
