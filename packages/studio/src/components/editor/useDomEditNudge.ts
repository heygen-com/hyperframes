import { isModalDialogOpen } from "../../utils/modalDialog";
import { trackPreviewEditResult } from "../../utils/previewFeatureUsage";
/**
 * Canvas arrow-key nudge for DomEditOverlay: arrows move the selected
 * element(s) 1 composition px, Shift = 10. Each keypress previews through the
 * same GSAP/CSS channel as a drag draft, and the burst commits ONCE through
 * the same onPathOffsetCommit / onGroupPathOffsetCommit path a drag drop uses
 * — so a nudge burst is exactly a tiny drag: one source patch, one undo entry.
 */
import { useCallback, useEffect, useRef, type RefObject } from "react";
import { useMountEffect } from "../../hooks/useMountEffect";
import { ownsPlainKeys } from "@hyperframes/core/typing-target";
import { acquireCanvasNudgeKeys } from "../../utils/canvasNudgeGate";
import {
  addStudioPendingEditFlushListener,
  beginStudioPendingEdit,
  holdDrainsUntilEditStarts,
  offerUndoOfHeldKeys,
  withdrawUndoOfHeldKeys,
} from "../../utils/studioPendingEdits";
import { findElementForSelection, type DomEditSelection } from "./domEditing";
import { type GroupOverlayItem, type OverlayRect } from "./domEditOverlayGeometry";
import type {
  BlockedMoveState,
  DomEditGroupPathOffsetCommit,
  MoveCommitOptions,
  GestureState,
  GroupGestureState,
  WaitingPressState,
} from "./domEditOverlayGestures";
import {
  applyManualOffsetNudgeCommit,
  applyManualOffsetNudgeDraft,
  createManualOffsetDragMember,
  endManualOffsetDragMembers,
  restoreManualOffsetDragMembers,
  type ManualOffsetDragMember,
} from "./manualOffsetDrag";
import { manualOffsetMoveRevert } from "./gestureUndoRevert";
import { isStudioManualEditGestureCurrent, restoreStudioPathOffset } from "./manualEdits";
import {
  canCanvasNudgeTargets,
  CANVAS_NUDGE_COMMIT_DEBOUNCE_MS,
  resolveCanvasNudgeDelta,
} from "./domEditNudge";
import {
  groupSelectionsIdentityKey,
  resolveGroupNudgeTargets,
  resolveSingleNudgeTarget,
  selectionIdentityKey,
  type NudgeTarget,
  type NudgeTargets,
} from "./nudgeTargets";
import { previewFrameOpaque, samePreviewLoad } from "../../player/lib/previewChannel";
import {
  askShownGestureStarts,
  previewSettled,
  shownFromRead,
  UNANSWERED,
  unansweredMoveReason,
} from "./previewGestureStartRead";
import { checkReadAheadWithFrame, gestureStartReadAhead } from "./gestureStartReadAhead";
import {
  endPreviewDraft,
  frameDraftTranslate,
  noteFrameDrawnDraft,
  previewStandInHandle,
} from "./previewDrafts";
import type { RuntimeNudgeStep } from "./useSealedCanvasKeys";
import { onlyThisElement } from "./domEditSelectionRules";
import { usePlayerStore } from "../../player/store/playerStore";
import { isPreviewChanging, previewChangesOutsideTextSaves } from "../../player/previewReloading";

interface NudgeSession {
  members: ManualOffsetDragMember[];
  isGroup: boolean;
  /** Accumulated delta of the burst, in composition px. */
  accum: { x: number; y: number };
  step?: RuntimeNudgeStep;
  timer: ReturnType<typeof setTimeout> | null;
  edit: ReturnType<typeof beginStudioPendingEdit>;
}

/** Keys pressed before the burst can start: a sealed frame is read, a changing preview waited for. */
interface HeldStart {
  found: NudgeTargets;
  projectId: string | null;
  accum: { x: number; y: number };
  dropped: boolean;
  /** They wait for a running save: only Undo takes them back. */
  onSave: boolean;
  /** The selection moved on: the burst saves as soon as it starts. */
  left: boolean;
  release: () => void;
  offerUndo: () => void;
  step?: RuntimeNudgeStep;
  drawn?: { sameLoad: () => boolean; baseGsap: RuntimeNudgeStep["baseGsap"] };
}

