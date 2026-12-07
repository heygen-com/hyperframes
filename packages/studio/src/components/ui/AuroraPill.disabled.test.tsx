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
  buildAuroraRing: () => ring,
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
