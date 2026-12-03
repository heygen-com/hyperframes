// The frames the look round sends: each effect as the finished film shows it, captions over it, at each moment one of its
// words is on screen. The words it shows are read in the page as the layout check reads them; at most three moments.
import { join } from "node:path";
import {
  AUDIT_SEEK_OPTIONS,
  openSettledCompositionPage,
  type PrelaunchedBrowser,
  SCREENSHOT_SEEK_OPTIONS,
  seekCompositionTimeline,
} from "../capture/captureCompositionFrame.js";
import { bundleWithLocalizedFonts } from "../utils/bundleWithLocalizedFonts.js";
import { serveStaticProjectHtml } from "../utils/staticProjectServer.js";
import { exec } from "./clip.js";
import { round } from "./json.js";
import { shownInPage } from "./layoutShown.js";
import { makeFile } from "./output.js";

export const MOST_FRAMES = 3;
const READY_MS = 45_000;
const QUICK_SEEK = { ...AUDIT_SEEK_OPTIONS, waitForVideoFrames: false, waitForFontsMs: 0 };
// The longest side of a frame sent: enough to read small words, small enough to send three.
const LONGEST = 1280;
// Read this often across an effect, and never closer than this: a long effect is read at most about 30 times.
const READS = 30;
const CLOSEST = 0.2;
// Clear of the effect's last fade, which starts 0.2 s before its end.
const BEFORE_END = 0.25;

export interface LookAt {
  id: string;
  start: number;
  end: number;
  /** The moment looked at when the effect shows no words at all, or null to look at none then. */
  otherwise: number | null;
  /** Seconds of the clip to look at, instead of where its words show. */
  at?: number[];
}

export interface Framed {
  id: string;
  /** Seconds of the clip each frame was taken at. */
  at: number[];
  files: string[];
}

const plain = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

/** The moments read across an effect's seconds. */
export function readTimes(p: { start: number; end: number }): number[] {
  const from = p.start + 0.1;
  const to = Math.max(from, p.end - BEFORE_END);
  const step = Math.max(CLOSEST, (to - from) / READS);
  const out: number[] = [];
  for (let t = from; t <= to + 1e-6; t += step) out.push(round(t, 3));
  return out;
}

/**
 * The moments to look at, from the words shown at each moment read: a stretch of words lasts while what is on screen only
 * grows (a line typed on, another line added); it ends when anything shown goes or changes. Each stretch is looked at
 * where it shows the most, the same words twice only once, and of more than `most` stretches the first, the last and
 * those evenly between.
 */
export function momentsShown(times: number[], shown: string[][], most = MOST_FRAMES): number[] {
  const sets = shown.map((texts) => [...new Set(texts.map(plain).filter(Boolean))]);
  const stretches: { at: number; size: number; key: string }[] = [];
  let best: { at: number; size: number; key: string } | null = null;
  for (const [k, texts] of sets.entries()) {
    const before = sets[k - 1] ?? [];
    const gone = before.some((was) => !texts.some((now) => now.startsWith(was)));
    if (gone && best) {
      stretches.push(best);
      best = null;
    }
    if (!texts.length) continue;
    const size = texts.join(" ").length;
    if (!best || size >= best.size)
      best = { at: times[k] ?? 0, size, key: [...texts].sort().join("\n") };
  }
  if (best) stretches.push(best);
  const distinct = stretches.filter(
    (one, k) => stretches.findIndex((other) => other.key === one.key) === k,
  );
  if (distinct.length <= most) return distinct.map((one) => one.at);
  return [
    ...new Set(
      Array.from(
        { length: most },
        (_, k) => distinct[Math.round((k * (distinct.length - 1)) / (most - 1))]?.at ?? 0,
      ),
    ),
  ];
}

/** A screenshot made small enough to send. */
const smaller = (from: string, file: string) =>
  makeFile(file, (fresh) =>
    exec("ffmpeg", [
      ...["-v", "error", "-y", "-i", from],
      ...["-vf", `scale=w='trunc(min(1,${LONGEST}/max(iw,ih))*iw/2)*2':h=-2`],
      ...["-frames:v", "1", "-q:v", "4", fresh],
    ]),
  );

/** Each effect in the project as it plays, captions and all, in one page: the frames written to `dir`. */
export async function lookFrames(
  project: string,
  effects: LookAt[],
  dir: string,
  prelaunched?: PrelaunchedBrowser,
): Promise<Framed[]> {
  const html = await bundleWithLocalizedFonts(project);
  const server = await serveStaticProjectHtml(project, html, "Failed to bind the look");
  let browser: Awaited<ReturnType<typeof openSettledCompositionPage>>["browser"] | undefined;
  try {
    const session = await openSettledCompositionPage(html, server.url, {
      renderReadyTimeoutMs: READY_MS,
      renderReadyWarningSuffix: "",
      ...(prelaunched ? { prelaunched } : {}),
    });
    browser = session.browser;
    if (session.renderReadyTimedOut) throw new Error("the page never became ready to look at");
    const page = session.page;
    const out: Framed[] = [];
    for (const one of effects) {
      const root = `[data-composition-id="auto-${one.id}"]`;
      const times = one.at?.length ? [] : readTimes(one);
      const shown: string[][] = [];
      for (const t of times) {
        await seekCompositionTimeline(page, t, QUICK_SEEK);
        shown.push((await page.evaluate(shownInPage, root)).texts);
      }
      const found = one.at?.length ? one.at : momentsShown(times, shown);
      const at = found.length ? found : one.otherwise === null ? [] : [one.otherwise];
      const files: string[] = [];
      for (const [k, t] of at.entries()) {
        const raw = join(dir, `${one.id}.${k}.raw.jpg`);
        await seekCompositionTimeline(page, t, SCREENSHOT_SEEK_OPTIONS);
        await page.screenshot({ path: raw, type: "jpeg", quality: 85 });
        const file = join(dir, `${one.id}.${k}.jpg`);
        await smaller(raw, file);
        files.push(file);
      }
      out.push({ id: one.id, at, files });
    }
    return out;
  } finally {
    await browser?.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    await prelaunched?.discard();
  }
}
