import { StudioFileConflictError, type StudioSaveDrainResult } from "./studioSaveDiagnostics";
import { isTypingTarget } from "@hyperframes/core/typing-target";
import { frameFactsChanged } from "../player/lib/frameFacts";
import { generateId } from "./generateId";

const STUDIO_FLUSH_PENDING_EDITS_EVENT = "hf-studio-flush-pending-edits";

interface StudioFlushPendingEditsDetail {
  promises: Array<Promise<unknown>>;
}

export type StudioPendingEditsDrainResult = StudioSaveDrainResult & { editIds: string[] };

export type StudioEditRevert = () => () => void;

interface PendingEdit {
  editId: string;
  revert: StudioEditRevert | null;
  landed: () => Promise<boolean>;
  redraws: Array<() => void>;
  showAgain: (() => void) | null;
  claimsAtBegin: number;
  order: number;
}

let lastOrder = 0;

export interface StudioEditInFlight {
  reverted: () => boolean;
  within: <T>(run: () => T) => T;
  drawUnlessUndone: (draw: () => void) => void;
  drawKeepingUndone: <T>(draw: () => T) => T;
  markSaved: () => void;
}

const pendingEdits = new Map<Promise<unknown>, PendingEdit>();
let historyClaims: () => number = () => 0;

export function setStudioPendingEditClaimClock(read: (() => number) | null): void {
  historyClaims = read ?? (() => 0);
}

let allSettled: (() => void) | null = null;

export function setStudioPendingEditsSettled(run: (() => void) | null): void {
  allSettled = run;
}
const NOT_SAVED = () => Promise.resolve(false);
let cancelWaitingPress: (() => boolean) | null = null;

export function setStudioWaitingPressCancel(cancel: (() => boolean) | null): void {
  cancelWaitingPress = cancel;
}

const heldKeys = new Map<() => void, number>();

export function offerUndoOfHeldKeys(cancel: () => void): number {
  heldKeys.set(cancel, ++lastOrder);
  return lastOrder;
}

export function withdrawUndoOfHeldKeys(cancel: () => void): void {
  heldKeys.delete(cancel);
}

export function cancelNewestStudioWaitingPress(): boolean {
  if (cancelWaitingPress?.()) return true;
  const [cancel, order] = [...heldKeys].reduce((a, b) => (b[1] > a[1] ? b : a), [null, 0] as [
    (() => void) | null,
    number,
  ]);
  const isNewerCanvasMove = (edit: PendingEdit) => edit.revert !== null && edit.order > order;
  if (!cancel || [...pendingEdits.values()].some(isNewerCanvasMove)) return false;
  cancel();
  return true;
}
let adopting: StudioEditInFlight | null = null;
let editing: string | null = null;

export function adoptingStudioPendingEdit(): StudioEditInFlight | null {
  return adopting;
}

export type StudioEditIds = [string, ...string[]];

export function currentStudioEditIds(): StudioEditIds | null {
  return editing ? [editing] : null;
}

export function openingStudioEdit<Args extends unknown[], R>(
  run: (editIds: StudioEditIds, ...args: Args) => R,
): (...args: Args) => R {
  return (...args) => openStudioEdit((editIds) => run(editIds, ...args));
}

export function inCapturedStudioEdit<Args extends unknown[], R>(
  run: (...args: Args) => R,
): (...args: Args) => R {
  const editIds = currentStudioEditIds();
  return (...args) => (editIds ? runInEdit(editIds[0], () => run(...args)) : run(...args));
}

export function inStudioEdit<T>(editIds: StudioEditIds, run: () => T): T {
  return asEdit(editIds[0], run);
}

function asEdit<T>(editId: string, run: () => T): T {
  const outer = editing;
  editing = editId;
  try {
    return run();
  } finally {
    editing = outer;
  }
}

