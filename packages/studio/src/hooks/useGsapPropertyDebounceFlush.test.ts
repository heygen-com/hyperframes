// @vitest-environment happy-dom
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseGsapScriptAcorn } from "@hyperframes/parsers/gsap-parser-acorn";
import { updateAnimationInScript } from "@hyperframes/parsers/gsap-writer-acorn";
import { useGsapPropertyDebounce } from "./useGsapPropertyDebounce";
import { flushStudioPendingEdits } from "../utils/studioPendingEdits";
import type { DomEditSelection } from "../components/editor/domEditingTypes";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// The SDK path is gated on STUDIO_SDK_CUTOVER_ENABLED; keep it OFF so the flush
// routes through commitMutationSafely (the spy we count), keeping the test about
// flush TIMING, not the SDK write path.
vi.mock("../components/editor/manualEditingAvailability", () => ({
  STUDIO_SDK_CUTOVER_ENABLED: false,
}));
vi.mock("../utils/studioTelemetry", () => ({ trackStudioEvent: vi.fn() }));

const selection = { sourceFile: "index.html" } as unknown as DomEditSelection;

describe("useGsapPropertyDebounce flush stability (finding #7)", () => {
  let container: HTMLDivElement;
  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
  });
  afterEach(() => {
    vi.useRealTimers();
    container.remove();
  });

  function mountEditor(commit: Parameters<typeof useGsapPropertyDebounce>[0]) {
    let update!: ReturnType<typeof useGsapPropertyDebounce>["updateGsapProperty"];
    function Harness() {
      update = useGsapPropertyDebounce(commit).updateGsapProperty;
      return null;
    }
    const root = createRoot(container);
    const render = () => act(() => root.render(React.createElement(Harness)));
    render();
    return { update, render, unmount: () => act(() => root.unmount()) };
  }

  it.each(["flush", "timer", "unmount"])(
    "keeps both coordinates after quick edits and %s",
    async (finish) => {
      let script = `const tl = gsap.timeline();
      tl.to("#box", { duration: 1, x: 100, y: 50, opacity: 1 });`;
      const read = () => parseGsapScriptAcorn(script).animations[0]!;
      const commit = vi.fn(
        async (_selection: DomEditSelection, mutation: Record<string, unknown>) => {
          const changes =
            mutation.type === "update-properties"
              ? (mutation.properties as Record<string, number | string>)
              : { [String(mutation.property)]: mutation.value as number | string };
          script = updateAnimationInScript(script, String(mutation.animationId), {
            properties: { ...read().properties, ...changes },
          });
        },
      );
      const { update, render, unmount } = mountEditor(commit);
      const id = read().id;
      update(selection, id, "x", 10);
      vi.advanceTimersByTime(40);
      update(selection, id, "x", 12);
      vi.advanceTimersByTime(40);
      render();
      update(selection, id, "y", 25);
      expect(commit).not.toHaveBeenCalled();
      if (finish === "flush") await flushStudioPendingEdits();
      if (finish === "unmount") unmount();
      await vi.advanceTimersByTimeAsync(200);
      if (finish !== "unmount") unmount();
      expect(read().properties).toEqual({ x: 12, y: 25, opacity: 1 });
      expect(commit).toHaveBeenCalledTimes(1);
    },
  );

  it("reports a refused pair once and blocks the flush", async () => {
    const error = new Error("save failed");
    const commit = vi.fn().mockRejectedValue(error);
    const { update, unmount } = mountEditor(commit);
    update(selection, "tw-1", "y", 25);
    update(selection, "tw-1", "x", 12);
    await expect(flushStudioPendingEdits()).resolves.toMatchObject({ status: "failed", error });
    unmount();
    await vi.advanceTimersByTimeAsync(200);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith(
      selection,
      { type: "update-properties", animationId: "tw-1", properties: { x: 12, y: 25 } },
      expect.objectContaining({ label: "Edit GSAP x, y" }),
    );
  });

  it("keeps different tweens and source files separate", async () => {
    const other = { ...selection, sourceFile: "other.html" };
    const commit = vi.fn().mockResolvedValue(undefined);
    const { update, unmount } = mountEditor(commit);
    update(selection, "tw-1", "x", 10);
    update(selection, "tw-2", "x", 20);
    update(other, "tw-2", "x", 30);
    await flushStudioPendingEdits();
    unmount();
    const keys = commit.mock.calls.map(([, , options]) => options.coalesceKey);
    expect(new Set(keys).size).toBe(3);
    expect(
      commit.mock.calls.map(([target, change]) => [
        target.sourceFile,
        change.animationId,
        change.value,
      ]),
    ).toEqual([
      ["index.html", "tw-1", 10],
      ["index.html", "tw-2", 20],
      ["other.html", "tw-2", 30],
    ]);
  });

  it("re-rendering the parent while an edit is pending does NOT flush early or duplicate commits", () => {
    const commitMutationSafely = vi.fn();
    let queueEdit: (() => void) | null = null;
    let forceRerender: (() => void) | null = null;

    function Harness() {
      const [tick, setTick] = useState(0);
      forceRerender = () => setTick((t) => t + 1);
      // A FRESH sdk wrapper literal every render — the exact churn that, before
      // the ref-stabilization fix, re-fired the unmount-flush cleanup effect.
      const ops = useGsapPropertyDebounce(commitMutationSafely, {
        sdkSession: null,
        sdkDeps: null,
        activeCompPath: "index.html",
      });
      queueEdit = () => ops.updateGsapProperty(selection, "tw-1", "x", tick + 1);
      return React.createElement("div", null, String(tick));
    }

    const root = createRoot(container);
    act(() => {
      root.render(React.createElement(Harness));
    });

    // Queue one pending edit.
    act(() => {
      queueEdit?.();
    });
    expect(commitMutationSafely).not.toHaveBeenCalled();

    // Re-render the parent several times BEFORE the debounce elapses. The bug
    // flushed (and recorded a commit) on every re-render via the cleanup effect.
    act(() => {
      forceRerender?.();
    });
    act(() => {
      forceRerender?.();
    });
    act(() => {
      forceRerender?.();
    });
    expect(commitMutationSafely).not.toHaveBeenCalled();

    // The debounce fires exactly once.
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(commitMutationSafely).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
  });

  it("reports a rejected debounced flush instead of leaking an unhandled rejection", async () => {
    const error = new Error("save failed");
    // As in Studio: the safe commit reports the failure and resolves, the plain one rejects.
    const commitMutation = vi.fn().mockRejectedValue(error);
    const commitMutationSafely = () => commitMutation().catch(() => {});
    const onFlushError = vi.fn();
    let queueEdit: (() => void) | null = null;

    function Harness() {
      const ops = useGsapPropertyDebounce(commitMutationSafely, {
        sdkSession: null,
        sdkDeps: null,
        activeCompPath: "index.html",
        commitMutation,
        onFlushError,
      });
      queueEdit = () => ops.updateGsapProperty(selection, "tw-1", "x", 42);
      return null;
    }

    const root = createRoot(container);
    await act(async () => {
      root.render(React.createElement(Harness));
    });
    act(() => queueEdit?.());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    expect(onFlushError).toHaveBeenCalledWith(
      error,
      selection,
      { type: "update-property", animationId: "tw-1", property: "x", value: 42 },
      "Edit GSAP x",
    );

    // fails without the fix: the refused value settled as saved, so an export went on without it.
    act(() => queueEdit?.());
    await expect(flushStudioPendingEdits()).resolves.toMatchObject({ status: "failed", error });
    act(() => root.unmount());
  });
});
