import { describe, expect, it, vi } from "vitest";
import {
  auditCraft,
  detectDeadStretches,
  detectFilmSilent,
  detectFirstFrameEmpty,
  detectLineUnread,
  detectTextBelowFloor,
  lineFloorSec,
  readingWords,
  trackBlocks,
  typeFloorPx,
  type BlockTrack,
} from "./craftAudit.js";
import type { CraftFrame, CraftTextPart } from "./checkTypes.js";

const CANVAS = { width: 1920, height: 1080 };
const STEP = 0.125;

interface Shown {
  key: number;
  text: string;
  from: number;
  to: number;
  fontPx?: number;
  captions?: boolean;
  /** Block key; defaults to the element's own key. */
  block?: number;
  /** The block's rendered text; defaults to `text`. */
  blockText?: string;
  /** Top edge in px; defaults to a row per key. */
  top?: number;
  sourceFile?: string;
}

function part(shown: Shown): CraftTextPart {
  const fontPx = shown.fontPx ?? 96;
  return {
    key: shown.key,
    block: shown.block ?? shown.key,
    selector: `#t${shown.key}`,
    blockSelector: `#t${shown.block ?? shown.key}`,
    sourceFile: shown.sourceFile ?? "compositions/scene.html",
    text: shown.text,
    blockText: shown.blockText ?? shown.text,
    opacity: 1,
    fontPx,
    rect: { left: 100, top: shown.top ?? 100 + shown.key * 10, width: 800, height: fontPx * 1.2 },
    captions: shown.captions ?? false,
  };
}

/** A frame at `time` showing every element whose [from, to) window holds it. */
function frameAt(
  time: number,
  shown: Shown[],
  extra: Partial<Omit<CraftFrame, "time" | "parts">> = {},
): CraftFrame {
  return {
    time,
    parts: shown.filter((entry) => time >= entry.from && time < entry.to).map(part),
    held: false,
    painted: true,
    presence: 1,
    signature: `moving-${time}`,
    ...extra,
  };
}

function grid(duration: number, step = STEP): number[] {
  const times: number[] = [];
  for (let time = 0; time < duration - 1e-9; time += step)
    times.push(Math.round(time * 1000) / 1000);
  return times;
}

function film(duration: number, shown: Shown[], step = STEP): CraftFrame[] {
  return grid(duration, step).map((time) => frameAt(time, shown));
}

/** An exact probe: re-samples the same scene at any time, as a seek would. */
function probeFor(shown: Shown[]) {
  return async (time: number) => frameAt(time, shown);
}

describe("readingWords", () => {
  it("counts letter and number runs, and CJK by dictionary word", () => {
    expect(readingWords("Every team gets one shared calendar now")).toBe(7);
    expect(readingWords("42%")).toBe(1);
    expect(readingWords("✓ — →")).toBe(0);
    expect(readingWords("今天天气很好")).toBeGreaterThan(1);
  });

  it("counts Korean by its spaces and a number with its counter as one unit", () => {
    expect(readingWords("실패 12회")).toBe(2);
    expect(readingWords("오류 3건 발생")).toBe(3);
    expect(readingWords("테스트 실패 12/40")).toBe(4);
    expect(readingWords("커피12잔")).toBe(1);
  });

  it("still segments scripts written without spaces", () => {
    expect(readingWords("ฉันรักภาษาไทยมาก")).toBeGreaterThan(1);
    expect(readingWords("ខ្ញុំស្រលាញ់ភាសាខ្មែរ")).toBeGreaterThan(1);
    expect(readingWords("ຂ້ອຍຮັກພາສາລາວຫຼາຍ")).toBeGreaterThan(1);
    expect(readingWords("ကျွန်တော်မြန်မာစကားကိုချစ်တယ်")).toBeGreaterThan(1);
  });

  it("keeps counting a Japanese number and its counter as two", () => {
    expect(readingWords("12回")).toBe(2);
    expect(readingWords("実行12回失敗")).toBe(4);
  });

  it("counts a contraction as one word", () => {
    expect(readingWords("a tooth can't get in")).toBe(5);
    expect(readingWords("a tooth can’t get in")).toBe(5);
    expect(readingWords("it's 'quoted'")).toBe(2);
  });

  it("counts a number with a thousands separator or a decimal point as one word", () => {
    expect(readingWords("1,080")).toBe(1);
    expect(readingWords("3.5%")).toBe(1);
    expect(readingWords("$1,200.50 saved")).toBe(2);
    expect(readingWords("1,080억 달러")).toBe(2);
    expect(readingWords("one, two. 3 left")).toBe(4);
    expect(readingWords("12/40")).toBe(2);
    expect(readingWords("売上1,080億")).toBe(3);
  });
});

