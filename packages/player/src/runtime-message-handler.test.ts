import { describe, expect, it, vi } from "vitest";

import { handleRuntimeMessage, type MessageHandlerCallbacks } from "./runtime-message-handler.js";
import type { ParentMediaManager } from "./parent-media.js";
import type { ShaderLoaderState } from "./shader-loader-state.js";
import { MAX_MESSAGE_LIST, runtimeProtocolMetadata } from "@hyperframes/core/runtime/protocol";

// Only the stage-size branch is exercised here; the rest of the callback
// surface is satisfied with inert spies so the handler's type contract
// stays honest without pulling in the real player.
const makeCallbacks = (): MessageHandlerCallbacks => ({
  updateControlsTime: vi.fn(),
  updateControlsPlaying: vi.fn(),
  dispatchEvent: vi.fn(),
  onRuntimeReady: vi.fn(),
  onRuntimeDataApplied: vi.fn(),
  onRuntimeDataError: vi.fn(),
  onRuntimeTimelineReady: vi.fn(),
  setRuntimeFps: vi.fn(),
  seek: vi.fn(),
  play: vi.fn(),
  getLoop: vi.fn(() => false),
  media: {
    mirrorTime: vi.fn(),
    promoteToParentProxy: vi.fn(),
    setupFromList: vi.fn(),
  } as unknown as ParentMediaManager,
  getCompositionUrl: vi.fn(() => null),
  getPlaybackState: vi.fn(() => ({ currentTime: 0, duration: 0, paused: true, lastUpdateMs: 0 })),
  setPlaybackState: vi.fn(),
  setScenes: vi.fn(),
  getShaderLoadingMode: vi.fn(() => "auto"),
  shaderLoader: { update: vi.fn() } as unknown as ShaderLoaderState,
  setCompositionSize: vi.fn(),
  sendControl: vi.fn(),
  getIframeDoc: vi.fn(() => null),
});

const stageSizeEvent = (width: unknown, height: unknown, source: object): MessageEvent =>
  ({
    source,
    data: { source: "hf-preview", type: "stage-size", width, height },
  }) as unknown as MessageEvent;

describe("handleRuntimeMessage stage-size", () => {
  it("leaves the frame's size alone for a root's measured box, which follows the frame", () => {
    const frameWindow = {} as Window;
    const callbacks = makeCallbacks();
    const measured = {
      source: frameWindow,
      data: {
        source: "hf-preview",
        type: "stage-size",
        measuredSize: { width: 1280, height: 720 },
      },
    } as unknown as MessageEvent;

    handleRuntimeMessage(measured, frameWindow, callbacks);

    expect(callbacks.setCompositionSize).not.toHaveBeenCalled();
  });

  it("applies a finite positive stage size", () => {
    const frameWindow = {} as Window;
    const callbacks = makeCallbacks();

    handleRuntimeMessage(stageSizeEvent(1280, 720, frameWindow), frameWindow, callbacks);

    expect(callbacks.setCompositionSize).toHaveBeenCalledWith(1280, 720);
  });

  it.each([
    ["Infinity width", Infinity, 720],
    ["Infinity height", 1280, Infinity],
    ["NaN width", NaN, 720],
    ["zero width", 0, 720],
    ["negative height", 1280, -720],
    ["string width", "1280", 720],
  ])("ignores stage-size with %s", (_label, width, height) => {
    const frameWindow = {} as Window;
    const callbacks = makeCallbacks();

    handleRuntimeMessage(stageSizeEvent(width, height, frameWindow), frameWindow, callbacks);

    expect(callbacks.setCompositionSize).not.toHaveBeenCalled();
  });

  it("ignores messages from a different source window", () => {
    const frameWindow = {} as Window;
    const callbacks = makeCallbacks();

    handleRuntimeMessage(stageSizeEvent(1280, 720, {}), frameWindow, callbacks);

    expect(callbacks.setCompositionSize).not.toHaveBeenCalled();
  });
});

