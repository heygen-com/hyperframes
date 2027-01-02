import { describe, expect, it } from "vitest";
import type { ParentMediaManager } from "./parent-media.js";
import { applyRuntimeStateMessage, type PlaybackState } from "./playback-state.js";

function harness(paused: boolean, extra: Partial<PlaybackState> = {}, loop = false) {
  const events: string[] = [];
  let state: PlaybackState = { currentTime: 1, duration: 10, paused, lastUpdateMs: 0, ...extra };
  const apply = (isPlaying: boolean, time = 1, buffering = false, playSeq?: number) =>
    (state = applyRuntimeStateMessage(
      { frame: time * 30, currentTime: time, isPlaying, buffering, playSeq },
      30,
      state,
      {
        updateControlsTime: () => {},
        updateControlsPlaying: () => {},
        dispatchEvent: (event) => {
          if (event.type !== "timeupdate") events.push(event.type);
        },
        seek: () => {},
        play: () => {
          events.push("restart");
          return 7;
        },
        getLoop: () => loop,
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

  it("restarts a loop once, and says it waits while the first clip still loads", () => {
    const { events, apply } = harness(false, { currentTime: 9 }, true);
    apply(false, 10);
    apply(true, 10, true, 7);
    expect(apply(true, 10, true, 7)).toMatchObject({ currentTime: 0, buffering: true });
    expect(events).toEqual(["restart", "waiting"]);
    apply(true, 0.1, false, 7);
    expect(events).toEqual(["restart", "waiting", "playing"]);
    apply(false, 10, false, 7);
    expect(events.at(-1)).toBe("restart");
  });

  it("does not end a replay again while its first clip still loads", () => {
    const { events, apply } = harness(false, { currentTime: 0, awaitingPlaySeq: 7 });
    apply(true, 10, true, 7);
    apply(true, 10, true, 7);
    expect(events).toEqual(["waiting"]);
  });

  it("announces no playing when a pause ends the hold", () => {
    const { events, apply } = harness(false);
    apply(true, 1, true);
    apply(false, 1, false);
    expect(events).toEqual(["waiting", "pause"]);
  });

  it("ignores a playing state the runtime sent before a local pause reached it", () => {
    const { events, apply } = harness(true, { awaitingPauseUntilMs: performance.now() + 1_000 });
    expect(apply(true).paused).toBe(true);
    expect(events).toEqual([]);
  });

  it("announces play once the runtime reports paused and then starts again, or plays past the wait", () => {
    const confirmed = harness(true, { awaitingPauseUntilMs: performance.now() + 1_000 });
    confirmed.apply(false);
    confirmed.apply(true);
    expect(confirmed.events).toEqual(["play"]);
    const kept = harness(true, { awaitingPauseUntilMs: performance.now() - 1 });
    kept.apply(true);
    expect(kept.events).toEqual(["play"]);
  });

  it("announces no wait for a hold the film's end cut short", () => {
    const { events, apply } = harness(false);
    apply(false, 10, true);
    expect(events).toEqual(["ended"]);
  });

  it("ignores an end from before a seek but honors the current play's end", () => {
    const { events, apply } = harness(false, { awaitingPlaySeq: 2 });
    expect(apply(false, 10, false, 1).currentTime).toBe(1);
    expect(events).toEqual([]);
    apply(false, 10, false, 2);
    expect(events).toEqual(["ended"]);
  });

  it("announces only ended when the runtime finishes", () => {
    const { events, apply } = harness(false);
    expect(apply(false, 10).paused).toBe(true);
    expect(events).toEqual(["ended"]);
  });
});
