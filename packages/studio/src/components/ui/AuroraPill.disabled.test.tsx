// @vitest-environment happy-dom

import React, { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupMounted, mountHost, trackedRoot } from "./mountHost.testHelpers";

const ring = vi.hoisted(() => ({
  seek: vi.fn(),
  play: vi.fn(),
  setFill: vi.fn(),
  destroy: vi.fn(),
}));
vi.mock("../desktop-card/auroraRing", async (load) => ({
  ...(await load<typeof import("../desktop-card/auroraRing")>()),
  buildAuroraRing: (host: HTMLElement) => {
    host.classList.add("hf-aurora");
    return ring;
  },
}));
const { AuroraPill } = await import("./AuroraPill");

beforeEach(() => vi.clearAllMocks());
afterEach(cleanupMounted);

// fails without the fix: a disabled pill kept its aurora drifting, as if it could be pressed.
it("a disabled pill holds its aurora still, and it drifts again once enabled", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = trackedRoot(host);
  act(() => root.render(<AuroraPill disabled>Export</AuroraPill>));
  expect(ring.seek).toHaveBeenCalledWith(0);
  expect(ring.play).not.toHaveBeenCalled();
  act(() => root.render(<AuroraPill>Export</AuroraPill>));
  expect(ring.play).toHaveBeenCalledTimes(1);
  host.remove();
});

it("a pill marked aria-disabled holds still too", () => {
  mountHost(<AuroraPill aria-disabled>Update</AuroraPill>);
  expect(ring.seek).toHaveBeenCalledWith(0);
});

it("an enabled pill is never held", () => {
  mountHost(<AuroraPill>Update</AuroraPill>);
  expect(ring.seek).not.toHaveBeenCalled();
});

// fails without the fix: a pill disabled with the pointer on it (a press that disables it) kept redrawing its hover.
it("a pill disabled under the pointer ends its hover, its redraw timer cleared, and resumes it once enabled", () => {
  const set = vi.spyOn(window, "setInterval");
  const clear = vi.spyOn(window, "clearInterval");
  const host = document.createElement("div");
  document.body.append(host);
  const root = trackedRoot(host);
  act(() => root.render(<AuroraPill>Export</AuroraPill>));
  const button = host.querySelector("button")!;
  act(() => void button.dispatchEvent(new MouseEvent("mouseenter")));
  const hovering = set.mock.results.at(-1)?.value;
  expect(hovering).toBeDefined();
  act(() => root.render(<AuroraPill disabled>Export</AuroraPill>));
  expect(clear).toHaveBeenCalledWith(hovering);
  const before = set.mock.calls.length;
  vi.spyOn(button, "matches").mockImplementation((selector) => selector === ":hover");
  act(() => root.render(<AuroraPill>Export</AuroraPill>));
  expect(set.mock.calls.length).toBe(before + 1);
  host.remove();
});

it("a pill whose class changes keeps the ring's class, so its canvas stays behind the face", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = trackedRoot(host);
  act(() => root.render(<AuroraPill className="ml-1">Update</AuroraPill>));
  act(() => root.render(<AuroraPill className="ml-1 text-danger">Update</AuroraPill>));
  expect(host.querySelector("button")!.classList).toContain("hf-aurora");
  host.remove();
});
