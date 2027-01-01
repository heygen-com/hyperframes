import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  ensureBrowser: vi.fn(async () => ({ executablePath: "chrome", source: "cache" })),
  assertFontsInstalled: vi.fn(async () => {
    throw new Error("No fonts installed: fontconfig lists no fonts.");
  }),
  launch: vi.fn(),
}));

vi.mock("../browser/manager.js", () => ({
  ensureBrowser: mocks.ensureBrowser,
  findSystemBrowser: vi.fn(),
}));

vi.mock("../browser/preflight.js", () => ({
  assertFontsInstalled: mocks.assertFontsInstalled,
}));

vi.mock("puppeteer-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("puppeteer-core")>()),
  default: { launch: mocks.launch },
}));

import { openSettledCompositionPage } from "./captureCompositionFrame.js";

describe("openSettledCompositionPage without system fonts", () => {
  it("refuses before Chrome starts, so check and snapshot cannot pass with every text missing", async () => {
    await expect(
      openSettledCompositionPage(
        '<div data-composition-id="main" data-width="1920" data-height="1080"></div>',
        "http://127.0.0.1:1/index.html",
        {
          renderReadyTimeoutMs: 1000,
          renderReadyWarningSuffix: "test",
          browserGpuMode: "software",
        },
      ),
    ).rejects.toThrow("No fonts installed");

    expect(mocks.launch).not.toHaveBeenCalled();
  });
});