describe("lineFloorSec", () => {
  it("lets a 1–2 word line flash for 0.4 s and asks 3+ words for 3/4 of 0.5 s + 0.3 s a word", () => {
    expect(lineFloorSec(1, false)).toBe(0.4);
    expect(lineFloorSec(2, false)).toBe(0.4);
    expect(lineFloorSec(3, false)).toBeCloseTo(1.05);
    expect(lineFloorSec(6, false)).toBeCloseTo(1.725);
    expect(lineFloorSec(1, true)).toBe(2);
    expect(lineFloorSec(12, true)).toBeCloseTo(3.075);
  });
});

describe("line_unread", () => {
  it("measures shared line boundaries once for all lines on a card", async () => {
    const shown = Array.from({ length: 24 }, (_, key) => ({
      key: key + 1,
      text: `Line ${key} belongs to the same card`,
      from: 6.2,
      to: 6.9,
    }));
    const seeks: number[] = [];
    const findings = await detectLineUnread(film(20, shown), 20, CANVAS, async (time) => {
      seeks.push(time);
      return frameAt(time, shown);
    });
    const lines = findings[0]?.elements ?? [];
    expect(lines).toHaveLength(shown.length);
    for (const line of lines) expect(line.seconds).toBeCloseTo(0.7, 1);
    expect(seeks.length).toBeGreaterThan(0);
    expect(seeks.length).toBe(new Set(seeks).size);
  });

  describe("in a long film, sampled every 0.86 s, with more short-looking lines than it can re-measure", () => {
    const DURATION = 516;
    const lines = (count: number, held: number): Shown[] =>
      Array.from({ length: count }, (_, index) => ({
        key: index + 1,
        text: `Caption number ${index}`,
        from: 2 + index * 1.873,
        to: 2 + index * 1.873 + held,
      }));
    const closing: Shown = { key: 999, text: "The end", from: 500, to: DURATION };
    const unread = (shown: Shown[]) =>
      detectLineUnread(film(DURATION, shown, 0.86), DURATION, CANVAS, probeFor(shown));

    it("does not warn on lines that hold past their floor", async () => {
      expect(await unread([...lines(90, 1.25), closing])).toEqual([]);
    });

    it("still measures a short line that comes after many long enough ones", async () => {
      const shown = lines(40, 1.5);
      shown[36] = { ...shown[36]!, to: shown[36]!.from + 0.78 };
      const findings = await unread([...shown, closing]);
      expect(findings.map((finding) => finding.selector)).toEqual(["#t37"]);
      expect(findings[0]?.seconds).toBeCloseTo(0.78, 1);
    });

    it("stops at exactly 192 seeks, even partway through a line", async () => {
      // The first line needs fewer seeks than the others, so the limit falls inside a later line.
      const [first, ...rest] = lines(90, 1.06);
      const shown = [{ ...first!, to: first!.from + 1.25 }, ...rest, closing];
      let seeks = 0;
      const probe = async (time: number) => {
        seeks += 1;
        return frameAt(time, shown);
      };
      const frames = film(DURATION, shown, 0.86);
      expect(await detectLineUnread(frames, DURATION, CANVAS, probe)).toEqual([]);
      expect(seeks).toBe(192);
    });

    it("still warns on a late line that is short however its samples are read", async () => {
      const late: Shown = {
        key: 500,
        text: "Every team gets one shared calendar from today until the end of next year",
        from: 300,
        to: 301,
      };
      const findings = await unread([...lines(90, 1.25), late, closing]);
      expect(findings.map((finding) => finding.selector)).toEqual(["#t500"]);
    });
  });

  it("warns on a 7-word line on screen 0.7 s, measured between grid samples", async () => {
    const shown: Shown[] = [
      { key: 1, text: "Every team gets one shared calendar now", from: 6.2, to: 6.9 },
      { key: 2, text: "Try it today", from: 13, to: 20 },
    ];
    const findings = await detectLineUnread(film(20, shown), 20, CANVAS, probeFor(shown));
    expect(findings).toHaveLength(1);
    const [finding] = findings;
    expect(finding).toMatchObject({ code: "line_unread", severity: "warning", words: 7 });
    expect(finding?.seconds).toBeCloseTo(0.7, 1);
    expect(finding?.floorSeconds).toBeCloseTo(1.95);
    expect(finding?.message).toContain("0.5 s + 0.3 s a word");
    expect(finding?.message).toContain("references/motion.md");
  });

  // fails without the fix: a finding carried no measured frames, so a report of a line read late could not show why.
  it("carries the frames it measured at both ends of the line, with none painted before or after it", async () => {
    const shown: Shown[] = [
      { key: 1, text: "Every team gets one shared calendar now", from: 6.2, to: 6.9 },
      { key: 2, text: "Try it today", from: 13, to: 20 },
    ];
    const [finding] = await detectLineUnread(film(20, shown), 20, CANVAS, probeFor(shown));
    const measured = finding?.measured ?? [];
    expect(measured.map((frame) => frame.opacity)).toEqual([
      null,
      null,
      null,
      1,
      1,
      1,
      1,
      1,
      1,
      null,
      null,
      null,
    ]);
    expect(measured[3]).toMatchObject({ time: 6.25, heightPx: 115 });
    expect(measured.map((frame) => frame.time)).toEqual([
      5.875, 6, 6.125, 6.25, 6.375, 6.5, 6.625, 6.75, 6.875, 7, 7.125, 7.25,
    ]);
  });

  // fails without the fix: the message gave no way out for a caption timed to speech, which cannot hold longer.
  it("names the captions track as the way to exempt a caption timed to speech", async () => {
    const shown: Shown[] = [
      { key: 1, text: "만오천 원 정도 받은 것 같아요", from: 1, to: 2.6 },
      { key: 2, text: "Try it today", from: 7, to: 10 },
      { key: 3, text: "그렇게 한 1, 2년 정도 하고", from: 8.7, to: 10 },
    ];
    const findings = await detectLineUnread(film(10, shown), 10, CANVAS, probeFor(shown));
    expect(findings.map((finding) => finding.words)).toEqual([6, 6]);
    for (const finding of findings) {
      expect(finding.message).toContain('put data-track-kind="captions" on its clip or host');
    }
  });

  it("does not warn on a landed title held 1.5 s, a 0.4 s chapter word, captions or a 2.5 s end card", async () => {
    const shown: Shown[] = [
      { key: 1, text: "Ship it faster", from: 0.5, to: 2 },
      { key: 2, text: "Chapter", from: 3, to: 3.4 },
      { key: 3, text: "fast", from: 4, to: 4.3, captions: true },
      { key: 4, text: "caption words flash past", from: 4.3, to: 4.6, captions: true },
      { key: 5, text: "Try it today", from: 7.5, to: 10 },
    ];
    expect(await detectLineUnread(film(10, shown), 10, CANVAS, probeFor(shown))).toEqual([]);
  });

  it("holds the film's last line to 2 s even when it is one word", async () => {
    const shown: Shown[] = [
      { key: 1, text: "Ship it faster", from: 0, to: 5 },
      { key: 2, text: "HyperFrames", from: 9, to: 10 },
    ];
    const findings = await detectLineUnread(film(10, shown), 10, CANVAS, probeFor(shown));
    expect(findings.map((finding) => finding.selector)).toEqual(["#t2"]);
    expect(findings[0]?.floorSeconds).toBe(2);
    expect(findings[0]?.message).toContain("last line");
  });

  // Fails without the fix: seven chunks of one closing card produced seven findings.
  it("reports a closing card of seven lines as one finding, anchored on its longest line", async () => {
    const shown: Shown[] = [
      { key: 1, text: "설계자", from: 4.5, to: 6 },
      { key: 2, text: "코드는 코덱스", from: 4.5, to: 6 },
      { key: 3, text: 'UNTIL A 2ND ALERT SAID "FALSE ALARM"', from: 4.5, to: 6 },
      { key: 4, text: "38", from: 4.5, to: 6 },
      { key: 5, text: "MINUTES", from: 4.5, to: 6 },
      { key: 6, text: "SENT 8:07 A.M. · CORRECTED 8:45 A.M. · FCC", from: 4.5, to: 6 },
      { key: 7, text: "— 간고", from: 4.5, to: 6 },
    ];
    const findings = await detectLineUnread(film(6, shown), 6, CANVAS, probeFor(shown));
    expect(findings).toHaveLength(1);
    const [finding] = findings;
    expect(finding).toMatchObject({ code: "line_unread", floorSeconds: 2.85 });
    expect(finding?.message).toContain("closing card (7 lines)");
    expect(finding?.message).toContain('put data-track-kind="captions" on its clip or host');
    expect(finding?.message).toContain("its longest line");
    expect(finding?.elements).toHaveLength(7);
    expect(finding?.elements?.map((element) => element.words)).toEqual([11, 1, 2, 7, 1, 1, 1]);
  });

  it("keeps a line that arrives later than the closing card as its own finding", async () => {
    const shown: Shown[] = [
      { key: 1, text: "Headline words here now", from: 4.5, to: 6 },
      { key: 2, text: "More card words here", from: 4.5, to: 6 },
      { key: 3, text: "Signature", from: 5.2, to: 6 },
    ];
    const findings = await detectLineUnread(film(6, shown), 6, CANVAS, probeFor(shown));
    expect(findings).toHaveLength(2);
    const [card, single] = [...findings].sort((a, b) => a.time - b.time);
    expect(card?.message).toContain("closing card (2 lines)");
    expect(single?.message).toContain("last line");
    expect(single?.selector).toBe("#t3");
  });

  it("reads a headline split into inline word spans as one line", async () => {
    const words = ["Every", "team", "gets", "one", "shared", "calendar", "now"];
    const shown: Shown[] = words.map((text, index) => ({
      key: 10 + index,
      block: 1,
      text,
      blockText: words.join(" "),
      from: 2,
      to: 2.6,
    }));
    shown.push({ key: 2, text: "End card here", from: 5, to: 8 });
    const findings = await detectLineUnread(film(8, shown), 8, CANVAS, probeFor(shown));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ selector: "#t1", words: 7 });
  });

  it("counts a line split into one span per glyph by its words, not its letters", async () => {
    const line = "That camera move at 0:12 though";
    const shown: Shown[] = Array.from(line.replaceAll(" ", ""), (text, index) => ({
      key: 10 + index,
      block: 1,
      text,
      blockText: line,
      from: 0,
      to: 5.5,
    }));
    shown.push({ key: 2, text: "End card here", from: 6, to: 12 });
    expect(await detectLineUnread(film(12, shown), 12, CANVAS, probeFor(shown))).toEqual([]);
  });

  // fails without the fix: each instance of a split clip was timed alone, so its 0.5 s first half warned.
  it("times a line held across a split clip's two instances as one hold", async () => {
    const line = "Your reminder card holds here";
    const shown: Shown[] = [
      { key: 1, text: line, from: 3, to: 3.5, top: 800 },
      { key: 2, text: line, from: 3.5, to: 8, top: 800 },
    ];
    expect(await detectLineUnread(film(8, shown), 8, CANVAS, probeFor(shown))).toEqual([]);
  });

  it("still times a different line that takes over the same place on its own", async () => {
    const shown: Shown[] = [
      { key: 1, text: "Every team gets one shared calendar now", from: 3, to: 3.5, top: 800 },
      { key: 2, text: "Start your free trial today", from: 3.5, to: 8, top: 800 },
    ];
    const findings = await detectLineUnread(film(8, shown), 8, CANVAS, probeFor(shown));
    expect(findings.map((finding) => finding.selector)).toEqual(["#t1"]);
  });

  it("skips text too small to be a reading line", async () => {
    const shown: Shown[] = [
      { key: 1, text: "Legal fine print that flashes by", from: 1, to: 1.3, fontPx: 18 },
      { key: 2, text: "End card here", from: 4, to: 8 },
    ];
    expect(await detectLineUnread(film(8, shown), 8, CANVAS, probeFor(shown))).toEqual([]);
  });
});

