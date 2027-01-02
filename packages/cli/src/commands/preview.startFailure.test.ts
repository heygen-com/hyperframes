import * as browser from "../utils/openBrowser.js";
import * as lifecycle from "./previewLifecycle.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runEmbeddedMode } from "./preview.js";

const ui = vi.hoisted(() => ({
  spinner: { start: vi.fn(), stop: vi.fn(), message: vi.fn() },
  error: vi.fn(),
  serve: vi.fn(),
}));
// A person at a terminal: the prompts and spinners these tests drive are refused otherwise.
vi.mock("../utils/attendedTerminal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/attendedTerminal.js")>()),
  isUnattended: () => false,
}));
vi.mock("@clack/prompts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@clack/prompts")>();
  return {
    ...actual,
    spinner: () => ui.spinner,
    intro: () => {},
    log: { ...actual.log, error: ui.error },
  };
});
vi.mock("../server/studioServer.js", async () => ({
  resolveStudioBundle: () => ({ available: true, checkedPaths: [] }),
  loadPreviewServerBuildSignature: async () => "test",
  preloadStudioRenderModules: async () => {},
  originForListeningAddress: (await import("@hyperframes/studio-server")).originForListeningAddress,
  createStudioServer: () => ({
    app: { fetch: () => Response.json({ ticket: "a".repeat(64) }) },
    watcher: { close: vi.fn() },
    shutdown: vi.fn(),
  }),
}));
vi.mock("../server/portUtils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../server/portUtils.js")>()),
  findPortAndServe: ui.serve,
}));

describe("preview start failure", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  it.each(["::1", "localhost"])("prints and opens the bound IPv6 address for %s", async (host) => {
    vi.stubEnv("HYPERFRAMES_PREVIEW_HOST", host);
    ui.serve.mockResolvedValueOnce({
      type: "started",
      port: 3056,
      server: { address: () => ({ address: "::1", family: "IPv6", port: 3056 }) },
    });
    vi.spyOn(lifecycle, "recordPreviewPort").mockReturnValue(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const failure = new Error("browser unavailable");
    const open = vi.spyOn(browser, "openBrowser").mockImplementation(() => {
      throw failure;
    });

    await expect(runEmbeddedMode("ipv6-project", 3056)).rejects.toBe(failure);

    const origin = "http://[::1]:3056";
    expect(open.mock.calls.map(([url]) => new URL(url).origin)).toEqual([origin]);
    expect(log.mock.calls.filter(([line]) => String(line).includes(origin))).toHaveLength(2);
  });

  it("stops the startup spinner so a server that cannot listen lets the process exit", async () => {
    ui.serve.mockRejectedValueOnce(
      new Error("listen EPERM: operation not permitted 127.0.0.1:3056"),
    );
    await runEmbeddedMode("start-failure-project", 3056, { noOpen: true });

    expect(ui.spinner.start).toHaveBeenCalledOnce();
    expect(ui.spinner.stop).toHaveBeenCalledOnce();
    expect(ui.error).toHaveBeenCalledWith(expect.stringContaining("listen EPERM"));
  });
});
