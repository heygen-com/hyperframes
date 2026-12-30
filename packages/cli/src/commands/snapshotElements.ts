import {
  MEDIA_RENDER_ID_ATTR,
  RENDER_FRAME_ID_PREFIX,
  RENDER_FRAME_ID_SUFFIX,
} from "@hyperframes/core";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { accessSync, constants, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Page } from "puppeteer-core";
import { CliUsageError } from "../utils/commandResult.js";
import { parseGeometryCandidate } from "../utils/checkGeometryParse.js";
import type { CheckGeometryCandidate, GeometryCandidateRequest } from "../utils/checkTypes.js";
import type { LayoutRect } from "../utils/layoutAudit.js";
import { projectCompositionFiles } from "../utils/mountedCompositions.js";
import { projectRootForFile } from "../utils/project.js";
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
  replaceFileAtomically(file, `${JSON.stringify({ version: 1, frames: listed }, null, 2)}\n`);
}

function isSourcePage(file: string, input: string): boolean {
  if (sameFile(file, input, false)) return true;
  if (!existsSync(file) || !existsSync(input)) return false;
  const containsPage = (root: string, entry?: string) =>
    projectCompositionFiles(root, entry).some((page) => sameFile(file, join(root, page), false));
  if (!statSync(input).isFile()) return containsPage(input);
  if (!/\.html?$/i.test(input)) return false;
  const root = projectRootForFile(input);
  return (
    containsPage(root) ||
    (input !== join(root, "index.html") && containsPage(dirname(input), basename(input)))
  );
}

export function prepareElementsFile(file: string, input: string): void {
  if (/\.html?[. ]*$/i.test(file)) {
    throw new CliUsageError(
      "--elements writes JSON. Choose a file without an .html or .htm extension.",
    );
  }
  if (isSourcePage(file, input)) {
    throw new CliUsageError("Choose a different --elements file to keep the source page.");
  }
  try {
    mkdirSync(dirname(file), { recursive: true });
    accessSync(dirname(file), constants.W_OK);
    rmSync(file, { force: true });
  } catch (error) {
    throw new CliUsageError(
      `--elements cannot write ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
