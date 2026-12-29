import type { TimelineAttributeValue } from "../player/components/timelineCallbacks";
import { useCallback, useRef } from "react";
import { inCapturedStudioEdit } from "../utils/studioPendingEdits";
import { HTML_BOOLEAN_ATTRIBUTES, type PatchOperation } from "../utils/sourcePatcher";
import {
  findElementForSelection,
  getDomEditTargetKey,
  type DomEditSelection,
} from "../components/editor/domEditing";
import type { CommitDomAttributeBatch, PersistDomEditOperations } from "./domEditCommitTypes";
import {
  DomEditPersistPreparedWriteError,
  reportDomEditPersistFailure,
} from "./domEditPersistFailure";
import { bumpDomEditCommitMapVersion, runDomEditCommit } from "./domEditCommitRunner";
import { syncStoredAutomationFromFrame } from "../player/lib/automationStoreSync";
import { HF_AUDIO_GROUP_ATTR, HF_AUDIO_GROUP_TAG } from "@hyperframes/core/audio-groups";
import { invalidateGroupInfoCache } from "../player/lib/timelineGroupInfo";
import { editSealedSelection } from "../components/editor/previewSelection";
import { afterSealedDraw, type PreviewElementEdit } from "../player/lib/previewElements";

// ── Types ──

export interface UseDomEditAttributeCommitsParams {
  activeCompPath: string | null;
  previewIframeRef: React.MutableRefObject<HTMLIFrameElement | null>;
  showToast: (message: string, tone?: "error" | "info") => void;
  domEditSelection: DomEditSelection | null;
  refreshDomEditSelectionFromPreview: (selection: DomEditSelection) => void;
  persistDomEditOperations: PersistDomEditOperations;
}

interface DataAttributeCommitOptions {
  label: string;
  coalescePrefix: string;
  skipRefresh: boolean;
  refreshAfter?: boolean;
  onSettled?: (ok: boolean) => void;
  /**
   * Apply to the preview and stop there — no file write, no history entry.
   *
   * What a gesture wants from every pointermove: the preview document and the
   * audio graph following the pointer, with the file written once on release.
   * Persisting each move put a fragment of one drag in the undo stack, and since
   * those writes race, a follow-up's "before" was often not the previous entry's
   * "after" — history refuses to coalesce across that gap, so undo took back a
   * few milliseconds of the gesture and looked like it had done nothing.
   */
  previewOnly?: boolean;
}

function resolveFullAttrName(attr: string, prefixData: boolean | undefined): string {
  return prefixData && !attr.startsWith("data-") ? `data-${attr}` : attr;
}

// Matches sourcePatcher's own boolean handling: "false" means "remove" only
// for HTML_BOOLEAN_ATTRIBUTES (loop, muted, ...), so the live preview node
// ends up holding what persist() actually writes to disk.
export function resolveOptimisticAttributeValue(attr: string, value: string | null): string | null {
  if (value === null) return null;
  return value === "false" && HTML_BOOLEAN_ATTRIBUTES.has(attr) ? null : value;
}

function previewAttributeName(op: PatchOperation): string {
  return op.type === "attribute" ? resolveFullAttrName(op.property, true) : op.property;
}

function previewAttributeValue(op: PatchOperation): string | null {
  if (op.type === "html-attribute") return resolveOptimisticAttributeValue(op.property, op.value);
  return op.value === "" ? null : op.value;
}

function setOrRemovePreviewAttribute(
  el: HTMLElement,
  fullAttr: string,
  value: string | null,
): void {
  if (value === null) {
    el.removeAttribute(fullAttr);
  } else {
    el.setAttribute(fullAttr, value);
  }
  // Every DOM-edit attribute write funnels through here, which is the only
  // place that can catch a group edit made from the rack rather than from the
  // group header — `openGroupFxRack` hands the `<hf-audio-group>` to the DOM
  // editor, and that path never went near the timeline's own writers.
  //
  // The group element itself OR a member's membership attribute: writing
  // `data-audio-group` onto an `<audio>` moves it between groups, which changes
  // the answer just as much as editing the bus does.
  if (el.tagName.toLowerCase() === HF_AUDIO_GROUP_TAG || fullAttr === HF_AUDIO_GROUP_ATTR) {
    invalidateGroupInfoCache(el.ownerDocument);
  }
}

function findPreviewAttributeElement(
  doc: Document | null | undefined,
  selection: DomEditSelection,
  activeCompPath: string | null,
): HTMLElement | null {
  if (!doc) return null;
  return findElementForSelection(doc, selection, activeCompPath);
}

type AttributeDraw = { value: string | null; order: number };
type AttributeHistory = { saved: string | null; pending: AttributeDraw[] };