describe("handleRuntimeMessage runtime data errors", () => {
  it("routes a correlated channel-scoped error", () => {
    const frameWindow = {} as Window;
    const callbacks = makeCallbacks();
    handleRuntimeMessage(
      {
        source: frameWindow,
        data: {
          source: "hf-preview",
          type: "runtime-data-error",
          channel: "captions",
          requestId: 41,
          message: "attach failed",
        },
      } as MessageEvent,
      frameWindow,
      callbacks,
    );
    expect(callbacks.onRuntimeDataError).toHaveBeenCalledWith("captions", 41, "attach failed");
  });

  it("routes a correlated successful application", () => {
    const frameWindow = {} as Window;
    const callbacks = makeCallbacks();
    handleRuntimeMessage(
      {
        source: frameWindow,
        data: {
          source: "hf-preview",
          type: "runtime-data-applied",
          channel: "captions",
          requestId: 42,
        },
      } as MessageEvent,
      frameWindow,
      callbacks,
    );
    expect(callbacks.onRuntimeDataApplied).toHaveBeenCalledWith("captions", 42);
  });
});

describe("handleRuntimeMessage media autoplay fallback", () => {
  const autoplayBlockedEvent = (source: object): MessageEvent =>
    ({
      source,
      data: { source: "hf-preview", type: "media-autoplay-blocked" },
    }) as unknown as MessageEvent;

  it("promotes, leaving the mute to the copies", () => {
    const frameWindow = {} as Window;
    const callbacks = makeCallbacks();

    handleRuntimeMessage(autoplayBlockedEvent(frameWindow), frameWindow, callbacks);

    expect(callbacks.media.promoteToParentProxy).toHaveBeenCalled();
    expect(callbacks.sendControl).not.toHaveBeenCalled();
  });

  it("builds a sealed film's copies from the runtime's list, against the composition's own address", () => {
    const frameWindow = {} as Window;
    const callbacks = {
      ...makeCallbacks(),
      getCompositionUrl: () => "https://films.test/f/index.html",
    };
    const media = [
      { kind: "audio", src: "https://films.test/f/a.m4a", start: 0, duration: 5, mediaStart: 0 },
    ];

    handleRuntimeMessage(
      {
        source: frameWindow,
        data: { source: "hf-preview", type: "media-autoplay-blocked", media },
      } as unknown as MessageEvent,
      frameWindow,
      callbacks,
    );

    expect(callbacks.media.setupFromList).toHaveBeenCalledWith(
      media,
      "https://films.test/f/index.html",
    );
    const order = (fn: unknown) => (fn as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!;
    expect(order(callbacks.media.setupFromList)).toBeLessThan(
      order(callbacks.media.promoteToParentProxy),
    );
  });

  // fails without the fix: a player asking for the list to decode it had no answer to read.
  it("builds a sealed film's copies from a list it asked for, and leaves them unpromoted for its buffers", () => {
    const frameWindow = {} as Window;
    const onParentCopies = vi.fn();
    const callbacks = {
      ...makeCallbacks(),
      getCompositionUrl: () => "https://films.test/f/index.html",
      onParentCopies,
    };
    const media = [
      { kind: "audio", src: "https://films.test/f/a.m4a", start: 0, duration: 5, mediaStart: 0 },
    ];

    handleRuntimeMessage(
      {
        source: frameWindow,
        data: { source: "hf-preview", type: "parent-copies", media },
      } as unknown as MessageEvent,
      frameWindow,
      callbacks,
    );

    expect(callbacks.media.setupFromList).toHaveBeenCalledWith(
      media,
      "https://films.test/f/index.html",
    );
    expect(onParentCopies).toHaveBeenCalledOnce();
    expect(callbacks.media.promoteToParentProxy).not.toHaveBeenCalled();
  });

  it("does not promote or mute iframe output when the host vetoes the fallback", () => {
    const frameWindow = {} as Window;
    const callbacks = {
      ...makeCallbacks(),
      shouldPromoteMediaAutoplayFallback: vi.fn(() => false),
    };

    handleRuntimeMessage(autoplayBlockedEvent(frameWindow), frameWindow, callbacks);

    expect(callbacks.shouldPromoteMediaAutoplayFallback).toHaveBeenCalled();
    expect(callbacks.media.promoteToParentProxy).not.toHaveBeenCalled();
    expect(callbacks.sendControl).not.toHaveBeenCalled();
  });
});

describe("handleRuntimeMessage timeline ready", () => {
  const timelineEvent = (
    durationInFrames: unknown,
    source: object,
    metadata: Record<string, unknown> = {},
  ): MessageEvent =>
    ({
      source,
      data: {
        source: "hf-preview",
        type: "timeline",
        durationInFrames,
        scenes: [],
        ...metadata,
      },
    }) as unknown as MessageEvent;

  // fails without the fix: the scene list was walked to whatever length the film declared.
  it("reads no scenes from a list too long to walk", () => {
    const frameWindow = {} as Window;
    const scene = { id: "s", start: 0, duration: 1 };
    for (const scenes of [Array(MAX_MESSAGE_LIST + 1).fill(scene), new Array(2 ** 32 - 1)]) {
      const callbacks = makeCallbacks();
      handleRuntimeMessage(timelineEvent(120, frameWindow, { scenes }), frameWindow, callbacks);
      expect(callbacks.setScenes).toHaveBeenCalledWith([]);
    }
  });

  // fails without the fix: a refused scene list read as none, with nothing logged.
  it("logs a refused scene list once, until 10 s have passed", () => {
    vi.useFakeTimers({ now: Date.now() + 3_600_000 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const frameWindow = {} as Window;
    const scenes = new Array(2 ** 32 - 1);
    const post = () =>
      handleRuntimeMessage(
        timelineEvent(120, frameWindow, { scenes }),
        frameWindow,
        makeCallbacks(),
      );
    try {
      post();
      post();
      expect(warn).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith(
        "[hyperframes-player] ignored the film's scenes list: 4294967295 entries, over the 1000 it reads",
      );
      vi.advanceTimersByTime(10_000);
      post();
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("reports a finite positive timeline duration in seconds", () => {
    const frameWindow = {} as Window;
    const callbacks = makeCallbacks();

    handleRuntimeMessage(timelineEvent(120, frameWindow), frameWindow, callbacks);

    expect(callbacks.onRuntimeTimelineReady).toHaveBeenCalledWith(4, undefined);
  });

  it.each([
    [24, 48, 2],
    [60, 120, 2],
    [24_000 / 1_001, 24, 1.001],
  ])("uses explicit %s fps metadata", (fps, durationInFrames, expectedSeconds) => {
    const frameWindow = {} as Window;
    const callbacks = makeCallbacks();

    handleRuntimeMessage(
      timelineEvent(durationInFrames, frameWindow, runtimeProtocolMetadata(fps)),
      frameWindow,
      callbacks,
    );

    expect(callbacks.setRuntimeFps).toHaveBeenCalledWith(expect.closeTo(fps, 6));
    expect(callbacks.onRuntimeTimelineReady).toHaveBeenCalledWith(
      expect.closeTo(expectedSeconds, 6),
      undefined,
    );
  });

  it("prefers exact manifest seconds and dimensions over derived probes", () => {
    const frameWindow = {} as Window;
    const callbacks = makeCallbacks();

    handleRuntimeMessage(
      timelineEvent(999, frameWindow, {
        ...runtimeProtocolMetadata(60),
        durationSeconds: 4.25,
        compositionWidth: 1080,
        compositionHeight: 1920,
      }),
      frameWindow,
      callbacks,
    );

    expect(callbacks.onRuntimeTimelineReady).toHaveBeenCalledWith(4.25, undefined);
    expect(callbacks.setCompositionSize).toHaveBeenCalledWith(1080, 1920);
  });

  it("rejects unknown protocol majors with a public diagnostic event", () => {
    const frameWindow = {} as Window;
    const callbacks = makeCallbacks();

    handleRuntimeMessage(
      timelineEvent(120, frameWindow, { protocolVersion: 2 }),
      frameWindow,
      callbacks,
    );

    expect(callbacks.onRuntimeTimelineReady).not.toHaveBeenCalled();
    const event = vi.mocked(callbacks.dispatchEvent).mock.calls[0]?.[0] as CustomEvent;
    expect(event.type).toBe("runtimeprotocolerror");
    expect(event.detail).toMatchObject({
      code: "unsupported_protocol_version",
      receivedVersion: 2,
    });
  });

  it("does not report invalid timeline durations as ready", () => {
    const frameWindow = {} as Window;
    const callbacks = makeCallbacks();

    handleRuntimeMessage(timelineEvent(Infinity, frameWindow), frameWindow, callbacks);

    expect(callbacks.onRuntimeTimelineReady).not.toHaveBeenCalled();
  });
});

describe("handleRuntimeMessage assets-ready", () => {
  const frame = {};
  const send = (callbacks: MessageHandlerCallbacks, data: Record<string, unknown>) =>
    handleRuntimeMessage(
      { source: frame, data: { source: "hf-preview", ...data } } as unknown as MessageEvent,
      frame as Window,
      callbacks,
    );

  it("reports whether the runtime has settled its assets on its timeline", () => {
    const callbacks = makeCallbacks();
    send(callbacks, { type: "timeline", durationInFrames: 60, assetsReady: false });
    send(callbacks, { type: "timeline", durationInFrames: 60, assetsReady: true });
    send(callbacks, { type: "timeline", durationInFrames: 60 });
    expect(callbacks.onRuntimeTimelineReady).toHaveBeenNthCalledWith(1, 2, false);
    expect(callbacks.onRuntimeTimelineReady).toHaveBeenNthCalledWith(2, 2, true);
    expect(callbacks.onRuntimeTimelineReady).toHaveBeenNthCalledWith(3, 2, undefined);
  });

  it("forwards the runtime's assets-ready result", () => {
    const callbacks = makeCallbacks();
    callbacks.onRuntimeAssetsReady = vi.fn();
    send(callbacks, { type: "assets-ready", timedOut: true });
    expect(callbacks.onRuntimeAssetsReady).toHaveBeenCalledWith(true);
  });
});

describe("handleRuntimeMessage preview timing", () => {
  const timingFrom = (frameWindow: Window, timing: unknown) =>
    ({
      source: frameWindow,
      data: { source: "hf-preview", type: "preview-timing", timing },
    }) as MessageEvent;

  it("emits the runtime's timing as a previewtiming event, and nothing for a message with none", () => {
    const frameWindow = {} as Window;
    const callbacks = makeCallbacks();
    const timing = { load: { firstPlayingMs: 820 }, playback: { holds: 1 } };
    handleRuntimeMessage(timingFrom(frameWindow, timing), frameWindow, callbacks);
    handleRuntimeMessage(timingFrom(frameWindow, null), frameWindow, callbacks);
    expect(callbacks.dispatchEvent).toHaveBeenCalledTimes(1);
    const [event] = vi.mocked(callbacks.dispatchEvent).mock.calls[0] as [CustomEvent];
    expect([event.type, event.detail]).toEqual(["previewtiming", timing]);
  });
});

describe("handleRuntimeMessage playback state", () => {
  // fails without the fix: the handler left the runtime's buffering flag out of the playback state, so no waiting.
  it("announces waiting while the runtime holds for media, and playing once it moves", () => {
    const frameWindow = {} as Window;
    const callbacks = makeCallbacks();
    let state = { currentTime: 1, duration: 10, paused: false, lastUpdateMs: 0 };
    vi.mocked(callbacks.getPlaybackState).mockImplementation(() => state);
    vi.mocked(callbacks.setPlaybackState).mockImplementation((next) => void (state = next));
    const stateMessage = (buffering: boolean, currentTime: number) =>
      ({
        source: frameWindow,
        data: {
          source: "hf-preview",
          type: "state",
          isPlaying: true,
          buffering,
          currentTime,
          frame: currentTime * 30,
        },
      }) as unknown as MessageEvent;
    for (const [buffering, time] of [
      [true, 1],
      [true, 1],
      [false, 1.1],
    ] as const)
      handleRuntimeMessage(stateMessage(buffering, time), frameWindow, callbacks);
    const sent = vi.mocked(callbacks.dispatchEvent).mock.calls.map(([event]) => event.type);
    expect(sent.filter((type) => type !== "timeupdate")).toEqual(["waiting", "playing"]);
  });
});
