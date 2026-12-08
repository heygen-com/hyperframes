// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { GlobalAssetsView } from "./GlobalAssetsView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const EMPTY_CACHE = "No assets in the global cache yet";
const FAILURE = "Couldn't load the global asset cache";
const LOGO = { id: "logo", type: "image", description: "Brand logo" };

let fetchMock: Mock<typeof fetch>;
let host: HTMLDivElement;
let root: Root | null;

beforeEach(() => {
  fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function show(searchQuery = ""): Promise<void> {
  await act(async () => root?.render(<GlobalAssetsView searchQuery={searchQuery} />));
  await settle();
}

function retryButton(): HTMLButtonElement | undefined {
  return [...host.querySelectorAll("button")].find((button) => button.textContent === "Try again");
}

describe("GlobalAssetsView", () => {
  it.each([
    ["a non-OK response", () => fetchMock.mockResolvedValueOnce(response(500, {}))],
    ["a rejected request", () => fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"))],
  ])("reports %s and offers a retry", async (_case, fail) => {
    fail();
    await show();

    expect(host.textContent).toContain(FAILURE);
    expect(host.textContent).not.toContain(EMPTY_CACHE);
    expect(retryButton()).toBeDefined();
  });

  it("keeps successful empty results separate from unmatched searches", async () => {
    fetchMock.mockResolvedValueOnce(response(200, { assets: [] }));
    await show();
    expect(host.textContent).toContain(EMPTY_CACHE);

    fetchMock.mockResolvedValueOnce(response(200, { assets: [LOGO] }));
    act(() => root?.unmount());
    root = createRoot(host);
    await show("missing");

    expect(host.textContent).toContain("No global assets match “missing”");
    expect(host.textContent).not.toContain(EMPTY_CACHE);

    await show("");
    expect(host.textContent).toContain("Brand logo");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries only after the user asks", async () => {
    fetchMock
      .mockResolvedValueOnce(response(503, {}))
      .mockResolvedValueOnce(response(200, { assets: [LOGO] }));
    await show();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => retryButton()?.click());
    await settle();

    expect(host.textContent).toContain("Brand logo");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("ignores a response after unmount", async () => {
    let resolveRequest: (value: Response) => void = () => {};
    fetchMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRequest = resolve;
      }),
    );
    await show();

    act(() => root?.unmount());
    root = null;
    await act(async () => resolveRequest(response(200, { assets: [LOGO] })));
    await settle();

    expect(host.textContent).toBe("");
  });
});
