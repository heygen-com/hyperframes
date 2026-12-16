import { afterEach, describe, it, expect, vi } from "vitest";
import { installRuntimeControlBridge } from "./bridge";

function createMockDeps() {
  return {
    onPlay: vi.fn(),
    onPause: vi.fn(),
    onStopMedia: vi.fn(),
    onSeek: vi.fn(),
    onTick: vi.fn(),
    onSetMuted: vi.fn(),
    onSetVolume: vi.fn(),
    onSetMediaOutputMuted: vi.fn(),
    onSetNativeMediaSyncDisabled: vi.fn(),
    onSetWebAudioMediaDisabled: vi.fn(),
    onSetParentAudio: vi.fn(),
    onAudioClock: vi.fn(),
    onSetPlaybackRate: vi.fn(),
    onSetIdleHeartbeat: vi.fn(),
    onSetColorGrading: vi.fn(),
    onSetColorGradingCompare: vi.fn(),
    onSetRootDuration: vi.fn(),
    onSetPlayRange: vi.fn(),
    onEnablePickMode: vi.fn(),
    onDisablePickMode: vi.fn(),
    onSetRuntimeData: vi.fn(),
    onClearRuntimeData: vi.fn(),
    onScrubAudio: vi.fn(),
    getCanonicalFps: vi.fn(() => 30),
  };
}

function makeControlMessage(action: string, extra?: Record<string, unknown>) {
  return new MessageEvent("message", {
    source: window.parent,
    data: { source: "hf-parent", type: "control", action, ...extra },
  });
}

