import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { unchangedFile } from "@hyperframes/core/file-id";
import { replaceFileAtomically, resolveWritePath } from "@hyperframes/core/atomic-file";
import { fileContentVersion } from "@hyperframes/studio-server";
import { relative, resolve } from "node:path";
import {
  HF_COLOR_GRADING_ATTR,
  HF_COLOR_GRADING_HUE_CURVE_KEYS,
  HF_COLOR_GRADING_PRESETS,
  getHfColorGradingCapabilities,
  hasHfColorGradingAuthoredValues,
  isPathInside,
  normalizeHfColorGrading,
  serializeHfColorGrading,
  terminalLines,
  terminalText,
} from "@hyperframes/core";
import {
  COLOR_GRADING_SOURCE_TAGS,
  isColorGradingVariableRef,
  validateColorGradingContract,
} from "@hyperframes/parsers/color-grading-contract";
import {
  cleanAssetUrl,
  isRemoteOrInlineUrl,
  resolveAuthoredAssetFile,
} from "@hyperframes/parsers/asset-resolution";
import {
  isHTMLElement,
  parseSourceDocument as parseMutableSource,
} from "@hyperframes/studio-server/source-mutation";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import { defineCommand } from "../utils/defineCommand.js";
import { lintHyperframeHtml } from "@hyperframes/lint";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import type { Example } from "./_examples.js";
import { c } from "../ui/colors.js";
import { CliUsageError, failCommand, failUsage } from "../utils/commandResult.js";
import { readOptionalString } from "../utils/pathArgs.js";
import { projectCompositionFiles } from "../utils/mountedCompositions.js";
import { readJsonFileText, readJsonFlag } from "../utils/jsonFlag.js";
import { resolveProject } from "../utils/project.js";
import { withCliWrites } from "../utils/cliWrites.js";
import { withMeta } from "../utils/updateCheck.js";
import { analyzeMediaTreatment } from "./media-treatment-analysis.js";
import { lineSpinner } from "../ui/prompts.js";
import { failureMessage, jsonFailure } from "../utils/jsonError.js";

export function getMediaTreatmentCapabilityOverview() {
  const capabilities = getHfColorGradingCapabilities();
  const family = (id: string, label: string, description: string) => ({
    id,
    label,
    description,
  });

  return {
    version: capabilities.version,
    targetTags: capabilities.targetTags,
    colorSpace: capabilities.colorSpace,
    example: capabilities.example,
    families: [
      family("correction", "Adjust", "Fix exposure, tonal balance, color casts, and saturation."),
      family(
        "grading",
        "Color Grading",
        "Shape tonal color with wheels, RGB and hue curves, and selective HSL correction.",
      ),
      family(
        "presets",
        "Presets",
        "Apply a tested starting point, then tune only when the source or intent requires it.",
      ),
      family("finishing", "Finish", "Shape vignette and deterministic film grain."),
      ...capabilities.effectFamilies,
      family(
        "palettes",
        "Palettes",
        "Reusable two-to-six-color palettes for compatible art effects.",
      ),
      family(
        "animation",
        "Animation",
        "Seek-safe CSS properties that registered GSAP timelines may animate.",
      ),
      family("lut", "Custom LUT", "Apply a user-owned 3D .cube LUT."),
      {
        id: "overlays",
        label: "Overlays",
        description: "Install authored HUD, light-leak, flash, or freeze-frame overlay blocks.",
        owner: "registry",
      },
    ],
    discovery: {
      detail: "Use --capability <family-or-item> for exact controls and examples.",
      full: "Use --all only for tooling or exhaustive inspection.",
    },
  };
}

const FAMILY_PAYLOAD_KEY: Record<string, string> = { correction: "adjust", presets: "preset" };

function familyIdFor(name: string): string | undefined {
  const wanted = name.toLowerCase();
  return getMediaTreatmentCapabilityOverview().families.find(
    ({ id, label }) =>
      id === wanted || label.toLowerCase() === wanted || FAMILY_PAYLOAD_KEY[id] === wanted,
  )?.id;
}

