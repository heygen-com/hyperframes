import { terminalText } from "@hyperframes/core";
import { defineCommand } from "../utils/defineCommand.js";
import type { Example } from "./_examples.js";
import { readFileSync } from "node:fs";
import { readProjectFile, resolveCompositionSrc } from "@hyperframes/parsers/asset-resolution";
import { firstTemplateContent } from "@hyperframes/parsers/sub-composition-validity";
import { resolveCompositionDuration } from "@hyperframes/parsers/composition-duration";
import { readDataDurationSeconds } from "@hyperframes/parsers/media-duration";
import { dirname } from "node:path";

export const examples: Example[] = [
  ["List compositions in the current project", "hyperframes compositions"],
  ["Output as JSON", "hyperframes compositions --json"],
];
import { c } from "../ui/colors.js";
import { ensureDOMParser } from "../utils/dom.js";
import { resolveProject } from "../utils/project.js";
import { resolveReferencedStart } from "@hyperframes/engine";
import { withMeta } from "../utils/updateCheck.js";

interface CompositionInfo {
  id: string;
  duration: number;
  width: number;
  height: number;
  elementCount: number;
  source?: string;
}

const NON_RENDERED_TAGS = new Set(["script", "style", "link", "meta", "template"]);

function parseDimension(value: string | null | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function countRenderableDescendants(root: Element): number {
  return Array.from(root.querySelectorAll("*")).filter(
    (el) => !NON_RENDERED_TAGS.has(el.tagName.toLowerCase()),
  ).length;
}

function estimateDurationFromScripts(root: ParentNode): number {
  let duration = 0;
  for (const script of Array.from(root.querySelectorAll("script"))) {
    const content = script.textContent ?? "";
    const durationPattern = /\bduration\s*:\s*(\d+(?:\.\d+)?)/g;
    let match: RegExpExecArray | null;
    while ((match = durationPattern.exec(content)) !== null) {
      const value = Number.parseFloat(match[1] ?? "");
      if (Number.isFinite(value) && value > duration) {
        duration = value;
      }
    }
  }
  return duration;
}

export function parseCompositions(html: string, baseDir: string): CompositionInfo[] {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, "text/html");

  const compositionDivs = doc.querySelectorAll("[data-composition-id]");
  const compositions: CompositionInfo[] = [];
  const startCache = new Map<Element, number>();
  const visiting = new Set<Element>();

  compositionDivs.forEach((div) => {
    const id = div.getAttribute("data-composition-id") ?? "unknown";
    const width = parseDimension(div.getAttribute("data-width"), 1920);
    const height = parseDimension(div.getAttribute("data-height"), 1080);
    const compositionSrc = div.getAttribute("data-composition-src");

    // If this references an external sub-composition, parse that file
    if (compositionSrc) {
      const subPath = resolveCompositionSrc(baseDir, compositionSrc);
      const sub = subPath ? readProjectFile(subPath) : null;
      if (sub?.kind === "file") {
        const subInfo = parseSubComposition(sub.text, id, width, height);
        compositions.push({ ...subInfo, source: compositionSrc });
        return;
      }
    }

    const timedChildren = div.querySelectorAll("[data-start]");
    const clipEndsSeconds: number[] = [];
    let elementCount = 0;

    timedChildren.forEach((el) => {
      elementCount++;
      const start = resolveReferencedStart(doc, el, startCache, visiting);
      const endAttr = el.getAttribute("data-end");
      const durationAttr = el.getAttribute("data-duration");

      let end: number;
      if (endAttr) {
        end = parseFloat(endAttr);
      } else if (durationAttr) {
        end = start + parseFloat(durationAttr);
      } else {
        end = start + 5;
      }

      clipEndsSeconds.push(end);
    });

    const duration =
      resolveCompositionDuration({
        authoredDurationSeconds: readDataDurationSeconds((name) => div.getAttribute(name)),
        clipEndsSeconds,
      }).seconds ?? 0;

    compositions.push({
      id,
      duration,
      width,
      height,
      elementCount,
    });
  });

  return compositions;
}

