import {
  MEDIA_RENDER_ID_ATTR,
  RENDER_FRAME_ID_PREFIX,
  RENDER_FRAME_ID_SUFFIX,
} from "@hyperframes/core";
import { createFileAtomically } from "@hyperframes/core/atomic-file";
import { unchangedFile } from "@hyperframes/core/file-id";
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { Page } from "puppeteer-core";
import { CliUsageError } from "../utils/commandResult.js";
import { isRecord, parseGeometryCandidate } from "../utils/checkGeometryParse.js";
import type { CheckGeometryCandidate, GeometryCandidateRequest } from "../utils/checkTypes.js";
import type { LayoutRect } from "../utils/layoutAudit.js";
import { sameFile } from "../utils/sameFile.js";
import { loadBrowserScript } from "./browserScript.js";

const LABEL_MAX_CHARS = 120;
const ALL_CANDIDATES: GeometryCandidateRequest = {
  text: true,
  media: true,
  blocks: true,
  tolerance: 2,
  painted: true,
  renderFrame: {
    prefix: RENDER_FRAME_ID_PREFIX,
    suffix: RENDER_FRAME_ID_SUFFIX,
    idAttribute: MEDIA_RENDER_ID_ATTR,
  },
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
  // Text and blocks use the painted text box: an element's own box can stretch past its words.
  const rect = candidate.kind === "media" ? candidate.elementRect : candidate.rect;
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
  createFileAtomically(file, `${JSON.stringify({ version: 1, frames: listed }, null, 2)}\n`);
}

function isBox(value: unknown): boolean {
  return Array.isArray(value) && value.length === 4 && value.every(Number.isFinite);
}

function isElementKind(value: unknown): boolean {
  return value === "text" || value === "media" || value === "block";
}

function isListedElement(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).length === 5 &&
    isElementKind(value.kind) &&
    typeof value.tag === "string" &&
    typeof value.selector === "string" &&
    (value.label === null || typeof value.label === "string") &&
    isBox(value.box)
  );
}

function isListedFrame(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).length === 5 &&
    typeof value.path === "string" &&
    (value.time === null || Number.isFinite(value.time)) &&
    Number.isFinite(value.width) &&
    Number.isFinite(value.height) &&
    Array.isArray(value.elements) &&
    value.elements.every(isListedElement)
  );
}

function previousElementsList(file: string): boolean {
  let list: unknown;
  try {
    list = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  return (
    isRecord(list) &&
    list.version === 1 &&
    Object.keys(list).length === 2 &&
    Array.isArray(list.frames) &&
    list.frames.every(isListedFrame)
  );
}

export function prepareElementsFile(file: string, input: string): void {
  if (/\.html?[. ]*$/i.test(file)) {
    throw new CliUsageError(
      "--elements writes JSON. Choose a file without an .html or .htm extension.",
    );
  }
  if (sameFile(file, input, false)) {
    throw new CliUsageError("Choose a different --elements file to keep the source page.");
  }
  try {
    mkdirSync(dirname(file), { recursive: true });
    accessSync(dirname(file), constants.W_OK);
    const existing = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!existing) return;
    if (
      !existing.isFile() ||
      !previousElementsList(file) ||
      !unchangedFile(existing, lstatSync(file, { bigint: true, throwIfNoEntry: false }))
    ) {
      throw new CliUsageError(
        "--elements can only replace a previous elements list. Choose a new file.",
      );
    }
    rmSync(file);
  } catch (error) {
    if (error instanceof CliUsageError) throw error;
    throw new CliUsageError(
      `--elements cannot write ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