export function getMediaTreatmentCapabilityDetail(id: string): unknown {
  const capabilities = getHfColorGradingCapabilities();
  const animation = (path: string) => {
    const property = capabilities.animatable.find((candidate) => candidate.path === path);
    if (!property) return null;
    return {
      property,
      initial: `style="${property.name}: <start>"`,
      tween: `timeline.to("<selector>", { "${property.name}": <end>, duration: <seconds> })`,
      rules: [
        "Once set (inline, in a stylesheet or on a parent), the property overrides the payload's value for this control: set it only on media you animate, starting at the tween's first value.",
        "Use finite keyframes on a paused timeline registered in window.__timelines.",
        "Do not use a frame-zero set, timers, random values, or onUpdate callbacks.",
      ],
    };
  };

  const effect = capabilities.effects.find(({ key }) => key === id);
  if (effect) {
    return {
      id,
      family: effect.family,
      label: effect.label,
      description: effect.description,
      renderLane: effect.renderLane,
      supportsPalette: effect.supportsPalette,
      apply: { effects: effect.apply },
      controls: effect.controls,
      animation: animation(`effects.${id}`),
    };
  }

  const effectFamily = capabilities.effectFamilies.find((family) => family.id === id);
  if (effectFamily) {
    return {
      ...effectFamily,
      effects: capabilities.effects
        .filter((candidate) => candidate.family === id)
        .map((candidate) => ({
          id: candidate.key,
          label: candidate.label,
          description: candidate.description,
          renderLane: candidate.renderLane,
          supportsPalette: candidate.supportsPalette,
          animatable: capabilities.animatable.some(
            ({ path }) => path === `effects.${candidate.key}`,
          ),
        })),
    };
  }

  const adjustment = capabilities.adjust.find(({ key }) => key === id);
  if (adjustment) {
    return {
      id,
      family: "correction",
      description: `Adjust ${id} within the canonical correction range.`,
      control: adjustment,
      apply: { adjust: { [id]: adjustment.identity } },
      animation: animation(`adjust.${id}`),
    };
  }

  const finishing = capabilities.details.find(({ key }) => key === id);
  if (finishing) {
    return {
      id,
      family: "finishing",
      description: `Adjust ${id} within the canonical finishing range.`,
      control: finishing,
      apply: { details: { [id]: finishing.identity } },
    };
  }

  const preset = capabilities.presets.find((candidate) => candidate.id === id);
  if (preset) {
    return {
      id: preset.id,
      label: preset.label,
      description: "Tested built-in media preset.",
      apply: { preset: preset.id, intensity: preset.intensity },
    };
  }

  const palette = capabilities.palettes.find((candidate) => candidate.id === id);
  if (palette) return { ...palette, apply: { palette: palette.colors } };

  const details = {
    grading: {
      id,
      description:
        "Shape media after primary correction with wheels, curves, HSL secondaries, and an optional user-owned LUT.",
      order: [
        "adjust",
        "wheels",
        "curves",
        "hueCurves",
        "secondaries",
        "lut",
        "details",
        "effects",
      ],
      discover: ["wheels", "curves", "hue-curves", "secondary", "scopes", "lut"],
    },
    correction: {
      id,
      description: "Fix exposure, tonal balance, color casts, and saturation.",
      controls: capabilities.adjust,
      apply: { adjust: capabilities.example.adjust },
    },
    wheels: {
      id,
      description: "Shadow, midtone, and highlight color wheels.",
      contract: capabilities.wheels,
      apply: {
        wheels: {
          shadows: { hue: 205, amount: 0.08, level: 0 },
          highlights: { hue: 35, amount: 0.06, level: 0 },
        },
      },
    },
    curves: {
      id,
      description: "Master and per-channel curves using normalized [input, output] points.",
      contract: capabilities.curves,
      apply: {
        curves: {
          master: [
            [0, 0],
            [0.25, 0.2],
            [0.75, 0.82],
            [1, 1],
          ],
        },
      },
    },
    "hue-curves": {
      id,
      description: "Hue-selective curves using [hueDegrees, delta] points.",
      contract: capabilities.hueCurves,
      apply: {
        hueCurves: {
          hueVsSaturation: [
            [180, 0],
            [210, 0.15],
            [240, 0],
          ],
        },
      },
    },
    secondary: {
      id,
      description: "Up to four ordered HSL selections with bounded color correction.",
      contract: capabilities.secondaries,
      apply: {
        secondaries: [
          {
            key: {
              hue: { center: 215, range: 25, softness: 10 },
              saturation: { min: 0.2, max: 1, softness: 0.08 },
              luma: { min: 0.1, max: 0.9, softness: 0.08 },
            },
            correction: { saturation: 0.15, luma: 0.03 },
          },
        ],
      },
    },
    scopes: {
      id,
      description:
        "Deterministic source measurements for agent decisions; visual scopes remain a Studio display.",
      command:
        "hyperframes media-treatment --file compositions/scene.html --selector '#hero' --analyze --json",
      output: [
        "source color metadata and HDR/LOG warnings",
        "luma percentile and clipping evidence",
        "bounded suggested primary correction",
      ],
    },
    presets: {
      id,
      description: "Tested starting points for color and stylized media effects.",
      presets: capabilities.presets,
    },
    finishing: {
      id,
      description: "Vignette and deterministic film-grain controls.",
      controls: capabilities.details,
      apply: { details: capabilities.example.details },
    },
    palettes: {
      id,
      description: "Named palettes plus the custom palette contract.",
      contract: capabilities.palette,
      palettes: capabilities.palettes,
    },
    animation: {
      id,
      description: "Seek-safe CSS properties for registered GSAP timelines.",
      properties: capabilities.animatable,
    },
    lut: {
      id,
      description: "User-owned 3D .cube LUT support.",
      contract: capabilities.lut,
    },
    overlays: {
      id,
      description: "Authored overlay blocks owned by the HyperFrames Registry.",
      discover: "hyperframes catalog",
      apply: "hyperframes add <overlay> --dir <project> --no-clipboard --json",
    },
  } as const;

  const detail = Object.hasOwn(details, id) ? Reflect.get(details, id) : undefined;
  if (detail) return detail;
  const family = familyIdFor(id);
  if (family && family !== id) return getMediaTreatmentCapabilityDetail(family);
  const families = [...Object.keys(details), ...capabilities.effectFamilies.map((f) => f.id)];
  throw new Error(
    `Unknown media-treatment capability: ${id}. Available areas: ${families.join(", ")}.`,
  );
}

