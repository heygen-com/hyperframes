import { terminalText } from "@hyperframes/core/terminal-text";
import {
  applyFileMutations,
  fileContentVersion,
  type AppliedFileMutation,
} from "@hyperframes/studio-server";
import {
  pinWritableWithinProject,
  readProjectCacheFileAsync,
} from "@hyperframes/studio-server/safe-path";
import { ensureHfIds } from "@hyperframes/parsers/hf-ids";
import { readJsonFileText, readJsonStdinText } from "../utils/jsonFlag.js";
import { lstatSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describeProject, type ProjectTimeline, type TimelineRow } from "./describeProject.js";
import { resolveRef } from "./resolveRef.js";
import { parseTimeExpression } from "./timeExpr.js";
import { ensureDOMParser } from "../utils/dom.js";
import { resolveProject } from "../utils/project.js";
import { withMeta } from "../utils/updateCheck.js";
import { withCliWrites } from "../utils/cliWrites.js";
import {
  allRows,
  decideMutation,
  diff,
  fpsFor,
  isRecord,
  FIELDS_READ_BY_VERB,
  mutationConflict,
  positional,
  publicReceipt,
  refuse,
  compositionEndOnClockOf,
  type MutationContext,
  type MutationVerb,
  isFileChanged,
  refusal,
} from "./a2Shared.js";

export async function runIds(args: Record<string, unknown>): Promise<void> {
  const project = resolveProject(typeof args.dir === "string" ? args.dir : undefined);
  const json = args.json === true;
  ensureDOMParser();
  const beforeTimeline = await describeProject(project.indexPath);
  const files = [...new Set(["index.html", ...allRows(beforeTimeline).map((row) => row.file)])];
  const inputs = files.flatMap((file) => {
    const before = readFileSync(join(project.dir, file), "utf-8");
    const after = ensureHfIds(before);
    return after === before
      ? []
      : [
          {
            sourceFile: file,
            absPath: join(project.dir, file),
            before,
            after,
            expectedVersion: fileContentVersion(before),
          },
        ];
  });
  let receipts: AppliedFileMutation[] = [];
  try {
    if (inputs.length > 0) receipts = await applyAsCommand(project.dir, "ids", inputs);
  } catch (error) {
    if (isFileChanged(error))
      return refusal(error.message, "re-run hyperframes timeline ids", json);
    throw error;
  }
  const afterTimeline = await describeProject(project.indexPath);
  const result = {
    ok: true,
    receipt: receipts.map((receipt) => publicReceipt(receipt)),
    file: files,
    before: allRows(beforeTimeline),
    after: allRows(afterTimeline),
    diff: "",
    warnings: [],
  };
  if (json) console.log(JSON.stringify(withMeta(result), null, 2));
  else console.log(`ids: stamped ${receipts.length} file${receipts.length === 1 ? "" : "s"}`);
}
type SettledClip = { verb: MutationVerb; ref: string };
type ApplyEditResult =
  | { ok: true; file: string; after: string; settled?: SettledClip; warnings?: string[] }
  | { ok: false; reason: string; fix: string };

const PLAN_VERBS = new Set<MutationVerb>(["move", "trim", "split", "delete", "set", "duplicate"]);

type PreparedPlanEdit = {
  ok: true;
  edit: Record<string, unknown>;
  row: TimelineRow;
  before: string;
  resolved: Extract<ReturnType<typeof resolveRef>, { ok: true }>;
};

