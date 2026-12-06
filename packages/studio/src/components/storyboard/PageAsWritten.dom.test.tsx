// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(
  window as unknown as { happyDOM: { settings: { disableIframePageLoading: boolean } } }
).happyDOM.settings.disableIframePageLoading = true;

const TOKEN = "t".repeat(43);
const fetchFrameToken = vi.fn(async (_path: string): Promise<string | null> => TOKEN);
vi.mock("../../utils/studioApiFetch", () => ({
  studioApiFetch: async (path: string) => {
    const token = await fetchFrameToken(path);
    return { ok: token !== null, json: async () => ({ token }) };
  },
}));
vi.mock("../../utils/studioTelemetry", () => ({ trackStudioEvent: vi.fn() }));

const { PageAsWritten } = await import("./StoryboardBoardView");

afterEach(() => {
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

async function shown(url: string) {
  const host = document.createElement("div");
  document.body.append(host);
  await act(async () => createRoot(host).render(<PageAsWritten url={url} />));
  return document.querySelector("iframe")?.getAttribute("src");
}

it("loads the page under the project's frame token, where the files it names load too", async () => {
  expect(await shown("/api/projects/demo/preview/storyboard.html?v=3")).toBe(
    `/api/projects/demo/preview/~${TOKEN}/storyboard.html?v=3`,
  );
  expect(fetchFrameToken).toHaveBeenCalledWith("/api/projects/demo/frame-token");
});

it("falls back to the plain address when the server gives no token", async () => {
  fetchFrameToken.mockResolvedValueOnce(null);
  expect(await shown("/api/projects/demo/preview/storyboard.html")).toBe(
    "/api/projects/demo/preview/storyboard.html",
  );
});