function waitForPostBlurEffects(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const putBack = new WeakSet<object>();

export const studioEditPutBack = (error: unknown): boolean =>
  typeof error === "object" && error !== null && putBack.has(error);

function focusedField(): HTMLElement | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !isTypingTarget(active)) return null;
  return active === settledField || active.closest("[data-holds-no-edit]") ? null : active;
}

let settledField: HTMLElement | null = null;

function settleUntilTouched(field: HTMLElement): void {
  settledField = field;
  const listening = new AbortController();
  const touched = () => {
    settledField = null;
    listening.abort();
  };
  for (const type of ["input", "keydown", "wheel", "blur"])
    field.addEventListener(type, touched, { passive: true, signal: listening.signal });
}

const hostHasFocus = () => window.parent !== window && !document.hasFocus();

function focusKeeper(field: HTMLElement): () => void {
  const text = "selectionStart" in field ? (field as HTMLInputElement) : null;
  const [start, end] = [text?.selectionStart ?? null, text?.selectionEnd ?? null];
  return () => {
    const { activeElement, body } = document;
    if ((activeElement !== null && activeElement !== body) || hostHasFocus()) return;
    field.focus({ preventScroll: true });
    if (start !== null) text?.setSelectionRange(start, end);
    if (document.activeElement === field) settleUntilTouched(field);
  };
}

export function hasStudioPendingEdits(): boolean {
  return pendingEdits.size > 0 || focusedField() !== null;
}

const shownRestores = new Set<Promise<void>>();

export function beginStudioShownRestore(): () => void {
  let end = () => {};
  const landed = new Promise<void>((resolve) => (end = resolve));
  shownRestores.add(landed);
  markEditsSavingOnPage();
  void landed.then(() => {
    shownRestores.delete(landed);
    markEditsSavingOnPage();
  });
  return end;
}

const startingEdits = new Set<Promise<void>>();

export function holdDrainsUntilEditStarts(): () => void {
  let end = () => {};
  const started = new Promise<void>((resolve) => (end = resolve));
  startingEdits.add(started);
  return () => {
    startingEdits.delete(started);
    end();
  };
}

async function heldEditsStarted(): Promise<void> {
  while (startingEdits.size) await Promise.all(startingEdits);
}

export function isStudioEditSaving(): boolean {
  return pendingEdits.size > 0 || shownRestores.size > 0;
}

function markEditsSavingOnPage(): void {
  frameFactsChanged("save");
  globalThis.document?.documentElement.toggleAttribute(
    "data-studio-edits-saving",
    isStudioEditSaving(),
  );
}

export function afterStudioPendingEdits(run: () => void): () => void {
  let waiting = true;
  const check = () => {
    if (!waiting) return;
    if (isStudioEditSaving()) {
      void Promise.allSettled([...pendingEdits.keys(), ...shownRestores]).then(check);
      return;
    }
    waiting = false;
    run();
  };
  check();
  return () => {
    waiting = false;
  };
}

export const SAVE_HOLD_MAX_MS = 5_000;
const uploadingEdits = new Set<string>();

export async function whileUploading<T>(upload: () => Promise<T>): Promise<T> {
  const editId = editing;
  if (!editId) return upload();
  uploadingEdits.add(editId);
  try {
    return await upload();
  } finally {
    uploadingEdits.delete(editId);
  }
}

function filmSavesUnderWay(withRestores: boolean): Promise<unknown>[] {
  const saves = [...pendingEdits].filter(([, { editId }]) => !uploadingEdits.has(editId));
  return [...saves.map(([save]) => save), ...(withRestores ? shownRestores : [])];
}