interface ReferenceBlockFrame {
  text: string;
  rect: { left: number; top: number; right: number; bottom: number };
}

interface ReferenceTrack {
  blockKeys: Set<number>;
  selector: string;
  sourceFile: string;
  seen: Map<number, ReferenceBlockFrame>;
}

function referenceSameBox(a: ReferenceBlockFrame["rect"], b: ReferenceBlockFrame["rect"]): boolean {
  const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  if (width <= 0 || height <= 0) return false;
  const area = (rect: ReferenceBlockFrame["rect"]) =>
    (rect.right - rect.left) * (rect.bottom - rect.top);
  return (width * height) / Math.max(area(a), area(b)) >= 0.9;
}

function referenceReadableBlocks(
  frame: CraftFrame,
  readHeight: number,
): Map<number, ReferenceBlockFrame & { selector: string; sourceFile: string }> {
  const blocks = new Map<number, ReferenceBlockFrame & { selector: string; sourceFile: string }>();
  for (const entry of frame.parts) {
    if (entry.captions || entry.opacity < 0.5) continue;
    const rect = {
      left: entry.rect.left,
      top: entry.rect.top,
      right: entry.rect.left + entry.rect.width,
      bottom: entry.rect.top + entry.rect.height,
    };
    const block = blocks.get(entry.block);
    if (!block) {
      blocks.set(entry.block, {
        text: entry.blockText,
        rect,
        selector: entry.blockSelector,
        sourceFile: entry.sourceFile,
      });
      continue;
    }
    block.rect = {
      left: Math.min(block.rect.left, rect.left),
      top: Math.min(block.rect.top, rect.top),
      right: Math.max(block.rect.right, rect.right),
      bottom: Math.max(block.rect.bottom, rect.bottom),
    };
  }
  for (const [key, block] of blocks) {
    if (block.rect.bottom - block.rect.top < readHeight) blocks.delete(key);
  }
  return blocks;
}

