import { failCommand } from "../utils/commandResult.js";
import { defineCommand } from "../utils/defineCommand.js";
import type { Example } from "./_examples.js";
import { failCaught } from "../utils/jsonError.js";

export const examples: Example[] = [
  ["Add a block to the current project", "hyperframes add code-shader-dissolve"],
  ["Add a component effect", "hyperframes add directional-wipe"],
  ["Add all HTML-in-Canvas blocks", "hyperframes add html-in-canvas"],
  ["Add all caption blocks", "hyperframes add captions"],
  ["Target a specific project directory", "hyperframes add directional-wipe --dir ./my-video"],
  ["Skip the clipboard copy (CI/headless)", "hyperframes add directional-wipe --no-clipboard"],
];

import { existsSync, readFileSync } from "node:fs";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { firstTemplateContent } from "@hyperframes/parsers/sub-composition-validity";
import { join, resolve, relative, sep } from "node:path";
import {
  isProjectRootMissing,
  ITEM_TYPE_DIRS,
  realpath,
  terminalLines,
  terminalText,
  type RegistryItem,
} from "@hyperframes/core";
import { c } from "../ui/colors.js";
import {
  DEFAULT_REGISTRY_URL,
  isPublicRegistry,
  prepareItem,
  publishItem,
  resolveItemsByTag,
  type PreparedItem,
} from "../registry/index.js";
import { registryRoot } from "../registry/publication.js";
import { RegistryItemNotFoundError, resolveItemWithDependencies } from "../registry/resolver.js";
import { InvalidVariableValuesError } from "../registry/variableDefaults.js";
import {
  gateRegistryItemsCompatibility,
  RegistryCompatibilityError,
} from "../registry/compatibility.js";
import {
  DEFAULT_PROJECT_CONFIG,
  PROJECT_CONFIG_FILENAME,
  loadProjectConfig,
  projectConfigPath,
  readProjectConfigWithStatus,
  recordProjectRegistryItems,
  createProjectConfig,
} from "../utils/projectConfig.js";
import { copyToClipboard } from "../utils/clipboard.js";
import {
  forgetReceivedFiles,
  receivedFiles,
  recordReceivedFiles,
} from "../utils/privateProjectFile.js";
import { readJsonFlag } from "../utils/jsonFlag.js";
import { trackRegistryItemAdded } from "../telemetry/events.js";
import { withCliWrites } from "../utils/cliWrites.js";
import { pathArg, wordArg } from "../utils/shellArg.js";

// ── Target-path resolution ──────────────────────────────────────────────────
// `registry-item.json` files specify `target` paths relative to the project
// root. For blocks and components we override the default path with the
// user's `hyperframes.json#paths` so a project can reshape its layout
// without editing every item's manifest.

