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
const { loadLimitMs } = await import("@hyperframes/player/load-limit");
const LOOKUP_DEADLINE_MS = loadLimitMs();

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

// fails without the fix: with no token by the deadline the page stayed blank, with nothing to try again.
it("shows the failed load with Retry preview when no token comes by the deadline, and Retry loads the page", async () => {
  vi.useFakeTimers();
  try {
    fetchFrameToken.mockResolvedValue(null);
    await shown("/api/projects/demo/preview/storyboard.html");
    await act(() => vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS));
    expect(document.querySelector("iframe")).toBeNull();
    const retry = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Retry preview",
    );
    if (!retry) throw new Error("retry action did not render");

    fetchFrameToken.mockResolvedValue(TOKEN);
    act(() => retry.click());
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(document.querySelector("iframe")?.getAttribute("src")).toBe(
      `/api/projects/demo/preview/~${TOKEN}/storyboard.html`,
    );
    expect(document.querySelector('[data-testid="composition-preview-error"]')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

// fails without the fix: a closed page kept asking for its token until the deadline.
it("stops asking for the token once the page is closed", async () => {
  vi.useFakeTimers();
  try {
    fetchFrameToken.mockResolvedValue(null);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(<PageAsWritten url="/api/projects/demo/preview/a.html" />));
    await act(() => vi.advanceTimersByTimeAsync(600));
    const asked = fetchFrameToken.mock.calls.length;
    expect(asked).toBeGreaterThan(0);
    act(() => root.unmount());
    await vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS);
    expect(fetchFrameToken).toHaveBeenCalledTimes(asked);
  } finally {
    vi.useRealTimers();
  }
});