// A single save and a batch can overlap on one attribute. Keep only outstanding
// draws, so two failures restore the last saved value, never another failed draw.
let nextDrawOrder = 0;
const liveDraws = new WeakMap<HTMLElement, Map<string, AttributeHistory>>();

function drawLiveAttribute(
  element: HTMLElement,
  name: string,
  value: string | null,
  order: number,
) {
  const attributes = liveDraws.get(element) ?? new Map<string, AttributeHistory>();
  liveDraws.set(element, attributes);
  const current = element.getAttribute(name);
  const prior = attributes.get(name);
  const history: AttributeHistory =
    prior && prior.pending.at(-1)?.value === current ? prior : { saved: current, pending: [] };
  attributes.set(name, history);
  const draw = { value, order };
  history.pending.push(draw);
  // A coupled save draws after reading the file. A later edit may already be visible.
  history.pending.sort((a, b) => a.order - b.order);
  if (history.pending.at(-1) === draw) setOrRemovePreviewAttribute(element, name, value);
  return (saved: boolean) => {
    if (attributes.get(name) !== history) return;
    const index = history.pending.indexOf(draw);
    if (index < 0) return;
    const latest = index === history.pending.length - 1;
    if (saved) {
      history.saved = value;
      history.pending.splice(0, index + 1);
    } else {
      history.pending.splice(index, 1);
      if (latest && element.getAttribute(name) === value) {
        const previous = history.pending.at(-1);
        setOrRemovePreviewAttribute(element, name, previous ? previous.value : history.saved);
      }
    }
    if (!history.pending.length) attributes.delete(name);
  };
}

function drawLiveAttributes(
  element: HTMLElement,
  attributes: [string, string | null][],
  order = ++nextDrawOrder,
) {
  const draws = attributes.map(([name, value]) => drawLiveAttribute(element, name, value, order));
  return (saved: boolean) => draws.forEach((settle) => settle(saved));
}

// ── Hook ──