function referenceTrackBlocks(frames: CraftFrame[], readHeight: number): ReferenceTrack[] {
  const tracks: ReferenceTrack[] = [];
  const byKey = new Map<number, ReferenceTrack>();
  frames.forEach((frame, index) => {
    for (const [key, block] of referenceReadableBlocks(frame, readHeight)) {
      let track =
        byKey.get(key) ??
        tracks.find((candidate) => {
          const last = candidate.seen.get(index) ?? candidate.seen.get(index - 1);
          return !!last && last.text === block.text && referenceSameBox(last.rect, block.rect);
        });
      if (!track) {
        track = {
          blockKeys: new Set(),
          selector: block.selector,
          sourceFile: block.sourceFile,
          seen: new Map(),
        };
        tracks.push(track);
      }
      track.blockKeys.add(key);
      byKey.set(key, track);
      track.seen.set(index, { text: block.text, rect: block.rect });
    }
  });
  return tracks;
}

function serializeTracks(
  tracks: readonly Pick<BlockTrack, "blockKeys" | "selector" | "sourceFile" | "seen">[],
): string {
  return JSON.stringify(
    tracks.map((track) => ({
      blockKeys: [...track.blockKeys],
      selector: track.selector,
      sourceFile: track.sourceFile,
      seen: [...track.seen.entries()],
    })),
  );
}

