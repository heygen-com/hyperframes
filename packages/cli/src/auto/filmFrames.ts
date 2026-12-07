// The effect as the viewer sees it, for its loop's looks: its seconds and half a second either side, one frame
// every half second with the captions, the real cut-out and the effects beside it, and what code reads in each frame:
// the words on screen and where, their colour and how see-through they are, the pictures shown, and how light the frame
// and the ground under each line are. Code only measures; what the frames mean is the model's to judge.
import { join } from "node:path";
import { replaceFile } from "../media-use/lib/link-safe-write.mjs";
import {
  openSettledCompositionPage,
  SCREENSHOT_SEEK_OPTIONS,
  seekCompositionTimeline,
} from "../capture/captureCompositionFrame.js";
import { bundleWithLocalizedFonts } from "../utils/bundleWithLocalizedFonts.js";
import { serveStaticProjectHtml } from "../utils/staticProjectServer.js";
import { exec } from "./clip.js";
import { round } from "./json.js";
import { makeFile } from "./output.js";

export const EVERY = 0.5;
/** Frames of one stretch at most: a longer effect is looked at a little less often. */
export const MOST_FRAMES = 16;
const AROUND = 0.5;
const READY_MS = 45_000;
/** The longest side of a frame sent: words a viewer can read stay readable. */
const LONGEST = 768;
/** The size the frame is read at for light. */
const GREY_HIGH = 180;

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Line extends Box {
  text: string;
  /** The text colour as [r, g, b, a], a with every opacity above it. */
  colour: [number, number, number, number];
  size: number;
}

export interface Seen {
  /** Seconds of the clip. */
  at: number;
  file: string;
  /** The effect's own lines; empty when it is not on screen then. */
  lines: Line[];
  captions: Line[];
  /** Pictures the effect shows: the file names of its images. */
  pictures: string[];
  /** Mean light of the whole frame, 0 to 255. */
  light: number;
  /** For each of the effect's lines, its contrast against the ground under it, as a ratio like 4.5. */
  contrast: number[];
  /** The frame in px. */
  width: number;
  height: number;
}

export interface Stretch {
  id: string;
  start: number;
  end: number;
}

/** The moments of a stretch: every half second from half a second before it to half a second after, at most 16. */
function timesOf(s: Stretch, seconds: number): number[] {
  const from = Math.max(0.05, s.start - AROUND);
  const to = Math.min(seconds - 0.05, s.end + AROUND);
  const step = Math.max(EVERY, (to - from) / (MOST_FRAMES - 1));
  const out: number[] = [];
  for (let t = from; t <= to + 1e-6; t += step) out.push(round(t, 2));
  return out;
}

interface Read {
  lines: Line[];
  captions: Line[];
  pictures: string[];
  width: number;
  height: number;
}

/** Runs in the page: the visible lines of the effect and of the captions, in frame px, and the effect's pictures. */
// fallow-ignore-next-line complexity
function readInPage(effectSel: string, captionSel: string): Read {
  const W = window.innerWidth;
  const H = window.innerHeight;
  const opacityOf = (el: Element, top: Element): number | null => {
    let opacity = 1;
    for (let at: Element | null = el; at && at !== top.parentElement; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (style.display === "none" || style.visibility === "hidden") return null;
      opacity *= Number(style.opacity || 1);
    }
    return opacity;
  };
  const rgba = (text: string): [number, number, number, number] => {
    const n = (text.match(/[\d.]+/g) ?? []).map(Number);
    return [n[0] ?? 0, n[1] ?? 0, n[2] ?? 0, n.length > 3 ? (n[3] ?? 1) : 1];
  };
  const linesOf = (sel: string): Line[] => {
    const root = document.querySelector(sel);
    if (!root) return [];
    const blocks = new Map<Element, { text: string; el: Element }>();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const el = node.parentElement;
      const text = node.textContent ?? "";
      if (!el || !text.trim() || /^(script|style|title)$/i.test(el.tagName)) continue;
      let block: Element = el;
      while (block !== root && getComputedStyle(block).display.startsWith("inline"))
        block = block.parentElement ?? root;
      const was = blocks.get(block);
      blocks.set(block, { text: (was?.text ?? "") + text, el: was?.el ?? el });
    }
    const out: Line[] = [];
    for (const [block, { text, el }] of blocks) {
      const opacity = opacityOf(el, root);
      if (opacity === null || opacity < 0.05) continue;
      const r = block.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      if (r.right < 0 || r.bottom < 0 || r.left > W || r.top > H) continue;
      const style = getComputedStyle(el);
      const [cr, cg, cb, ca] = rgba(style.color);
      out.push({
        text: text.replace(/\s+/g, " ").trim(),
        x: Math.round(r.left),
        y: Math.round(r.top),
        w: Math.round(r.width),
        h: Math.round(r.height),
        colour: [cr, cg, cb, Math.round(ca * opacity * 100) / 100],
        size: Math.round(parseFloat(style.fontSize) || 0),
      });
    }
    return out.filter((one) => one.text);
  };
  const root = document.querySelector(effectSel);
  const pictures: string[] = [];
  if (root)
    for (const img of root.querySelectorAll("img")) {
      const opacity = opacityOf(img, root);
      const r = img.getBoundingClientRect();
      if (opacity === null || opacity < 0.05 || r.width < 4 || r.height < 4) continue;
      const src = img.getAttribute("src") ?? "";
      pictures.push(src.split("/").pop() ?? src);
    }
  return {
    lines: linesOf(effectSel),
    captions: linesOf(captionSel),
    pictures,
    width: W,
    height: H,
  };
}

