import { comparisonOutputCheck } from "../utils/comparisonOutput.js";
import { rememberSavedFile } from "../utils/savedThisRun.js";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { terminalLines, terminalText } from "@hyperframes/core";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { makeOutputFolder } from "../utils/outputFolder.js";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { defineCommand } from "../utils/defineCommand.js";
import { createContactSheet } from "../capture/contactSheet.js";
import {
  openSettledCompositionPage,
  SCREENSHOT_IMAGE_WAIT_MS,
  seekCompositionTimeline,
} from "../capture/captureCompositionFrame.js";
import { c } from "../ui/colors.js";
import { normalizeErrorMessage } from "../utils/errorMessage.js";
import { displayPathFromInput, readOptionalString, resolveFromBase } from "../utils/pathArgs.js";
import { parsePositiveIntegerArg } from "../utils/integerArg.js";
import { trackCompareSheet } from "../telemetry/events.js";
import { serveStaticProjectHtml } from "../utils/staticProjectServer.js";
import { leftOutNotice, stageReferencedFiles } from "../utils/stageReferencedFiles.js";
import { withMeta } from "../utils/updateCheck.js";
import type { Example } from "./_examples.js";
import { failCaught } from "../utils/jsonError.js";
import { CliUsageError } from "../utils/commandResult.js";

const MAX_COMPARE_VARIANTS = 16;
const MAX_COLUMNS = 4;
const DEFAULT_RENDER_READY_TIMEOUT_MS = 5000;

export interface CompareVariantSpec {
  label: string;
  inputPath: string;
  displayPath: string;
}

export interface PreparedCompareVariant extends CompareVariantSpec {
  projectDir: string;
  stagedDir?: string;
}

export interface ParsedCompareArgs {
  variants: CompareVariantSpec[];
  outPath: string;
  atSeconds: number;
  cols?: number;
  json: boolean;
  timeoutMs: number;
}

export interface CompareVariantCapResult {
  variants: CompareVariantSpec[];
  truncated: boolean;
  total: number;
}

export interface CompareSuccessPayload {
  ok: true;
  sheet: string;
  variants: { label: string; path: string }[];
  rendered: number;
  truncated?: true;
  total?: number;
}

export const examples: Example[] = [
  [
    "Compare two agent-authored composition variants",
    "hyperframes compare ./variants/a ./variants/b --out compare.png",
  ],
  [
    "Compare three variants at a specific timeline time",
    "hyperframes compare ./a ./b ./c --at 2.5 --labels classic,bold,quiet --json",
  ],
];

function defaultLabelForPath(input: string): string {
  const name = basename(input);
  return extname(name).toLowerCase() === ".html" ? basename(name, extname(name)) : name;
}

function parsePathArgs(args: { _?: readonly unknown[] }): string[] {
  return (args._ ?? [])
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter(Boolean);
}

function parseLabels(value: unknown, pathCount: number): string[] | undefined {
  const raw = readOptionalString(value);
  if (!raw) return undefined;
  const labels = raw.split(",").map((part) => part.trim());
  if (labels.some((label) => label.length === 0)) {
    throw new CliUsageError("--labels entries must be non-empty");
  }
  if (labels.length !== pathCount) {
    throw new CliUsageError(
      `--labels count (${labels.length}) must match path count (${pathCount})`,
    );
  }
  return labels;
}

function parseAtSeconds(value: unknown): number {
  const raw = readOptionalString(value);
  if (!raw) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new CliUsageError("--at must be a non-negative number of seconds");
  }
  return parsed;
}

function parseColumns(value: unknown): number | undefined {
  const raw = readOptionalString(value);
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new CliUsageError("--cols must be a positive integer");
  }
  return parsed;
}

function parseTimeoutMs(value: unknown): number {
  return (
    parsePositiveIntegerArg(readOptionalString(value), "--timeout", { unit: "milliseconds" }) ??
    DEFAULT_RENDER_READY_TIMEOUT_MS
  );
}

function defaultCompareCols(cellCount: number): number {
  return Math.max(1, Math.min(MAX_COLUMNS, Math.ceil(Math.sqrt(cellCount))));
}

export function parseCompareArgs(
  args: {
    _?: readonly unknown[];
    labels?: unknown;
    out?: unknown;
    at?: unknown;
    cols?: unknown;
    json?: unknown;
    timeout?: unknown;
  },
  cwd = process.cwd(),
): ParsedCompareArgs {
  const paths = parsePathArgs(args);
  if (paths.length < 2) {
    throw new CliUsageError("need 2+ paths to compare");
  }

  const labels = parseLabels(args.labels, paths.length);
  const variants = paths.map((input, index) => ({
    label: labels?.[index] ?? defaultLabelForPath(input),
    inputPath: resolveFromBase(cwd, input),
    displayPath: displayPathFromInput(cwd, input),
  }));

  return {
    variants,
    outPath: resolveFromBase(cwd, readOptionalString(args.out) ?? "compare.png"),
    atSeconds: parseAtSeconds(args.at),
    cols: parseColumns(args.cols),
    json: args.json === true,
    timeoutMs: parseTimeoutMs(args.timeout),
  };
}