function makePart(
  key: number,
  text: string,
  rect: { left: number; top: number; width: number; height: number },
  extra: Partial<CraftTextPart> = {},
): CraftTextPart {
  return {
    key,
    block: key,
    selector: `#t${key}`,
    blockSelector: `#t${key}`,
    sourceFile: "compositions/scene.html",
    text,
    blockText: text,
    opacity: 1,
    fontPx: 48,
    rect,
    captions: false,
    ...extra,
  };
}

function rawFrame(time: number, parts: CraftTextPart[]): CraftFrame {
  return {
    time,
    parts,
    held: false,
    painted: parts.length > 0,
    presence: parts.length > 0 ? 1 : 0,
    signature: `f-${time}`,
  };
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const GENERATED_TEXTS = ["Alpha line", "Beta line", "Gamma line", "Delta line"] as const;
const GENERATED_SLOTS = [
  { left: 80, top: 120, width: 320, height: 50 },
  { left: 80, top: 240, width: 320, height: 50 },
  { left: 500, top: 120, width: 320, height: 50 },
] as const;

function pickBlockKey(
  rand: () => number,
  activeKeys: number[],
  nextKey: { value: number },
): number {
  const reuse = activeKeys.length > 0 && rand() < 0.45;
  if (reuse) {
    return activeKeys[Math.floor(rand() * activeKeys.length)] ?? nextKey.value++;
  }
  const key = nextKey.value++;
  activeKeys.push(key);
  if (activeKeys.length > 18) activeKeys.shift();
  return key;
}

function randomPart(rand: () => number, blockKey: number): CraftTextPart {
  const slot = GENERATED_SLOTS[Math.floor(rand() * GENERATED_SLOTS.length)] ?? GENERATED_SLOTS[0];
  const smallShift = rand() < 0.6;
  const dx = Math.round((rand() - 0.5) * (smallShift ? 16 : 80));
  const dy = Math.round((rand() - 0.5) * (smallShift ? 4 : 40));
  const text = GENERATED_TEXTS[Math.floor(rand() * GENERATED_TEXTS.length)] ?? GENERATED_TEXTS[0];
  const partKey = blockKey * 10 + (rand() < 0.2 ? 1 : 0);
  return makePart(
    partKey,
    text,
    {
      left: slot.left + dx,
      top: slot.top + dy,
      width: slot.width,
      height: rand() < 0.1 ? 18 : slot.height,
    },
    {
      block: blockKey,
      blockSelector: `#b${blockKey}`,
      opacity: rand() < 0.1 ? 0.3 : 1,
      captions: rand() < 0.1,
    },
  );
}

function generateRandomFrames(seed: number): CraftFrame[] {
  const rand = mulberry32(seed);
  const nextKey = { value: 1 };
  const activeKeys: number[] = [];
  return Array.from({ length: 35 }, (_, frameIndex) => {
    const count = Math.floor(rand() * 8);
    const parts = Array.from({ length: count }, () =>
      randomPart(rand, pickBlockKey(rand, activeKeys, nextKey)),
    );
    return rawFrame(frameIndex * STEP, parts);
  });
}

describe("trackBlocks", () => {
  const READ_HEIGHT = 30;
  const SLOT_A = { left: 100, top: 200, width: 400, height: 60 };
  const SLOT_B = { left: 100, top: 500, width: 400, height: 60 };

  it("picks the earliest-created track when two earlier tracks can both continue a block", () => {
    // Track 0 (key 1) is created before track 1 (key 2). On frame 1, key 2 moves into
    // SLOT_A ahead of key 1 so track 1 is recorded in frame 1 before key 3 arrives,
    // and on frame 2 both tracks are in frame 1 with track 1 listed first.
    const frames = [
      rawFrame(0, [makePart(1, "Shared headline", SLOT_A), makePart(2, "Shared headline", SLOT_B)]),
      rawFrame(0.125, [
        makePart(2, "Shared headline", SLOT_A),
        makePart(3, "Shared headline", SLOT_A),
        makePart(1, "Shared headline", SLOT_A),
      ]),
      rawFrame(0.25, [makePart(4, "Shared headline", SLOT_A)]),
    ];

    const tracks = trackBlocks(frames, READ_HEIGHT);
    expect(tracks).toHaveLength(2);
    expect(tracks[0]?.selector).toBe("#t1");
    expect([...(tracks[0]?.blockKeys ?? [])]).toEqual([1, 3, 4]);
    expect([...(tracks[1]?.blockKeys ?? [])]).toEqual([2]);
    expect(serializeTracks(tracks)).toBe(
      serializeTracks(referenceTrackBlocks(frames, READ_HEIGHT)),
    );
  });

  it("continues a block across a key change on consecutive frames", () => {
    const nudged = { left: 104, top: 201, width: 400, height: 60 };
    const frames = [
      rawFrame(0, [makePart(10, "Ship faster today", SLOT_A)]),
      rawFrame(0.125, [makePart(20, "Ship faster today", nudged)]),
      rawFrame(0.25, [makePart(30, "Ship faster today", SLOT_A)]),
    ];

    const tracks = trackBlocks(frames, READ_HEIGHT);
    expect(tracks).toHaveLength(1);
    expect(tracks[0]?.selector).toBe("#t10");
    expect([...(tracks[0]?.blockKeys ?? [])]).toEqual([10, 20, 30]);
    expect([...(tracks[0]?.seen.keys() ?? [])]).toEqual([0, 1, 2]);
  });

  it("does not continue a block after a one-frame gap", async () => {
    const frames = [
      rawFrame(0, [makePart(1, "Every team gets one shared calendar now", SLOT_A)]),
      rawFrame(0.125, []),
      rawFrame(0.25, [makePart(2, "Every team gets one shared calendar now", SLOT_A)]),
    ];

    const tracks = trackBlocks(frames, READ_HEIGHT);
    expect(tracks).toHaveLength(2);
    expect([...(tracks[0]?.blockKeys ?? [])]).toEqual([1]);
    expect([...(tracks[1]?.blockKeys ?? [])]).toEqual([2]);

    const findings = await detectLineUnread(frames, 1, CANVAS);
    expect(findings.map((finding) => finding.selector)).toEqual(["#t1", "#t2"]);
  });

  it("matches the linear reference implementation on generated frame sets", () => {
    for (const seed of [1, 7, 42, 1337, 9214]) {
      const frames = generateRandomFrames(seed);
      expect(serializeTracks(trackBlocks(frames, READ_HEIGHT))).toBe(
        serializeTracks(referenceTrackBlocks(frames, READ_HEIGHT)),
      );
    }
  });
});

describe("dead_stretch", () => {
  const still = (from: number, to: number) => (time: number) =>
    time >= from && time <= to ? "still" : `moving-${time}`;

  function framesWith(
    duration: number,
    signature: (time: number) => string,
    held: (time: number) => boolean = () => false,
  ) {
    return grid(duration).map((time) =>
      frameAt(time, [], { signature: signature(time), held: held(time) }),
    );
  }

  it("warns on 5 s of nothing changing mid-film", () => {
    const findings = detectDeadStretches(framesWith(20, still(7.5, 12.5)), 20);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ code: "dead_stretch", time: 7.5, until: 12.5 });
    expect(findings[0]?.message).toContain("data-hold");
  });

  it("does not warn on a 1.5 s landed title or a 3 s still end card", () => {
    const signature = (time: number) =>
      (time >= 2 && time <= 3.5) || time >= 17 ? "still" : `moving-${time}`;
    expect(detectDeadStretches(framesWith(20, signature), 20)).toEqual([]);
  });

  it("leaves the final 3 s out of a long still ending", () => {
    expect(detectDeadStretches(framesWith(20, still(14, 20)), 20)).toEqual([]);
    const findings = detectDeadStretches(framesWith(20, still(12.5, 20)), 20);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.until).toBe(17);
  });

  it("does not count a stretch where a data-hold element is on screen", () => {
    const held = (time: number) => time >= 7 && time < 13;
    expect(detectDeadStretches(framesWith(20, still(7.5, 12.5), held), 20)).toEqual([]);
  });

  it("defers to sweep_static and keepsMoving when the pipeline says stillness is judged elsewhere", async () => {
    const result = await auditCraft({
      frames: framesWith(20, still(7.5, 12.5)),
      duration: 20,
      canvas: CANVAS,
      soundSources: 1,
      blankAllowed: true,
      stillnessJudgedElsewhere: true,
    });
    expect(result.findings.map((finding) => finding.code)).not.toContain("dead_stretch");
  });
});