export function saveHold(
  spent: { current: number | null },
  gen: number,
  fileWritten: boolean,
): ((retry: () => void) => () => void) | null {
  if (spent.current === gen || filmSavesUnderWay(fileWritten).length === 0) return null;
  return (retry) => {
    let waiting = true;
    const stop = () => {
      waiting = false;
      clearTimeout(timer);
    };
    const timer = setTimeout(() => {
      stop();
      spent.current = gen;
      retry();
    }, SAVE_HOLD_MAX_MS);
    const check = () => {
      if (!waiting) return;
      const saves = filmSavesUnderWay(fileWritten);
      if (saves.length > 0) return void Promise.allSettled(saves).then(check);
      stop();
      retry();
    };
    check();
    return stop;
  };
}

function trackStudioPendingEdit(result: Promise<unknown> | unknown): Promise<unknown> | undefined {
  return register(result, editing ?? generateId());
}

function register(result: unknown, editId: string): Promise<unknown> | undefined {
  if (!result) return undefined;
  const promise = Promise.resolve(result);
  if (adopting || pendingEdits.has(promise)) return promise;
  pendingEdits.set(promise, {
    editId,
    revert: null,
    landed: NOT_SAVED,
    redraws: [],
    showAgain: null,
    claimsAtBegin: historyClaims(),
    order: ++lastOrder,
  });
  markEditsSavingOnPage();
  const done = () => {
    pendingEdits.delete(promise);
    markEditsSavingOnPage();
    if (!pendingEdits.size) allSettled?.();
  };
  promise.then(done, done);
  return promise;
}

function runInEdit<T>(editId: string, run: () => T): T {
  const result = asEdit(editId, run);
  if (result instanceof Promise) register(result, editId);
  return result;
}

export function openStudioEdit<T>(run: (editIds: StudioEditIds) => T): T {
  const editId = editing ?? generateId();
  return runInEdit(editId, () => run([editId]));
}

export function startStudioPendingEdit(
  start: (editIds: StudioEditIds) => unknown,
): Promise<unknown> | undefined {
  const editId = editing ?? generateId();
  return register(
    asEdit(editId, () => start([editId])),
    editId,
  );
}

function startEdit(start: () => unknown): Promise<unknown> | undefined {
  if (adopting) return trackStudioPendingEdit(start());
  const editId = generateId();
  return register(asEdit(editId, start), editId);
}

let committingHeldEdits = false;

export function committingStudioPendingEdits(): boolean {
  return committingHeldEdits;
}

function dispatchFlush(detail: StudioFlushPendingEditsDetail): void {
  const previous = committingHeldEdits;
  committingHeldEdits = true;
  try {
    window.dispatchEvent(
      new CustomEvent<StudioFlushPendingEditsDetail>(STUDIO_FLUSH_PENDING_EDITS_EVENT, { detail }),
    );
  } finally {
    committingHeldEdits = previous;
  }
}

let flushedSavesStillWriting: Promise<unknown> | null = null;

function commitOlderDebouncedEdits(): void {
  if (typeof window === "undefined" || adopting) return;
  const detail: StudioFlushPendingEditsDetail = { promises: [] };
  dispatchFlush(detail);
  if (!detail.promises.length) return;
  const saves = Promise.allSettled([flushedSavesStillWriting, ...detail.promises]);
  flushedSavesStillWriting = saves;
  void saves.then(() => {
    if (flushedSavesStillWriting === saves) flushedSavesStillWriting = null;
  });
}

function afterOlderSaves<T>(run: () => T): Promise<T> | null {
  return flushedSavesStillWriting && flushedSavesStillWriting.then(run);
}

export function trackedStudioEdit<Args extends unknown[], R>(
  edit: (...args: Args) => R,
  { afterOlderSaves: waits = false } = {},
): (...args: Args) => R {
  return (...args) => {
    commitOlderDebouncedEdits();
    if (adopting) return edit(...args);
    const editId = editing ?? generateId();
    const run = () => asEdit(editId, () => edit(...args));
    const deferred = waits ? afterOlderSaves(run) : null;
    if (deferred) return register(deferred, editId) as R;
    const result = run();
    if (result instanceof Promise) register(result, editId);
    return result;
  };
}

