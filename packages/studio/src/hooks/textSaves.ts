import type { DomEditSelection, DomEditTextField } from "../components/editor/domEditingTypes";
import type { TextWriteClaim, TextWriteOrder } from "./domEditCommitRunner";
import { EDITING_REQUEST_TIMEOUT_MS } from "@hyperframes/core/runtime/editing-port";
import { previewChangesOutsideTextSaves } from "../player/previewReloading";

let lastOrder = 0;
/** Numbers a text save when the user asks for it, so the newest request wins for its target. */
export const nextTextSaveOrder = (): number => ++lastOrder;

const requested = new WeakMap<object, number>();
/** Tags a save with its number, taken now (at the request) unless one was taken earlier. */
export function orderedSave<T extends object>(save: T, order = nextTextSaveOrder()): T {
  requested.set(save, order);
  return save;
}
export const requestedOrder = (save: object): number | undefined => requested.get(save);

export interface LandedText {
  number: number;
  markup: string;
  changes: number;
}

/** Per file target: the newest text save that reached the file, and how many writes to it are running. */
export interface TextTargets {
  landed: Map<string, LandedText>;
  writing: Map<string, number>;
}

const targetOf = new WeakMap<HTMLElement, { targets: TextTargets; key: string }>();

export function rememberTextTarget(element: HTMLElement, targets: TextTargets, key: string): void {
  targetOf.set(element, { targets, key });
}

/** What the file holds for a target, if a save reached it since the preview last changed. */
export function savedTextIn(targets: TextTargets, key: string): string | undefined {
  const last = targets.landed.get(key);
  return last?.changes === previewChangesOutsideTextSaves() ? last.markup : undefined;
}

export function landedTextFor(element: HTMLElement): string | undefined {
  const target = targetOf.get(element);
  return target && savedTextIn(target.targets, target.key);
}

const savedFields = new WeakMap<DomEditSelection, { markup: string; fields: DomEditTextField[] }>();

export function landedFields(
  claim: TextWriteClaim,
  snapshot: DomEditSelection,
  fields: DomEditTextField[],
  markup: string,
) {
  claim.landed(markup);
  savedFields.set(snapshot, { markup, fields });
}

export function needsTextReread(claim: TextWriteClaim, snapshot: DomEditSelection) {
  return claim.followed() || savedFields.has(snapshot);
}

export function selectionWithSavedKeys(
  snapshot: DomEditSelection,
  fresh: DomEditSelection | null,
  fieldKey?: string,
): DomEditSelection | null {
  const saved = savedFields.get(snapshot);
  if (!fresh)
    return !saved && snapshot.textFields.every((field) => field.source === "self")
      ? snapshot
      : null;
  if (fresh.element !== snapshot.element) return null;
  if (!saved) return canReuseKeys(snapshot.textFields, fresh.textFields, fieldKey) ? fresh : null;
  if (saved.markup !== landedTextFor(snapshot.element)) return null;

  const textFields = restoreFieldKeys(saved.fields, fresh.textFields);
  return textFields && { ...fresh, textFields };
}

function sameLayer(prior: DomEditTextField, field?: DomEditTextField) {
  return (
    field?.key === prior.key &&
    field.tagName === prior.tagName &&
    field.untouched === prior.untouched
  );
}

// A sibling can be added or rolled back while a queued edit still targets the same named child.
function canReuseKeys(before: DomEditTextField[], after: DomEditTextField[], fieldKey?: string) {
  const index = before.findIndex((field) => field.key === fieldKey);
  const target = before[index];
  if (target?.untouched) return sameLayer(target, after[index]);
  return before.length === after.length && before.every((field, i) => sameLayer(field, after[i]));
}

function restoreFieldKeys(saved: DomEditTextField[], fresh: DomEditTextField[]) {
  const textFields: DomEditTextField[] = [];
  for (const field of fresh) {
    const previous = saved[textFields.length];
    if (!previous) return null;
    if (previous.source === "text-node") {
      if (!splitJoinedText(field, saved, textFields)) return null;
      continue;
    }
    if (previous.tagName !== field.tagName || previous.value !== field.value) return null;
    textFields.push({ ...field, key: previous.key });
  }
  return textFields.length === saved.length ? textFields : null;
}

// Removing a span can join the following span's separator to the preceding text node.
function joinedSeparator(rest: string, part: DomEditTextField, next?: DomEditTextField) {
  if (!rest || rest.trim()) return "";
  return rest === (part.unlistedAfter ?? "") + (next?.unlistedBefore ?? "") ? rest : "";
}

function trailingMarkup(separator: string, after?: string) {
  return separator ? separator + (after ?? "") : after;
}

function splitJoinedText(
  field: DomEditTextField,
  saved: DomEditTextField[],
  result: DomEditTextField[],
) {
  if (field.source === "child") return false;
  let start = 0;
  do {
    const part = saved[result.length];
    if (part?.source !== "text-node" || !field.value.startsWith(part.value, start)) return false;
    const boundary = start + part.value.length;
    const separator = joinedSeparator(field.value.slice(boundary), part, saved[result.length + 1]);
    const end = boundary + separator.length;
    result.push({
      ...part,
      unlistedBefore: start === 0 ? field.unlistedBefore : undefined,
      unlistedAfter:
        end === field.value.length ? trailingMarkup(separator, field.unlistedAfter) : undefined,
    });
    start = end;
  } while (start < field.value.length);
  return true;
}

export function isTextTargetWriting(element: HTMLElement): boolean {
  const target = targetOf.get(element);
  return (target?.targets.writing.get(target.key) ?? 0) > 0;
}

const queuedOn = new WeakMap<HTMLElement, Promise<unknown>>();

/** Holds a text save of `element` from its request until it settles; an edit opening on it waits for it. */
export function queueTextSave<T>(element: HTMLElement, saving: Promise<T>): Promise<T> {
  const all = Promise.allSettled([queuedOn.get(element), saving]);
  queuedOn.set(element, all);
  void all.then(() => queuedOn.get(element) === all && queuedOn.delete(element));
  return saving;
}

/** Resolves once the element's queued text saves settle, or after the frame's own request timeout. */
export function textSavesSettled(element: HTMLElement): Promise<void> | null {
  const queued = queuedOn.get(element);
  if (!queued) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    queued.then(() => {}),
    new Promise<void>((resolve) => (timer = setTimeout(resolve, EDITING_REQUEST_TIMEOUT_MS))),
  ]).finally(() => clearTimeout(timer));
}

/** A panel save is skipped only when a newer panel save targets the same field. */
export function fieldSave(newestOn: Map<string, number>, field: string, number: number) {
  let skipped = false;
  const newest = () => newestOn.get(field) === number;
  return {
    shouldSave: () => newest() || !(skipped = true),
    landed: () => !skipped,
    done: () => void (newest() && newestOn.delete(field)),
  };
}

export type TextSaveBookkeeping = {
  text: TextWriteOrder;
  /** The newest panel save per element field: an older one on the same field is superseded, another field's is not. */
  newestFieldSave: Map<string, number>;
  styleVersions: Map<string, symbol>;
};