function preparePlanEdit(
  edit: unknown,
  timeline: ProjectTimeline,
  sourceByFile: Map<string, string>,
): PreparedPlanEdit | { ok: false; reason: string; fix: string } {
  if (!isRecord(edit) || typeof edit.verb !== "string" || typeof edit.ref !== "string") {
    return {
      ok: false,
      reason: "each edit needs a verb and ref",
      fix: "pass {verb, ref, ...} objects",
    };
  }
  if (!PLAN_VERBS.has(edit.verb as MutationVerb)) {
    return {
      ok: false,
      reason: `unsupported edit verb ${edit.verb}`,
      fix: "use move, trim, split, delete, set, or duplicate",
    };
  }
  const fields = FIELDS_READ_BY_VERB[edit.verb as MutationVerb];
  const unused = Object.keys(edit).find(
    (key) => key !== "verb" && key !== "ref" && !fields.includes(key),
  );
  if (unused) {
    return {
      ok: false,
      reason: `${edit.verb} does not use ${unused}`,
      fix: `remove ${unused}; ${edit.verb} takes ${fields.join(", ")}`,
    };
  }
  const values = Object.fromEntries(
    Object.entries(edit).map(([key, value]) => [
      key,
      typeof value === "number" ? String(value) : value,
    ]),
  );
  const unreadable = Object.keys(values).find(
    (key) => key !== "overwrite" && typeof values[key] !== "string",
  );
  if (unreadable) {
    return {
      ok: false,
      reason: `${unreadable} is not text or a number`,
      fix: `pass ${unreadable} as text or a number, or leave it out`,
    };
  }
  const resolved = resolveRef(timeline, edit.ref);
  if (!resolved.ok) return resolved;
  const before = sourceByFile.get(resolved.row.file);
  return before === undefined
    ? { ok: false, reason: `${resolved.row.file} was not found`, fix: "choose an existing clip" }
    : { ok: true, edit: values, row: resolved.row, before, resolved };
}

function planEditContext(
  prepared: PreparedPlanEdit,
  timeline: ProjectTimeline,
  project: ReturnType<typeof resolveProject>,
): MutationContext {
  const { edit: planEdit, row, before, resolved } = prepared;
  const duration = compositionEndOnClockOf(timeline, row);
  return {
    ref: planEdit.ref as string,
    row,
    before,
    resolved,
    parseTime: (expression) =>
      parseTimeExpression(expression, {
        row,
        duration,
        fps: fpsFor(project.indexPath),
        resolveAnchor: (anchorRef) => {
          const anchor = resolveRef(timeline, anchorRef);
          return anchor.ok ? anchor.row : undefined;
        },
      }),
    duration,
  };
}

function applyPlanEdit(
  edit: unknown,
  timeline: ProjectTimeline,
  project: ReturnType<typeof resolveProject>,
  sourceByFile: Map<string, string>,
): ApplyEditResult {
  const prepared = preparePlanEdit(edit, timeline, sourceByFile);
  if (!prepared.ok) return prepared;
  const { edit: planEdit, row } = prepared;
  const verb = planEdit.verb as MutationVerb;
  const context = planEditContext(prepared, timeline, project);
  const decision = decideMutation(verb, context, { ...planEdit, _: [planEdit.ref] });
  if (!decision.ok) return { ok: false, reason: decision.reason, fix: decision.fix };
  const movesClip = verb === "move" || verb === "trim";
  const conflict = mutationConflict(
    verb as MutationVerb,
    planEdit.overwrite === true || movesClip,
    row,
    timeline,
    decision.nextStart,
    decision.nextDuration,
  );
  if (conflict) return { ok: false, reason: conflict.reason, fix: conflict.fix };
  const settled = movesClip && planEdit.overwrite !== true ? { verb, ref: row.ref } : undefined;
  return {
    ok: true,
    file: row.file,
    after: decision.after,
    settled,
    warnings: decision.warnings,
  };
}

function overlapAtEnd(
  settled: SettledClip[],
  timeline: ProjectTimeline,
): { reason: string; fix: string } | null {
  for (const { verb, ref } of settled) {
    const found = resolveRef(timeline, ref);
    if (!found.ok) continue;
    const { row } = found;
    const conflict = mutationConflict(verb, false, row, timeline, row.start, row.duration);
    if (conflict) return conflict;
  }
  return null;
}

type EditPlan = { ok: true; edits: unknown[] } | { ok: false; reason: string; fix: string };

export function readEditPlan(file: string): EditPlan {
  const raw = file === "-" ? readJsonStdinText() : readJsonFileText(file);
  try {
    const edits: unknown = JSON.parse(raw);
    return Array.isArray(edits)
      ? { ok: true, edits }
      : { ok: false, reason: "edit plan must be a JSON array", fix: "pass a JSON array of edits" };
  } catch {
    return { ok: false, reason: "edit plan is not valid JSON", fix: "pass a JSON array of edits" };
  }
}

function readPlanSources(
  timeline: ProjectTimeline,
  project: ReturnType<typeof resolveProject>,
): { sourceByFile: Map<string, string>; beforeByFile: Map<string, string> } {
  const sourceByFile = new Map<string, string>();
  const beforeByFile = new Map<string, string>();
  for (const fileName of new Set(allRows(timeline).map((row) => row.file))) {
    const source = readFileSync(join(project.dir, fileName), "utf-8");
    sourceByFile.set(fileName, source);
    beforeByFile.set(fileName, source);
  }
  return { sourceByFile, beforeByFile };
}

