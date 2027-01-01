// @vitest-environment happy-dom
import { MAX_AUTOMATION_POINTS } from "@hyperframes/core/audio-automation";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { createRoot } from "react-dom/client";
import { useVolumeAutomation, type VolumeAutomationBinding } from "./useVolumeAutomation";
import type { DomEditSelection } from "./domEditingTypes";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The clip-local playhead time the hook derives is `currentTime - data-start`,
// clamped to `data-duration`: tests that care about it set both attributes.
function bind(dataAttributes: Record<string, string>, currentTime = 0) {
  const onSetAttributeQuiet = vi.fn();
  const captured: { current: VolumeAutomationBinding | null } = { current: null };
  function Probe() {
    captured.current = useVolumeAutomation(
      { dataAttributes } as unknown as DomEditSelection,
      currentTime,
      onSetAttributeQuiet,
    );
    return null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  act(() => {
    createRoot(host).render(<Probe />);
  });
  if (!captured.current) throw new Error("hook never ran");
  return { binding: captured.current, onSetAttributeQuiet };
}

const volumeLane = (v: number) =>
  JSON.stringify({ version: 1, lanes: [{ target: "volume", points: [{ t: 0, v }] }] });

const writtenAutomation = (onSetAttributeQuiet: ReturnType<typeof vi.fn>) =>
  JSON.parse(String(onSetAttributeQuiet.mock.calls[0][1]));

describe("useVolumeAutomation", () => {
  it("reports an unautomated track", () => {
    expect(bind({ volume: "0.55" }).binding.volumeAutomated).toBe(false);
  });

  it("reports a track with a volume lane", () => {
    expect(bind({ volume: "0.55", automation: volumeLane(0.2) }).binding.volumeAutomated).toBe(
      true,
    );
  });

  it("does not count an FX lane as automating the volume", () => {
    const automation = JSON.stringify({
      version: 1,
      lanes: [{ target: "fx.n1.frequency", points: [{ t: 0, v: 400 }] }],
    });
    expect(bind({ volume: "0.55", automation }).binding.volumeAutomated).toBe(false);
  });

  it("seeds a new lane at unity, which data-volume then multiplies", () => {
    // Automating a track must not change how loud it is.
    const { binding, onSetAttributeQuiet } = bind({ volume: "0.55" });
    act(() => binding.onAutomateVolume());
    expect(onSetAttributeQuiet).toHaveBeenCalledWith(
      "data-automation",
      JSON.stringify({ version: 1, lanes: [{ target: "volume", points: [{ t: 0, v: 1 }] }] }),
    );
  });

  it("keeps FX lanes when adding the volume one", () => {
    const automation = JSON.stringify({
      version: 1,
      lanes: [{ target: "fx.n1.frequency", points: [{ t: 0, v: 400 }] }],
    });
    const { binding, onSetAttributeQuiet } = bind({ volume: "0.4", automation });
    act(() => binding.onAutomateVolume());
    expect(
      writtenAutomation(onSetAttributeQuiet).lanes.map((l: { target: string }) => l.target),
    ).toEqual(["fx.n1.frequency", "volume"]);
  });

  it("deletes only the volume lane", () => {
    const automation = JSON.stringify({
      version: 1,
      lanes: [
        { target: "volume", points: [{ t: 0, v: 0.2 }] },
        { target: "fx.n1.frequency", points: [{ t: 0, v: 400 }] },
      ],
    });
    const { binding, onSetAttributeQuiet } = bind({ volume: "0.4", automation });
    act(() => binding.onRemoveVolumeAutomation());
    expect(
      writtenAutomation(onSetAttributeQuiet).lanes.map((l: { target: string }) => l.target),
    ).toEqual(["fx.n1.frequency"]);
  });

  it("clears the attribute when the volume lane was the only one", () => {
    const { binding, onSetAttributeQuiet } = bind({ volume: "0.4", automation: volumeLane(0.2) });
    act(() => binding.onRemoveVolumeAutomation());
    // Null, not "": the quiet path removes an attribute it is given null for.
    expect(onSetAttributeQuiet).toHaveBeenCalledWith("data-automation", null);
  });

  it("reads an unreadable attribute as no automation", () => {
    expect(bind({ volume: "0.55", automation: "{not json" }).binding.volumeAutomated).toBe(false);
  });

  it("seeds at unity when data-volume is present but empty", () => {
    // Number("") is 0, so `?? "1"` alone seeded the lane at silence while the
    // engine read the same empty attribute as unity.
    const { binding, onSetAttributeQuiet } = bind({ volume: "" });
    act(() => binding.onAutomateVolume());
    expect(writtenAutomation(onSetAttributeQuiet).lanes[0].points[0].v).toBe(1);
  });

  it("seeds at unity when data-volume is not a number", () => {
    const { binding, onSetAttributeQuiet } = bind({ volume: "loud" });
    act(() => binding.onAutomateVolume());
    expect(writtenAutomation(onSetAttributeQuiet).lanes[0].points[0].v).toBe(1);
  });
});

describe("useVolumeAutomation speed lane", () => {
  const rateLane = JSON.stringify({
    version: 1,
    lanes: [
      {
        target: "rate",
        points: [
          { t: 0, v: 1 },
          { t: 4, v: 4 },
        ],
      },
    ],
  });

  it("seeds a rate lane at the clip's constant rate so automating does not change the speed", () => {
    const { binding, onSetAttributeQuiet } = bind({ "playback-rate": "2" });
    binding.rate.onAutomate();
    expect(writtenAutomation(onSetAttributeQuiet).lanes).toEqual([
      { target: "rate", points: [{ t: 0, v: 2 }] },
    ]);
  });

  it("reports the lane's geometric value at the playhead", () => {
    // 1x to 4x over 4s: halfway is 2x, not the linear 2.5x
    const { binding } = bind({ automation: rateLane, start: "0", duration: "4" }, 2);
    expect(binding.rate.automated).toBe(true);
    expect(binding.rate.automatedValue).toBeCloseTo(2, 5);
  });

  it("skips the save for a full rate lane and still replaces a nearby point", () => {
    const points = Array.from({ length: MAX_AUTOMATION_POINTS }, (_, i) => ({ t: i, v: 1 }));
    const automation = JSON.stringify({ version: 1, lanes: [{ target: "rate", points }] });
    const attrs = { automation, start: "0", duration: "512" };
    const gap = bind(attrs, 0.5);
    gap.binding.rate.onCommitAt(3);
    expect(gap.onSetAttributeQuiet).not.toHaveBeenCalled();
    const near = bind(attrs, 1.01);
    near.binding.rate.onCommitAt(3);
    expect(writtenAutomation(near.onSetAttributeQuiet).lanes[0].points[1]).toEqual({
      t: 1.01,
      v: 3,
    });
  });

  it("writes a keyframe on the rate lane and leaves the volume lane alone", () => {
    const both = JSON.stringify({
      version: 1,
      lanes: [
        { target: "volume", points: [{ t: 0, v: 0.5 }] },
        { target: "rate", points: [{ t: 0, v: 1 }] },
      ],
    });
    const { binding, onSetAttributeQuiet } = bind(
      { automation: both, start: "0", duration: "4" },
      2,
    );
    binding.rate.onCommitAt(3);
    const lanes = writtenAutomation(onSetAttributeQuiet).lanes;
    expect(lanes.find((l: { target: string }) => l.target === "volume").points).toEqual([
      { t: 0, v: 0.5 },
    ]);
    expect(lanes.find((l: { target: string }) => l.target === "rate").points).toContainEqual({
      t: 2,
      v: 3,
    });
  });

  it("stretches a preset over the clip's duration", () => {
    const { binding, onSetAttributeQuiet } = bind({ start: "0", duration: "8" });
    binding.rate.onApplyPreset("flash-out");
    const lane = writtenAutomation(onSetAttributeQuiet).lanes[0];
    expect(lane.target).toBe("rate");
    expect(lane.points.at(-1).t).toBe(8);
  });

  it("offers no preset while the clip has no known duration, and writes nothing", () => {
    const { binding, onSetAttributeQuiet } = bind({ start: "0" });
    expect(binding.rate.canApplyPreset).toBe(false);
    binding.rate.onApplyPreset("flash-out");
    expect(onSetAttributeQuiet).not.toHaveBeenCalled();
  });
});