export interface UseDomEditNudgeParams {
  selection: DomEditSelection | null;
  groupSelections: DomEditSelection[];
  allowCanvasMovement: boolean;
  iframeRef: RefObject<HTMLIFrameElement | null>;
  overlayRef: RefObject<HTMLDivElement | null>;
  activeCompositionPathRef: RefObject<string | null>;
  selectionRef: RefObject<DomEditSelection | null>;
  overlayRectRef: RefObject<OverlayRect | null>;
  groupOverlayItemsRef: RefObject<GroupOverlayItem[]>;
  gestureRef: RefObject<GestureState | null>;
  groupGestureRef: RefObject<GroupGestureState | null>;
  blockedMoveRef: RefObject<BlockedMoveState | null>;
  waitingPressRef: RefObject<WaitingPressState | null>;
  onManualDragStartRef: RefObject<(() => void) | undefined>;
  onBlockedMoveRef: RefObject<(selection: DomEditSelection, reason?: string) => void>;
  onPathOffsetCommitRef: RefObject<
    (
      s: DomEditSelection,
      n: { x: number; y: number },
      m?: MoveCommitOptions,
    ) => Promise<unknown> | void
  >;
  onGroupPathOffsetCommitRef: RefObject<
    (updates: DomEditGroupPathOffsetCommit[]) => Promise<unknown> | void
  >;
  onNudgeSavingChangeRef?: RefObject<((saving: boolean) => void) | undefined>;
}

/**
 * True when a keydown must not start/extend a nudge: canvas movement disabled,
 * a dialog is open, a pointer gesture owns or is about to own the element, or focus is in a field or a player.
 */
function shouldIgnoreNudgeKey(p: UseDomEditNudgeParams, event: KeyboardEvent): boolean {
  if (!p.allowCanvasMovement || event.defaultPrevented) return true;
  if (p.gestureRef.current || p.groupGestureRef.current || p.blockedMoveRef.current) return true;
  if (p.waitingPressRef.current) return true;
  return ownsPlainKeys(event.target) || isModalDialogOpen();
}

const handleOf = (element: HTMLElement, selection: DomEditSelection) =>
  previewStandInHandle(element) ?? selection.handle;

/** The frame drew this burst before Studio read its start: GSAP members start from the pre-draw x/y. */
function withPreDrawGsap(
  targets: NudgeTarget[],
  baseGsap: RuntimeNudgeStep["baseGsap"] | undefined,
): NudgeTarget[] {
  if (!baseGsap) return targets;
  return targets.map((target) => {
    const handle = handleOf(target.element, target.selection);
    const base = handle ? baseGsap[handle] : undefined;
    const { start } = target;
    if (!base || !start?.gsap) return target;
    return { ...target, start: { ...start, gsap: { ...start.gsap, x: base.x, y: base.y } } };
  });
}

/** The frame counts from zero again each time its keys are armed, not when Undo took keys back (`undone`). */
function addRuntimeStep(
  burst: Pick<NudgeSession, "accum" | "step">,
  step: RuntimeNudgeStep,
  undone: RuntimeNudgeStep | undefined,
): void {
  const { accum, step: last = undone } = burst;
  const counted = last?.revision === step.revision ? last : { totalDx: 0, totalDy: 0 };
  burst.accum = {
    x: accum.x + step.totalDx - counted.totalDx,
    y: accum.y + step.totalDy - counted.totalDy,
  };
  burst.step = step;
}

/** Takes back on the frame what it drew ahead for held keys. */
function restoreDrawnAhead({ found, drawn, step }: HeldStart): void {
  if (!drawn?.sameLoad()) return;
  for (const { element, selection } of found.targets) {
    const handle = handleOf(element, selection);
    noteFrameDrawnDraft(element, {}, handle ? step?.drafts[handle] : undefined);
    endPreviewDraft(element, "restore");
  }
}

function recordRuntimeDrafts(
  members: readonly ManualOffsetDragMember[],
  accum: { x: number; y: number },
  drafts: Record<string, number> | undefined,
): void {
  if (!drafts) return;
  for (const member of members) {
    const handle = handleOf(member.element, member.selection);
    const draftId = handle ? drafts[handle] : undefined;
    const offset = { x: member.initialOffset.x + accum.x, y: member.initialOffset.y + accum.y };
    noteFrameDrawnDraft(
      member.element,
      { translate: frameDraftTranslate(member, offset) },
      draftId,
    );
  }
}

