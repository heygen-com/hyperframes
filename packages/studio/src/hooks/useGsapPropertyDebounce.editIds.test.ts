// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  currentStudioEditIds,
  openStudioEdit,
  trackedStudioEdit,
} from "../utils/studioPendingEdits";
import { claimIdsSeenByEarlyFlush, claimIdsSeenByFlush } from "../utils/trackedClaim.testUtils";
import { useGsapPropertyDebounce } from "./useGsapPropertyDebounce";
import type { DomEditSelection } from "../components/editor/domEditingTypes";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../utils/studioTelemetry", () => ({ trackStudioEvent: vi.fn() }));
vi.mock("../components/editor/manualEditingAvailability", () => ({
  STUDIO_SDK_CUTOVER_ENABLED: false,
  STUDIO_SDK_RESOLVER_SHADOW_ENABLED: false,
}));

const selection = { sourceFile: "index.html" } as unknown as DomEditSelection;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function mount() {
  const seen: Array<string[] | null> = [];
  const commitMutationSafely = vi.fn(() => void seen.push(currentStudioEditIds()));
  let ops!: ReturnType<typeof useGsapPropertyDebounce>;
  function Probe() {
    ops = useGsapPropertyDebounce(commitMutationSafely as never, undefined);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(React.createElement(Probe)));
  return { seen, ops: () => ops, unmount: () => act(() => root.unmount()) };
}

it("flushes a debounced edit under the ids it was armed with", () => {
  const { seen, ops, unmount } = mount();
  let armedWith: string[] = [];
  trackedStudioEdit(() => {
    armedWith = openStudioEdit((ids) => ids);
    ops().updateGsapProperty(selection, "tw-1", "x", 5);
  })();
  act(() => void vi.advanceTimersByTime(1000));
  expect(seen).toEqual([armedWith]);
  expect(armedWith).toHaveLength(1);
  unmount();
});

it("gives a debounced edit armed outside any edit an id when the timer fires", () => {
  const { seen, ops, unmount } = mount();
  ops().updateGsapProperty(selection, "tw-1", "x", 5);
  act(() => void vi.advanceTimersByTime(1000));
  expect(seen).toHaveLength(1);
  expect(seen[0]).toHaveLength(1);
  unmount();
});

it("registers the write under the id its claim carries", async () => {
  const { claimed, flushed } = await claimIdsSeenByFlush(async (recordEdit) => {
    const commit = async () =>
      recordEdit({ label: "Edit GSAP x", files: {}, editIds: openStudioEdit((ids) => ids) });
    let ops!: ReturnType<typeof useGsapPropertyDebounce>;
    function Probe() {
      ops = useGsapPropertyDebounce(commit as never, undefined);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(React.createElement(Probe)));
    ops.updateGsapProperty(selection, "tw-1", "x", 5);
    await vi.advanceTimersByTimeAsync(1000);
    act(() => root.unmount());
  });
  expect(claimed).toHaveLength(1);
  expect(flushed).toEqual(claimed);
});

it("keeps the armed id when the SDK write declines and the legacy commit runs after the await", async () => {
  const { claimed, flushed } = await claimIdsSeenByFlush(async (recordEdit) => {
    const commit = async () => {
      const editIds = openStudioEdit((ids) => ids);
      await Promise.resolve();
      return recordEdit({ label: "Edit GSAP x", files: {}, editIds });
    };
    let ops!: ReturnType<typeof useGsapPropertyDebounce>;
    function Probe() {
      ops = useGsapPropertyDebounce(commit as never, {
        sdkSession: {} as never,
        sdkDeps: {} as never,
        activeCompPath: "index.html",
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(React.createElement(Probe)));
    ops.updateGsapProperty(selection, "tw-1", "x", 5);
    await vi.advanceTimersByTimeAsync(1000);
    act(() => root.unmount());
  });
  expect(claimed).toHaveLength(1);
  expect(flushed).toEqual(claimed);
});

it("claims the id of the edit addGsapProperty started in when its SDK write declines", async () => {
  const { claimed, flushed } = await claimIdsSeenByEarlyFlush(async (recordEdit) => {
    const commit = async () =>
      recordEdit({ label: "Add GSAP x", files: {}, editIds: openStudioEdit((ids) => ids) });
    let ops!: ReturnType<typeof useGsapPropertyDebounce>;
    function Probe() {
      ops = useGsapPropertyDebounce(commit as never, {
        sdkSession: {} as never,
        sdkDeps: {} as never,
        activeCompPath: "index.html",
      });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(React.createElement(Probe)));
    await trackedStudioEdit(() => ops.addGsapProperty(selection, "tw-1", "x"))();
    act(() => root.unmount());
  });
  expect(claimed).toHaveLength(1);
  expect(flushed).toEqual(claimed);
});
