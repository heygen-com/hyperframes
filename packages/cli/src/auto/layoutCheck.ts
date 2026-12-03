import { readFile } from "node:fs/promises";
import type { Page } from "puppeteer-core";
import { join } from "node:path";
import {
  AUDIT_SEEK_OPTIONS,
  openSettledCompositionPage,
  SCREENSHOT_SEEK_OPTIONS,
  type PrelaunchedBrowser,
  prelaunchCompositionBrowser,
  seekCompositionTimeline,
} from "../capture/captureCompositionFrame.js";
import { bundleWithLocalizedFonts } from "../utils/bundleWithLocalizedFonts.js";
import { createPageDriver } from "../utils/checkBrowser.js";
import type { AnchoredLayoutIssue } from "../utils/checkTypes.js";
import type { LayoutOverflow } from "../utils/layoutAudit.js";
import { serveStaticProjectHtml } from "../utils/staticProjectServer.js";
import { round } from "./json.js";
import { spillsInPage } from "./layoutSpill.js";

const HELD_AT = 0.6;
const TOLERANCE = 2;
const SPILL_TOLERANCE = 4;
const OCCLUDED = 0.15;
const READY_MS = 45_000;
const OUT_OF_PLACE = new Set(["outside_safe_zone", "canvas_overflow", "container_overflow"]);
const QUICK_SEEK = { ...AUDIT_SEEK_OPTIONS, waitForVideoFrames: false, waitForFontsMs: 0 };

export type FindingCode = "occluded" | "out_of_place" | "over_captions" | "face";

export interface Finding {
  id: string;
  at: number;
  code: FindingCode;
  kind: string;
  text: string;
  /** The element to act on, as a selector inside the effect's own page; absent when it is outside it. */
  selector?: string;
  fraction?: number;
  /** Pixels past the frame (`frame`) or past the box the text sits in, by side. */
  over?: LayoutOverflow;
  frame?: boolean;
  /** For text past its box: whether it is still all in the frame, and its line's height. */
  inFrame?: boolean;
  line?: number;
}

export interface Moment {
  id: string;
  start: number;
  end: number;
  matte: boolean;
  /** A picture is taken at the moment too, for the face check. */
  pictured: boolean;
}

/** The moment an effect is fully in: past its entrance, before it leaves. */
export const heldAt = (p: { start: number; end: number }): number =>
  round(p.start + Math.min(HELD_AT * (p.end - p.start), p.end - p.start - 0.1), 3);

const effectOf = (file: string | undefined) => /auto-(p\d+)\.html$/.exec(file ?? "")?.[1];
const isCaptions = (file: string | undefined) =>
  /compositions\/auto-/.test(file ?? "") && !effectOf(file);
const localTo = (selector: string | undefined) =>
  selector && !selector.startsWith("#auto-") ? selector : undefined;

// fallow-ignore-next-line complexity
export function findingsOf(
  id: string,
  at: number,
  issues: AnchoredLayoutIssue[],
  behindPerson = false,
): Finding[] {
  const out: Finding[] = [];
  for (const issue of issues) {
    const own = effectOf(issue.sourceFile) === id;
    const text = (issue.text ?? "").trim();
    const fraction = issue.coveredFraction ?? 0;
    const base = { id, at, kind: issue.code, text };
    if (
      own &&
      issue.code === "text_occluded" &&
      issue.severity === "error" &&
      fraction > OCCLUDED &&
      !behindPerson
    ) {
      const selector = localTo(issue.containerSelector);
      out.push({ ...base, code: "occluded", fraction, ...(selector ? { selector } : {}) });
    } else if (own && OUT_OF_PLACE.has(issue.code) && text) {
      const selector = localTo(issue.selector);
      const frame =
        issue.overflow && (issue.code === "canvas_overflow" || issue.code === "outside_safe_zone");
      out.push({
        ...base,
        code: "out_of_place",
        ...(selector ? { selector } : {}),
        ...(frame ? { over: issue.overflow, frame: true } : {}),
      });
    } else if (
      own &&
      issue.code === "content_overlap" &&
      isCaptionsSelector(issue.containerSelector)
    )
      out.push({ ...base, code: "over_captions" });
    else if (
      isCaptions(issue.sourceFile) &&
      (issue.code === "content_overlap" || issue.code === "text_occluded") &&
      new RegExp(`^#auto-${id}(?![\\w-])`).test(issue.containerSelector ?? "")
    )
      out.push({ ...base, code: "over_captions" });
  }
  const seen = new Set<string>();
  return out.filter((one) => {
    const key = `${one.code}\n${one.kind}\n${one.text}\n${one.selector ?? ""}`;
    return !seen.has(key) && Boolean(seen.add(key));
  });
}