export const examples: Example[] = [
  [
    "Discover the complete treatment surface without loading every control",
    `hyperframes media-treatment --capabilities --json`,
  ],
  [
    "Inspect one relevant effect in detail",
    `hyperframes media-treatment --capability kuwahara --json`,
  ],
  [
    "Inspect the exhaustive machine-readable catalog",
    `hyperframes media-treatment --capabilities --all --json`,
  ],
  [
    "Apply a resolved treatment to one media element",
    `hyperframes media-treatment --selector '#hero' --grading '{"preset":"skin-soft","intensity":0.6}' --apply`,
  ],
  [
    "Preview the exact mutation without writing",
    `hyperframes media-treatment --file compositions/scene.html --selector 'video' --grading '{"preset":"warm-daylight"}' --dry-run --json`,
  ],
  [
    "Measure one local media source before choosing a correction",
    `hyperframes media-treatment --selector '#hero' --analyze --json`,
  ],
  ["Remove a treatment", `hyperframes media-treatment --selector '#hero' --clear`],
];

interface ApplyMediaTreatmentOptions {
  selector: string;
  selectorIndex?: number;
  grading?: unknown;
  clear?: boolean;
}

type GradingSourceTag = (typeof COLOR_GRADING_SOURCE_TAGS)[number];

interface MediaTreatmentTargetResult {
  selectorIndex: number;
  tag: GradingSourceTag;
  changed: boolean;
  value: string | null;
  before: unknown;
  after: unknown;
}

interface ApplyMediaTreatmentResult extends Omit<MediaTreatmentTargetResult, "selectorIndex"> {
  html: string;
  targets: MediaTreatmentTargetResult[];
}

function parseSourceDocument(source: string): Document {
  if (/<!doctype|<html[\s>]/i.test(source)) return parseHTML(source).document;
  return parseHTML(`<!DOCTYPE html><html><body>${source}</body></html>`).document;
}

function assertKnownGradingShape(value: unknown): void {
  const issue = validateColorGradingContract(value)[0];
  if (issue) {
    const hint = issue.hint ? ` ${issue.hint}` : "";
    throw new Error(`Invalid color-grading ${issue.path}: ${issue.message}.${hint}`);
  }
}

const isBuiltInPreset = (id: string): boolean =>
  HF_COLOR_GRADING_PRESETS.some((preset) => preset.id === id);

function assertKnownPreset(patch: unknown): void {
  const raw = typeof patch === "string" ? patch : isRecord(patch) ? patch.preset : undefined;
  if (typeof raw !== "string") return;
  const id = raw.trim();
  if (!id || id.startsWith("{") || isColorGradingVariableRef(id) || isBuiltInPreset(id)) {
    return;
  }
  throw new CliUsageError(
    `Unknown color-grading preset "${id}". Valid presets: ${HF_COLOR_GRADING_PRESETS.map(
      (preset) => preset.id,
    ).join(", ")}.`,
  );
}

