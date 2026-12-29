import { assert, describe, expect, it } from "vitest";
import { sourceTimeAt } from "@hyperframes/core/speed-ramp";
import { clipSyncState, syncPartnerOf } from "./clipSync";
import { clipRateSpec } from "./timelineGroupEditing";

const clip = (id: string, tag: string, start: number, extra: Record<string, unknown> = {}) => ({
  id,
  tag,
  start,
  duration: 4,
  track: 0,
  syncOrigin: "lk-1",
  ...extra,
});

describe("syncPartnerOf", () => {
  it("pairs a video with the audio sharing its sync origin, not another video", () => {
    const v = clip("v", "video", 0);
    const a = clip("a", "audio", 0);
    const other = clip("v2", "video", 0);
    expect(syncPartnerOf(a, [v, a, other])?.id).toBe("v");
    expect(syncPartnerOf(v, [v, a, other])?.id).toBe("a");
  });

  it("ignores clips with no or another origin", () => {
    const v = clip("v", "video", 0);
    expect(syncPartnerOf(v, [v, clip("a", "audio", 0, { syncOrigin: "lk-2" })])).toBeNull();
    expect(syncPartnerOf({ ...v, syncOrigin: undefined }, [v])).toBeNull();
  });

  it.each([{ sourceFile: "child.html" }, { compositionScope: "child" }])(
    "never pairs across compositions reusing an origin (%o)",
    (scope) => {
      const v = clip("v", "video", 0);
      expect(syncPartnerOf(v, [v, clip("a", "audio", 0, scope)])).toBeNull();
    },
  );

  it("after a split, picks the partner sharing the most timeline", () => {
    const a = clip("a", "audio", 4.2);
    const left = clip("v", "video", 0);
    const right = clip("v-split", "video", 4);
    expect(syncPartnerOf(a, [left, right, a])?.id).toBe("v-split");
  });
});

describe("clipSyncState", () => {
  const rate = (...values: number[]) =>
    JSON.stringify({
      version: 1,
      lanes: [{ target: "rate", points: values.map((v, t) => ({ t, v })) }],
    });

  it("slips one late second by two source seconds at a flat 2x speed", () => {
    const speed = { playbackRate: 1, automation: rate(2, 2) };
    const v = { ...clip("v", "video", 0), ...speed };
    const a = { ...clip("a", "audio", 1), ...speed };
    const state = clipSyncState(a, [v, a], 30);
    expect(state?.frames).toBe(30);
    const playbackStart = state?.slipMediaStart;
    assert.isNumber(playbackStart);
    expect(playbackStart).toBe(2);
    const slipped = { ...a, playbackStart };
    expect(clipSyncState(slipped, [v, slipped], 30)).toBeNull();
    for (const time of [1, 1 + 1 / 30, 3]) {
      expect(slipped.playbackStart + sourceTimeAt(clipRateSpec(a), time - a.start)).toBeCloseTo(
        sourceTimeAt(clipRateSpec(v), time - v.start),
      );
    }
  });

  it("still sees 15 frames of drift after a one-second slip at 2x", () => {
    const v = clip("v", "video", 0, { automation: rate(2) });
    const a = clip("a", "audio", 1, { automation: rate(2), playbackStart: 1 });
    const state = clipSyncState(a, [v, a], 30);
    expect(state?.frames).toBe(15);
    expect(state?.moveStart).toBe(0.5);
    expect(state?.slipMediaStart).toBe(2);
  });

  it("compares the rates that play even when the base speeds differ", () => {
    const v = clip("v", "video", 0, { playbackRate: 2, playbackStart: 1 });
    const a = clip("a", "audio", 1, { playbackRate: 1, automation: rate(2) });
    expect(clipSyncState(a, [v, a], 30)?.slipMediaStart).toBe(3);
  });

  it.each([
    { label: "different speeds", video: rate(2), audio: rate(1) },
    { label: "matching ramps", video: rate(1, 2, 1), audio: rate(1, 2, 1) },
    { label: "a ramp on one side", video: rate(1, 2, 1), audio: undefined },
  ])("offers no fixed correction for $label", ({ video, audio }) => {
    const v = clip("v", "video", 0, { automation: video });
    const a = clip("a", "audio", 1, { automation: audio });
    expect(clipSyncState(a, [v, a], 30)).toBeNull();
    expect(clipSyncState(v, [v, a], 30)).toBeNull();
  });

  it("offers a slip when a ramp starts after a trimmed clip ends", () => {
    const v = clip("v", "video", 0, { playbackRate: 2 });
    const a = clip("a", "audio", 1, { automation: rate(2, 2, 2, 2, 2, 2, 3) });
    expect(clipSyncState(a, [v, a], 30)?.slipMediaStart).toBe(2);
  });

  it("uses the base speed for a clip with only volume automation", () => {
    const automation = JSON.stringify({
      version: 1,
      lanes: [{ target: "volume", points: [{ t: 0, v: 0.5 }] }],
    });
    const v = clip("v", "video", 0, { playbackRate: 2 });
    const a = clip("a", "audio", 1, { playbackRate: 2, automation });
    expect(clipSyncState(a, [v, a], 30)?.slipMediaStart).toBe(2);
  });

  it("is null in sync and signed per side when drifted", () => {
    const v = clip("v", "video", 1);
    expect(clipSyncState(v, [v, clip("a", "audio", 1)], 30)).toBeNull();
    const late = clip("a", "audio", 1 + 10 / 30);
    expect(clipSyncState(late, [v, late], 30)?.frames).toBe(10);
    expect(clipSyncState(v, [v, late], 30)?.frames).toBe(-10);
  });

  it("offers move and slip targets that each restore sync", () => {
    const v = clip("v", "video", 1, { playbackStart: 0 });
    const a = clip("a", "audio", 1.5, { playbackStart: 0 });
    const state = clipSyncState(a, [v, a], 30);
    expect(state?.moveStart).toBeCloseTo(1);
    expect(state?.slipMediaStart).toBeCloseTo(0.5);
  });

  it("has no badge when the halves play at different rates", () => {
    const v = clip("v", "video", 1, { playbackRate: 2 });
    const a = clip("a", "audio", 2);
    expect(clipSyncState(a, [v, a], 30)).toBeNull();
  });
});