export function remapTarget(
  item: RegistryItem,
  originalTarget: string,
  paths: { blocks: string; components: string },
): string {
  if (item.type === "hyperframes:block") {
    // Anchored to the default target prefix from DEFAULT_PROJECT_CONFIG.paths.blocks.
    // Targets that don't start with "compositions/" pass through unchanged.
    // Strip trailing slashes to prevent double-slash in output.
    const blocksDir = paths.blocks.replace(/\/+$/, "");
    return originalTarget.replace(/^compositions\//, `${blocksDir}/`);
  }
  if (item.type === "hyperframes:component") {
    // Anchored to the default target prefix from DEFAULT_PROJECT_CONFIG.paths.components.
    const componentsDir = paths.components.replace(/\/+$/, "");
    return originalTarget.replace(/^compositions\/components\//, `${componentsDir}/`);
  }
  // Examples are installed by `init`, not `add` — no remapping.
  return originalTarget;
}

const registryError = (message: string): string => c.error(terminalLines(message));

// ── Include-snippet builders ────────────────────────────────────────────────
// Shown to the user after install so they know how to wire the item into
// their host composition. Copied to clipboard by default.

/**
 * Values tuned on the catalog page, as an attribute on the mount element.
 *
 * They ride on the host rather than being written into the installed file,
 * which keeps two things true: the composition on disk stays byte-identical to
 * the registry's, so a later reinstall can still tell an edit from an update,
 * and two mounts of the same block can carry different values.
 *
 * Single-quoted because the JSON is full of double quotes, and a value
 * containing a single quote is escaped rather than allowed to close it early.
 */
function variableValuesAttribute(values: Record<string, unknown> | null): string {
  if (!values || Object.keys(values).length === 0) return "";
  const json = JSON.stringify(values).replace(/'/g, "&#39;");
  return ` data-variable-values='${json}'`;
}

/**
 * The file a consumer points at for this item: the snippet if it has one, else
 * its composition, else whatever landed first. Project-relative, empty when the
 * item installed no files.
 *
 * One owner for this choice. The paste snippet's `data-composition-src` and the
 * recorded manifest target must name the same file, or a render would look for
 * a block at a path the composition never mounts and report it as dropped.
 */
export function primaryInstalledTarget(item: RegistryItem): string {
  const primary =
    item.files.find((f) => f.type === "hyperframes:snippet") ??
    item.files.find((f) => f.type === "hyperframes:composition") ??
    item.files[0];
  return primary?.target ?? "";
}

/** The id a composition file's root declares (inside its `<template>` when templated); a host must carry the same one. */
export function compositionRootId(html: string): string | undefined {
  const { document } = parseHTML(html);
  const content = firstTemplateContent(document) ?? document;
  return (
    content.querySelector("[data-composition-id]")?.getAttribute("data-composition-id") ?? undefined
  );
}

function installedRootId(file: string): string | undefined {
  return existsSync(file) ? compositionRootId(readFileSync(file, "utf-8")) : undefined;
}

/**
 * How a host mounts an installed component: its root id and length when the
 * file is a sub-composition (a `<template>` whose root carries
 * `data-composition-id`), or null when it is markup to paste.
 */
export function componentMount(html: string): { id: string; duration?: string } | null {
  const { document } = parseHTML(html);
  const content = firstTemplateContent(document);
  const root = content?.querySelector("[data-composition-id]");
  const id = root?.getAttribute("data-composition-id");
  if (!root || !id) return null;
  const duration =
    document.documentElement?.getAttribute("data-composition-duration") ??
    root.getAttribute("data-duration") ??
    undefined;
  return { id, ...(duration ? { duration } : {}) };
}

function timelineNote(html: string): string {
  const marker = html.indexOf("Timeline integration:");
  if (marker < 0) return "";
  const lineEnd = html.indexOf("\n", marker);
  if (lineEnd < 0) return "";
  const noteEnd = html.indexOf("-->", lineEnd + 1);
  return noteEnd < 0 ? "" : html.slice(lineEnd + 1, noteEnd);
}

/** The timeline lines a paste component documents in its "Timeline integration" note. */
export function timelineIntegrationLines(html: string): string[] {
  return timelineNote(html)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

const quotedAttribute = (value: string): string => value.replace(/"/g, "&quot;");

function componentSnippet(relativeTarget: string, installedHtml: string | undefined): string {
  const mount = installedHtml ? componentMount(installedHtml) : null;
  if (mount) {
    const duration = mount.duration ? ` data-duration="${quotedAttribute(mount.duration)}"` : "";
    // The id gives Studio a stable edit target; rename it when mounting twice.
    const id = quotedAttribute(mount.id);
    return `<div id="${id}" data-composition-id="${id}" data-composition-src="${quotedAttribute(relativeTarget)}"${duration}></div>`;
  }
  const paste = `<!-- paste the markup, <style> and <script> from ${relativeTarget} into your composition`;
  const timeline = installedHtml ? timelineIntegrationLines(installedHtml) : [];
  return timeline.length > 0
    ? [
        `${paste}, then add to your GSAP timeline:`,
        ...timeline.map((line) => `  ${line}`),
        "-->",
      ].join("\n")
    : `${paste} -->`;
}

export function buildSnippet(
  item: RegistryItem,
  relativeTarget: string,
  values: Record<string, unknown> | null = null,
  compositionId?: string,
  /** The installed file, for components: a mount line or the paste recipe comes from it. */
  installedHtml?: string,
): string {
  if (item.type === "hyperframes:block") {
    // data-start omitted — adjust to your timeline position after pasting.
    const dims =
      "dimensions" in item && item.dimensions
        ? ` data-width="${item.dimensions.width}" data-height="${item.dimensions.height}"`
        : "";
    const vars = variableValuesAttribute(values);
    const id = compositionId
      ? ` data-composition-id="${compositionId.replace(/"/g, "&quot;")}"`
      : "";
    return `<div${id} data-composition-src="${relativeTarget}" data-duration="${item.duration}"${dims}${vars}></div>`;
  }
  if (item.type === "hyperframes:component") {
    return componentSnippet(relativeTarget, installedHtml);
  }
  return "";
}

function installJson(results: RunAddResult[], errors: Array<{ name: string; error: string }>) {
  return {
    ok: errors.length === 0,
    installed: results.map((r) => r.name),
    warnings: results.flatMap((r) => r.warnings.map((w) => `${r.name}: ${w}`)),
    errors,
  };
}

/** `add <tag> --json` output: successful installs and each item's warnings or failure. */
export function tagAddJson(
  tag: string,
  results: RunAddResult[],
  errors: Array<{ name: string; error: string }> = [],
) {
  return { ...installJson(results, errors), tag };
}

export function severalAddJson(
  results: RunAddResult[],
  errors: Array<{ name: string; error: string }> = [],
) {
  return installJson(results, errors);
}

interface InstallContext {
  projectDir: string;
  force: boolean | undefined;
  vars: string | undefined;
  json: boolean;
}

type InstallOutcome = { result: RunAddResult } | { name: string; error: string };

async function installOne(name: string, context: InstallContext): Promise<InstallOutcome> {
  try {
    const result = await runAdd({
      name,
      projectDir: context.projectDir,
      skipClipboard: true,
      force: context.force,
      vars: context.vars,
    });
    if (!context.json) {
      for (const warning of result.warnings)
        console.log(`  ${c.warn("Warning:")} ${terminalText(warning)}`);
      console.log(`  ${c.success("✓")} ${terminalText(result.name)}`);
    }
    return { result };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (!context.json)
      console.log(`  ${c.error("✗")} ${terminalText(name)} (skipped: ${terminalText(reason)})`);
    return { name, error: reason };
  }
}

async function installEach(names: readonly string[], context: InstallContext) {
  const results: RunAddResult[] = [];
  const errors: Array<{ name: string; error: string }> = [];
  for (const name of names) {
    const outcome = await installOne(name, context);
    if ("result" in outcome) results.push(outcome.result);
    else errors.push(outcome);
  }
  return { results, errors };
}

/** `--vars` is JSON, a file or `-`; a malformed one is an error, not a snippet that drops the values. */
export function parseVariableValues(raw: string | undefined): Record<string, unknown> | null {
  if (raw === undefined) return null;
  let parsed: unknown;
  try {
    parsed = readJsonFlag("--vars", raw);
  } catch (error: unknown) {
    throw new AddError(
      `--vars must be a JSON object of variable values (${error instanceof Error ? error.message : String(error)})`,
      "invalid-vars",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AddError("--vars must be a JSON object of variable values", "invalid-vars");
  }
  return parsed as Record<string, unknown>;
}

// ── Core runner (tested) ────────────────────────────────────────────────────

export interface RunAddArgs {
  name: string;
  projectDir: string;
  skipClipboard?: boolean;
  /** Variable values to bake into the printed mount snippet. */
  vars?: string;
  /** Overwrite files this project has changed since they were installed. */
  force?: boolean;
  /** Current CLI version used for registry metadata compatibility checks. */
  cliVersion?: string;
  source?: "cli" | "studio";
}

export interface RunAddResult {
  ok: true;
  name: string;
  type: RegistryItem["type"];
  typeDir: string;
  written: string[];
  /** Files left as they were because this project had changed them. */
  preserved: string[];
  /** Names of every item installed, in order — dependencies first, then `name`. */
  installed: string[];
  snippet: string;
  clipboardCopied: boolean;
  /** Variable ids whose default was baked into an installed component. */
  variablesApplied: string[];
  warnings: string[];
}

export class AddError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "unknown-item"
      | "invalid-vars"
      | "wrong-type"
      | "install-failed"
      | "example-type"
      | "incompatible-cli",
  ) {
    super(message);
    this.name = "AddError";
  }
}

// Compatibility-gate a set of resolved items before any install runs, mapping
// the shared gate's error into an AddError so the command surfaces the right
// exit code. Returns the accumulated (non-fatal) warnings from every item.
function assertCompatibleOrThrow(items: RegistryItem[], cliVersion?: string): string[] {
  try {
    return gateRegistryItemsCompatibility(items, cliVersion);
  } catch (err) {
    if (err instanceof RegistryCompatibilityError) {
      throw new AddError(err.message, "incompatible-cli");
    }
    throw err;
  }
}

// A registry that a received hyperframes.json names serves files that came from its sender; a config that cannot be
// read is not proven to be the person's own.
export function fromReceivedRegistry(projectDir: string, registry: string): boolean {
  if (readProjectConfigWithStatus(projectDir).status === "unreadable") return true;
  return !isPublicRegistry(registry) && receivedFiles(projectDir)(PROJECT_CONFIG_FILENAME);
}

const PLAIN_WRITES = { guard: (_: string, write: () => void) => write(), undo: () => {} };

// Lists each file as received just before it is written; undo() takes back what this install listed that is not on disk.
function receivedWrites(root: string): typeof PLAIN_WRITES {
  const listedHere: string[] = [];
  return {
    guard(destPath: string, write: () => void) {
      listedHere.push(
        ...recordReceivedFiles(root, [relative(root, destPath).split(sep).join("/")]),
      );
      write();
    },
    undo() {
      forgetReceivedFiles(
        root,
        listedHere.filter((path) => !existsSync(join(root, path))),
      );
    },
  };
}

// Install a topologically-ordered plan (dependencies first, requested item
// last). Every item is fetched and checked before any is written, so a refusal
// or failed fetch anywhere in the plan writes nothing. Returns all written paths.
async function installAll(
  installPlan: RegistryItem[],
  destDir: string,
  baseUrl: string | undefined,
  force: boolean,
  requestedName: string,
  variableValues: Record<string, unknown> | null,
  installDirs: string[],
  received: boolean,
): Promise<{
  written: string[];
  preserved: string[];
  variablesApplied: string[];
  variablesUnknown: string[];
}> {
  const written: string[] = [];
  const preserved: string[] = [];
  let variablesApplied: string[] = [];
  let variablesUnknown: string[] = [];
  const writes = received ? receivedWrites(registryRoot(destDir)) : PLAIN_WRITES;
  try {
    const prepared: PreparedItem[] = [];
    for (const planItem of installPlan) {
      prepared.push(
        await prepareItem(planItem, {
          destDir,
          baseUrl,
          publicOnly: received,
          force,
          // Only the item the user named. A dependency dragged in behind it never
          // declared these variables and must not be rewritten by them.
          variableValues: planItem.name === requestedName ? variableValues : null,
          installDirs,
        }),
      );
    }
    for (const [i, planItem] of installPlan.entries()) {
      const result = publishItem(prepared[i]!, writes.guard);
      written.push(...result.written);
      preserved.push(...result.preserved);
      if (planItem.name === requestedName) {
        variablesApplied = result.variablesApplied;
        variablesUnknown = result.variablesUnknown;
      }
    }
  } catch (err) {
    writes.undo();
    if (isProjectRootMissing(err)) throw err;
    if (err instanceof InvalidVariableValuesError) throw new AddError(err.message, "invalid-vars");
    throw new AddError(describeInstallFailure(err, baseUrl), "install-failed");
  }
  return { written, preserved, variablesApplied, variablesUnknown };
}

/**
 * Turn a transport failure into something a reader can act on.
 *
 * Item FILES are not cached (only manifests are), so a network blip surfaces
 * here as node's bare `fetch failed` with no URL, no cause and no suggestion.
 * That is what a user sees after copying a command off the catalog page, and
 * it reads like the command was wrong rather than the network.
 */
export function describeInstallFailure(err: unknown, registry?: string): string {
  const message = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : "";
  const transport =
    /fetch failed|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|aborted/i;
  if (!transport.test(`${message} ${cause}`)) return `Install failed: ${message}`;

  // Name the registry first. A project that set `registry` in hyperframes.json
  // points at a private host, and when that host is down the failure has
  // nothing to do with the user's connection -- telling them to check their
  // network sends them to debug the one thing that is working.
  const custom =
    registry && !registry.startsWith(DEFAULT_REGISTRY_URL)
      ? `\n  This project's hyperframes.json sets registry to ${registry}, so that is the host ` +
        "being contacted, not the public registry. If it is down or private, that is the failure."
      : "";
  return (
    `Install failed: could not download the item's files.\n  ${message}` +
    "\n  Item files are not cached, so every install fetches them. This is usually the " +
    "registry host or the network rather than a bad command." +
    custom +
    "\n  Retry, or set HTTPS_PROXY if you are behind a proxy."
  );
}

export function printInstalledHeader(result: RunAddResult, verb: "Added" | "Installed"): void {
  for (const warning of result.warnings) {
    console.warn(c.warn(`Warning: ${terminalText(warning)}`));
  }
  console.log("");
  console.log(
    `${c.success("✓")} ${terminalText(verb)} ${c.accent(terminalText(result.name))} (${terminalText(result.type)})`,
  );
}

export function printSnippet(snippet: string): void {
  console.log("");
  console.log(c.dim("Include snippet:"));
  for (const line of snippet.split("\n")) console.log(`  ${terminalText(line)}`);
}

export async function runAdd(opts: RunAddArgs): Promise<RunAddResult> {
  const install = () => addToProject(opts);
  return (await withCliWrites(resolve(opts.projectDir), `add ${opts.name}`, install)).result;
}

/** Load the project config, writing the default when an un-configured project has an index.html. */
function loadOrInitProjectConfig(projectDir: string): ReturnType<typeof loadProjectConfig> {
  const config = loadProjectConfig(projectDir);
  const hasConfig = existsSync(projectConfigPath(projectDir));
  if (!hasConfig && existsSync(resolve(projectDir, "index.html"))) {
    createProjectConfig(projectDir, DEFAULT_PROJECT_CONFIG);
    return DEFAULT_PROJECT_CONFIG;
  }
  return config;
}

/**
 * Resolve the requested item and its transitive registryDependencies. The list
 * comes back topologically sorted: dependencies first, the requested item last.
 */
async function resolveInstallItems(
  name: string,
  registry: string,
  received: ReturnType<typeof fromReceivedRegistry>,
): Promise<{ resolved: RegistryItem[]; item: RegistryItem }> {
  let resolved: RegistryItem[];
  try {
    resolved = await resolveItemWithDependencies(name, {
      baseUrl: registry,
      publicOnly: received,
      requireFresh: true,
    });
  } catch (err) {
    // Only a missing name can be a tag. A failed refresh must not install other blocks.
    throw new AddError(
      err instanceof Error ? err.message : String(err),
      err instanceof RegistryItemNotFoundError ? "unknown-item" : "install-failed",
    );
  }
  // `resolveItemWithDependencies` always pushes the requested item last (or throws),
  // so the final element is the item the user asked for.
  const item = resolved[resolved.length - 1]!;
  assertNotExample(item, resolved);
  return { resolved, item };
}

function assertNotExample(item: RegistryItem, resolved: RegistryItem[]): void {
  if (item.type === "hyperframes:example") {
    throw new AddError(
      `"${item.name}" is an example — use \`hyperframes init <dir> --example ${wordArg(item.name, "<example>")}\` instead.`,
      "example-type",
    );
  }
  // An example lays out a whole project, so the installer trusts it with the root; a block may not bring one along.
  const exampleDependency = resolved.find((dep) => dep.type === "hyperframes:example");
  if (exampleDependency) {
    throw new AddError(
      `"${item.name}" depends on the example "${exampleDependency.name}", which \`add\` does not install.`,
      "example-type",
    );
  }
}

/** Build the include snippet for the requested item, warning when a block's root has no composition id. */
function buildRequestedSnippet(
  item: RegistryItem,
  itemForInstall: RegistryItem,
  projectDir: string,
  variableValues: ReturnType<typeof parseVariableValues>,
  warnings: string[],
): ReturnType<typeof buildSnippet> {
  const snippetTargetRel = primaryInstalledTarget(itemForInstall);
  const snippetTargetPath = resolve(projectDir, snippetTargetRel);
  const compositionId = installedRootId(snippetTargetPath);
  if (item.type === "hyperframes:block" && !compositionId) {
    warnings.push(
      `${snippetTargetRel} declares no data-composition-id, so the snippet has none; give its root one and put the same id on the snippet`,
    );
  }
  return buildSnippet(
    item,
    snippetTargetRel,
    variableValues,
    compositionId,
    item.type === "hyperframes:component" && snippetTargetRel && existsSync(snippetTargetPath)
      ? readFileSync(snippetTargetPath, "utf-8")
      : undefined,
  );
}

/** Report what landed and persist registry provenance for every installed item. */
function recordInstalledItems(
  projectDir: string,
  installPlan: RegistryItem[],
  requestedName: string,
  source: RunAddArgs["source"],
): void {
  // Report what landed, not what was asked for: a failed install throws above,
  // and the bulk `add <tag>` path re-enters here per item, so this one place
  // covers every way an item reaches a project.
  for (const planItem of installPlan) {
    trackRegistryItemAdded({
      item: planItem.name,
      itemType: planItem.type,
      requested: planItem.name === requestedName,
      source: source ?? "cli",
    });
  }

  // Persist what came from the registry. Installed files are plain composition
  // HTML with no provenance marker, so without this a later render cannot tell
  // a catalog block from one the user wrote — and "did the catalog item survive
  // into the video?" stays unanswerable.
  recordProjectRegistryItems(
    projectDir,
    installPlan.map((planItem) => ({
      name: planItem.name,
      type: planItem.type,
      target: primaryInstalledTarget(planItem),
    })),
  );
}

/** The one install path for a catalog item, shared by `add` and Studio; `item` is the requested item as installed. */
export async function addToProject(
  opts: RunAddArgs,
): Promise<{ result: RunAddResult; item: RegistryItem }> {
  const projectDir = resolve(opts.projectDir);

  // 1. Load (or write default) project config.
  const config = loadOrInitProjectConfig(projectDir);

  // 2. Resolve the requested item and its transitive registryDependencies.
  const received = fromReceivedRegistry(projectDir, config.registry);
  const { resolved, item } = await resolveInstallItems(opts.name, config.registry, received);

  // 3. Compatibility-gate every item we're about to install (dependencies
  //    included) before writing anything.
  const warnings = assertCompatibleOrThrow(resolved, opts.cliVersion);

  // 4. Remap targets per project config — each item by its own type.
  const installPlan: RegistryItem[] = resolved.map((resolvedItem) => ({
    ...resolvedItem,
    files: resolvedItem.files.map((f) => ({
      ...f,
      target: remapTarget(resolvedItem, f.target, config.paths),
    })),
  }));

  // 5. Install — dependencies first, requested item last.
  const variableValues = parseVariableValues(opts.vars);
  const { written, preserved, variablesApplied, variablesUnknown } = await installAll(
    installPlan,
    projectDir,
    config.registry,
    opts.force ?? false,
    item.name,
    variableValues,
    [config.paths.blocks, config.paths.components, config.paths.assets],
    received,
  );
  recordInstalledItems(projectDir, installPlan, item.name, opts.source);

  // 6. Build include snippet + clipboard copy for the requested item.
  const itemForInstall = installPlan[installPlan.length - 1]!;
  const snippet = buildRequestedSnippet(item, itemForInstall, projectDir, variableValues, warnings);
  const clipboardCopied = !opts.skipClipboard && snippet ? copyToClipboard(snippet) : false;

  if (variablesUnknown.length > 0) {
    warnings.push(`--vars ignored (not declared by ${item.name}): ${variablesUnknown.join(", ")}`);
  }

  const result: RunAddResult = {
    ok: true,
    name: item.name,
    type: item.type,
    typeDir: ITEM_TYPE_DIRS[item.type],
    written,
    preserved,
    installed: installPlan.map((planItem) => planItem.name),
    snippet,
    clipboardCopied,
    variablesApplied,
    warnings,
  };
  return { result, item: itemForInstall };
}

// ── Command ─────────────────────────────────────────────────────────────────

export default defineCommand({
  meta: {
    name: "add",
    description: "Install a block or component from the registry into this project",
  },
  args: {
    name: {
      type: "positional",
      description:
        "Registry item name or tag. Single items install directly (e.g. directional-wipe). " +
        "If the name matches a tag instead, all blocks with that tag are installed (e.g. html-in-canvas, captions). " +
        "Give several names to install each of them in one call.",
      required: true,
    },
    dir: {
      type: "string",
      description: "Project directory (defaults to the current working directory)",
    },
    clipboard: {
      // Declared as the positive `clipboard` (default on) so citty's built-in
      // `--no-<name>` negation handles `--no-clipboard`. Declaring the arg
      // literally as `"no-clipboard"` made citty parse `--no-clipboard` as the
      // negation of a (nonexistent) `clipboard` arg, so assertKnownFlags threw
      // "Unknown flag: --clipboard" even though --help advertised it.
      type: "boolean",
      default: true,
      description: "Copy the include snippet to the clipboard (use --no-clipboard to skip)",
    },
    json: {
      type: "boolean",
      description: "Print a machine-readable summary (written files + snippet) to stdout",
    },
    vars: {
      type: "string",
      description:
        "JSON of variable values to bake into the printed snippet, as copied from a catalog page; or a JSON file path, or - for stdin",
    },
    force: {
      type: "boolean",
      description:
        "Overwrite files you have edited since installing them (they are kept by default)",
    },
  },
  // `run` is 28 cyclomatic and predates this change, which touches only
  // `runAdd`. Fallow scores it as new because the file changed. Splitting the
  // tag-fallback branch out would fix it honestly and is worth doing, but not
  // inside a telemetry change.
  // fallow-ignore-next-line complexity
  async run({ args }) {
    const projectDir = resolve(args.dir ?? process.cwd());
    const json = args.json === true;
    const skipClipboard = args.clipboard === false;

    if (!existsSync(projectDir)) {
      failCaught(
        new Error(
          `Project folder not found: ${projectDir}. --dir is the project root, not where the block lands (that is its compositions/ folder), and it must already exist. Create one with \`hyperframes init ${pathArg(String(args.dir)) ?? "<dir>"}\`.`,
        ),
        json,
        c.error,
      );
    }

    const hasConfigBefore = existsSync(projectConfigPath(projectDir));

    const names = Array.isArray(args._) && args._.length > 1 ? args._.map(String) : [args.name];
    if (names.length > 1) {
      if (!json) {
        console.log("");
        console.log(`${c.accent("◆")} Installing ${c.accent(String(names.length))} items`);
      }
      const { results, errors } = await installEach(names, {
        projectDir,
        force: args.force,
        vars: args.vars,
        json,
      });
      if (json) {
        console.log(JSON.stringify(severalAddJson(results, errors)));
      } else {
        console.log("");
        const summary = `Installed ${results.length}/${names.length} items`;
        console.log(`${errors.length > 0 ? c.error("✗") : c.success("✓")} ${summary}`);
      }
      if (errors.length > 0) failCommand();
      return;
    }

    // Try single item first. If it fails, check if the name matches a tag.
    try {
      const result = await runAdd({
        name: args.name,
        projectDir,
        skipClipboard,
        force: args.force,
        vars: args.vars,
      });
      const wroteConfig = !hasConfigBefore && existsSync(projectConfigPath(projectDir));

      if (json) {
        console.log(JSON.stringify(result));
        return;
      }

      if (wroteConfig) {
        console.log(c.dim(`Wrote default ${terminalText(projectConfigPath(projectDir))}`));
      }
      printInstalledHeader(result, "Added");
      const root = realpath(projectDir);
      for (const file of result.preserved) {
        console.log(
          `  ${c.warn("kept")} ${terminalText(relative(root, file) || file)} — you have edited this; --force to overwrite`,
        );
      }

      for (const file of result.written) {
        console.log(`  ${c.dim(terminalText(relative(root, file)))}`);
      }
      if (result.variablesApplied.length > 0) {
        // Say it out loud. A component's values are baked into the file rather
        // than shown in the snippet, so without this the command looks
        // identical whether --vars worked or was thrown away.
        console.log(
          `  ${c.dim(`variables applied: ${terminalText(result.variablesApplied.join(", "))}`)}`,
        );
      }
      if (result.snippet) {
        printSnippet(result.snippet);
        console.log("");
        console.log(
          result.clipboardCopied
            ? c.dim("Copied to clipboard — paste into your host composition.")
            : c.dim("Paste the snippet above into your host composition."),
        );
      }
    } catch (singleErr) {
      // Not a single item — try as a tag for bulk install
      if (!(singleErr instanceof AddError) || singleErr.code !== "unknown-item") {
        failCaught(singleErr, json, registryError);
      }

      let config = loadProjectConfig(projectDir);
      if (
        !existsSync(projectConfigPath(projectDir)) &&
        existsSync(resolve(projectDir, "index.html"))
      ) {
        createProjectConfig(projectDir, DEFAULT_PROJECT_CONFIG);
        config = DEFAULT_PROJECT_CONFIG;
      }

      let items: Awaited<ReturnType<typeof resolveItemsByTag>>;
      try {
        items = await resolveItemsByTag(args.name, {
          baseUrl: config.registry,
          requireFresh: true,
          publicOnly: fromReceivedRegistry(projectDir, config.registry),
        });
      } catch (err) {
        failCaught(err, json, registryError);
      }

      if (items.length === 0) {
        failCaught(singleErr, json, registryError);
      }

      if (!json) {
        console.log("");
        console.log(
          `${c.accent("◆")} Installing ${c.accent(String(items.length))} blocks tagged ${c.accent(terminalText(args.name))}`,
        );
      }

      const { results, errors } = await installEach(
        items.map((item) => item.name),
        { projectDir, force: args.force, vars: args.vars, json },
      );

      if (json) {
        console.log(JSON.stringify(tagAddJson(args.name, results, errors)));
      } else {
        console.log("");
        const summary = `Installed ${results.length}/${items.length} blocks`;
        console.log(`${errors.length > 0 ? c.error("✗") : c.success("✓")} ${summary}`);
      }
      if (errors.length > 0) failCommand();
    }
  },
});