function containsColorGradingVariableRef(value: unknown): boolean {
  if (isColorGradingVariableRef(value)) return true;
  if (Array.isArray(value)) return value.some(containsColorGradingVariableRef);
  if (typeof value !== "object" || value === null) return false;
  return Object.values(value).some(containsColorGradingVariableRef);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStoredGrading(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function mergeGradingPatch(current: unknown, patch: unknown): unknown {
  if (!isRecord(current) || !isRecord(patch)) return patch;
  const merged = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    merged[key] =
      isRecord(value) && isRecord(merged[key]) ? mergeGradingPatch(merged[key], value) : value;
  }
  return merged;
}

function withoutEmptyHueCurves(grading: unknown): unknown {
  if (!isRecord(grading) || !isRecord(grading.hueCurves)) return grading;
  const hueCurves = Object.fromEntries(
    Object.entries(grading.hueCurves).filter(
      ([key, curve]) =>
        !HF_COLOR_GRADING_HUE_CURVE_KEYS.some((knownKey) => knownKey === key) ||
        !Array.isArray(curve) ||
        curve.length > 0,
    ),
  );
  return { ...grading, hueCurves };
}

function serializeGradingPatch(before: unknown, patch: unknown): string | null {
  assertKnownGradingShape(patch);
  assertKnownPreset(patch);
  if (isColorGradingVariableRef(before) && isRecord(patch)) {
    throw new Error("Cannot merge a grading patch into an unresolved whole-grade variable");
  }
  const current =
    typeof before === "string" && !isColorGradingVariableRef(before)
      ? { preset: before }
      : withoutEmptyHueCurves(before);
  const grading = mergeGradingPatch(current, patch);
  assertKnownGradingShape(grading);
  if (containsColorGradingVariableRef(grading)) {
    return typeof grading === "string" ? grading.trim() : JSON.stringify(grading);
  }
  const normalized = normalizeHfColorGrading(grading);
  if (!normalized) throw new Error("--grading must be valid HyperFrames color-grading JSON");
  return hasHfColorGradingAuthoredValues(normalized) ? serializeHfColorGrading(normalized) : null;
}

function queryIncludingTemplates(root: Document | Element, selector: string): Element[] {
  const matches = Array.from(root.querySelectorAll(selector));
  if (matches.length > 0) return matches;
  for (const template of root.querySelectorAll("template")) {
    const nested = queryIncludingTemplates(template, selector);
    if (nested.length > 0) return nested;
  }
  return [];
}

function describeMediaInDocument(document: Document): string {
  const media = queryIncludingTemplates(document, "video, img, canvas");
  if (media.length === 0) return "The file has no <video>, <img> or <canvas> yet.";
  const shown = media.slice(0, 5).map((element) => {
    const tag = element.tagName.toLowerCase();
    const id = element.getAttribute("id");
    return id ? `${tag}#${id}` : `${tag}[src="${element.getAttribute("src") ?? ""}"]`;
  });
  const more = media.length > shown.length ? ` and ${media.length - shown.length} more` : "";
  return `Media in the file: ${shown.join(", ")}${more}.`;
}

type MediaTarget = { element: Element; selectorIndex: number; tag: GradingSourceTag };

function selectMediaElements(
  document: Document,
  selector: string,
  selectorIndex?: number,
): MediaTarget[] {
  let matches: Element[];
  try {
    matches = queryIncludingTemplates(document, selector);
  } catch {
    throw new Error(`Invalid selector: ${selector}`);
  }
  if (matches.length === 0) {
    throw new Error(`Selector did not match: ${selector}. ${describeMediaInDocument(document)}`);
  }
  if (selectorIndex !== undefined && !matches[selectorIndex]) {
    throw new Error(`--selector-index ${selectorIndex} is outside ${matches.length} matches`);
  }
  const indexes = selectorIndex === undefined ? matches.keys() : [selectorIndex];
  return Array.from(indexes, (index) => {
    const element = matches[index]!;
    const tag = element.tagName.toLowerCase() as GradingSourceTag;
    if (!COLOR_GRADING_SOURCE_TAGS.includes(tag)) {
      throw new Error(
        `Color grading requires a <video>, <img> or <canvas>; selector matched <${tag}>`,
      );
    }
    if (!isHTMLElement(element)) {
      throw new Error(`Color grading requires an HTML <${tag}>; selector matched one inside <svg>`);
    }
    return { element, selectorIndex: index, tag };
  });
}

function selectMediaElement(source: string, selector: string, selectorIndex?: number): MediaTarget {
  const targets = selectMediaElements(parseSourceDocument(source), selector, selectorIndex);
  if (targets.length > 1) {
    throw new Error(
      `Selector matched ${targets.length} elements; use a unique selector or --selector-index`,
    );
  }
  return targets[0]!;
}

export function applyMediaTreatmentToHtml(
  source: string,
  options: ApplyMediaTreatmentOptions,
): ApplyMediaTreatmentResult {
  const { document, wrappedFragment } = parseMutableSource(source);
  const targets = selectMediaElements(document, options.selector, options.selectorIndex).map(
    ({ element, selectorIndex, tag }) => {
      const current = element.getAttribute(HF_COLOR_GRADING_ATTR);
      const before = parseStoredGrading(current);
      const value = options.clear ? null : serializeGradingPatch(before, options.grading);
      const changed = current !== value;
      if (changed) {
        if (value === null) element.removeAttribute(HF_COLOR_GRADING_ATTR);
        else element.setAttribute(HF_COLOR_GRADING_ATTR, value);
      }
      return { selectorIndex, tag, changed, value, before, after: parseStoredGrading(value) };
    },
  );
  const changed = targets.some((target) => target.changed);
  const serialized = wrappedFragment ? document.body.innerHTML || "" : document.toString();
  const html = changed ? ensureHfIds(serialized) : source;
  const first = targets[0]!;
  return {
    html,
    changed,
    tag: first.tag,
    value: first.value,
    before: first.before,
    after: first.after,
    targets,
  };
}

function parseSelectorIndex(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new CliUsageError("--selector-index must be a non-negative integer");
  }
  return value;
}