export function openTrackedStudioEdit<T>(run: (editIds: StudioEditIds) => T): T {
  commitOlderDebouncedEdits();
  return openStudioEdit(run);
}

export function beginStudioPendingEdit(revert: StudioEditRevert | null) {
  commitOlderDebouncedEdits();
  return openPendingEdit(revert);
}

export function holdStudioPendingEdit() {
  return openPendingEdit(null);
}

type ScreenPutBack = boolean;

interface GestureOutcome {
  onSaved?: (result: unknown) => void;
  onRefused: (error: unknown) => ScreenPutBack;
  onEnd?: () => void;
}

function openPendingEdit(revert: StudioEditRevert | null) {
  let settle!: (saved?: Promise<unknown>) => void;
  const promise = trackStudioPendingEdit(new Promise<unknown>((resolve) => (settle = resolve)))!;
  const entry = pendingEdits.get(promise)!;
  entry.revert = revert;
  let landed = Promise.resolve(false);
  let saved = false;
  entry.landed = () => landed;
  const inFlight: StudioEditInFlight = {
    reverted: () => entry.revert === null && revert !== null,
    within(run) {
      const outer = adopting;
      adopting = inFlight;
      try {
        return asEdit(entry.editId, run);
      } finally {
        adopting = outer;
      }
    },
    drawUnlessUndone(draw) {
      if (inFlight.reverted()) entry.redraws.push(draw);
      else draw();
    },
    drawKeepingUndone(draw) {
      if (!inFlight.reverted()) return draw();
      entry.showAgain?.();
      try {
        return draw();
      } finally {
        entry.showAgain = revert!();
      }
    },
    markSaved: () => void (saved = true),
  };
  // Only what `start` registers synchronously is adopted; a later write joins only through `within`.
  function adopt<T>(start: () => T): T {
    try {
      const deferred = afterOlderSaves(() => inFlight.within(start));
      const committed = (deferred ?? inFlight.within(start)) as T;
      landed = Promise.resolve(committed).then(
        () => true,
        () => saved,
      );
      return committed;
    } catch (error) {
      settle();
      throw error;
    }
  }
  function save(commit: () => unknown, { onSaved, onRefused, onEnd }: GestureOutcome) {
    const committed = adopt(commit);
    const run = async () => {
      try {
        const result = await committed;
        onSaved?.(result);
      } catch (error) {
        const restored = onRefused(error) && !saved;
        if (restored && typeof error === "object" && error !== null) putBack.add(error);
        throw error;
      } finally {
        onEnd?.();
      }
    };
    const outcome = run();
    settle(outcome);
    return outcome;
  }
  return {
    editIds: [entry.editId] as StudioEditIds,
    settle,
    reverted: inFlight.reverted,
    madeAt: (order: number) => void (entry.order = order),
    adopt,
    save,
  };
}

export function paintBackNewestStudioPendingEdit(): {
  showAgain: () => void;
  landed: () => Promise<boolean>;
  claimsAtBegin: number;
} | null {
  const entries = [...pendingEdits.values()];
  const editId = entries.at(-1)?.editId;
  const newest = entries.findLast((entry) => entry.editId === editId && entry.revert);
  const revert = newest?.revert;
  if (!newest || !revert) return null;
  newest.revert = null;
  newest.showAgain = revert();
  return {
    showAgain: () => {
      newest.showAgain?.();
      for (const redraw of newest.redraws.splice(0)) redraw();
    },
    landed: newest.landed,
    claimsAtBegin: newest.claimsAtBegin,
  };
}

export function revertNewestStudioPendingEdit(): (() => void) | null {
  return paintBackNewestStudioPendingEdit()?.showAgain ?? null;
}

const openEdits = new Set<() => unknown>();

export function settleOnDrain(settle: () => unknown): () => void {
  openEdits.add(settle);
  return () => openEdits.delete(settle);
}