// data-* attribute commits and raw HTML-attribute commits (e.g. muted, loop):
// both revert the optimistic write on persist failure, version-guarded per
// target+attribute so a stale failure can't stomp a newer successful commit.
export function useDomEditAttributeCommits({
  activeCompPath,
  previewIframeRef,
  showToast,
  domEditSelection,
  refreshDomEditSelectionFromPreview,
  persistDomEditOperations,
}: UseDomEditAttributeCommitsParams) {
  const domAttributeCommitVersionRef = useRef(new Map<string, symbol>());

  const commitDataAttribute = useCallback(
    async (attr: string, value: string | null, options: DataAttributeCommitOptions) => {
      const persist = inCapturedStudioEdit(persistDomEditOperations);
      if (!domEditSelection) return;
      const iframe = previewIframeRef.current;
      const fullAttr = resolveFullAttrName(attr, true);
      const commitKey = `${options.coalescePrefix}:${attr}:${getDomEditTargetKey(domEditSelection)}`;
      const isLatestCommit = bumpDomEditCommitMapVersion(
        domAttributeCommitVersionRef.current,
        commitKey,
      );
      const op: PatchOperation = { type: "attribute", property: attr, value };
      let settleLive: ((saved: boolean) => void) | undefined;
      let sealedEdit: PreviewElementEdit | null = null;

      await runDomEditCommit({
        capture: () => {},
        apply: () => {
          const element = findPreviewAttributeElement(
            iframe?.contentDocument,
            domEditSelection,
            activeCompPath,
          );
          const attributes: [string, string | null][] = [[fullAttr, previewAttributeValue(op)]];
          if (element) settleLive = drawLiveAttributes(element, attributes);
          else sealedEdit = editSealedSelection(iframe, domEditSelection, { attributes });
        },
        persist: options.previewOnly
          ? async () => {}
          : () =>
              afterSealedDraw(sealedEdit, (drawn) =>
                persist(domEditSelection, [op], {
                  label: options.label,
                  coalesceKey: commitKey,
                  skipRefresh: options.skipRefresh && drawn,
                }),
              ),
        shouldRevert: () => isLatestCommit(),
        revert: () => {
          sealedEdit?.restore();
        },
        onError: (error) => reportDomEditPersistFailure(domEditSelection, [op], error, showToast),
        shouldResync: () => isLatestCommit() && !!options.refreshAfter,
        resync: () => {
          refreshDomEditSelectionFromPreview(domEditSelection);
          // Timeline lanes read from the player store, independently of panel selection.
          syncStoredAutomationFromFrame(previewIframeRef.current);
        },
        onSettled: (ok) => {
          settleLive?.(ok);
          options.onSettled?.(ok);
        },
        onFinally: isLatestCommit.release,
      });
    },
    [
      activeCompPath,
      domEditSelection,
      persistDomEditOperations,
      refreshDomEditSelectionFromPreview,
      showToast,
      previewIframeRef,
    ],
  );

  // Commits several data-* and HTML attributes on the SAME element in ONE persist call
  // — needed when two attributes together describe a single logical value
  // (e.g. a pinned timing range's start+duration): committing them through two
  // separate sequential `commitDataAttribute` calls leaves a window where the
  // second call resolves `domEditSelection` fresh from current hook state, so
  // a selection change between the two awaits would misdirect it at the
  // NEWLY selected element instead of the one being edited, and a failure of
  // just the second call would leave the two attributes in an inconsistent
  // half-applied state. Bundling them into one `PatchOperation[]` against an
  // explicit, caller-supplied `selection` (not the "current" one) closes both
  // gaps — matching `onCommitAnimatedProperties`'s same-shaped fix for GSAP
  // property batches.
  const commitAttributeOps = useCallback(
    async (
      selection: DomEditSelection,
      ops: PatchOperation[],
      options: DataAttributeCommitOptions & {
        prepareContent?: (html: string) => string;
        syncAutomation?: boolean;
        edit?: { attr: string; value: Extract<TimelineAttributeValue, object> };
      },
    ): Promise<boolean> => {
      const persist = inCapturedStudioEdit(persistDomEditOperations);
      const iframe = previewIframeRef.current;
      const edit = options.edit;
      const names = edit ? [edit.attr, ...edit.value.also] : ops.map((op) => op.property);
      const commitKey = `${options.coalescePrefix}:${names.sort().join(",")}:${getDomEditTargetKey(selection)}`;
      const isLatestCommit = bumpDomEditCommitMapVersion(
        domAttributeCommitVersionRef.current,
        commitKey,
      );
      let settleLive: ((saved: boolean) => void) | undefined;
      let sealedEdit: PreviewElementEdit | null = null;

      const order = ++nextDrawOrder;
      let landed = false;
      let patchApplied = false;
      const draw = (operations: PatchOperation[]) => {
        const attributes = operations.map((op): [string, string | null] => [
          previewAttributeName(op),
          previewAttributeValue(op),
        ]);
        const element = findPreviewAttributeElement(
          iframe?.contentDocument,
          selection,
          activeCompPath,
        );
        if (element) settleLive = drawLiveAttributes(element, attributes, order);
        else sealedEdit = editSealedSelection(iframe, selection, { attributes });
      };
      await runDomEditCommit({
        capture: () => {},
        apply: () => {
          if (!edit) draw(ops);
        },
        persist: () =>
          afterSealedDraw(sealedEdit, (drawn) =>
            persist(selection, ops, {
              label: options.label,
              coalesceKey: commitKey,
              skipRefresh: options.skipRefresh && drawn,
              prepareContent: options.prepareContent,
              attributes: edit
                ? {
                    edit: edit.value,
                    draw: (resolved) => {
                      draw(resolved);
                      return afterSealedDraw(sealedEdit, (ok) => ok);
                    },
                  }
                : undefined,
            }),
          ),
        shouldRevert: (error) =>
          isLatestCommit() && !(error instanceof DomEditPersistPreparedWriteError),
        revert: () => {
          sealedEdit?.restore();
        },
        onError: (error) => {
          patchApplied = error instanceof DomEditPersistPreparedWriteError;
          reportDomEditPersistFailure(selection, ops, error, showToast);
        },
        shouldResync: () => isLatestCommit() && !!options.refreshAfter,
        resync: () => {
          refreshDomEditSelectionFromPreview(selection);
          if (options.syncAutomation) {
            syncStoredAutomationFromFrame(previewIframeRef.current);
          }
        },
        onSettled: (ok) => {
          settleLive?.(ok || patchApplied);
          landed = ok;
          options.onSettled?.(ok);
        },
        onFinally: isLatestCommit.release,
      });
      return landed;
    },
    [
      activeCompPath,
      persistDomEditOperations,
      refreshDomEditSelectionFromPreview,
      showToast,
      previewIframeRef,
    ],
  );

  const handleDomAttributesCommit = useCallback(
    async (selection: DomEditSelection, attrs: Record<string, string>) => {
      await commitAttributeOps(
        selection,
        Object.entries(attrs).map(([property, value]) => ({
          type: "attribute",
          property,
          value,
        })),
        {
          label: "Edit timing",
          coalescePrefix: "attrs",
          skipRefresh: false,
          refreshAfter: true,
        },
      );
    },
    [commitAttributeOps],
  );

  const handleDomAttributeBatchCommit: CommitDomAttributeBatch = useCallback(
    (selection, ops, options) =>
      commitAttributeOps(selection, ops, {
        label: options.label,
        coalescePrefix: "attr-batch",
        skipRefresh: false,
        refreshAfter: true,
        syncAutomation: true,
        prepareContent: options.prepareContent,
      }),
    [commitAttributeOps],
  );

  const handleDomAttributeCommit = useCallback(
    async (attr: string, value: string) => {
      await commitDataAttribute(attr, value, {
        label: `Edit ${attr.replace(/-/g, " ")}`,
        coalescePrefix: "attr",
        skipRefresh: false,
        refreshAfter: true,
      });
    },
    [commitDataAttribute],
  );

  const handleDomAttributeLiveCommit = useCallback(
    async (
      attr: string,
      value: string | null,
      onSettled?: (ok: boolean) => void,
      live?: { previewOnly?: boolean },
    ) => {
      await commitDataAttribute(attr, value, {
        label: `Edit ${attr.replace(/^(data-)?/, "").replace(/-/g, " ")}`,
        coalescePrefix: "attr-live",
        skipRefresh: true,
        onSettled,
        ...(live?.previewOnly ? { previewOnly: true } : {}),
      });
    },
    [commitDataAttribute],
  );

  /**
   * Persist without reloading the preview, but re-read the selection afterwards.
   *
   * For attributes the runtime applies to the live graph itself — an audio FX
   * chain, its automation — a reload would only interrupt playback to reach the
   * state the preview already has. The resync is still needed: without it the
   * panel keeps reading the selection snapshot it was built with, so a second
   * edit computes from a pre-edit value and appears to do nothing.
   */
  const handleDomAttributeQuietCommit = useCallback(
    async (attr: string, value: TimelineAttributeValue, onSettled?: (ok: boolean) => void) => {
      const options = {
        label: `Edit ${attr.replace(/^(data-)?/, "").replace(/-/g, " ")}`,
        coalescePrefix: "attr-quiet",
        skipRefresh: true,
        refreshAfter: true,
        onSettled,
      };
      if (value !== null && typeof value === "object") {
        if (!domEditSelection) return;
        await commitAttributeOps(domEditSelection, [], {
          ...options,
          edit: { attr, value },
          syncAutomation: true,
        });
      } else await commitDataAttribute(attr, value, options);
    },
    [commitDataAttribute, commitAttributeOps, domEditSelection],
  );

  const handleDomHtmlAttributeCommit = useCallback(
    async (attr: string, value: string | null) => {
      const persist = inCapturedStudioEdit(persistDomEditOperations);
      if (!domEditSelection) return;
      const iframe = previewIframeRef.current;
      const commitKey = `html-attr:${attr}:${getDomEditTargetKey(domEditSelection)}`;
      const isLatestCommit = bumpDomEditCommitMapVersion(
        domAttributeCommitVersionRef.current,
        commitKey,
      );
      const op: PatchOperation = { type: "html-attribute", property: attr, value };
      let settleLive: ((saved: boolean) => void) | undefined;
      let sealedEdit: PreviewElementEdit | null = null;

      await runDomEditCommit({
        capture: () => {},
        apply: () => {
          const element = findPreviewAttributeElement(
            iframe?.contentDocument,
            domEditSelection,
            activeCompPath,
          );
          const attributes: [string, string | null][] = [
            [attr, resolveOptimisticAttributeValue(attr, value)],
          ];
          if (element) settleLive = drawLiveAttributes(element, attributes);
          else sealedEdit = editSealedSelection(iframe, domEditSelection, { attributes });
        },
        persist: () =>
          persist(domEditSelection, [op], {
            label: `Edit ${attr}`,
            coalesceKey: commitKey,
            skipRefresh: false,
          }),
        shouldRevert: () => isLatestCommit(),
        revert: () => {
          sealedEdit?.restore();
        },
        onError: (error) => reportDomEditPersistFailure(domEditSelection, [op], error, showToast),
        shouldResync: () => isLatestCommit(),
        resync: () => {
          refreshDomEditSelectionFromPreview(domEditSelection);
          // Timeline lanes read from the player store, independently of panel selection.
          syncStoredAutomationFromFrame(previewIframeRef.current);
        },
        onSettled: (ok) => settleLive?.(ok),
        onFinally: isLatestCommit.release,
      });
    },
    [
      activeCompPath,
      domEditSelection,
      persistDomEditOperations,
      refreshDomEditSelectionFromPreview,
      showToast,
      previewIframeRef,
    ],
  );

  return {
    handleDomAttributeCommit,
    handleDomAttributeLiveCommit,
    handleDomAttributeQuietCommit,
    handleDomHtmlAttributeCommit,
    handleDomAttributesCommit,
    handleDomAttributeBatchCommit,
  };
}