function mediaSourceForElement(element: Element): string {
  const src =
    element.getAttribute("src") ??
    (element.tagName.toLowerCase() === "video"
      ? element.querySelector("source")?.getAttribute("src")
      : null);
  if (!src) throw new Error("Selected media has no analyzable src");
  return src;
}

export function resolveMediaTreatmentSource(
  projectDir: string,
  compositionFile: string,
  source: string,
): string {
  const sourceUrl = source.trim();
  if (!sourceUrl) throw new Error("Selected media has no analyzable local src");
  if (isRemoteOrInlineUrl(sourceUrl)) {
    throw new Error(
      "Media analysis requires a local project asset; freeze remote media with media-use first",
    );
  }
  if (!cleanAssetUrl(sourceUrl)) throw new Error("Selected media has no analyzable local src");
  const file = resolveAuthoredAssetFile(projectDir, compositionFile, sourceUrl);
  if (!file) throw new Error(`Media file not found: ${source}`);
  return file;
}

function parseGrading(
  projectDir: string,
  raw: string | undefined,
  apply: boolean,
  clear: boolean,
  dryRun: boolean,
): unknown {
  if (clear) {
    if (raw !== undefined || apply) {
      throw new CliUsageError("Use either --apply with --grading or --clear, not both");
    }
    return undefined;
  }
  if (!apply && !dryRun) {
    if (raw !== undefined) throw new CliUsageError("--grading requires --apply or --dry-run");
    throw new CliUsageError("Use --apply with --grading <json> or --clear");
  }
  if (raw === undefined) {
    throw new CliUsageError(
      `--${apply ? "apply" : "dry-run"} requires --grading <json>, e.g. --grading '{"preset":"warm-daylight"}' (presets: --capability presets)`,
    );
  }
  return readJsonFlag("--grading", raw, {
    readFile: (path) => readJsonFileText(resolve(projectDir, path)),
  });
}

function mutationVerb(action: "apply" | "clear", changed: boolean, dryRun: boolean): string {
  if (dryRun) return `Would ${action}`;
  if (!changed) return action === "apply" ? "Already applied" : "Already clear";
  return action === "apply" ? "Applied" : "Cleared";
}

interface MediaTreatmentCommandArgs {
  capabilities?: boolean;
  capability?: string;
  all?: boolean;
  project?: string;
  file?: string;
  selector?: string;
  "selector-index"?: string;
  grading?: string;
  apply?: boolean;
  analyze?: boolean;
  clear?: boolean;
  "dry-run"?: boolean;
  json?: boolean;
}

