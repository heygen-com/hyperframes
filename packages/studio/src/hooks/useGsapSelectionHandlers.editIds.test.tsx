// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { DomEditSelection } from "../components/editor/domEditingTypes";
import type { SafeGsapCommitMutation } from "./gsapScriptCommitTypes";
import { DomEditProvider, useDomEditActionsContext } from "../contexts/DomEditContext";
import { openStudioEdit, trackedStudioEdit } from "../utils/studioPendingEdits";
import {
  claimIdsSeenByEarlyFlush,
  claimSeenByFlushAtStart,
  UUID_PATTERN,
} from "../utils/trackedClaim.testUtils";
import { useGsapKeyframeOps } from "./useGsapKeyframeOps";
import { useGsapPropertyDebounce } from "./useGsapPropertyDebounce";
import { useGsapSelectionHandlers } from "./useGsapSelectionHandlers";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../utils/studioTelemetry", () => ({ trackStudioEvent: vi.fn() }));
vi.mock("../components/editor/manualEditingAvailability", () => ({
  STUDIO_SDK_CUTOVER_ENABLED: false,
  STUDIO_SDK_RESOLVER_SHADOW_ENABLED: false,
}));

const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).forEach((step) => step()));

const selection = {
  id: "box",
  hfId: "hf-box",
  selector: "#box",
  sourceFile: "index.html",
  element: document.createElement("div"),
} as unknown as DomEditSelection;

it("claims the id of the edit the canvas wrapper opened for a GSAP property add that falls back after the SDK declines", async () => {
  const { claimed, flushed } = await claimIdsSeenByEarlyFlush(async (recordEdit) => {
    const commit = async () =>
      recordEdit({ label: "Add GSAP x", files: {}, editIds: openStudioEdit((ids) => ids) });
    let actions!: ReturnType<typeof useDomEditActionsContext>;
    function Canvas() {
      actions = useDomEditActionsContext();
      return null;
    }
    function Harness() {
      const ops = useGsapPropertyDebounce(commit as never, {
        sdkSession: {} as never,
        sdkDeps: {} as never,
        activeCompPath: "index.html",
      });
      const handlers = useGsapSelectionHandlers({
        domEditSelection: selection,
        updateGsapProperty: vi.fn(),
        updateGsapMeta: vi.fn(),
        deleteGsapAnimation: vi.fn(),
        deleteAllForSelector: vi.fn(),
        addGsapAnimation: vi.fn(),
        addGsapProperty: ops.addGsapProperty,
        removeGsapProperty: ops.removeGsapProperty,
        updateGsapFromProperty: ops.updateGsapFromProperty,
        addGsapFromProperty: ops.addGsapFromProperty,
        removeGsapFromProperty: vi.fn(),
        addKeyframe: vi.fn(),
        addKeyframeBatch: vi.fn(),
        removeKeyframe: vi.fn(),
        moveKeyframe: vi.fn(),
        resizeKeyframedTween: vi.fn(),
        convertToKeyframes: vi.fn(),
        removeAllKeyframes: vi.fn(),
        handleDomManualEditsReset: vi.fn(),
        selectedGsapAnimations: [],
        showToast: vi.fn(),
      });
      const value = {
        handleGsapAddProperty: handlers.handleGsapAddProperty,
      } as unknown as Parameters<typeof DomEditProvider>[0]["value"];
      return (
        <DomEditProvider value={value}>
          <Canvas />
        </DomEditProvider>
      );
    }
    const root = createRoot(document.createElement("div"));
    act(() => root.render(<Harness />));
    cleanup.push(() => act(() => root.unmount()));
    await actions.handleGsapAddProperty("tw-1", "x");
  });
  expect(claimed).toEqual([expect.stringMatching(UUID_PATTERN)]);
  expect(flushed).toEqual(claimed);
});

it.each([
  ["inside a tracked edit", (reset: () => boolean) => trackedStudioEdit(reset)()],
  ["called on its own, as the hotkey does", (reset: () => boolean) => reset()],
])(
  "registers the reset-keyframes hotkey's write %s, so a flush after a declined SDK write names its claim",
  async (_, press) => {
    const { claimed, flushed } = await claimIdsSeenByEarlyFlush(async (recordEdit) => {
      const commit = async () =>
        recordEdit({ label: "Reset", files: {}, editIds: openStudioEdit((ids) => ids) });
      let reset!: () => boolean;
      function Harness() {
        const keyframes = useGsapKeyframeOps({
          activeCompPath: "index.html",
          commitMutation: commit as never,
          commitMutationSafely: commit as never,
          trackGsapSaveFailure: vi.fn(),
          sdkSession: {} as never,
          sdkDeps: {} as never,
        });
        reset = useGsapSelectionHandlers({
          domEditSelection: selection,
          updateGsapProperty: vi.fn(),
          updateGsapMeta: vi.fn(),
          deleteGsapAnimation: vi.fn(),
          deleteAllForSelector: vi.fn(),
          addGsapAnimation: vi.fn(),
          addGsapProperty: vi.fn(),
          removeGsapProperty: vi.fn(),
          updateGsapFromProperty: vi.fn(),
          addGsapFromProperty: vi.fn(),
          removeGsapFromProperty: vi.fn(),
          addKeyframe: vi.fn(),
          addKeyframeBatch: vi.fn(),
          removeKeyframe: vi.fn(),
          moveKeyframe: vi.fn(),
          resizeKeyframedTween: vi.fn(),
          convertToKeyframes: vi.fn(),
          removeAllKeyframes: keyframes.removeAllKeyframes,
          handleDomManualEditsReset: vi.fn(),
          selectedGsapAnimations: [{ id: "tw-1", keyframes: [] } as never],
          showToast: vi.fn(),
        }).handleResetSelectedElementKeyframes;
        return null;
      }
      const root = createRoot(document.createElement("div"));
      act(() => root.render(<Harness />));
      cleanup.push(() => act(() => root.unmount()));
      expect(press(reset)).toBe(true);
    });
    expect(claimed).toEqual([expect.stringMatching(UUID_PATTERN)]);
    expect(flushed).toEqual(claimed);
  },
);

it("saves a GSAP property drag once, under the id a flush started right after it names and waits on", async () => {
  const claims: string[][] = [];
  let root!: ReturnType<typeof createRoot>;
  const { claimed, flushed, flushWaitedForClaim } = await claimSeenByFlushAtStart(
    async (recordEdit) => {
      const commit: SafeGsapCommitMutation = async () => {
        const editIds = openStudioEdit((ids) => ids);
        claims.push(editIds);
        return recordEdit({ label: "Edit GSAP x", files: {}, editIds });
      };
      let actions!: ReturnType<typeof useDomEditActionsContext>;
      function Canvas() {
        actions = useDomEditActionsContext();
        return null;
      }
      function Harness() {
        const ops = useGsapPropertyDebounce(commit, undefined);
        const value = {
          handleGsapUpdateProperty: (animId: string, prop: string, next: number) =>
            ops.updateGsapProperty(selection, animId, prop, next),
        } as unknown as Parameters<typeof DomEditProvider>[0]["value"];
        return (
          <DomEditProvider value={value}>
            <Canvas />
          </DomEditProvider>
        );
      }
      root = createRoot(document.createElement("div"));
      act(() => root.render(<Harness />));
      actions.handleGsapUpdateProperty("tw-1", "x", 4);
      actions.handleGsapUpdateProperty("tw-1", "x", 5);
    },
  );
  act(() => root.unmount());
  expect(claims).toEqual([claimed]);
  expect(flushed).toContain(claimed?.[0]);
  expect(flushWaitedForClaim).toBe(true);
});
