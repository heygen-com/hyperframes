import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const acquire = vi.hoisted(() => vi.fn());
vi.mock("./browserManager.js", async (importActual) => ({
  ...(await importActual<typeof import("./browserManager.js")>()),
  acquireBrowser: acquire,
}));

import { applyAudioFxChain, AudioFxRenderError, writeWav } from "./audioFxRender.js";
import { buildChromeArgs } from "./browserManager.js";

let dir: string;
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const peaking = {
  version: 1 as const,
  nodes: [{ type: "peaking" as const, enabled: true, params: { frequency: 440, gain: -3, q: 1 } }],
};

async function fxFailure(input: (path: string) => void): Promise<AudioFxRenderError> {
  dir = mkdtempSync(join(tmpdir(), "hf-fx-launch-"));
  const path = join(dir, "in.wav");
  input(path);
  const failed = await applyAudioFxChain(path, peaking, join(dir, "out.wav"), {
    trackId: "t",
  }).catch((err: unknown) => err);
  expect(failed).toBeInstanceOf(AudioFxRenderError);
  return failed as AudioFxRenderError;
}

describe("audio effects browser launch", () => {
  it("a browser that will not launch may pass on another try", async () => {
    acquire.mockRejectedValue(new Error("Failed to launch the browser process"));
    expect(
      (await fxFailure((path) => writeWav(path, new Float32Array(480), 48000))).retryable,
    ).toBe(true);
  });

  it("an input that is not a WAV fails the same way every time", async () => {
    acquire.mockRejectedValue(new Error("never reached"));
    expect(
      (await fxFailure((path) => writeFileSync(path, "not a wav file at all"))).retryable,
    ).toBe(false);
  });

  it("asks for the shared Chrome args, not its own list", async () => {
    acquire.mockRejectedValue(new Error("stop here"));
    dir = mkdtempSync(join(tmpdir(), "hf-fx-launch-"));
    const input = join(dir, "in.wav");
    writeWav(input, new Float32Array(480), 48000);
    const chain = {
      version: 1 as const,
      nodes: [
        { type: "peaking" as const, enabled: true, params: { frequency: 440, gain: -3, q: 1 } },
      ],
    };
    await expect(
      applyAudioFxChain(input, chain, join(dir, "out.wav"), { trackId: "t" }),
    ).rejects.toThrow();
    expect(acquire).toHaveBeenCalledWith(
      buildChromeArgs(
        { width: 1280, height: 720, captureMode: "screenshot" },
        { browserGpuMode: "software" },
      ),
    );
  });

  it("runs worklet-only and gain chains in-process without launching a browser", async () => {
    acquire.mockClear();
    acquire.mockRejectedValue(new Error("should not launch Chrome for worklet/gain chains"));
    dir = mkdtempSync(join(tmpdir(), "hf-fx-inproc-"));
    const input = join(dir, "in.wav");
    const samples = Float32Array.from({ length: 4800 }, (_, i) =>
      Math.sin((2 * Math.PI * 440 * i) / 48000),
    );
    writeWav(input, samples, 48000, 1, true);
    const out = join(dir, "out.wav");
    const chain = {
      version: 1 as const,
      nodes: [
        {
          type: "truepeak" as const,
          id: "delivery",
          params: { ceiling: -6, lookahead: 3, release: 80 },
        },
        { type: "gain" as const, id: "g", params: { gain: -3 } },
      ],
    };
    const res = await applyAudioFxChain(input, chain, out, { trackId: "delivery" });
    expect(res.path).toBe(out);
    expect(acquire).not.toHaveBeenCalled();

    const streamedOut = join(dir, "out-streamed.wav");
    const streamed = await applyAudioFxChain(input, chain, streamedOut, {
      trackId: "delivery-streamed",
      streaming: {
        aboveBytes: 1,
        segmentSeconds: 0.05,
        prerollSeconds: 0.02,
        postrollSeconds: 0.02,
      },
    });
    expect(streamed.path).toBe(streamedOut);
    expect(acquire).not.toHaveBeenCalled();
  });

  it("honors abortSignal on in-process chains without launching a browser", async () => {
    acquire.mockClear();
    dir = mkdtempSync(join(tmpdir(), "hf-fx-abort-"));
    const input = join(dir, "in.wav");
    writeWav(input, new Float32Array(480), 48000, 1, true);
    const ac = new AbortController();
    ac.abort();
    await expect(
      applyAudioFxChain(
        input,
        { version: 1, nodes: [{ type: "truepeak", id: "delivery", params: { ceiling: -1 } }] },
        join(dir, "out.wav"),
        { trackId: "delivery", signal: ac.signal },
      ),
    ).rejects.toThrow(AudioFxRenderError);
    expect(acquire).not.toHaveBeenCalled();
  });

  it("refuses chains over the node limit as non-retryable user errors on both paths", async () => {
    acquire.mockClear();
    acquire.mockRejectedValue(new Error("should not launch Chrome"));
    dir = mkdtempSync(join(tmpdir(), "hf-fx-limit-"));
    const input = join(dir, "in.wav");
    writeWav(input, new Float32Array(480), 48000, 1, true);

    for (const type of ["truepeak", "peaking"] as const) {
      const chain = {
        version: 1 as const,
        nodes: Array.from({ length: 65 }, (_, i) => ({ type, id: `n${i}`, params: {} })),
      };
      const err = await applyAudioFxChain(input, chain, join(dir, `${type}.wav`), {
        trackId: type,
      }).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(AudioFxRenderError);
      expect((err as AudioFxRenderError).retryable).toBe(false);
      expect((err as AudioFxRenderError & { owner?: string }).owner).toBe("user");
    }
    expect(acquire).not.toHaveBeenCalled();
  });

  it("refuses chains over the work budget before processing or launching Chrome", async () => {
    acquire.mockClear();
    acquire.mockRejectedValue(new Error("should not launch Chrome"));
    dir = mkdtempSync(join(tmpdir(), "hf-fx-budget-"));
    const input = join(dir, "in.wav");
    writeWav(input, new Float32Array(4800), 48000, 1, true);
    const chain = {
      version: 1 as const,
      nodes: [
        { type: "gain" as const, id: "g1", params: { gain: 0 } },
        { type: "gain" as const, id: "g2", params: { gain: 0 } },
      ],
    };

    for (const streaming of [undefined, { aboveBytes: 1 }]) {
      const err = await applyAudioFxChain(input, chain, join(dir, "out.wav"), {
        trackId: "budget",
        maxWorkNodeFrames: 5000,
        ...(streaming ? { streaming } : {}),
      }).catch((caught: unknown) => caught);
      expect(err).toBeInstanceOf(AudioFxRenderError);
      expect((err as AudioFxRenderError).retryable).toBe(false);
      expect((err as AudioFxRenderError).owner).toBe("user");
    }
    expect(acquire).not.toHaveBeenCalled();
  });

  it("aborts an in-process streamed render mid-window without blocking timers", async () => {
    acquire.mockClear();
    dir = mkdtempSync(join(tmpdir(), "hf-fx-mid-abort-"));
    const input = join(dir, "in.wav");
    const samples = Float32Array.from({ length: 48_000 * 6 * 2 }, (_, i) =>
      Math.sin((2 * Math.PI * 440 * i) / 48_000),
    );
    writeWav(input, samples, 48_000, 2, true);
    const chain = {
      version: 1 as const,
      nodes: Array.from({ length: 16 }, (_, i) => ({
        type: "truepeak" as const,
        id: `tp${i}`,
        params: { ceiling: -1, lookahead: 3, release: 50 },
      })),
    };
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 0);
    const err = await applyAudioFxChain(input, chain, join(dir, "out.wav"), {
      trackId: "streamed-abort",
      signal: ac.signal,
      streaming: {
        aboveBytes: 1,
        segmentSeconds: 6,
        prerollSeconds: 0.02,
        postrollSeconds: 0.02,
      },
    }).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(AudioFxRenderError);
    expect((err as Error).message).toMatch(/cancelled/i);
    expect(acquire).not.toHaveBeenCalled();
  });
});