function runCapabilityQuery(args: MediaTreatmentCommandArgs): void {
  const capability = readOptionalString(args.capability);
  const hasMutationOption = [
    readOptionalString(args.selector),
    readOptionalString(args.grading),
    args.clear,
    args["dry-run"],
    args.apply,
    args.analyze,
  ].some(Boolean);
  if (hasMutationOption)
    throw new CliUsageError("--capabilities cannot be combined with mutation options");
  if (args.all === true && capability)
    throw new CliUsageError("Use either --all or --capability, not both");

  let capabilities: unknown = getMediaTreatmentCapabilityOverview();
  if (args.all === true) capabilities = getHfColorGradingCapabilities();
  else if (capability) capabilities = getMediaTreatmentCapabilityDetail(capability);
  console.log(JSON.stringify(withMeta({ ok: true, capabilities }), null, 2));
}

function fileDeclaringSelector(projectDir: string, selector: string): string {
  const declaring = projectCompositionFiles(projectDir).filter((file) => {
    try {
      const document = parseSourceDocument(readFileSync(resolve(projectDir, file), "utf8"));
      return queryIncludingTemplates(document, selector).length > 0;
    } catch {
      return false;
    }
  });
  if (declaring.length > 1) {
    throw new Error(
      `Selector matches clips in ${declaring.join(", ")}; pass --file to pick one: ${selector}`,
    );
  }
  return declaring[0] ?? "index.html";
}

function resolveMutationFile(args: MediaTreatmentCommandArgs, selector: string | undefined) {
  const file = readOptionalString(args.file);
  const project = resolveProject(readOptionalString(args.project), {
    entry: file,
  });
  const fileArg = file ?? (selector ? fileDeclaringSelector(project.dir, selector) : "index.html");
  const filePath = resolve(project.dir, fileArg);
  if (!isPathInside(filePath, project.dir) || !filePath.toLowerCase().endsWith(".html")) {
    throw new CliUsageError("--file must be an HTML file inside the project");
  }
  if (!existsSync(filePath)) throw new Error(`Composition file not found: ${fileArg}`);
  return { project, filePath };
}

function analyzeTarget(args: MediaTreatmentCommandArgs) {
  const selector = readOptionalString(args.selector);
  const { project, filePath } = resolveMutationFile(args, selector);
  if (!selector) throw new CliUsageError("--selector is required");
  if (
    readOptionalString(args.grading) ||
    args.clear === true ||
    args.apply === true ||
    args["dry-run"] === true
  ) {
    throw new CliUsageError("--analyze cannot be combined with mutation options");
  }
  const selectorIndex = parseSelectorIndex(readOptionalString(args["selector-index"]));
  const { element, tag } = selectMediaElement(
    readFileSync(filePath, "utf8"),
    selector,
    selectorIndex,
  );
  const source = mediaSourceForElement(element);
  const compositionFile = relative(project.dir, filePath).split("\\").join("/");
  const mediaPath = resolveMediaTreatmentSource(project.dir, compositionFile, source);
  const spin = lineSpinner();
  spin.start("Measuring the picture...");
  return {
    ok: true,
    action: "analyze",
    file: compositionFile || "index.html",
    selector,
    selectorIndex: selectorIndex ?? 0,
    tag,
    media: source,
    ...analyzeMediaTreatment(mediaPath, () => spin.message("Still measuring the picture...")),
  };
}

function readTreatmentPage(path: string) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw new Error("Expected a composition file.");
    return { stat, bytes: readFileSync(fd) };
  } finally {
    closeSync(fd);
  }
}

function saveTreatmentPage(
  projectDir: string,
  path: string,
  { root, target }: { root: string; target: string },
  before: ReturnType<typeof readTreatmentPage>,
  html: string,
) {
  function checkPage(): undefined {
    const current = readTreatmentPage(target);
    const named = lstatSync(target, { bigint: true });
    if (
      resolveWritePath(projectDir) !== root ||
      resolveWritePath(path) !== target ||
      !named.isFile() ||
      !unchangedFile(before.stat, current.stat) ||
      !unchangedFile(before.stat, named) ||
      before.stat.ctimeNs !== named.ctimeNs ||
      !before.bytes.equals(current.bytes)
    )
      throw new Error(
        "The composition changed while checking the treatment. Review the latest file and try again.",
      );
  }
  checkPage();
  return withCliWrites(
    root,
    "media-treatment",
    () => replaceFileAtomically(target, html, undefined, undefined, { beforeRename: checkPage }),
    {
      path: relative(root, target).split("\\").join("/"),
      version: fileContentVersion(before.bytes),
    },
  );
}