describe("text_below_floor", () => {
  it("puts the floor at 2.6% of the short side", () => {
    expect(typeFloorPx(CANVAS)).toBe(28);
    expect(typeFloorPx({ width: 1080, height: 1920 })).toBe(28);
    expect(typeFloorPx({ width: 3840, height: 2160 })).toBe(56);
  });

  it("warns once per rendered size on small text held 0.5 s or more", () => {
    const shown: Shown[] = [
      { key: 1, text: "v2.4 release notes", from: 0.5, to: 6, fontPx: 18 },
      { key: 2, text: "Q1", from: 1, to: 6, fontPx: 14 },
    ];
    const findings = detectTextBelowFloor(film(10, shown), 10, CANVAS);
    expect(findings.map((finding) => finding.fontPx)).toEqual([14, 18]);
    expect(findings[0]).toMatchObject({ code: "text_below_floor", fontPx: 14, floorPx: 28 });
    expect(findings[0]?.elements).toHaveLength(1);
    expect(findings[0]?.message).toContain("references/look.md");
  });

  it("reports one size shared by many scene files once, listing every element and its file", () => {
    const shown: Shown[] = [1, 2, 3].map((key) => ({
      key,
      text: key === 2 ? "Before the landing, Incheon · 1950.9" : "Incheon · 1950.9",
      from: key * 2,
      to: key * 2 + 1.5,
      fontPx: key === 3 ? 27.4 : 26.6,
      sourceFile: `compositions/V0${key}.html`,
    }));
    shown.push({ key: 4, text: "Source: NARA 111-ADC-8438", from: 1, to: 9, fontPx: 26.4 });
    const findings = detectTextBelowFloor(film(10, shown), 10, CANVAS);

    expect(findings.map((finding) => finding.fontPx)).toEqual([26.4, 26.6]);
    const labels = findings[1];
    expect(labels).toMatchObject({ selector: "#t1", sourceFile: "compositions/V01.html" });
    expect(labels?.message).toContain(
      '3 text elements in 3 files stay under it for 0.5 s or more, all at about 27 px (e.g. "Incheon · 1950.9" in compositions/V01.html)',
    );
    expect(labels?.elements?.map((entry) => [entry.selector, entry.sourceFile])).toEqual([
      ["#t1", "compositions/V01.html"],
      ["#t2", "compositions/V02.html"],
      ["#t3", "compositions/V03.html"],
    ]);
    expect(labels?.times).toEqual([2, 4, 6]);
  });

  it("does not warn on 28 px text, a brief small flash, captions or symbols", () => {
    const shown: Shown[] = [
      { key: 1, text: "Body copy at the floor", from: 0, to: 10, fontPx: 28 },
      { key: 2, text: "tiny flash", from: 2, to: 2.3, fontPx: 16 },
      { key: 3, text: "caption words", from: 0, to: 10, fontPx: 20, captions: true },
      { key: 4, text: "✓", from: 0, to: 10, fontPx: 8 },
    ];
    expect(detectTextBelowFloor(film(10, shown), 10, CANVAS)).toEqual([]);
  });
});