describe("installRuntimeControlBridge", () => {
  it("ignores inherited and unknown action names from an authorized sender", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    try {
      for (const action of [
        "__proto__",
        "constructor",
        "hasOwnProperty",
        "__defineGetter__",
        "toString",
        "unknown",
      ]) {
        expect(() => handler(makeControlMessage(action))).not.toThrow();
      }
      expect(deps.onPlay).not.toHaveBeenCalled();
      handler(makeControlMessage("play"));
      expect(deps.onPlay).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("message", handler);
    }
  });
  it("rejects foreign and null senders before dispatching controls", () => {
    const foreign = document.createElement("iframe");
    document.body.append(foreign);
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    try {
      for (const source of [foreign.contentWindow, null]) {
        handler(
          new MessageEvent("message", {
            source,
            data: { source: "hf-parent", type: "control", action: "play" },
          }),
        );
      }
      expect(deps.onPlay).not.toHaveBeenCalled();
      handler(
        new MessageEvent("message", {
          source: window,
          data: { source: "hf-parent", type: "control", action: "play" },
        }),
      );
      expect(deps.onPlay).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("message", handler);
      foreign.remove();
    }
  });
  it("accepts an embedding parent distinct from the runtime window", () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    vi.stubGlobal("parent", frame.contentWindow);
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    try {
      handler(makeControlMessage("play"));
      expect(deps.onPlay).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("message", handler);
      vi.unstubAllGlobals();
      frame.remove();
    }
  });
  it("dispatches play command", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("play"));
    expect(deps.onPlay).toHaveBeenCalledOnce();
    expect(deps.onPlay).toHaveBeenCalledWith();
    handler(makeControlMessage("play", { playSeq: 3 }));
    expect(deps.onPlay).toHaveBeenLastCalledWith(3);
    for (const bad of [0, -1, 1.5, "2", Number.NaN]) {
      handler(makeControlMessage("play", { playSeq: bad }));
    }
    expect(deps.onPlay).toHaveBeenCalledTimes(2);
  });

  it("dispatches pause command", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("pause"));
    expect(deps.onPause).toHaveBeenCalledOnce();
  });

  it("dispatches set and clear runtime data without global invocation", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    const payload = { version: 3, segments: [] };
    handler(
      makeControlMessage("set-runtime-data", {
        channel: "captions",
        payload,
        requestId: 41,
      }),
    );
    handler(
      makeControlMessage("clear-runtime-data", {
        channel: "captions",
        requestId: 42,
      }),
    );
    expect(deps.onSetRuntimeData).toHaveBeenCalledWith("captions", payload, 41);
    expect(deps.onClearRuntimeData).toHaveBeenCalledWith("captions", 42);
  });

  it("dispatches stop-media command", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("stop-media"));
    expect(deps.onStopMedia).toHaveBeenCalledOnce();
  });

  it("dispatches scrub-audio with the music row, the time and a volume held to 0..1", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    const target = { id: "music", hfId: "a1", sourceFile: "index.html" };

    handler(makeControlMessage("scrub-audio", { target, time: 0.5, volume: 3 }));
    handler(makeControlMessage("scrub-audio", { time: null }));

    expect(deps.onScrubAudio.mock.calls).toEqual([
      [target, 0.5, 1],
      [null, null, 0],
    ]);
  });

  it.each([
    ["a target without an id", { target: { hfId: "a1" }, time: 0.5, volume: 1 }],
    ["a time that is not a number", { target: null, time: "0.5", volume: 1 }],
    ["no volume", { target: null, time: 0.5 }],
  ])("drops scrub-audio with %s", (_name, extra) => {
    const deps = createMockDeps();
    installRuntimeControlBridge(deps)(makeControlMessage("scrub-audio", extra));
    expect(deps.onScrubAudio).not.toHaveBeenCalled();
  });

  it("dispatches seek command with frame and mode", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("seek", { frame: 150, seekMode: "drag" }));
    expect(deps.onSeek).toHaveBeenCalledWith(5, "drag");
  });

  it("prefers canonical seconds in protocol v1 seek messages", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(
      makeControlMessage("seek", {
        protocolVersion: 1,
        capabilities: ["seconds-time", "rational-fps", "seek-keep-playing"],
        fps: { numerator: 60, denominator: 1 },
        timeSeconds: 2.5,
        frame: 999,
      }),
    );
    expect(deps.onSeek).toHaveBeenCalledWith(2.5, "commit");
  });

  it("seek defaults frame to 0 and seekMode to commit", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("seek"));
    expect(deps.onSeek).toHaveBeenCalledWith(0, "commit");
  });

  it("dispatches set-muted command", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-muted", { muted: true }));
    expect(deps.onSetMuted).toHaveBeenCalledWith(true);
  });

  it("dispatches set-volume command", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-volume", { volume: 0.5 }));
    expect(deps.onSetVolume).toHaveBeenCalledWith(0.5);
  });

  it("clamps set-volume to [0, 1]", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-volume", { volume: 1.5 }));
    expect(deps.onSetVolume).toHaveBeenCalledWith(1);
    handler(makeControlMessage("set-volume", { volume: -0.5 }));
    expect(deps.onSetVolume).toHaveBeenCalledWith(0);
  });

  it("defaults volume to 1 when absent", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-volume"));
    expect(deps.onSetVolume).toHaveBeenCalledWith(1);
  });

  it("dispatches set-media-output-muted command", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-media-output-muted", { muted: true }));
    expect(deps.onSetMediaOutputMuted).toHaveBeenCalledWith(true);
    handler(makeControlMessage("set-media-output-muted", { muted: false }));
    expect(deps.onSetMediaOutputMuted).toHaveBeenCalledWith(false);
  });

  it("set-media-output-muted coerces absent flag to false", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-media-output-muted"));
    expect(deps.onSetMediaOutputMuted).toHaveBeenCalledWith(false);
  });

  it("dispatches set-native-media-sync-disabled command", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-native-media-sync-disabled", { disabled: true }));
    expect(deps.onSetNativeMediaSyncDisabled).toHaveBeenCalledWith(true);
    handler(makeControlMessage("set-native-media-sync-disabled", { disabled: false }));
    expect(deps.onSetNativeMediaSyncDisabled).toHaveBeenCalledWith(false);
  });

  it("set-native-media-sync-disabled coerces absent flag to false", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-native-media-sync-disabled"));
    expect(deps.onSetNativeMediaSyncDisabled).toHaveBeenCalledWith(false);
  });

  // fails without the fix: the film had no way to hear the parent's audio clock or which clips it plays.
  it("passes the parent's audio clock and its clips on, and drops a malformed one", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    try {
      handler(makeControlMessage("audio-clock", { time: 4.5, rate: 1, at: 1000 }));
      expect(deps.onAudioClock).toHaveBeenLastCalledWith({ time: 4.5, rate: 1, at: 1000 });
      handler(makeControlMessage("audio-clock", { time: null }));
      expect(deps.onAudioClock).toHaveBeenLastCalledWith(null);
      for (const bad of [{ time: "4" }, { time: 4, rate: 0, at: 1 }, { time: 4, rate: 1 }])
        handler(makeControlMessage("audio-clock", bad));
      expect(deps.onAudioClock).toHaveBeenCalledTimes(2);

      handler(makeControlMessage("set-parent-audio", { clips: ["a", "b"] }));
      expect(deps.onSetParentAudio).toHaveBeenLastCalledWith(["a", "b"]);
      handler(makeControlMessage("set-parent-audio", { clips: [1] }));
      handler(makeControlMessage("set-parent-audio", { clips: "a" }));
      expect(deps.onSetParentAudio).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("message", handler);
    }
  });

  it("dispatches set-web-audio-media-disabled command", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-web-audio-media-disabled", { disabled: true }));
    expect(deps.onSetWebAudioMediaDisabled).toHaveBeenCalledWith(true);
    handler(makeControlMessage("set-web-audio-media-disabled", { disabled: false }));
    expect(deps.onSetWebAudioMediaDisabled).toHaveBeenCalledWith(false);
  });

  it("set-web-audio-media-disabled coerces absent flag to false", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-web-audio-media-disabled"));
    expect(deps.onSetWebAudioMediaDisabled).toHaveBeenCalledWith(false);
  });

  it("dispatches set-playback-rate command", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-playback-rate", { playbackRate: 2 }));
    expect(deps.onSetPlaybackRate).toHaveBeenCalledWith(2);
  });

  it("defaults playbackRate to 1", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-playback-rate"));
    expect(deps.onSetPlaybackRate).toHaveBeenCalledWith(1);
  });

  it("dispatches set-root-duration command with numeric seconds", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-root-duration", { durationSeconds: 18.5 }));
    expect(deps.onSetRootDuration).toHaveBeenCalledWith(18.5);
  });

  it("dispatches set-play-range with numeric seconds, and null for an open end", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(
      makeControlMessage("set-play-range", {
        startSeconds: 2,
        endSeconds: 3.5,
      }),
    );
    handler(
      makeControlMessage("set-play-range", {
        startSeconds: null,
        endSeconds: null,
      }),
    );
    expect(deps.onSetPlayRange.mock.calls).toEqual([
      [2, 3.5],
      [0, null],
    ]);
  });

  it("dispatches set-color-grading command with target and grading payload", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    const grading = { preset: "warm-daylight", intensity: 0.7 };
    const target = { id: "hero-video", selectorIndex: 0 };
    handler(makeControlMessage("set-color-grading", { target, grading }));
    expect(deps.onSetColorGrading).toHaveBeenCalledWith(target, grading);
  });

  it("dispatches set-color-grading-compare command with target and compare payload", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    const compare = { enabled: true, position: 0.42 };
    const target = { id: "hero-video", selectorIndex: 0 };
    handler(makeControlMessage("set-color-grading-compare", { target, compare }));
    expect(deps.onSetColorGradingCompare).toHaveBeenCalledWith(target, compare);
  });

  it("dispatches tick command", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("tick"));
    expect(deps.onTick).toHaveBeenCalledOnce();
  });

  it("dispatches enable-pick-mode", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("enable-pick-mode"));
    expect(deps.onEnablePickMode).toHaveBeenCalledOnce();
  });

  it("dispatches disable-pick-mode", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("disable-pick-mode"));
    expect(deps.onDisablePickMode).toHaveBeenCalledOnce();
  });

  it("ignores messages from wrong source", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(
      new MessageEvent("message", {
        data: { source: "other", type: "control", action: "play" },
      }),
    );
    expect(deps.onPlay).not.toHaveBeenCalled();
  });

  it("ignores messages with wrong type", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(
      new MessageEvent("message", {
        data: { source: "hf-parent", type: "state", action: "play" },
      }),
    );
    expect(deps.onPlay).not.toHaveBeenCalled();
  });

  it("ignores null data", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(new MessageEvent("message", { data: null }));
    expect(deps.onPlay).not.toHaveBeenCalled();
  });

  it("handles flash-elements command without crashing", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    try {
      expect(() =>
        handler(
          makeControlMessage("flash-elements", {
            selectors: [".test"],
            duration: 500,
          }),
        ),
      ).not.toThrow();
    } finally {
      document.getElementById("__hf-flash-styles")?.remove();
    }
  });

  it("rejects control payload fields with the wrong type or range", () => {
    const deps = {
      ...createMockDeps(),
      onSetDisplayScale: vi.fn(),
      onSetPreviewQuality: vi.fn(),
    };
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("seek", { timeSeconds: "5" }));
    handler(makeControlMessage("seek", { frame: { valueOf: () => 1 } }));
    handler(makeControlMessage("set-volume", { volume: "0.5" }));
    handler(makeControlMessage("set-volume", { volume: Number.NaN }));
    handler(makeControlMessage("set-playback-rate", { playbackRate: {} }));
    handler(makeControlMessage("set-display-scale", { scale: -1 }));
    handler(makeControlMessage("set-display-scale", { scale: "2" }));
    handler(
      makeControlMessage("set-preview-quality", {
        level: Number.POSITIVE_INFINITY,
      }),
    );
    handler(makeControlMessage("set-root-duration", { durationSeconds: "10" }));
    handler(
      makeControlMessage("set-play-range", {
        startSeconds: 1,
        endSeconds: "2",
      }),
    );
    handler(makeControlMessage("set-play-range", { startSeconds: [1] }));
    handler(
      makeControlMessage("set-color-grading", {
        target: { selector: 5 },
        grading: {},
      }),
    );
    handler(
      makeControlMessage("set-color-grading-compare", {
        target: "#a".repeat(600),
      }),
    );

    expect(deps.onSeek).not.toHaveBeenCalled();
    expect(deps.onSetVolume).not.toHaveBeenCalled();
    expect(deps.onSetPlaybackRate).not.toHaveBeenCalled();
    expect(deps.onSetDisplayScale).not.toHaveBeenCalled();
    expect(deps.onSetPreviewQuality).not.toHaveBeenCalled();
    expect(deps.onSetRootDuration).not.toHaveBeenCalled();
    expect(deps.onSetPlayRange).not.toHaveBeenCalled();
    expect(deps.onSetColorGrading).not.toHaveBeenCalled();
    expect(deps.onSetColorGradingCompare).not.toHaveBeenCalled();
  });

  it("treats non-boolean flags as false and unknown seek modes as commit", () => {
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-muted", { muted: "false" }));
    handler(makeControlMessage("set-idle-heartbeat", { slow: 1 }));
    handler(makeControlMessage("seek", { frame: 30, seekMode: "scrub" }));
    expect(deps.onSetMuted).toHaveBeenCalledWith(false);
    expect(deps.onSetIdleHeartbeat).toHaveBeenCalledWith(false);
    expect(deps.onSeek).toHaveBeenCalledWith(1, "commit");
  });

  it("accepts a valid display scale, preview level and grading target", () => {
    const deps = {
      ...createMockDeps(),
      onSetDisplayScale: vi.fn(),
      onSetPreviewQuality: vi.fn(),
    };
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-display-scale", { scale: 0.5 }));
    handler(makeControlMessage("set-preview-quality", { level: 2 }));
    handler(
      makeControlMessage("set-color-grading", {
        target: { hfId: "clip-1", selectorIndex: 0 },
        grading: { exposure: 1 },
      }),
    );
    expect(deps.onSetDisplayScale).toHaveBeenCalledWith(0.5);
    expect(deps.onSetPreviewQuality).toHaveBeenCalledWith(2);
    expect(deps.onSetColorGrading).toHaveBeenCalledWith(
      { hfId: "clip-1", selectorIndex: 0 },
      { exposure: 1 },
    );
  });

  // fails without the fix: set-preview-quality drops canRetryCopies instead of forwarding it to the runtime.
  it("forwards optional canRetryCopies boolean on set-preview-quality", () => {
    const deps = {
      ...createMockDeps(),
      onSetPreviewQuality: vi.fn(),
    };
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("set-preview-quality", { level: 0.5, canRetryCopies: true }));
    handler(makeControlMessage("set-preview-quality", { level: 0.5, canRetryCopies: false }));
    handler(makeControlMessage("set-preview-quality", { level: 1, canRetryCopies: "yes" }));
    expect(deps.onSetPreviewQuality).toHaveBeenNthCalledWith(1, 0.5, { canRetryCopies: true });
    expect(deps.onSetPreviewQuality).toHaveBeenNthCalledWith(2, 0.5, { canRetryCopies: false });
    expect(deps.onSetPreviewQuality).toHaveBeenNthCalledWith(3, 1);
  });

  it("posts a ready message to window.parent on install", () => {
    // The bridge announces itself so the parent can replay any control
    // messages it posted before the iframe runtime's listener was installed.
    const postSpy = vi.spyOn(window.parent, "postMessage");
    const deps = createMockDeps();
    installRuntimeControlBridge(deps);
    expect(postSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        source: "hf-preview",
        type: "ready",
        protocolVersion: 1,
        fps: { numerator: 30, denominator: 1 },
      }),
      "*",
    );
    postSpy.mockRestore();
  });

  it("rejects an unknown protocol major with a diagnostic", () => {
    const postSpy = vi.spyOn(window.parent, "postMessage");
    const deps = createMockDeps();
    const handler = installRuntimeControlBridge(deps);
    handler(makeControlMessage("play", { protocolVersion: 2 }));

    expect(deps.onPlay).not.toHaveBeenCalled();
    expect(postSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "diagnostic",
        code: "runtime.protocol.unsupported_protocol_version",
      }),
      "*",
    );
    postSpy.mockRestore();
  });
});

