import { describe, expect, it } from "vitest";
import { readMediaOffsetSeconds } from "@hyperframes/parsers/media-duration";
import { openComposition } from "./session.js";

const DRIFTED = `
<div data-hf-id="hf-stage" data-hf-root style="width:1280px;height:720px" data-duration="10">
  <video data-hf-id="hf-talk" src="talk.mp4" muted data-sync-origin="lk-1" data-start="2" data-duration="6" data-track-index="0"></video>
  <audio data-hf-id="hf-talk-audio" src="talk.mp4" data-sync-origin="lk-1" data-start="2.5" data-duration="6" data-media-start="0" data-track-index="1"></audio>
</div>
`.trim();

function attr(html: string, hfId: string, name: string): string | null {
  const tag = new RegExp(`<[^>]*data-hf-id="${hfId}"[^>]*>`).exec(html)?.[0] ?? "";
  return new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? null;
}

describe("sync origin on the SDK", () => {
  it("reports each half's signed offset in frames", async () => {
    const comp = await openComposition(DRIFTED);
    expect(comp.syncOffset("hf-talk-audio")).toBe(15);
    expect(comp.syncOffset("hf-talk", 24)).toBe(-12);
  });

  it("syncs audio to the end of the intro referenced by its video", async () => {
    const comp = await openComposition(
      DRIFTED.replace(
        "<video",
        '<div id="intro" data-start="0" data-duration="2"></div><video',
      ).replace('data-start="2"', 'data-start="intro"'),
    );
    expect(comp.syncOffset("hf-talk-audio", 24)).toBe(12);
    comp.moveIntoSync("hf-talk-audio");
    expect(attr(comp.serialize(), "hf-talk-audio", "data-start")).toBe("2");
    comp.undo();
    comp.slipIntoSync("hf-talk-audio");
    expect(attr(comp.serialize(), "hf-talk-audio", "data-media-start")).toBe("0.5");
  });

  it("moveIntoSync moves that clip alone, and undo restores it", async () => {
    const comp = await openComposition(DRIFTED);
    comp.moveIntoSync("hf-talk-audio");
    expect(attr(comp.serialize(), "hf-talk-audio", "data-start")).toBe("2");
    expect(attr(comp.serialize(), "hf-talk", "data-start")).toBe("2");
    expect(comp.syncOffset("hf-talk-audio")).toBe(0);
    comp.undo();
    expect(attr(comp.serialize(), "hf-talk-audio", "data-start")).toBe("2.5");
  });

  it("slipIntoSync keeps the start and slips the media", async () => {
    const comp = await openComposition(DRIFTED);
    comp.slipIntoSync("hf-talk-audio");
    const html = comp.serialize();
    expect(attr(html, "hf-talk-audio", "data-start")).toBe("2.5");
    expect(attr(html, "hf-talk-audio", "data-media-start")).toBe("0.5");
    expect(comp.syncOffset("hf-talk-audio")).toBe(0);
  });

  it("slips one late second by two source seconds at a flat 2x speed", async () => {
    const speed = `data-automation='{"version":1,"lanes":[{"target":"rate","points":[{"t":0,"v":2}]}]}'`;
    const comp = await openComposition(
      DRIFTED.replace('data-start="2.5"', 'data-start="3"').replaceAll(
        "data-sync-origin=",
        `${speed} data-sync-origin=`,
      ),
    );
    expect(comp.syncOffset("hf-talk-audio")).toBe(30);
    comp.slipIntoSync("hf-talk-audio");
    expect(attr(comp.serialize(), "hf-talk-audio", "data-media-start")).toBe("2");
    expect(comp.syncOffset("hf-talk-audio")).toBe(0);
  });

  it.each([7, 7.1])("checks the played speed up to an authored end at %s", async (end) => {
    const speed = `data-automation='{"version":1,"lanes":[{"target":"rate","points":[{"t":0,"v":1},{"t":4,"v":1},{"t":6,"v":2}]}]}'`;
    const source = DRIFTED.replace(
      'data-start="2.5" data-duration="6"',
      `data-start="3" data-end="${end}" ${speed}`,
    );
    const comp = await openComposition(source);
    if (end > 7) {
      expect(comp.syncOffset("hf-talk-audio")).toBeNull();
      expect(() => comp.slipIntoSync("hf-talk-audio")).toThrow(/no single sync/);
      return;
    }
    expect(comp.syncOffset("hf-talk-audio")).toBe(30);
    comp.slipIntoSync("hf-talk-audio");
    expect(attr(comp.serialize(), "hf-talk-audio", "data-media-start")).toBe("1");
    comp.undo();
    comp.moveIntoSync("hf-talk-audio");
    expect(comp.syncOffset("hf-talk-audio")).toBe(0);
  });

  it("rejects a fixed adjustment when one clip changes speed", async () => {
    const ramp = `data-automation='{"version":1,"lanes":[{"target":"rate","points":[{"t":0,"v":1},{"t":4,"v":2}]}]}'`;
    const comp = await openComposition(DRIFTED.replace("<video ", `<video ${ramp} `));
    const before = comp.serialize();
    expect(comp.syncOffset("hf-talk-audio")).toBeNull();
    expect(() => comp.slipIntoSync("hf-talk-audio")).toThrow(/no single sync/);
    expect(() => comp.moveIntoSync("hf-talk")).toThrow(/no single sync/);
    expect(comp.serialize()).toBe(before);
  });

  it("slips the attribute playback reads when both in-point attributes are authored", async () => {
    const both = DRIFTED.replace(
      'data-media-start="0"',
      'data-playback-start="0" data-media-start="0"',
    );
    const comp = await openComposition(both);
    comp.slipIntoSync("hf-talk-audio");
    const html = comp.serialize();
    const played = readMediaOffsetSeconds((name) => attr(html, "hf-talk-audio", name));
    expect(played).toBeCloseTo(0.5, 6);
    expect(comp.syncOffset("hf-talk-audio")).toBe(0);
  });

  it("refuses a slip that would start before the file", async () => {
    const comp = await openComposition(DRIFTED);
    expect(() => comp.slipIntoSync("hf-talk")).toThrow(/before its file/);
  });
});