function countEdits(
  counted: Map<Promise<unknown>, string>,
  edits: (Promise<unknown> | undefined)[],
) {
  for (const edit of edits) {
    const editId = edit && pendingEdits.get(edit)?.editId;
    if (edit && editId) counted.set(edit, editId);
  }
}

export async function flushStudioPendingEdits({
  onlyCurrent = false,
} = {}): Promise<StudioPendingEditsDrainResult> {
  const callersEdit = editing;
  const othersPending = () => [...pendingEdits].filter(([, edit]) => edit.editId !== callersEdit);
  const insideEdit = callersEdit !== null;
  const all = !onlyCurrent && !insideEdit;
  const counted = new Map(othersPending().map(([promise, edit]) => [promise, edit.editId]));
  if (all && startingEdits.size) {
    await heldEditsStarted();
    countEdits(counted, [...pendingEdits.keys()]);
  }
  const active = focusedField();
  if (active) {
    const giveBackFocus = onlyCurrent ? null : focusKeeper(active);
    startEdit(() => void active.blur());
    // ponytail: keep blur commits, then cross one task so effects the blur runs can add their listener.
    await Promise.resolve();
    await waitForPostBlurEffects();
    giveBackFocus?.();
    if (!insideEdit) {
      for (const [promise, edit] of othersPending()) counted.set(promise, edit.editId);
    }
  }
  const started = [...openEdits].map((settle) => startEdit(settle));
  const detail: StudioFlushPendingEditsDetail = { promises: [] };
  dispatchFlush(detail);
  countEdits(counted, [...started, ...detail.promises]);
  const named = new Set(counted.values());
  for (const [promise, edit] of othersPending()) {
    if (named.has(edit.editId)) counted.set(promise, edit.editId);
  }
  const waiting = () =>
    othersPending()
      .map(([promise]) => promise)
      .filter((promise) => !(onlyCurrent || insideEdit) || counted.has(promise));
  const drained = await drainEdits([...detail.promises, ...counted.keys()], waiting, [...named]);
  return all ? flushedWithLaterStarts(drained) : drained;
}

async function flushedWithLaterStarts(
  drained: StudioPendingEditsDrainResult,
): Promise<StudioPendingEditsDrainResult> {
  const begun = startingEdits.size + pendingEdits.size;
  const unsaved = drained.status !== "clean" && !studioEditPutBack(drained.error);
  if (unsaved || !begun) return drained;
  const later = await flushStudioPendingEdits();
  if (later.status === "clean" && drained.status !== "clean") return drained;
  return { ...later, editIds: [...drained.editIds, ...later.editIds] };
}

async function drainEdits(
  initial: Promise<unknown>[],
  waiting: () => Promise<unknown>[],
  flushed: string[],
): Promise<StudioPendingEditsDrainResult> {
  const failures: unknown[] = [];
  let promises = [...new Set([...initial, ...waiting()])];
  while (promises.length > 0) {
    for (const result of await Promise.allSettled(promises))
      if (result.status === "rejected") failures.push(result.reason);
    promises = waiting();
  }
  if (!failures.length) return { status: "clean", editIds: flushed };
  const unsaved = failures.filter((error) => !studioEditPutBack(error));
  const conflict = unsaved.find((error) => error instanceof StudioFileConflictError);
  if (conflict) return { status: "conflict", error: conflict, editIds: flushed };
  return { status: "failed", error: (unsaved.length ? unsaved : failures)[0], editIds: flushed };
}

export function addStudioPendingEditFlushListener(
  handler: () => Promise<unknown> | unknown,
): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<StudioFlushPendingEditsDetail>).detail;
    if (!detail?.promises) return;
    const promise = startEdit(handler);
    if (promise) detail.promises.push(promise);
  };
  window.addEventListener(STUDIO_FLUSH_PENDING_EDITS_EVENT, listener);
  return () => window.removeEventListener(STUDIO_FLUSH_PENDING_EDITS_EVENT, listener);
}