const linear = (v: number) => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const lum = ([r, g, b]: number[]) =>
  0.2126 * linear(r ?? 0) + 0.7152 * linear(g ?? 0) + 0.0722 * linear(b ?? 0);

/** The contrast of a line against the ground under it: the ground is the frame's light in its box, the text its colour
 * laid over that ground as see-through as it is. */
function contrastOf(line: Line, ground: number): number {
  const a = line.colour[3];
  const under = linear(ground);
  const text = a * lum(line.colour) + (1 - a) * under;
  const [hi, lo] = text > under ? [text, under] : [under, text];
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 10) / 10;
}

/** The frame read in grey, small: its mean light and the median light inside each box. */
async function lightOf(
  file: string,
  frame: { width: number; height: number },
  boxes: Box[],
): Promise<{ light: number; grounds: number[] }> {
  const high = GREY_HIGH;
  const wide = Math.max(2, Math.round((high * frame.width) / frame.height));
  const { stdout } = await exec("ffmpeg", [
    ...["-v", "error", "-i", file, "-frames:v", "1"],
    ...["-vf", `scale=${wide}:${high},format=gray`, "-f", "rawvideo", "-"],
  ]);
  if (stdout.length < wide * high) return { light: 0, grounds: boxes.map(() => 0) };
  let sum = 0;
  for (let k = 0; k < wide * high; k += 1) sum += stdout[k] ?? 0;
  const sx = wide / frame.width;
  const sy = high / frame.height;
  const grounds = boxes.map((b) => {
    const values: number[] = [];
    const x0 = Math.max(0, Math.floor(b.x * sx));
    const x1 = Math.min(wide, Math.ceil((b.x + b.w) * sx));
    const y0 = Math.max(0, Math.floor(b.y * sy));
    const y1 = Math.min(high, Math.ceil((b.y + b.h) * sy));
    for (let y = y0; y < y1; y += 1)
      for (let x = x0; x < x1; x += 1) values.push(stdout[y * wide + x] ?? 0);
    values.sort((a, c) => a - c);
    return values[Math.floor(values.length / 2)] ?? 0;
  });
  return { light: Math.round(sum / (wide * high)), grounds };
}

const smaller = (from: string, file: string) =>
  makeFile(file, (fresh) =>
    exec("ffmpeg", [
      ...["-v", "error", "-y", "-i", from],
      ...["-vf", `scale=w='trunc(min(1,${LONGEST}/max(iw,ih))*iw/2)*2':h=-2`],
      ...["-frames:v", "1", "-q:v", "5", fresh],
    ]),
  );

/** Every stretch's frames as the film plays, read: one browser for the stretches given. */
export async function filmFrames(
  project: string,
  stretches: Stretch[],
  seconds: number,
  dir: string,
): Promise<Map<string, Seen[]>> {
  const out = new Map<string, Seen[]>();
  if (!stretches.length) return out;
  const html = await bundleWithLocalizedFonts(project);
  const server = await serveStaticProjectHtml(project, html, "Failed to bind the look");
  let browser: Awaited<ReturnType<typeof openSettledCompositionPage>>["browser"] | undefined;
  try {
    const session = await openSettledCompositionPage(html, server.url, {
      renderReadyTimeoutMs: READY_MS,
      renderReadyWarningSuffix: "",
    });
    browser = session.browser;
    if (session.renderReadyTimedOut) throw new Error("the page never became ready to look at");
    const page = session.page;
    for (const s of stretches) {
      const seen: Seen[] = [];
      for (const [k, t] of timesOf(s, seconds).entries()) {
        await seekCompositionTimeline(page, t, SCREENSHOT_SEEK_OPTIONS);
        const read = await page.evaluate(
          readInPage,
          `[data-composition-id="auto-${s.id}"]`,
          `[data-composition-id="auto-captions"]`,
        );
        const raw = join(dir, `${s.id}.${k}.raw.jpg`);
        replaceFile(raw, await page.screenshot({ type: "jpeg", quality: 85 }));
        const file = join(dir, `${s.id}.${k}.jpg`);
        await smaller(raw, file);
        const inFrame = t >= s.start && t < s.end;
        const lines = inFrame ? read.lines : [];
        const { light, grounds } = await lightOf(raw, read, lines);
        seen.push({
          at: t,
          file,
          lines,
          captions: read.captions,
          pictures: inFrame ? read.pictures : [],
          light,
          contrast: lines.map((line, n) => contrastOf(line, grounds[n] ?? 0)),
          width: read.width,
          height: read.height,
        });
      }
      out.set(s.id, seen);
    }
    return out;
  } finally {
    await browser?.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}

/** The stretches read in a few browsers at once. */
export async function filmFramesAll(
  project: string,
  stretches: Stretch[],
  seconds: number,
  dir: string,
  browsers = 3,
): Promise<Map<string, Seen[]>> {
  const groups: Stretch[][] = Array.from({ length: browsers }, () => []);
  stretches.forEach((s, k) => groups[k % browsers]?.push(s));
  const maps = await Promise.all(
    groups.filter((g) => g.length).map((g) => filmFrames(project, g, seconds, dir)),
  );
  return new Map(maps.flatMap((m) => [...m]));
}