describe("first_frame_empty", () => {
  const sees = (look: "stage" | "plain" | "content") => vi.fn(async () => look);

  it("does not judge a missing video frame as an empty stage", async () => {
    const first = frameAt(0, [], { painted: false });
    expect(await detectFirstFrameEmpty([first], async () => "unavailable")).toEqual([]);
  });

  it("warns when frame 0 paints nothing but the background", async () => {
    const findings = await detectFirstFrameEmpty([
      frameAt(0, [], { painted: false }),
      frameAt(0.125, []),
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("thumbnail");
    expect(findings[0]?.message).toContain("references/review.md");
  });

  it("names the element covering frame 0, even when content is painted beneath it", async () => {
    const findings = await detectFirstFrameEmpty([frameAt(0, [], { coveredBy: "#bg-rect" })]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("covered by #bg-rect");
  });

  it("does not warn when the title is already on screen at 0 s", async () => {
    expect(await detectFirstFrameEmpty([frameAt(0, [], { painted: true })])).toEqual([]);
    expect(await detectFirstFrameEmpty([frameAt(0.5, [], { painted: false })])).toEqual([]);
  });

  it("lets the rendered frame 0 overrule the page sample when it shows content", async () => {
    const look = sees("content");
    expect(await detectFirstFrameEmpty([frameAt(0, [], { painted: false })], look)).toEqual([]);
    expect(await detectFirstFrameEmpty([frameAt(0, [], { coveredBy: "#shade" })], look)).toEqual(
      [],
    );
    expect(look).toHaveBeenCalledWith(0);
  });

  it("still warns when the rendered frame 0 is the bare stage or a plain backdrop", async () => {
    const bare = await detectFirstFrameEmpty([frameAt(0, [], { painted: false })], sees("stage"));
    expect(bare[0]?.message).toContain("only the background");
    const flat = await detectFirstFrameEmpty(
      [frameAt(0, [], { coveredBy: "#card" })],
      sees("plain"),
    );
    expect(flat[0]?.message).toContain("covered by #card");
  });

  it("reads no frame when the page sample already shows content", async () => {
    const look = sees("stage");
    expect(await detectFirstFrameEmpty([frameAt(0, [], { painted: true })], look)).toEqual([]);
    expect(look).not.toHaveBeenCalled();
  });
});

describe("film_silent", () => {
  it("warns on a film over 15 s with no sound source", () => {
    const [finding] = detectFilmSilent(20, 0);
    expect(finding?.code).toBe("film_silent");
    expect(finding?.message).toContain("unless the person asked for silence");
    expect(finding?.message).toContain("references/sound.md");
  });

  it("does not warn on a short film, a film with sound, or when sound was not inspected", () => {
    expect(detectFilmSilent(12, 0)).toEqual([]);
    expect(detectFilmSilent(20, 1)).toEqual([]);
    expect(detectFilmSilent(20, null)).toEqual([]);
  });
});

describe("auditCraft", () => {
  it("reports nothing on a well-made film", async () => {
    const shown: Shown[] = [
      { key: 1, text: "Ship faster with fewer meetings", from: 0, to: 5.8 },
      { key: 2, text: "42% fewer meetings", from: 6.3, to: 12.8 },
      { key: 3, text: "Try it today", from: 13.2, to: 20 },
    ];
    const signature = (time: number) =>
      (time >= 1 && time <= 2.5) || time >= 17 ? "still" : `moving-${time}`;
    const frames = grid(20).map((time) => frameAt(time, shown, { signature: signature(time) }));
    const result = await auditCraft(
      {
        frames,
        duration: 20,
        canvas: CANVAS,
        soundSources: 2,
        blankAllowed: true,
        stillnessJudgedElsewhere: false,
      },
      probeFor(shown),
    );
    expect(result).toMatchObject({ enabled: true, step: STEP, samples: 160, findings: [] });
  });
});