const isCaptionsSelector = (selector: string | undefined) =>
  /^#auto-(?!p\d+(?:-wrap)?(?![\w-]))[\w-]+/.test(selector ?? "");

export interface Checked {
  found: Finding[];
  ms: { bundle: number; open: number; look: number; face?: number };
}

const BARE = "hf-layout-bare";

/** The frame as shown, and as it would be without the effect's graphics: its footage and cut-out stay. */
async function pictured(page: Page, id: string, shots: string): Promise<void> {
  const shot = (name: string) =>
    page.screenshot({ path: join(shots, name), type: "jpeg", quality: 80 });
  await shot(`${id}.now.jpg`);
  await page.evaluate(
    (root: string, mark: string) => {
      const style = document.createElement("style");
      style.id = mark;
      style.textContent = `${root} *:not(video) { visibility: hidden !important; } ${root} video { visibility: visible !important; }`;
      document.head.append(style);
    },
    `[data-composition-id="auto-${id}"]`,
    BARE,
  );
  await shot(`${id}.was.jpg`);
  await page.evaluate((mark: string) => document.getElementById(mark)?.remove(), BARE);
}

/** Starts the browser a check will want, while the run waits on something else. */
export async function browserFor(project: string): Promise<PrelaunchedBrowser> {
  return prelaunchCompositionBrowser(await readFile(join(project, "index.html"), "utf8"));
}

/** Each effect's layout at the moment it is fully in: one page, one seek per effect, no contrast or motion checks. */
export async function checkLayout(
  project: string,
  moments: Moment[],
  shots: string,
  prelaunched?: PrelaunchedBrowser,
): Promise<Checked> {
  const started = Date.now();
  const html = await bundleWithLocalizedFonts(project);
  const bundled = Date.now();
  const server = await serveStaticProjectHtml(project, html, "Failed to bind the layout check");
  let browser: Awaited<ReturnType<typeof openSettledCompositionPage>>["browser"] | undefined;
  try {
    const session = await openSettledCompositionPage(html, server.url, {
      renderReadyTimeoutMs: READY_MS,
      renderReadyWarningSuffix: "",
      ...(prelaunched ? { prelaunched } : {}),
    });
    browser = session.browser;
    if (session.renderReadyTimedOut) throw new Error("the page never became ready to check");
    const opened = Date.now();
    const driver = createPageDriver(session.page, undefined, undefined, project);
    await driver.initialize(false);
    const found: Finding[] = [];
    for (const one of [...moments].sort((a, b) => a.start - b.start)) {
      const at = heldAt(one);
      await seekCompositionTimeline(
        session.page,
        at,
        one.pictured ? SCREENSHOT_SEEK_OPTIONS : one.matte ? AUDIT_SEEK_OPTIONS : QUICK_SEEK,
      );
      if (one.pictured) await pictured(session.page, one.id, shots);
      found.push(...findingsOf(one.id, at, await driver.collectLayout(at, TOLERANCE), one.matte));
      const spills = await session.page.evaluate(spillsInPage, SPILL_TOLERANCE);
      for (const spill of spills.filter((s) => s.id === one.id))
        found.push({
          id: one.id,
          at,
          code: "out_of_place",
          kind: `spills ${Object.entries(spill.overflow)
            .map(([side, by]) => `${by} px past the ${side}`)
            .join(", ")} of the box it sits in`,
          text: spill.text,
          selector: spill.selector,
          over: spill.overflow,
          inFrame: spill.inFrame,
          line: spill.line,
        });
    }
    return {
      found,
      ms: { bundle: bundled - started, open: opened - bundled, look: Date.now() - opened },
    };
  } finally {
    await browser?.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    await prelaunched?.discard();
  }
}