export function capCompareVariants(
  variants: readonly CompareVariantSpec[],
): CompareVariantCapResult {
  const total = variants.length;
  if (total <= MAX_COMPARE_VARIANTS) {
    return { variants: [...variants], truncated: false, total };
  }
  console.error(
    c.warn(
      `Warning: ${total} compare variants exceed the ${MAX_COMPARE_VARIANTS}-variant cap — rendering the first ${MAX_COMPARE_VARIANTS} of ${total}; re-run with fewer variants or split into multiple runs.`,
    ),
  );
  return {
    variants: variants.slice(0, MAX_COMPARE_VARIANTS),
    truncated: true,
    total,
  };
}

export function buildCompareSuccessPayload(
  sheet: string,
  variants: readonly CompareVariantSpec[],
  capResult: CompareVariantCapResult,
): CompareSuccessPayload {
  const payload: CompareSuccessPayload = {
    ok: true,
    sheet,
    variants: variants.map((variant) => ({
      label: variant.label,
      path: variant.displayPath,
    })),
    rendered: variants.length,
  };
  if (capResult.truncated) {
    payload.truncated = true;
    payload.total = capResult.total;
  }
  return payload;
}

function inputError(variant: CompareVariantSpec): Error {
  return new Error(
    `Variant "${variant.label}" is not a composition input (${variant.displayPath}): expected a directory containing index.html or a .html file`,
  );
}

function stageHtmlVariant(variant: CompareVariantSpec): PreparedCompareVariant {
  const stagedDir = mkdtempSync(join(tmpdir(), "hf-compare-variant-"));
  try {
    const source = realpathSync(variant.inputPath);
    const notice = leftOutNotice(
      `compare ${variant.displayPath}`,
      stageReferencedFiles(dirname(source), [source], stagedDir),
    );
    if (notice) console.warn(c.dim(terminalLines(notice)));
    const sourceName = basename(source);
    if (sourceName !== "index.html") {
      renameSync(join(stagedDir, sourceName), join(stagedDir, "index.html"));
    }
    return {
      ...variant,
      projectDir: stagedDir,
      stagedDir,
    };
  } catch (err) {
    rmSync(stagedDir, { recursive: true, force: true });
    throw err;
  }
}

export function prepareCompareVariantProjects(
  variants: readonly CompareVariantSpec[],
): PreparedCompareVariant[] {
  const prepared: PreparedCompareVariant[] = [];
  try {
    for (const variant of variants) {
      if (!existsSync(variant.inputPath)) {
        throw inputError(variant);
      }
      const stat = statSync(variant.inputPath);
      if (stat.isDirectory() && existsSync(join(variant.inputPath, "index.html"))) {
        prepared.push({
          ...variant,
          projectDir: variant.inputPath,
        });
        continue;
      }
      if (stat.isFile() && extname(variant.inputPath).toLowerCase() === ".html") {
        prepared.push(stageHtmlVariant(variant));
        continue;
      }
      throw inputError(variant);
    }
    return prepared;
  } catch (err) {
    for (const variant of prepared) {
      if (variant.stagedDir) {
        rmSync(variant.stagedDir, { recursive: true, force: true });
      }
    }
    throw err;
  }
}

function cleanupPreparedCompareVariants(variants: readonly PreparedCompareVariant[]): void {
  for (const variant of variants) {
    if (variant.stagedDir) {
      rmSync(variant.stagedDir, { recursive: true, force: true });
    }
  }
}

export async function bundleCompareVariantHtml(
  projectDir: string,
  localizeFonts?: (html: string) => Promise<string>,
): Promise<string> {
  const { bundleWithLocalizedFonts } = await import("../utils/bundleWithLocalizedFonts.js");
  return bundleWithLocalizedFonts(projectDir, localizeFonts);
}

async function renderCompareVariant(
  variant: PreparedCompareVariant,
  opts: { atSeconds: number; framePath: string; timeoutMs: number },
): Promise<{ framePath: string; renderReadyTimedOut: boolean }> {
  try {
    const html = await bundleCompareVariantHtml(variant.projectDir);
    const server = await serveStaticProjectHtml(variant.projectDir, html);
    try {
      const {
        browser: chromeBrowser,
        page,
        renderReadyTimedOut,
      } = await openSettledCompositionPage(html, server.url, {
        renderReadyTimeoutMs: opts.timeoutMs,
        renderReadyWarningSuffix: `comparison variant "${variant.label}" may be inaccurate`,
      });
      try {
        if (opts.atSeconds > 0) {
          await seekCompositionTimeline(page, opts.atSeconds, {
            waitForImagesMs: SCREENSHOT_IMAGE_WAIT_MS,
          });
        }
        await page.screenshot({ path: opts.framePath, type: "png" });
        return { framePath: opts.framePath, renderReadyTimedOut };
      } finally {
        await chromeBrowser.close();
      }
    } finally {
      await server.close();
    }
  } catch (err) {
    throw new Error(
      `Render failed for variant "${variant.label}" (${variant.displayPath}): ${normalizeErrorMessage(err)}`,
    );
  }
}