async function applyPlanEdits(
  edits: unknown[],
  timeline: ProjectTimeline,
  project: ReturnType<typeof resolveProject>,
  sourceByFile: Map<string, string>,
): Promise<{ ok: true; warnings: string[] } | { ok: false; reason: string; fix: string }> {
  const settled: SettledClip[] = [];
  const warnings: string[] = [];
  for (const edit of edits) {
    const result = applyPlanEdit(edit, timeline, project, sourceByFile);
    if (!result.ok) return result;
    if (result.settled) settled.push(result.settled);
    if (result.warnings) warnings.push(...result.warnings);
    sourceByFile.set(result.file, result.after);
    timeline = await describeProject(project.indexPath, undefined, sourceByFile);
  }
  const conflict = overlapAtEnd(settled, timeline);
  return conflict ? { ok: false, ...conflict } : { ok: true, warnings };
}

export async function runApply(args: Record<string, unknown>): Promise<void> {
  const project = resolveProject(typeof args.dir === "string" ? args.dir : undefined);
  const json = args.json === true;
  const plan = args.plan === true;
  const file = typeof args.file === "string" ? args.file : positional(args)[1];
  if (!file)
    return refuse(
      "timeline apply",
      { reason: "an edit plan is required", fix: "pass an edits.json path or -" },
      json,
    );
  const planInput = readEditPlan(file);
  if (!planInput.ok) return refuse("timeline apply", planInput, json);
  ensureDOMParser();
  const timeline = await describeProject(project.indexPath);
  const { sourceByFile, beforeByFile } = readPlanSources(timeline, project);
  const editsResult = await applyPlanEdits(planInput.edits, timeline, project, sourceByFile);
  if (!editsResult.ok) return refuse("timeline apply", editsResult, json);
  const inputs = [...sourceByFile].flatMap(([fileName, after]) => {
    const before = beforeByFile.get(fileName)!;
    return after === before
      ? []
      : [
          {
            sourceFile: fileName,
            absPath: join(project.dir, fileName),
            before,
            after,
            expectedVersion: fileContentVersion(before),
          },
        ];
  });
  const afterTimeline = await describeProject(project.indexPath, undefined, sourceByFile);
  const result = {
    ok: true,
    planned: plan,
    receipt: null as unknown,
    file: inputs.map((input) => input.sourceFile),
    before: allRows(timeline),
    after: allRows(afterTimeline),
    diff: inputs
      .map((input) => diff(input.before, input.after))
      .filter(Boolean)
      .join("\n"),
    warnings: editsResult.warnings,
  };
  if (!plan) {
    const receipts = inputs.length > 0 ? await applyAsCommand(project.dir, "apply", inputs) : [];
    result.receipt = receipts.map((receipt) => publicReceipt(receipt));
  }
  if (json) console.log(JSON.stringify(withMeta(result), null, 2));
  else {
    console.log(
      `${plan ? "planned" : "applied"} ${inputs.length} file${inputs.length === 1 ? "" : "s"}`,
    );
    printApplyWarnings(result.warnings);
  }
}

function printApplyWarnings(warnings: readonly string[]): void {
  for (const warning of warnings) console.log(`warning: ${terminalText(warning)}`);
}

function applyAsCommand(
  projectDir: string,
  verb: string,
  inputs: Parameters<typeof applyFileMutations>[1],
): Promise<AppliedFileMutation[]> {
  return withCliWrites(projectDir, `timeline ${verb}`, () =>
    applyFileMutations(projectDir, inputs),
  );
}

type UndoReceipt = { file: string; version: string; backupPath: string };

function isUndoReceipt(value: unknown): value is UndoReceipt {
  return (
    isRecord(value) &&
    typeof value.file === "string" &&
    typeof value.version === "string" &&
    typeof value.backupPath === "string"
  );
}

type UndoInput =
  | { ok: true; receipts: UndoReceipt[]; batch: boolean }
  | { ok: false; reason: string; fix: string };

