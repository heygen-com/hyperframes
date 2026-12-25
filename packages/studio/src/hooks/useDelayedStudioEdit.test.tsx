// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { flushStudioPendingEdits } from "../utils/studioPendingEdits";
import { useDelayedStudioEdit, type DelayedStudioEdit } from "./useDelayedStudioEdit";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function unmountedDelayedEdit(onUnmount: "commit" | "drop"): DelayedStudioEdit {
  let delayed!: DelayedStudioEdit;
  function Holder() {
    delayed = useDelayedStudioEdit(onUnmount);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Holder />));
  act(() => root.unmount());
  return delayed;
}

it.each([
  ["drop", 0],
  ["commit", 1],
] as const)(
  "leaves nothing pending for a flush when a %s edit is held after its control unmounted",
  async (onUnmount, runs) => {
    const delayed = unmountedDelayedEdit(onUnmount);
    const run = vi.fn();
    delayed.open(run);
    delayed.schedule(run, 40);
    const settled = vi.fn();
    void flushStudioPendingEdits().then(settled);
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledTimes(runs * 2);
  },
);
