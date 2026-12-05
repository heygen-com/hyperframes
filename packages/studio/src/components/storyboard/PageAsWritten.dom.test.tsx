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
const { FRAME_TOKEN_DEADLINE_MS } = await import("../../player/lib/frameToken");

afterEach(() => {
  document.body.innerHTML = "";
  vi.clearAllMocks();
  fetchFrameToken.mockImplementation(async () => TOKEN);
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

it("shows no page when the server gives no token by the deadline", async () => {
  vi.useFakeTimers();
  try {
    fetchFrameToken.mockResolvedValue(null);
    await shown("/api/projects/demo/preview/storyboard.html");
    await act(() => vi.advanceTimersByTimeAsync(FRAME_TOKEN_DEADLINE_MS));
    expect(fetchFrameToken.mock.calls.length).toBeGreaterThan(1);
    expect(document.querySelector("iframe")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});
