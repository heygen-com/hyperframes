import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";

const { runFfmpegMock } = vi.hoisted(() => ({ runFfmpegMock: vi.fn() }));
vi.mock("../utils/runFfmpeg.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/runFfmpeg.js")>()),
  runFfmpeg: runFfmpegMock,
}));

// Enough cores that every preparation starts at once, so they can finish in reverse.
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  availableParallelism: () => 16,
  cpus: () =>
    Array.from({ length: 16 }, () => ({}) as ReturnType<typeof import("node:os").cpus>[number]),
}));

// The AAC encode is aacEncode.test.ts's subject; here the mix only has to hand it the float sum.
vi.mock("./aacEncode.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./aacEncode.js")>()),
  encodeAac: vi.fn(async () => ({ success: true, durationMs: 1, stderr: "", exitCode: 0 })),
}));

vi.mock("../utils/ffprobe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/ffprobe.js")>()),
  extractAudioMetadata: vi.fn(async () => ({ durationSeconds: 1, channels: 2, audioStream: 0 })),
}));

import { processCompositionAudio, type AudioElement } from "./audioMixer.js";

const dirs: string[] = [];
afterEach(() => {
  runFfmpegMock.mockReset();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it.each(["flat", "one bus", "two buses"])(
  "keeps authored mix input order when preparations finish in reverse (%s)",
  async (layout) => {
    const dir = mkdtempSync(join(tmpdir(), "hf-audio-order-"));
    dirs.push(dir);
    const ids =
      layout === "two buses"
        ? ["first", "second", "third", "fourth"]
        : ["first", "second", "third"];
    const elements: AudioElement[] = ids.map((id, index) => {
      writeFileSync(join(dir, `${id}.wav`), "RIFF0000WAVE");
      return {
        id,
        src: `${id}.wav`,
        type: "audio",
        start: 0,
        end: 1,
        mediaStart: 0,
        layer: 0,
        volume: 1,
        ...(layout === "flat"
          ? {}
          : { groupId: layout === "one bus" ? "bus" : `bus-${index % 2}`, groupVolume: 1 }),
      };
    });
    const pending = new Map<string, () => void>();
    const completed: string[] = [];
    const mixes: string[][] = [];
    let allStarted = () => {};
    const started = new Promise<void>((resolve) => {
      allStarted = resolve;
    });
    runFfmpegMock.mockImplementation(async (args: string[]) => {
      const out = args.at(-1)!;
      if (out.endsWith("-trimmed.wav")) {
        await new Promise<void>((resolve) => {
          pending.set(basename(out), resolve);
          if (pending.size === elements.length) allStarted();
        });
        completed.push(basename(out));
      } else {
        mixes.push(args.flatMap((arg, i) => (arg === "-i" ? [basename(args[i + 1]!)] : [])));
      }
      writeFileSync(out, "RIFF0000WAVE");
      return { success: true, durationMs: 1, stderr: "", exitCode: 0 };
    });
    const result = processCompositionAudio(
      elements,
      dir,
      join(dir, "work"),
      join(dir, "out.m4a"),
      1,
    );
    await started;
    const reversed = [...ids].reverse();
    for (const id of reversed) {
      pending.get(`${id}-trimmed.wav`)!();
      await setImmediate();
    }
    expect((await result).success).toBe(true);
    expect(completed).toEqual(reversed.map((id) => `${id}-trimmed.wav`));
    if (layout === "two buses") {
      expect(mixes).toEqual([
        ["first-trimmed.wav", "third-trimmed.wav"],
        ["second-trimmed.wav", "fourth-trimmed.wav"],
        ["group-bus-0-0.wav", "group-bus-1-1.wav"],
      ]);
    } else {
      expect(mixes[0]).toEqual(["first-trimmed.wav", "second-trimmed.wav", "third-trimmed.wav"]);
    }
  },
);

it("keeps intermediate files for an id with parent segments inside the work directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-audio-id-path-"));
  dirs.push(dir);
  writeFileSync(join(dir, "clip.wav"), "RIFF0000WAVE");
  const workDir = join(dir, "project", "work");
  const outputs: string[] = [];
  runFfmpegMock.mockImplementation(async (args: string[]) => {
    const out = args.at(-1)!;
    outputs.push(out);
    writeFileSync(out, "RIFF0000WAVE");
    return { success: true, durationMs: 1, stderr: "", exitCode: 0 };
  });
  const element: AudioElement = {
    id: "../../escaped",
    src: "clip.wav",
    type: "audio",
    start: 0,
    end: 1,
    mediaStart: 0,
    layer: 0,
    volume: 1,
  };

  const result = await processCompositionAudio([element], dir, workDir, join(dir, "out.m4a"), 1);

  expect(result.success).toBe(true);
  const trimmed = outputs.filter((out) => out.endsWith("-trimmed.wav"));
  expect(trimmed).toHaveLength(1);
  expect(dirname(trimmed[0]!)).toBe(workDir);
  expect(existsSync(join(dir, "escaped-trimmed.wav"))).toBe(false);
});