async function prepareMutation(args: MediaTreatmentCommandArgs) {
  const selector = readOptionalString(args.selector);
  const { project, filePath } = resolveMutationFile(args, selector);
  if (!selector) throw new CliUsageError("--selector is required");
  const clear = args.clear === true;
  const apply = args.apply === true;
  const dryRun = args["dry-run"] === true;
  const selectorIndex = parseSelectorIndex(readOptionalString(args["selector-index"]));
  const root = resolveWritePath(project.dir);
  const target = resolveWritePath(filePath);
  if (!isPathInside(target, root) || !target.toLowerCase().endsWith(".html")) {
    throw new CliUsageError("--file must resolve to an HTML file inside the project");
  }
  const before = readTreatmentPage(target);
  const result = applyMediaTreatmentToHtml(before.bytes.toString("utf8"), {
    selector,
    selectorIndex,
    grading: parseGrading(project.dir, readOptionalString(args.grading), apply, clear, dryRun),
    clear,
  });
  const lintResult = await lintHyperframeHtml(result.html);
  const findings = lintResult.findings.filter(({ code }) => code.startsWith("color_grading_"));
  const lint = { ok: findings.every(({ severity }) => severity !== "error"), findings };
  if (result.changed && !dryRun)
    await saveTreatmentPage(project.dir, filePath, { root, target }, before, result.html);

  const action: "clear" | "apply" = result.targets.every(({ value }) => value === null)
    ? "clear"
    : "apply";
  return {
    action,
    result,
    selector,
    payload: {
      ok: true,
      action,
      file: relative(project.dir, filePath).split("\\").join("/") || "index.html",
      selector,
      count: result.targets.length,
      ...(result.targets.length === 1
        ? {
            selectorIndex: result.targets[0]!.selectorIndex,
            tag: result.tag,
            before: result.before,
            after: result.after,
            value: result.value,
          }
        : { targets: result.targets }),
      changed: result.changed,
      dryRun,
      attribute: HF_COLOR_GRADING_ATTR,
      lint,
    },
  };
}

function isBareCall(args: MediaTreatmentCommandArgs): boolean {
  return ![
    readOptionalString(args.selector),
    readOptionalString(args.grading),
    readOptionalString(args["selector-index"]),
    args.apply === true,
    args.clear === true,
    args.analyze === true,
    args["dry-run"] === true,
  ].some(Boolean);
}

export function mediaTreatmentGuideLines(): string[] {
  return [
    "media-treatment grades one <img>, <video> or <canvas> in a composition.",
    "",
    "Pick a target with --selector, then one of:",
    "  --analyze                  measure the media and suggest a correction",
    "  --grading <json> --dry-run show the attribute that would be written",
    "  --grading <json> --apply   write it",
    "  --clear                    remove the treatment",
    "",
    `Presets: ${HF_COLOR_GRADING_PRESETS.map((preset) => preset.id).join(", ")}`,
    "",
    "Examples:",
    "  hyperframes media-treatment --selector '#hero' --analyze",
    `  hyperframes media-treatment --selector '#hero' --grading '{"preset":"warm-daylight"}' --dry-run`,
    "  hyperframes media-treatment --capabilities --json",
  ];
}

function isCapabilityQuery(args: MediaTreatmentCommandArgs): boolean {
  return (
    args.capabilities === true || Boolean(readOptionalString(args.capability)) || args.all === true
  );
}

function printAnalysis(args: MediaTreatmentCommandArgs): void {
  const result = analyzeTarget(args);
  if (args.json === true) {
    console.log(JSON.stringify(withMeta(result), null, 2));
    return;
  }
  console.log(`${c.success("◇")}  Analyzed ${c.accent(terminalText(result.selector))}`);
  for (const diagnosis of result.diagnosis) console.log(`   ${terminalLines(diagnosis)}`);
  for (const warning of result.warnings) console.log(`   ${c.warn(terminalLines(warning))}`);
  console.log(`   suggested patch: ${terminalText(JSON.stringify(result.suggestedPatch))}`);
}

