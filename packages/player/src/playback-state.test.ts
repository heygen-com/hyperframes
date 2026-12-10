import { describe, expect, it } from "vitest";
import type { ParentMediaManager } from "./parent-media.js";
import { applyRuntimeStateMessage, type PlaybackState } from "./playback-state.js";

function harness(paused: boolean) {
  const events: string[] = [];
  let state: PlaybackState = { currentTime: 1, duration: 10, paused, lastUpdateMs: 0 };
  const apply = (isPlaying: boolean, time = 1, buffering = false) =>
    (state = applyRuntimeStateMessage(
      { frame: time * 30, currentTime: time, isPlaying, buffering },
      30,
      state,
      {
        updateControlsTime: () => {},
        updateControlsPlaying: () => {},
        dispatchEvent: (event) => {
          if (event.type !== "timeupdate") events.push(event.type);
        },
        seek: () => {},
        play: () => {},
        getLoop: () => false,
        media: { audioOwner: "iframe" } as unknown as ParentMediaManager,
      },
    ));
  return { events, apply };
}

describe("applyRuntimeStateMessage", () => {
  it("announces play when the runtime starts on its own", () => {
    const { events, apply } = harness(true);
    expect(apply(true).paused).toBe(false);
    expect(events).toEqual(["play"]);
  });

  it("announces pause when the runtime stops on its own", () => {
    const { events, apply } = harness(false);
    expect(apply(false, 4).paused).toBe(true);
    expect(events).toEqual(["pause"]);
  });

  it("announces nothing when the runtime confirms the state the player already has", () => {
    for (const paused of [true, false]) {
      const { events, apply } = harness(paused);
      apply(!paused);
      expect(events).toEqual([]);
    }
  });

  it("announces waiting while the runtime holds for media, and playing once it moves", () => {
    const { events, apply } = harness(false);
    apply(true, 1, true);
    apply(true, 1, true);
    expect(events).toEqual(["waiting"]);
    apply(true, 1.1, false);
    expect(events).toEqual(["waiting", "playing"]);
  });

  it("announces no playing when a pause ends the hold", () => {
    const { events, apply } = harness(false);
    apply(true, 1, true);
    apply(false, 1, false);
    expect(events).toEqual(["waiting", "pause"]);
  });

  it("announces only ended when the runtime finishes", () => {
    const { events, apply } = harness(false);
    expect(apply(false, 10).paused).toBe(true);
    expect(events).toEqual(["ended"]);
  });
});
