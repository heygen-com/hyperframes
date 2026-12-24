// @vitest-environment happy-dom
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RecordEditInput } from "../../utils/studioFileHistory";
import { openStudioEdit } from "../../utils/studioPendingEdits";
import { claimSeenByFlushAtStart } from "../../utils/trackedClaim.testUtils";
import { ColorGradingSliderControl } from "./propertyPanelColorGradingSlider";
import { FlatSlider } from "./propertyPanelFlatPrimitives";
import { SliderControl } from "./propertyPanelPrimitives";
import { Transform3DCube } from "./Transform3DCube";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

type Record = (entry: RecordEditInput) => Promise<void>;

function claimingControl(render: (onCommit: (value: number) => Promise<void>) => ReactElement) {
  let record: Record = async () => {};
  const onCommit = (value: number) =>
    record({ label: `Set ${value}`, files: {}, editIds: openStudioEdit((ids) => ids) });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(render(onCommit)));
  return {
    host,
    claimWith: (recordEdit: Record) => (record = recordEdit),
    unmount: () => act(() => root.unmount()),
  };
}

function slideTo(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function flushedRightAfter(control: ReturnType<typeof claimingControl>, change: () => void) {
  const seen = await claimSeenByFlushAtStart(async (recordEdit) => {
    control.claimWith(recordEdit);
    change();
  });
  control.unmount();
  return seen;
}

function expectNamedAndAwaited(seen: Awaited<ReturnType<typeof claimSeenByFlushAtStart>>) {
  expect(seen.claimed).toHaveLength(1);
  expect(seen.flushed).toContain(seen.claimed?.[0]);
  expect(seen.flushWaitedForClaim).toBe(true);
}

it("commits a slider change still on its timer when a flush starts, under an id the flush names", async () => {
  const control = claimingControl((onCommit) => (
    <SliderControl
      trackName="Opacity"
      value={10}
      min={0}
      max={100}
      step={1}
      displayValue="10"
      onCommit={onCommit}
    />
  ));
  const input = control.host.querySelector<HTMLInputElement>('input[type="range"]')!;
  expectNamedAndAwaited(await flushedRightAfter(control, () => slideTo(input, "40")));
});

it("commits a color grading slider change still on its timer when a flush starts", async () => {
  const control = claimingControl((onCommit) => (
    <ColorGradingSliderControl
      label="Exposure"
      value={0}
      min={-100}
      max={100}
      step={1}
      displayValue="0"
      onCommit={onCommit}
    />
  ));
  const input = control.host.querySelector<HTMLInputElement>('input[type="range"]')!;
  expectNamedAndAwaited(await flushedRightAfter(control, () => slideTo(input, "40")));
});

it("commits a flat slider drag's trailing position when a flush starts inside the throttle window", async () => {
  const control = claimingControl((onCommit) => (
    <FlatSlider
      label="Opacity"
      value={5}
      min={0}
      max={100}
      tier="explicitCustom"
      displayValue="5%"
      onCommit={onCommit}
    />
  ));
  const track = control.host.querySelector<HTMLElement>('[data-flat-slider-track="true"]')!;
  Object.defineProperty(track, "getBoundingClientRect", {
    value: () => ({ left: 0, width: 200, top: 0, height: 20, right: 200, bottom: 20 }),
  });
  const pointer = (type: string, clientX: number) =>
    act(
      () =>
        void track.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId: 1 })),
    );
  pointer("pointerdown", 20);
  expectNamedAndAwaited(await flushedRightAfter(control, () => pointer("pointermove", 100)));
});

it("commits a depth scroll on the 3D cube still on its timer when a flush starts", async () => {
  const control = claimingControl((onCommit) => (
    <Transform3DCube
      pose={{ rotationX: 0, rotationY: 0, rotationZ: 0 }}
      onPoseCommit={() => {}}
      onDepthCommit={onCommit}
    />
  ));
  const svg = control.host.querySelector("svg")!;
  const scroll = () =>
    act(() => void svg.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, cancelable: true })));
  expectNamedAndAwaited(await flushedRightAfter(control, scroll));
});
