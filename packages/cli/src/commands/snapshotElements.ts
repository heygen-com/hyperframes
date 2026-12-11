import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Page } from "puppeteer-core";
import { parseGeometryCandidate } from "../utils/checkBrowser.js";
import type { CheckGeometryCandidate, GeometryCandidateRequest } from "../utils/checkTypes.js";
import type { LayoutRect } from "../utils/layoutAudit.js";
import { loadBrowserScript } from "./browserScript.js";

const LABEL_MAX_CHARS = 120;
const ALL_CANDIDATES: GeometryCandidateRequest = {
  text: true,
  media: true,
  blocks: true,
  tolerance: 2,
};

type Box = [x0: number, y0: number, x1: number, y1: number];

interface SnapshotElement {
  kind: CheckGeometryCandidate["kind"];
  tag: string;
  selector: string;
  label: string | null;
  box: Box;
}

export interface SnapshotFrameElements {
  width: number;
  height: number;
  elements: SnapshotElement[];
}

export async function installElementsHook(page: Page): Promise<void> {
  await page.evaluate(loadBrowserScript("layout-audit.browser.js"));
}

export async function collectFrameElements(
  page: Page,
  time: number,
): Promise<SnapshotFrameElements> {
  const raw = await page.evaluate((request: GeometryCandidateRequest) => {
    const collect = Reflect.get(window, "__hyperframesGeometryCandidates");
    if (typeof collect !== "function") throw new Error("the element hook is not on the page");
    const candidates: unknown = Reflect.apply(collect, window, [request]);
    return { width: window.innerWidth, height: window.innerHeight, candidates };
  }, ALL_CANDIDATES);
  if (!Array.isArray(raw.candidates)) throw new Error("the element hook returned no list");
  const elements = raw.candidates
    .flatMap((value) => parseGeometryCandidate(value, time))
    .flatMap((candidate) => {
      const element = snapshotElement(candidate, raw.width, raw.height);
      return element ? [element] : [];
    });
  return { width: raw.width, height: raw.height, elements };
}

function snapshotElement(
  candidate: CheckGeometryCandidate,
  width: number,
  height: number,
): SnapshotElement | null {
  // A text element's own box can stretch past its words; the text-run box is what is painted.
  const rect = candidate.kind === "text" ? candidate.rect : candidate.elementRect;
  const box = normalizedBox(rect, width, height);
  if (box[2] <= box[0] || box[3] <= box[1]) return null;
  return {
    kind: candidate.kind,
    tag: candidate.tag,
    selector: candidate.selector,
    label: candidate.kind === "media" ? null : elementLabel(candidate.text),
    box,
  };
}

function normalizedBox(rect: LayoutRect, width: number, height: number): Box {
  const along = (value: number, extent: number) =>
    Math.round(Math.min(1, Math.max(0, value / extent)) * 10_000) / 10_000;
  return [
    along(rect.left, width),
    along(rect.top, height),
    along(rect.right, width),
    along(rect.bottom, height),
  ];
}

function elementLabel(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  return trimmed.length > LABEL_MAX_CHARS ? `${trimmed.slice(0, LABEL_MAX_CHARS - 1)}…` : trimmed;
}

export function writeElementsFile(
  file: string,
  frames: ReadonlyArray<{ path: string; time: number | null }>,
  elementsByPath: ReadonlyMap<string, SnapshotFrameElements>,
): void {
  const listed = frames.flatMap((frame) => {
    const found = elementsByPath.get(frame.path);
    return found ? [{ path: frame.path, time: frame.time, ...found }] : [];
  });
  mkdirSync(dirname(file), { recursive: true });
  replaceFileAtomically(file, `${JSON.stringify({ version: 1, frames: listed }, null, 2)}\n`);
}