async function printMutation(args: MediaTreatmentCommandArgs): Promise<void> {
  const { action, result, selector, payload } = await prepareMutation(args);
  if (args.json === true) {
    console.log(JSON.stringify(withMeta(payload), null, 2));
    return;
  }
  const verb = mutationVerb(action, result.changed, payload.dryRun);
  const changedCount = result.targets.filter(({ changed }) => changed).length;
  const count =
    result.targets.length > 1
      ? ` (${changedCount} of ${result.targets.length} elements ${payload.dryRun ? "would change" : "changed"})`
      : "";
  console.log(
    `${c.success("◇")}  ${verb} media treatment on ${c.accent(terminalText(selector))} in ${terminalText(payload.file)}${count}`,
  );
  for (const line of mutationDetailLines(result.targets, payload.dryRun)) console.log(line);
  for (const finding of payload.lint.findings) {
    const paint = finding.severity === "error" ? c.error : c.warn;
    console.log(`   ${paint(terminalLines(`${finding.severity}: ${finding.message}`))}`);
  }
}

export function mutationDetailLines(
  targets: ReadonlyArray<{
    selectorIndex: number;
    tag: string;
    changed: boolean;
    value: string | null;
    before: unknown;
  }>,
  dryRun: boolean,
): string[] {
  const describe = (value: unknown): string =>
    value === null || value === undefined
      ? "(none)"
      : terminalText(typeof value === "string" ? value : JSON.stringify(value));
  const lines: string[] = [];
  for (const target of targets) {
    const prefix = targets.length > 1 ? `   [${target.selectorIndex}] <${target.tag}> ` : "   ";
    if (!target.changed) {
      lines.push(`${prefix}unchanged: ${HF_COLOR_GRADING_ATTR}=${describe(target.value)}`);
      continue;
    }
    lines.push(`${prefix}${HF_COLOR_GRADING_ATTR}`);
    lines.push(`${prefix}  before: ${describe(target.before)}`);
    lines.push(`${prefix}  ${dryRun ? "would be" : "after"}: ${describe(target.value)}`);
  }
  if (dryRun && targets.some(({ changed }) => changed)) {
    lines.push("   Nothing written. Re-run with --apply instead of --dry-run to write it.");
  }
  return lines;
}

function printFailure(error: unknown, json: boolean): void {
  const message = failureMessage(error);
  const usage = error instanceof CliUsageError;
  if (json) {
    console.log(
      JSON.stringify(withMeta(jsonFailure(usage ? error.code : "runtime_error", message))),
    );
  } else console.error(`${c.error("✗")} ${terminalLines(message)}`);
  if (usage) failUsage();
  failCommand(1, error);
}

export const mediaTreatmentCommand = defineCommand({
  meta: {
    name: "media-treatment",
    description: "Discover, apply, or clear deterministic media treatments",
  },
  args: {
    capabilities: {
      type: "boolean",
      description: "Print a concise agent-readable capability overview",
      default: false,
    },
    capability: {
      type: "string",
      description: "Inspect one family, control, effect, preset, or palette",
    },
    all: {
      type: "boolean",
      description: "Print the exhaustive capability catalog",
      default: false,
    },
    project: { type: "string", description: "Project directory (default: cwd)" },
    file: {
      type: "string",
      description: "Composition file relative to project (default: index.html)",
    },
    selector: {
      type: "string",
      description: "CSS selector; every matched <img> or <video> gets the patch",
    },
    "selector-index": {
      type: "string",
      description: "Zero-based match index to patch only one of several matches",
    },
    grading: {
      type: "string",
      description: "Canonical color-grading JSON patch, a path to a JSON file, or - for stdin",
    },
    apply: {
      type: "boolean",
      description: "Apply the validated grading patch (explicit agent form)",
      default: false,
    },
    analyze: {
      type: "boolean",
      description: "Measure selected local media and suggest a bounded primary correction",
      default: false,
    },
    clear: { type: "boolean", description: "Remove color grading from the target", default: false },
    "dry-run": {
      type: "boolean",
      description:
        "Preview the normalized grading attribute and color-grading lint verdict without writing",
      default: false,
    },
    json: { type: "boolean", description: "Output an agent-friendly JSON result", default: false },
  },
  async run({ args }) {
    try {
      if (isCapabilityQuery(args)) return runCapabilityQuery(args);
      if (isBareCall(args)) {
        if (args.json === true) {
          const capabilities = getMediaTreatmentCapabilityOverview();
          console.log(JSON.stringify(withMeta({ ok: true, capabilities }), null, 2));
        } else {
          for (const line of mediaTreatmentGuideLines()) console.log(line);
        }
        return;
      }
      if (args.analyze === true) {
        printAnalysis(args);
        return;
      }
      await printMutation(args);
    } catch (error) {
      printFailure(error, args.json === true);
    }
  },
});