function readUndoInput(input: string): UndoInput {
  let raw: string;
  try {
    raw = readJsonFileText(input);
  } catch {
    raw = input;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      ok: false,
      reason: "undo receipt is not valid JSON",
      fix: "pass the applied JSON receipt",
    };
  }
  const value = isRecord(parsed) && "receipt" in parsed ? parsed.receipt : parsed;
  const values: unknown[] = Array.isArray(value) ? value : [value];
  if (!values.every(isUndoReceipt)) {
    return {
      ok: false,
      reason: "undo receipt is missing file, version, or backupPath",
      fix: "pass an applied timeline receipt",
    };
  }
  return { ok: true, receipts: values, batch: Array.isArray(value) };
}

class UndoPathRefused extends Error {}

function undoTarget(projectDir: string, file: string): string {
  const target = pinWritableWithinProject(projectDir, file);
  if (!target)
    throw new UndoPathRefused(
      `undo receipt names a file timeline commands do not edit: ${terminalText(file)}`,
    );
  return target;
}

function undoBackup(projectDir: string, backupPath: string): string {
  const [folder, journal, name, ...rest] = backupPath.split(/[\\/]/);
  const inJournal =
    folder === ".hyperframes" &&
    journal === "backup" &&
    !!name &&
    name !== ".." &&
    rest.length === 0;
  if (!inJournal)
    throw new UndoPathRefused(
      `undo backup is not in .hyperframes/backup: ${terminalText(backupPath)}`,
    );
  return join(projectDir, folder, journal, name);
}

async function readUndoBackup(projectDir: string, backup: string): Promise<string> {
  const bytes = await readProjectCacheFileAsync(projectDir, backup, Number.POSITIVE_INFINITY);
  if (bytes) return bytes.toString("utf-8");
  lstatSync(backup);
  throw new UndoPathRefused(
    `undo backup is not a plain file: ${terminalText(relative(projectDir, backup).split("\\").join("/"))}`,
  );
}

function refuseUndoError(error: unknown, projectDir: string, json: boolean): void {
  if (error instanceof UndoPathRefused)
    return refuse(
      "timeline undo",
      { reason: error.message, fix: "pass a receipt a timeline command printed for this project" },
      json,
    );
  if (isRecord(error) && error.code === "ENOENT" && typeof error.path === "string")
    return refuse(
      "timeline undo",
      {
        reason: `undo file is missing: ${relative(projectDir, error.path).split("\\").join("/")}`,
        fix: "restore the missing target or backup file before retrying undo",
      },
      json,
    );
  if (isFileChanged(error))
    return refusal(error.message, "read the latest timeline before retrying undo", json);
  throw error;
}

export async function runUndo(args: Record<string, unknown>): Promise<void> {
  const project = resolveProject(typeof args.dir === "string" ? args.dir : undefined, {
    requireIndex: false,
  });
  const json = args.json === true;
  const input = typeof args.receipt === "string" ? args.receipt : positional(args)[1];
  if (!input)
    return refuse(
      "timeline undo",
      { reason: "an undo receipt is required", fix: "pass the receipt JSON or its file" },
      json,
    );
  const undo = readUndoInput(input);
  if (!undo.ok) return refuse("timeline undo", undo, json);
  let receipts: AppliedFileMutation[];
  try {
    const paths = undo.receipts.map((receipt) => ({
      receipt,
      target: undoTarget(project.dir, receipt.file),
      backup: undoBackup(project.dir, receipt.backupPath),
    }));
    const inputs = [];
    for (const { receipt, target, backup } of paths)
      inputs.push({
        sourceFile: receipt.file,
        absPath: target,
        before: readFileSync(target, "utf-8"),
        after: await readUndoBackup(project.dir, backup),
        expectedVersion: receipt.version,
      });
    receipts = await applyAsCommand(project.dir, "undo", inputs);
  } catch (error) {
    return refuseUndoError(error, project.dir, json);
  }
  const result = {
    ok: true,
    receipt: receipts.map((receipt) => publicReceipt(receipt)),
    file: undo.batch ? undo.receipts.map((receipt) => receipt.file) : undo.receipts[0]!.file,
  };
  if (json) console.log(JSON.stringify(withMeta(result), null, 2));
  else
    console.log(
      undo.batch
        ? `undid ${receipts.length} file${receipts.length === 1 ? "" : "s"}`
        : `undid ${terminalText(undo.receipts[0]!.file)}`,
    );
}