async function renderCompareSheet(parsed: ParsedCompareArgs): Promise<CompareSuccessPayload> {
  // Truncating the sheet must not leave later inputs open to being overwritten.
  const inputs = parsed.variants.flatMap(({ inputPath }) => {
    if (statSync(inputPath, { throwIfNoEntry: false })?.isDirectory())
      return [inputPath, join(inputPath, "index.html")];
    // Staging resolves ".." before following links. The original spelling can name a different file.
    return [inputPath, resolve(inputPath)];
  });
  const checkOutput = comparisonOutputCheck(parsed.outPath, inputs);
  checkOutput();
  const capResult = capCompareVariants(parsed.variants);
  const variants = capResult.variants;
  const prepared = prepareCompareVariantProjects(variants);
  const frameDir = mkdtempSync(join(tmpdir(), "hf-compare-frames-"));
  const framePaths: string[] = [];

  try {
    let renderReadyTimedOut = false;
    for (let i = 0; i < prepared.length; i++) {
      const variant = prepared[i]!;
      const framePath = join(frameDir, `variant-${String(i + 1).padStart(2, "0")}.png`);
      const rendered = await renderCompareVariant(variant, {
        atSeconds: parsed.atSeconds,
        framePath,
        timeoutMs: parsed.timeoutMs,
      });
      framePaths.push(rendered.framePath);
      renderReadyTimedOut = renderReadyTimedOut || rendered.renderReadyTimedOut;
    }

    makeOutputFolder(dirname(parsed.outPath));
    const sheet = join(frameDir, "sheet" + extname(parsed.outPath));
    await createContactSheet(framePaths, sheet, {
      cols: parsed.cols ?? defaultCompareCols(framePaths.length),
      maxImages: framePaths.length,
      labelMode: "custom",
      labels: variants.map((variant) => variant.label),
    });

    replaceFileAtomically(parsed.outPath, readFileSync(sheet), 0o600, undefined, {
      beforeRename: checkOutput,
    });
    rememberSavedFile(parsed.outPath);
    trackCompareSheet({
      command: "compare",
      cells: variants.length,
      truncated: capResult.truncated,
      total: capResult.total,
      renderReadyTimedOut,
    });
    return buildCompareSuccessPayload(parsed.outPath, variants, capResult);
  } finally {
    cleanupPreparedCompareVariants(prepared);
    rmSync(frameDir, { recursive: true, force: true });
  }
}

function printJson(payload: object): void {
  console.log(JSON.stringify(withMeta(payload), null, 2));
}

export default defineCommand({
  meta: {
    name: "compare",
    description: "Render independent composition variants into one labeled comparison sheet",
  },
  args: {
    path: {
      type: "positional",
      description: "Composition project directory or .html file (pass 2+ paths)",
      required: false,
    },
    at: {
      type: "string",
      description: "Timeline time in seconds to seek before screenshotting each variant",
    },
    labels: {
      type: "string",
      description: "Comma-separated labels matching the variant path count",
    },
    out: {
      type: "string",
      description: "Output comparison sheet path (default: ./compare.png)",
    },
    cols: {
      type: "string",
      description: "Grid columns (default: sqrt heuristic, capped at 4)",
    },
    timeout: {
      type: "string",
      description: "Render-ready timeout in ms per variant (default: 5000)",
    },
    json: {
      type: "boolean",
      description: "Output result as JSON",
      default: false,
    },
  },
  async run({ args }) {
    const jsonRequested = args.json === true;
    try {
      const parsed = parseCompareArgs(args);
      if (!parsed.json) {
        console.log(
          `${c.accent("◆")}  Rendering ${Math.min(parsed.variants.length, MAX_COMPARE_VARIANTS)} of ${parsed.variants.length} composition variants`,
        );
      }
      const payload = await renderCompareSheet(parsed);
      if (parsed.json) {
        printJson(payload);
      } else {
        console.log(
          `\n${c.success("◇")}  Comparison sheet saved to ${terminalText(payload.sheet)}`,
        );
      }
    } catch (err) {
      failCaught(err, jsonRequested, (m) => `\n${c.error("✗")} Compare failed: ${m}`, printJson);
    }
  },
});