export function parseSubComposition(
  html: string,
  fallbackId: string,
  fallbackWidth: number,
  fallbackHeight: number,
): CompositionInfo {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, "text/html");
  const searchDocument = firstTemplateContent(doc) ?? doc;

  // Sub-compositions may use <template> wrappers or direct divs
  const compDiv = searchDocument.querySelector("[data-composition-id]");

  const id = compDiv?.getAttribute("data-composition-id") ?? fallbackId;
  const width = parseDimension(compDiv?.getAttribute("data-width"), fallbackWidth);
  const height = parseDimension(compDiv?.getAttribute("data-height"), fallbackHeight);

  // Count timed elements inside the sub-composition
  const searchRoot = compDiv ?? searchDocument;
  const timedChildren = searchRoot.querySelectorAll("[data-start], .clip, .caption-group");
  let elementCount = timedChildren.length;
  if (elementCount === 0 && compDiv) {
    elementCount = countRenderableDescendants(compDiv);
  }

  const clipEndsSeconds: number[] = [];
  if (compDiv) {
    const timedEls = compDiv.querySelectorAll("[data-start]");
    const startCache = new Map<Element, number>();
    const visiting = new Set<Element>();
    timedEls.forEach((el) => {
      elementCount = Math.max(elementCount, timedEls.length);
      const start = resolveReferencedStart(searchDocument, el, startCache, visiting);
      const endAttr = el.getAttribute("data-end");
      const durAttr = el.getAttribute("data-duration");

      let end: number;
      if (endAttr) {
        end = parseFloat(endAttr);
      } else if (durAttr) {
        end = start + parseFloat(durAttr);
      } else {
        end = start + 5;
      }
      clipEndsSeconds.push(end);
    });
  }
  let duration =
    resolveCompositionDuration({
      authoredDurationSeconds: readDataDurationSeconds((name) => compDiv?.getAttribute(name)),
      clipEndsSeconds,
    }).seconds ?? 0;
  if (duration <= 0) {
    duration = estimateDurationFromScripts(searchRoot);
  }

  return { id, duration, width, height, elementCount };
}

export default defineCommand({
  meta: { name: "compositions", description: "List all compositions in a project" },
  args: {
    dir: { type: "positional", description: "Project directory", required: false },
    json: { type: "boolean", description: "Output as JSON", default: false },
  },
  async run({ args }) {
    const project = resolveProject(args.dir);
    const html = readFileSync(project.indexPath, "utf-8");

    ensureDOMParser();
    const compositions = parseCompositions(html, dirname(project.indexPath));

    // --json must always emit a machine-readable envelope, including the empty
    // case — check it before the human "no compositions" message on stdout.
    if (args.json) {
      console.log(JSON.stringify(withMeta({ compositions }), null, 2));
      return;
    }

    if (compositions.length === 0) {
      console.log(
        `${c.success("◇")}  ${c.accent(terminalText(project.name))} — no compositions found`,
      );
      return;
    }

    const compositionLabel =
      compositions.length === 1 ? "1 composition" : `${compositions.length} compositions`;
    console.log(
      `${c.success("◇")}  ${c.accent(terminalText(project.name))} ${c.dim("—")} ${c.dim(compositionLabel)}`,
    );
    console.log();

    // Calculate padding for alignment
    const maxIdLen = compositions.reduce(
      (max, comp) => Math.max(max, terminalText(comp.id).length),
      0,
    );

    for (const comp of compositions) {
      const id = c.accent(terminalText(comp.id).padEnd(maxIdLen));
      const duration = c.bold(`${comp.duration.toFixed(1)}s`);
      const resolution = c.dim(`${comp.width}×${comp.height}`);
      const elements = c.dim(
        `${comp.elementCount} ${comp.elementCount === 1 ? "element" : "elements"}`,
      );
      const source = comp.source ? c.dim(` ← ${terminalText(comp.source)}`) : "";

      console.log(`   ${id}   ${duration}   ${resolution}   ${elements}${source}`);
    }
  },
});