export function useDomEditNudge(params: UseDomEditNudgeParams): {
  flushNudge: () => void;
  applyRuntimeNudge: (step: RuntimeNudgeStep) => void;
} {
  const sessionRef = useRef<NudgeSession | null>(null);
  const readingRef = useRef<HeldStart | null>(null);
  const undoneStepRef = useRef<RuntimeNudgeStep | undefined>(undefined);
  const paramsRef = useRef(params);
  paramsRef.current = params;

  const nudgedPlaces = (session: NudgeSession): DomEditGroupPathOffsetCommit[] => {
    try {
      return session.members.map((member) => ({
        selection: member.selection,
        next: applyManualOffsetNudgeCommit(member, session.accum),
        plainTranslate: member.plainTranslate,
      }));
    } catch (error) {
      session.edit.settle();
      throw error;
    }
  };

  // Commit the pending burst: one source write per burst = one undo entry.
  // Mirrors the drag's onPointerUp — same commit callbacks, same failure
  // restore, same member teardown.
  const commitSession = (): Promise<unknown> | undefined => {
    if (cancelSealedRead()) return undefined;
    const session = sessionRef.current;
    sessionRef.current = null;
    return session ? commit(session) : undefined;
  };
  const commit = (session: NudgeSession): Promise<unknown> => {
    if (session.timer) clearTimeout(session.timer);
    const p = paramsRef.current;
    const updates = nudgedPlaces(session);
    const saved = session.edit.save(
      () =>
        session.isGroup
          ? p.onGroupPathOffsetCommitRef.current(updates)
          : p.onPathOffsetCommitRef.current(updates[0].selection, updates[0].next, {
              plainTranslate: updates[0].plainTranslate,
            }),
      {
        onSaved: (result) => trackPreviewEditResult("nudge", "keyboard", result),
        onRefused: () => {
          const owned = session.members.filter(({ element, gestureToken }) =>
            isStudioManualEditGestureCurrent(element, gestureToken),
          );
          for (const member of owned)
            restoreStudioPathOffset(member.element, member.initialPathOffset);
          return owned.length === session.members.length;
        },
        onEnd: () => {
          endManualOffsetDragMembers(session.members);
          paramsRef.current.onNudgeSavingChangeRef?.current?.(false);
        },
      },
    );
    if (session.edit.reverted())
      for (const member of session.members)
        restoreStudioPathOffset(member.element, member.initialPathOffset);
    p.onNudgeSavingChangeRef?.current?.(true);
    return saved;
  };
  // Whatever flushes a burst still waiting on its frame (a drag, a selection change, another edit) owns the element
  // now: the keys are dropped, nothing was drawn yet, and the next arrow starts a fresh read on the current target.
  const cancelSealedRead = (): boolean => {
    const reading = readingRef.current;
    if (!reading || reading.onSave) return false;
    dropHeld(reading);
    return true;
  };
  const dropHeld = (held: HeldStart) => {
    held.dropped = true;
    held.release();
    if (readingRef.current === held) readingRef.current = null;
  };
  const leaveBurst = () => {
    const held = readingRef.current;
    if (!held?.onSave) return void commitSession();
    held.left = true;
    readingRef.current = null;
  };
  const commitSessionRef = useRef(commitSession);
  commitSessionRef.current = commitSession;
  const leaveBurstRef = useRef(leaveBurst);
  leaveBurstRef.current = leaveBurst;

  useEffect(() => {
    if (params.allowCanvasMovement) return;
    const held = readingRef.current;
    if (held) {
      dropHeld(held);
      restoreDrawnAhead(held);
    }
    if (!sessionRef.current) return;
    const session = sessionRef.current;
    sessionRef.current = null;
    if (session.timer) clearTimeout(session.timer);
    restoreManualOffsetDragMembers(session.members);
    endManualOffsetDragMembers(session.members);
    session.edit.settle();
  }, [params.allowCanvasMovement]);

  // Build drag members for the current target set — the same member snapshot a
  // pointer drag starts from (startGesture / startGroupDrag), so the nudge
  // commit converts offsets → GSAP x/y with identical math.
  const nudgeTargets = (): NudgeTargets | null => {
    const p = paramsRef.current;
    const groupItems = p.groupOverlayItemsRef.current;
    const isGroup = groupItems.length > 1 || p.groupSelections.length > 1;
    const targets = isGroup
      ? resolveGroupNudgeTargets(groupItems, p.groupSelections)
      : resolveSingleNudgeTarget(p.selectionRef.current, p.overlayRectRef.current);
    return targets && { targets, isGroup };
  };

  const beginSession = (
    found: NudgeTargets,
    repeat: boolean,
    baseGsap?: RuntimeNudgeStep["baseGsap"],
  ): NudgeSession | "refused" | null => {
    const p = paramsRef.current;
    const { isGroup } = found;
    const targets = withPreDrawGsap(found.targets, baseGsap);
    // Same side effect a drag start has (pauses preview playback).
    p.onManualDragStartRef.current?.();
    const members: ManualOffsetDragMember[] = [];
    for (const target of targets) {
      const result = createManualOffsetDragMember({ ...target, gesture: "nudge" });
      if (!result.ok) {
        restoreManualOffsetDragMembers(members);
        if (!repeat) p.onBlockedMoveRef.current(result.selection, result.reason);
        return "refused";
      }
      members.push(result.member);
    }
    if (members.length === 0) return null;
    const edit = beginStudioPendingEdit(manualOffsetMoveRevert(members));
    return { members, isGroup, accum: { x: 0, y: 0 }, timer: null, edit };
  };

  const startBurst = (session: NudgeSession) => {
    sessionRef.current = session;
    for (const member of session.members) applyManualOffsetNudgeDraft(member, session.accum);
    if (session.timer) clearTimeout(session.timer);
    session.timer = setTimeout(() => commitSessionRef.current(), CANVAS_NUDGE_COMMIT_DEBOUNCE_MS);
  };

  const startFromReadAhead = (
    iframe: HTMLIFrameElement,
    found: NudgeTargets,
    repeat: boolean,
    baseGsap?: RuntimeNudgeStep["baseGsap"],
  ): NudgeSession | "refused" | null => {
    if (isPreviewChanging()) return null;
    const p = paramsRef.current;
    const overlay = p.overlayRef.current;
    if (!overlay) return null;
    const selections = found.targets.map((target) => target.selection);
    const read = gestureStartReadAhead(p, iframe, selections, false);
    const shown = read && shownFromRead(read, iframe, overlay, selections);
    if (!read || typeof shown !== "object" || !shown) return null;
    checkReadAheadWithFrame(iframe, read);
    const targets = found.targets.map((target, i) => ({ ...target, ...shown.shown[i] }));
    return beginSession({ targets, isGroup: found.isGroup }, repeat, baseGsap);
  };

  const startHeldBurst = (found: NudgeTargets, held: HeldStart) => {
    // Beginning this edit flushes the ones before it; keys held since, for another element, came after it.
    const later = readingRef.current === held ? null : readingRef.current;
    readingRef.current = null;
    const drawn = held.drawn?.sameLoad() ? held.drawn : undefined;
    try {
      const session = beginSession(found, false, drawn?.baseGsap);
      if (session && session !== "refused") runHeldBurst(session, held, Boolean(drawn));
    } finally {
      readingRef.current = later;
      if (later) later.onSave = true;
    }
  };

  const runHeldBurst = (
    session: NudgeSession,
    { accum, step, left }: HeldStart,
    drawn: boolean,
  ) => {
    Object.assign(session, { accum, step });
    if (drawn) recordRuntimeDrafts(session.members, accum, step?.drafts);
    startBurst(session);
    if (left) void commitSession();
  };

  const askStarts = (iframe: HTMLIFrameElement, targets: NudgeTarget[]) => {
    const p = paramsRef.current;
    return askShownGestureStarts(
      iframe,
      p.overlayRef.current,
      p.activeCompositionPathRef.current,
      targets.map((target) => target.selection),
    ).catch(() => null);
  };

  const onShownPage = ({ targets, isGroup }: NudgeTargets): NudgeTargets | null => {
    const p = paramsRef.current;
    const doc = p.iframeRef.current?.contentDocument;
    const shown = targets.flatMap((target) => {
      if (!doc || (target.element.isConnected && target.element.ownerDocument === doc))
        return [target];
      const { selection } = target;
      const path = p.activeCompositionPathRef.current;
      const element = findElementForSelection(doc, onlyThisElement(selection), path);
      return element ? [{ ...target, element, selection: { ...selection, element } }] : [];
    });
    return shown.length ? { targets: shown, isGroup } : null;
  };

  const readStarts = async (
    iframe: HTMLIFrameElement,
    found: NudgeTargets,
  ): Promise<NudgeTargets | null | typeof UNANSWERED> => {
    const answer = await askStarts(iframe, found.targets);
    if (!answer || answer === UNANSWERED) return answer;
    const targets = found.targets.map((target, i) => ({ ...target, ...answer.shown[i] }));
    return { ...found, targets };
  };

  const sayUnanswered = ({ targets: [first] }: NudgeTargets) => {
    const p = paramsRef.current;
    const iframe = p.iframeRef.current;
    if (first && iframe) p.onBlockedMoveRef.current(first.selection, unansweredMoveReason(iframe));
  };

  const shownTargets = async (found: NudgeTargets) => {
    const iframe = paramsRef.current.iframeRef.current;
    return iframe && previewFrameOpaque(iframe) ? readStarts(iframe, found) : onShownPage(found);
  };

  const elementBusy = () => {
    const p = paramsRef.current;
    const pressed = p.waitingPressRef.current ?? p.gestureRef.current ?? p.groupGestureRef.current;
    return isPreviewChanging() || Boolean(pressed);
  };

  // A running save may be giving the element its first keyframes: the burst starts on the page it leaves. A sealed
  // frame's stand-in has no GSAP or translate: its members start from the frame's read, as a press does.
  const readOnceSettled = async (held: HeldStart) => {
    let found: Awaited<ReturnType<typeof shownTargets>>;
    let changes: number;
    // A save or a drag can begin while the frame answers: its answer is of the page before it.
    const outdated = () => elementBusy() || changes !== previewChangesOutsideTextSaves();
    do {
      held.onSave ||= isPreviewChanging();
      if (elementBusy()) await previewSettled(elementBusy);
      changes = previewChangesOutsideTextSaves();
      if (held.projectId !== usePlayerStore.getState().timelineProjectId) dropHeld(held);
      found = held.dropped ? null : await shownTargets(held.found);
    } while (!held.dropped && outdated());
    return held.dropped ? null : found;
  };

  const startWhenRead = async (held: HeldStart): Promise<void> => {
    const found = await readOnceSettled(held);
    if (found === UNANSWERED) sayUnanswered(held.found);
    else if (found) startHeldBurst(found, held);
  };

  const holdStart = (found: NudgeTargets): HeldStart => {
    const releaseDrains = holdDrainsUntilEditStarts();
    const undone = () => {
      dropHeld(held);
      restoreDrawnAhead(held);
      undoneStepRef.current = held.step;
      // Arms the frame's keys anew, so it draws the next ones from where the element is now.
      paramsRef.current.onNudgeSavingChangeRef?.current?.(false);
    };
    const held: HeldStart = {
      found,
      projectId: usePlayerStore.getState().timelineProjectId,
      accum: { x: 0, y: 0 },
      dropped: false,
      onSave: isPreviewChanging(),
      left: false,
      release: () => (releaseDrains(), withdrawUndoOfHeldKeys(undone)),
      offerUndo: () => offerUndoOfHeldKeys(undone),
    };
    held.offerUndo();
    readingRef.current = held;
    void startWhenRead(held).finally(() => {
      if (readingRef.current === held) readingRef.current = null;
      held.release();
    });
    return held;
  };

  const joinHeld = (held: HeldStart, iframe: HTMLIFrameElement, step: RuntimeNudgeStep) => {
    held.onSave ||= isPreviewChanging();
    held.offerUndo();
    addRuntimeStep(held, step, undoneStepRef.current);
    // What a frame drew ahead counts only on the page it drew it on.
    if (!held.drawn?.sameLoad())
      held.drawn = { sameLoad: samePreviewLoad(iframe), baseGsap: step.baseGsap };
  };

  const startFromStep = (iframe: HTMLIFrameElement, step: RuntimeNudgeStep) => {
    const found = previewFrameOpaque(iframe) ? nudgeTargets() : null;
    const session = found && startFromReadAhead(iframe, found, false, step.baseGsap);
    if (session && session !== "refused") return addStepToBurst(session, step);
    if (found && !session) joinHeld(holdStart(found), iframe, step);
  };

  const addStepToBurst = (session: NudgeSession, step: RuntimeNudgeStep) => {
    addRuntimeStep(session, step, undoneStepRef.current);
    recordRuntimeDrafts(session.members, session.accum, step.drafts);
    startBurst(session);
  };

  const applyRuntimeNudge = useCallback((step: RuntimeNudgeStep) => {
    const p = paramsRef.current;
    const iframe = p.iframeRef.current;
    if (!p.allowCanvasMovement || !iframe) return;
    if (sessionRef.current) return addStepToBurst(sessionRef.current, step);
    if (readingRef.current) return joinHeld(readingRef.current, iframe, step);
    startFromStep(iframe, step);
  }, []);

  const openSession = (repeat: boolean) => {
    const found = nudgeTargets();
    if (!found) return null;
    const iframe = paramsRef.current.iframeRef.current;
    const opaque = iframe && previewFrameOpaque(iframe);
    if (!opaque && !isPreviewChanging()) return beginSession(found, repeat);
    return (opaque && startFromReadAhead(iframe, found, repeat)) || holdStart(found);
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    const p = paramsRef.current;
    if (shouldIgnoreNudgeKey(p, event)) return;
    const delta = resolveCanvasNudgeDelta(event);
    if (!delta) return;
    const burst = readingRef.current ?? sessionRef.current ?? openSession(event.repeat);
    if (!burst) return;
    event.preventDefault();
    if (burst === "refused") return;
    burst.accum = { x: burst.accum.x + delta.dx, y: burst.accum.y + delta.dy };
    if ("members" in burst) return startBurst(burst);
    burst.onSave ||= isPreviewChanging();
    burst.offerUndo();
  };
  const handleKeyDownRef = useRef(handleKeyDown);
  handleKeyDownRef.current = handleKeyDown;

  useMountEffect(() => {
    const listener = (event: KeyboardEvent) => handleKeyDownRef.current(event);
    // Capture, like the other app-level key handlers, so a focused panel
    // can't swallow the nudge before it reaches us.
    window.addEventListener("keydown", listener, true);
    const stopCommitOnUndoDrain = addStudioPendingEditFlushListener(() =>
      commitSessionRef.current(),
    );
    return () => {
      window.removeEventListener("keydown", listener, true);
      stopCommitOnUndoDrain();
      leaveBurstRef.current();
    };
  });

  // Selection change ends the burst: commit to the OLD target before the
  // arrows start moving the new one. Keyed on the selection's stable identity
  // (id/selector/label), NOT the object reference — a parent that re-creates
  // the selection object on every render (without memoizing it) must not
  // flush a burst that's still in progress for the same element.
  const selectionKey = selectionIdentityKey(params.selection);
  const groupSelectionsKey = groupSelectionsIdentityKey(params.groupSelections);
  // eslint-disable-next-line no-restricted-syntax
  useEffect(() => () => leaveBurstRef.current(), [selectionKey, groupSelectionsKey]);

  // Claim the arrow keys from the playback frame-step while the selection is
  // nudgeable (see canvasNudgeGate — listener order is mount-dependent, so
  // preventDefault alone can't arbitrate).
  // eslint-disable-next-line no-restricted-syntax
  useEffect(() => {
    const targets =
      params.groupSelections.length > 1
        ? params.groupSelections
        : params.selection
          ? [params.selection]
          : [];
    if (!params.allowCanvasMovement || !canCanvasNudgeTargets(targets)) return;
    return acquireCanvasNudgeKeys();
  }, [params.selection, params.groupSelections, params.allowCanvasMovement]);

  // A pointer gesture supersedes a pending burst — DomEditOverlay flushes on
  // pointerdown-capture so the drag's member snapshot starts from the nudged,
  // committed position.
  const flushNudge = useCallback(() => commitSessionRef.current(), []);
  return { flushNudge, applyRuntimeNudge };
}
