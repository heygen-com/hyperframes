import { describe, expect, it } from "vitest";
import { parseTimelineImport, TIMELINE_IMPORT_SCHEMA, type ImportTimeline } from "./index";

const base = {
  schema: TIMELINE_IMPORT_SCHEMA,
  fps: { num: 30000, den: 1001 },
  width: 1920,
  height: 1080,
  clips: [
    { id: "v1", kind: "video", start: 0, duration: 4, src: "media/a.mp4", mediaStart: 2.5 },
    {
      id: "v2",
      kind: "video",
      start: 4,
      duration: 3,
      src: "media/b.mp4",
      playbackRate: 2,
      hasAudio: true,
    },
    { id: "still 1", kind: "image", start: 7, duration: 2, src: "media/c.png", label: "Title" },
    {
      id: "a1",
      kind: "audio",
      start: 0,
      duration: 9,
      src: "media/m.wav",
      volume: 0.5,
      trackIndex: 2,
    },
  ],
};

function parsed(input: unknown): ImportTimeline {
  const result = parseTimelineImport(input);
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

describe("parseTimelineImport", () => {
  it("fills defaults and derives end and duration", () => {
    const tl = parsed(base);
    expect(tl.duration).toBe(9);
    expect(tl.clips[0]).toMatchObject({ end: 4, trackIndex: 0, volume: null, hasAudio: false });
    expect(tl.transitions).toEqual([]);
  });

  it("refuses a written end that contradicts start + duration", () => {
    const clip = { id: "c", kind: "video", start: 5, duration: 2, end: 1, src: "c.mp4" };
    const result = parseTimelineImport({ ...base, clips: [clip] });
    expect(result).toEqual({ ok: false, error: "clips[0].end must equal start + duration" });
  });

  it("sizes the timeline from start + duration, not a written end", () => {
    const clip = { id: "c", kind: "video", start: 0, duration: 2, end: 2 + 1e-7, src: "c.mp4" };
    const tl = parsed({ ...base, clips: [clip] });
    expect(tl.clips[0]!.end).toBe(2);
    expect(tl.duration).toBe(2);
  });

  it.each([
    [{ ...base, schema: "hyperframes-timeline/2" }, "unsupported schema"],
    [{ ...base, fps: { num: 24, den: 0 } }, "fps"],
    [{ ...base, clips: [] }, "clips"],
    [{ ...base, clips: [{ ...base.clips[0], duration: 0 }] }, "duration"],
    [{ ...base, clips: [{ ...base.clips[0], kind: "text" }] }, "kind"],
    [{ ...base, clips: [base.clips[0], base.clips[0]] }, "duplicate clip id"],
    [null, "JSON object"],
  ])("rejects bad input (%#)", (input, message) => {
    const result = parseTimelineImport(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(message);
  });
});

describe("image sequence clips", () => {
  const seq = {
    rate: 24,
    images: ["file:///show/img.0001.png", "file:///show/img.0001.png", "file:///show/img.0002.png"],
  };
  const clip = (extra: Record<string, unknown>) => ({
    id: "s",
    kind: "video",
    start: 0,
    duration: 2,
    src: "file:///show/img.0001.png",
    ...extra,
  });
  const parse = (c: unknown) => parseTimelineImport({ ...base, clips: [c] });

  it("parses a sequence as a rate and a list of images, in order", () => {
    const ok = parse(clip({ sequence: seq }));
    expect(ok.ok && ok.value.clips[0].sequence).toEqual(seq);
  });

  it("is null when absent", () => {
    const ok = parse(clip({}));
    expect(ok.ok && ok.value.clips[0].sequence).toBeNull();
  });

  it.each([
    [{ ...seq, rate: 0 }, "rate"],
    [{ ...seq, rate: "24" }, "rate"],
    [{ rate: 24 }, "images"],
    [{ ...seq, images: [] }, "images"],
    [{ ...seq, images: "a.png" }, "images"],
    [{ ...seq, images: ["a.png", 3] }, "images"],
    [{ ...seq, images: ["a.png", ""] }, "images"],
    ["nope", "not an object"],
  ])("rejects a bad sequence (%#)", (sequence, message) => {
    const result = parse(clip({ sequence }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain(message);
  });

  it("only applies to video clips", () => {
    const result = parse(clip({ kind: "audio", sequence: seq }));
    expect(result.ok).toBe(false);
  });
});