it("sub-mixes independent audio groups concurrently and keeps authored order when they finish in reverse", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-audio-group-par-"));
  dirs.push(dir);
  const groupIds = ["bus-0", "bus-1", "bus-2", "bus-3"];
  const elements: AudioElement[] = groupIds.map((groupId, index) => {
    const id = `clip-${index}`;
    writeFileSync(join(dir, `${id}.wav`), "RIFF0000WAVE");
    return {
      id,
      src: `${id}.wav`,
      type: "audio",
      start: 0,
      end: 1,
      mediaStart: 0,
      layer: 0,
      volume: 1,
      groupId,
      groupVolume: 1,
    };
  });

  const startedGroups: string[] = [];
  const pendingGroups = new Map<string, () => void>();
  let activeGroups = 0;
  let peakGroups = 0;
  let finalInputs: string[] = [];

  runFfmpegMock.mockImplementation(async (args: string[]) => {
    const out = args.at(-1)!;
    const base = basename(out);
    if (base.startsWith("group-")) {
      startedGroups.push(base);
      activeGroups += 1;
      peakGroups = Math.max(peakGroups, activeGroups);
      await new Promise<void>((resolve) => {
        pendingGroups.set(base, resolve);
      });
      activeGroups -= 1;
    } else if (base === "master-sum.wav") {
      finalInputs = args.flatMap((arg, i) => (arg === "-i" ? [basename(args[i + 1]!)] : []));
    }
    writeFileSync(out, "RIFF0000WAVE");
    return { success: true, durationMs: 1, stderr: "", exitCode: 0 };
  });

  const resultPromise = processCompositionAudio(
    elements,
    dir,
    join(dir, "work"),
    join(dir, "out.m4a"),
    1,
  );

  // Flush microtasks/I/O turns so all concurrent group tasks reach runFfmpeg before releasing.
  for (let turn = 0; turn < 20 && startedGroups.length < groupIds.length; turn += 1) {
    await setImmediate();
    if (pendingGroups.size > 0 && startedGroups.length < groupIds.length) {
      // Allow another tick for concurrent siblings; only release once no new group starts.
      const before = startedGroups.length;
      await setImmediate();
      if (startedGroups.length === before) {
        for (const [name, fn] of [...pendingGroups.entries()].reverse()) {
          pendingGroups.delete(name);
          fn();
        }
      }
    }
  }
  for (const [name, fn] of [...pendingGroups.entries()].reverse()) {
    pendingGroups.delete(name);
    fn();
    await setImmediate();
  }

  const result = await resultPromise;
  expect(result.success).toBe(true);
  expect(peakGroups).toBe(groupIds.length);
  expect(finalInputs).toEqual([
    "group-bus-0-0.wav",
    "group-bus-1-1.wav",
    "group-bus-2-2.wav",
    "group-bus-3-3.wav",
  ]);
});