describe("flash-elements", () => {
  afterEach(() => {
    document.getElementById("__hf-flash-styles")?.remove();
    document.body.innerHTML = "";
  });

  function flash(extra: Record<string, unknown>) {
    const handler = installRuntimeControlBridge(createMockDeps());
    handler(makeControlMessage("flash-elements", extra));
  }

  function flashStyleText(): string | null {
    return document.getElementById("__hf-flash-styles")?.textContent ?? null;
  }

  it("highlights matching elements with only the fixed style rules", () => {
    document.body.innerHTML = '<div class="target"></div>';
    flash({ selectors: [".target"], duration: 500 });
    expect(document.querySelector(".target")?.classList.contains("__hf-flash")).toBe(true);
    const css = flashStyleText();
    expect(css).toContain(".__hf-flash");
    expect(css).not.toContain("500");
    const target = document.querySelector<HTMLElement>(".target");
    expect(target?.style.getPropertyValue("--hf-flash-duration")).toBe("500ms");
  });

  it.each([
    ["a string", "1ms; } body { display: none } .x {"],
    ["an object", { toString: () => "1ms; } body { display: none } .x {" }],
    ["zero", 0],
    ["a negative number", -100],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["above the bound", 60_000],
  ])("rejects a duration that is %s", (_label, duration) => {
    document.body.innerHTML = '<div class="target"></div>';
    flash({ selectors: [".target"], duration });
    expect(flashStyleText()).toBeNull();
    expect(document.querySelector(".target")?.classList.contains("__hf-flash")).toBe(false);
  });

  it.each([
    ["a string", ".target"],
    ["an object", { 0: ".target", length: 1 }],
    ["an array with a non-string", [".target", 5]],
    ["an array with an over-long selector", [`.target${",.x".repeat(400)}`]],
    ["an over-long array", Array.from({ length: 101 }, () => ".target")],
  ])("rejects selectors that are %s", (_label, selectors) => {
    document.body.innerHTML = '<div class="target"></div>';
    flash({ selectors, duration: 500 });
    expect(flashStyleText()).toBeNull();
    expect(document.querySelector(".target")?.classList.contains("__hf-flash")).toBe(false);
  });

  it("uses the default duration when none is given", () => {
    document.body.innerHTML = '<div class="target"></div>';
    flash({ selectors: [".target"] });
    expect(document.querySelector(".target")?.classList.contains("__hf-flash")).toBe(true);
  });
});

describe("the runtime's document id", () => {
  afterEach(() => vi.restoreAllMocks());

  // fails without the fix: a render seeds crypto.getRandomValues, so an id drawn there shifted the film's random draws.
  it("draws nothing from the page's random sources when the runtime loads", async () => {
    const values = vi.spyOn(crypto, "getRandomValues");
    const random = vi.spyOn(Math, "random");
    vi.resetModules();
    await import("./bridge");
    expect({ values: values.mock.calls.length, random: random.mock.calls.length }).toEqual({
      values: 0,
      random: 0,
    });
  });

  // fails without the fix: a coarsened timeOrigin gave two quick documents one id, so the second was dropped.
  it("gives two documents loaded at the same coarsened time different ids", async () => {
    vi.spyOn(performance, "timeOrigin", "get").mockReturnValue(1_000);
    const post = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
    const idOfNewDocument = async () => {
      vi.resetModules();
      const bridge = await import("./bridge");
      bridge.postRuntimeMessage({ source: "hf-preview", type: "timeline" } as never);
      return (post.mock.calls.at(-1)![0] as { documentId: string }).documentId;
    };
    const [first, second] = [await idOfNewDocument(), await idOfNewDocument()];
    expect(first).not.toBe(second);
  });
});
