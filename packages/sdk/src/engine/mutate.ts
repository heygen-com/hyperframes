import { replacementTimelineAssetId } from "@hyperframes/core/timeline-asset-id";
/**
 * Op handlers for Phase 3a (non-parser ops).
 *
 * Each handler: mutates the linkedom Document, returns {forward, inverse} RFC 6902 patches.
 * Pure with respect to events — callers emit events from the patches.
 *
 * Phase 3b (parser-backed) will add setClassStyle + 7 GSAP ops as additional handlers.
 */

import type {
  CanResult,
  EditOp,
  FontValue,
  GsapTweenSpec,
  HfId,
  ImageValue,
  JsonPatchOp,
} from "../types.js";
import type { ParsedDocument } from "./model.js";
import { MEDIA_LINK_ATTR, linkScopeOf } from "@hyperframes/core/media-link";
import {
  holdsCompositionRoot,
  queryIncludingTemplates,
  type HoldsCompositionRootOptions,
} from "@hyperframes/parsers/sub-composition-validity";
import { HtmlReadUnlikeBrowserError, parseHTML } from "@hyperframes/parsers/linkedom";
import { idsToUnlink, linkedPartnerIds } from "./linkedTiming.js";
import {
  createClipTimingResolver,
  resolveReferenceIdTarget,
  resolveScoped,
  scopedIdForElement,
  escapeHfId,
  findRoot,
  declarationElement,
  isStylePropertyName,
  variableCssValue,
  getElementStyles,
  isSingleStyleEntry,
  setElementStyles,
  toCamel,
  getOwnText,
  setOwnText,
  getChildNodeIndex,
  getSiblingIndex,
  gsapScriptFor,
  gsapScriptWhere,
  querySelectorAllDeep,
  type GsapScriptSlot,
  getStyleSheet,
  setStyleSheet,
} from "./model.js";
import {
  stylePath,
  textPath,
  attrPath,
  timingPath,
  holdPath,
  elementPath,
  variablePath,
  variableDeclPath,
  metaPath,
  styleSheetPath,
  scalarChange,
  scalarDelete,
  valueChange,
  patchAdd,
  patchRemove,
} from "./patches.js";
import { upsertCssRule } from "./cssWriter.js";
import { hfIdsOf, mintHfId, EXCLUDED_TAGS, isNonContentElement } from "@hyperframes/core/hf-ids";
import { EDIT_BASE_X_ATTR, EDIT_BASE_Y_ATTR } from "@hyperframes/core/runtime/position-edits";
import { dependentClipEnds } from "@hyperframes/parsers/reference-resolver";
import {
  readClipTiming,
  writeClipTiming,
  type ClipTiming,
} from "@hyperframes/core/composition-contract";
import {
  extractGsapLabels,
  locateTween,
  parseGsapScriptAcornForWrite,
} from "@hyperframes/core/gsap-parser-acorn";
import type { GsapAnimation } from "@hyperframes/core/gsap-parser";
import {
  addAnimationToScript,
  addAnimationWithKeyframesToScript,
  updateAnimationInScript,
  removeAnimationFromScript,
  editAnimationsInScript,
  hasTimelineRelativePlacement,
  removePropertyFromAnimation,
  addKeyframeToScript,
  removeKeyframeFromScript,
  removeAllKeyframesFromScript,
  convertToKeyframesFromScript,
  materializeKeyframesFromScript,
  splitIntoPropertyGroupsFromScript,
  splitAnimationsInScript,
  updateKeyframeInScript,
  addLabelToScript,
  removeLabelFromScript,
  setArcPathInScript,
  updateArcSegmentInScript,
  removeArcPathFromScript,
  unrollDynamicAnimations,
  unrollTarget,
  isStandaloneTweenCall,
  clipQueryRoot,
  retimeClipTweensInScript,
  tweensLeftBehind,
  type ClipTweenRetime,
} from "@hyperframes/core/gsap-writer-acorn";
import { deriveKeyframeBackfillDefaults } from "./keyframeBackfill.js";
import {
  readVariableDefault,
  writeVariableDefault,
  findVariableDeclaration,
  writeVariableDeclaration,
  removeVariableDeclarationEntry,
} from "./variableModel.js";
import {
  isCompositionVariable,
  isScalarVariableValue as isScalar,
} from "@hyperframes/core/variables";
import type { CompositionVariable } from "@hyperframes/core/variables";
import {
  URI_BEARING_ATTRS,
  DANGEROUS_URI_SCHEMES,
  DANGEROUS_DATA_URI,
} from "@hyperframes/core/html-attr-safety";
import { holderUnder } from "@hyperframes/parsers/linkedom";

export interface MutationResult {
  forward: JsonPatchOp[];
  inverse: JsonPatchOp[];
  meta?: { animationId?: string; newId?: string };
}

const EMPTY: MutationResult = { forward: [], inverse: [] };

// ─── setAttribute safety ────────────────────────────────────────────────────

// Composition-reserved attributes — changing these breaks element identity or
// the core/studio data model. Reject before mutating.
const RESERVED_ATTRS = new Set([
  "data-hf-id",
  "data-composition-id",
  "data-width",
  "data-height",
  "data-start",
  "data-end",
  "data-track-index",
  "data-hold-start",
  "data-hold-end",
  "data-hold-fill",
]);

function validateSetAttribute(name: string, value: string | null): void {
  const lower = name.toLowerCase();
  if (RESERVED_ATTRS.has(lower)) {
    throw new Error(
      `setAttribute: "${name}" is a reserved composition attribute and cannot be reassigned. ` +
        `Use the appropriate typed method (setTiming, setHold, etc.) instead.`,
    );
  }
  if (lower.startsWith("on")) {
    throw new Error(
      `setAttribute: event-handler attributes ("${name}") are not permitted: ` +
        `they produce executable HTML that cannot be safely serialized.`,
    );
  }
  if (value !== null && URI_BEARING_ATTRS.has(lower)) {
    const trimmed = value.trim();
    if (DANGEROUS_URI_SCHEMES.test(trimmed) || DANGEROUS_DATA_URI.test(trimmed)) {
      throw new Error(`setAttribute: unsafe URI value for "${name}".`);
    }
  }
}

export class UnsupportedOpError extends Error {
  // Stable error code — part of the public API contract (F7); hosts switch on
  // err.code rather than the message.
  // fallow-ignore-next-line unused-class-member
  readonly code = "E_UNSUPPORTED_OP";
  constructor(opType: string) {
    super(
      `Op '${opType}' requires the Phase 3b parser-backed engine and is not available yet. ` +
        `Use can(op) to feature-detect before dispatching.`,
    );
    this.name = "UnsupportedOpError";
  }
}

// ─── Target normalization ────────────────────────────────────────────────────

function targets(target: HfId | HfId[]): HfId[] {
  return Array.isArray(target) ? target : [target];
}

function resolveEditable(document: Document, id: HfId): Element | null {
  const el = resolveScoped(document, id);
  return el && !isNonContentElement(el) ? el : null;
}

// ─── Op dispatch ────────────────────────────────────────────────────────────

function dispatchRemoveGsapKeyframe(
  parsed: ParsedDocument,
  op: Extract<EditOp, { type: "removeGsapKeyframe" }>,
): MutationResult {
  return handleRemoveGsapKeyframeByPercentage(parsed, op.animationId, op.percentage);
}

function applyGsapKeyframeOp(parsed: ParsedDocument, op: EditOp): MutationResult | undefined {
  switch (op.type) {
    case "setGsapKeyframe":
      return handleSetGsapKeyframe(
        parsed,
        op.animationId,
        op.keyframeIndex,
        op.position,
        op.value,
        op.ease,
      );
    case "addGsapKeyframe":
      return handleAddGsapKeyframe(parsed, op.animationId, op.position, op.value);
    case "removeGsapKeyframe":
      return dispatchRemoveGsapKeyframe(parsed, op);
    case "removeAllKeyframes":
      return handleRemoveAllKeyframes(parsed, op.animationId);
    case "convertToKeyframes":
      return handleConvertToKeyframes(parsed, op.animationId, op.resolvedFromValues);
    case "materializeKeyframes":
      return handleMaterializeKeyframes(
        parsed,
        op.animationId,
        op.keyframes,
        op.easeEach,
        op.resolvedSelector,
      );
    case "splitIntoPropertyGroups":
      return handleSplitIntoPropertyGroups(parsed, op.animationId);
    case "splitAnimations":
      return handleSplitAnimations(parsed, op);
    default:
      return undefined;
  }
}

type ArcOp = Extract<
  EditOp,
  { type: "setArcPath" | "updateArcSegment" | "removeArcPath" | "unrollDynamicAnimations" }
>;
const ARC_OPS: ReadonlySet<EditOp["type"]> = new Set([
  "setArcPath",
  "updateArcSegment",
  "removeArcPath",
  "unrollDynamicAnimations",
]);
const isArcOp = (op: EditOp): op is ArcOp => ARC_OPS.has(op.type);

function applyArcPathOp(parsed: ParsedDocument, op: EditOp): MutationResult | undefined {
  if (!isArcOp(op)) return undefined;
  const slot = scriptHolding(parsed, op.animationId);
  const s = slot.text ?? "";
  switch (op.type) {
    case "setArcPath": {
      const cfg = {
        ...op.config,
        segments: op.config.segments.map((seg) => ({ ...seg, curviness: seg.curviness ?? 1 })),
      };
      return handleArcPathScript(slot, s, setArcPathInScript(s, op.animationId, cfg));
    }
    case "updateArcSegment":
      return handleArcPathScript(
        slot,
        s,
        updateArcSegmentInScript(s, op.animationId, op.segmentIndex, op.update),
      );
    case "removeArcPath":
      return handleArcPathScript(slot, s, removeArcPathFromScript(s, op.animationId));
    case "unrollDynamicAnimations":
      return handleArcPathScript(slot, s, unrollDynamicAnimations(s, op.animationId, op.elements));
    default:
      return undefined;
  }
}

function applyGsapWithKeyframesOp(parsed: ParsedDocument, op: EditOp): MutationResult | undefined {
  switch (op.type) {
    case "addWithKeyframes":
      return handleAddWithKeyframes(parsed, op);
    case "replaceWithKeyframes":
      return handleReplaceWithKeyframes(parsed, op);
    default:
      return undefined;
  }
}

function applyGsapOp(parsed: ParsedDocument, op: EditOp): MutationResult | undefined {
  const kf = applyGsapKeyframeOp(parsed, op);
  if (kf !== undefined) return kf;
  const arc = applyArcPathOp(parsed, op);
  if (arc !== undefined) return arc;
  const wkf = applyGsapWithKeyframesOp(parsed, op);
  if (wkf !== undefined) return wkf;
  switch (op.type) {
    case "addGsapTween":
      return handleAddGsapTween(parsed, op.target, op.tween);
    case "setGsapTween":
      return handleSetGsapTween(parsed, op.animationId, op.properties);
    case "removeGsapProperty":
      return handleRemoveGsapProperty(parsed, op.animationId, op.property, op.from);
    case "removeGsapTween":
      return handleRemoveGsapTween(parsed, op.animationId);
    case "deleteAllForSelector":
      return handleDeleteAllForSelector(parsed, op.selector);
    default:
      return undefined;
  }
}

const concatResults = (a: MutationResult, b: MutationResult): MutationResult => ({
  forward: [...a.forward, ...b.forward],
  inverse: [...a.inverse, ...b.inverse],
});

/**
 * Timing edits apply to link partners too (start/duration; each keeps its own
 * track). `linked: false` edits the targets alone and unlinks them.
 */
function applySetTiming(
  parsed: ParsedDocument,
  op: Extract<EditOp, { type: "setTiming" }>,
): MutationResult {
  const ids = targets(op.target);
  const timing = { start: op.start, duration: op.duration, trackIndex: op.trackIndex };
  if (op.linked === false) {
    const unlink = idsToUnlink(parsed.document, ids);
    const own = handleSetTiming(parsed, ids, timing, clipTimingsNow(parsed, ids));
    return concatResults(own, handleSetAttribute(parsed, unlink, MEDIA_LINK_ATTR, null));
  }
  const plan = planLinkedTiming(parsed, ids, timing);
  if (plan.refusal) throw new Error(plan.refusal);
  const timingBefore = clipTimingsNow(parsed, [...ids, ...plan.partners.map(({ id }) => id)]);
  let result = handleSetTiming(parsed, ids, timing, timingBefore);
  for (const partner of plan.partners) {
    const step = handleSetTiming(parsed, [partner.id], partner.timing, timingBefore);
    result = concatResults(result, step);
  }
  return result;
}

/** Read before the first write: a clip that starts at another's end reads a new time once that one has moved. */
function clipTimingsNow(parsed: ParsedDocument, ids: HfId[]): Map<Element, ClipTiming> {
  const resolveTiming = createClipTimingResolver(parsed.document);
  const clips = ids.flatMap((id) => resolveEditable(parsed.document, id) ?? []);
  return new Map(clips.map((el) => [el, resolveTiming(el)]));
}

type PartnerEdit = { id: HfId; timing: { start?: number; duration?: number } };

function partnerTimingRefusal(
  el: Element,
  partnerEdit: { start?: number; duration?: number },
): string | null {
  const tag = el.tagName.toLowerCase();
  if (partnerEdit.start !== undefined && partnerEdit.start < 0) {
    return `Linked ${tag} would start before 0. Unlink or move the ${tag} first.`;
  }
  if (partnerEdit.duration !== undefined && partnerEdit.duration <= 0) {
    return `Linked ${tag} would start after the new end. Unlink or trim the ${tag} first.`;
  }
  return null;
}

function planLinkedTiming(
  parsed: ParsedDocument,
  ids: HfId[],
  timing: { start?: number; duration?: number },
): { partners: PartnerEdit[]; refusal: string | null } {
  if (timing.start === undefined && timing.duration === undefined) {
    return { partners: [], refusal: null };
  }
  const resolveTiming = createClipTimingResolver(parsed.document);
  const grabbedFor = grabbedBaselines(parsed, ids, resolveTiming);
  const partners: PartnerEdit[] = [];
  for (const id of linkedPartnerIds(parsed.document, ids)) {
    const el = resolveScoped(parsed.document, id);
    const grabbed = el ? grabbedFor(el) : undefined;
    if (!el || !grabbed) continue;
    const partnerEdit = partnerTiming(grabbed, resolveTiming(el), timing);
    const refusal = partnerTimingRefusal(el, partnerEdit);
    if (refusal) return { partners: [], refusal };
    partners.push({ id, timing: partnerEdit });
  }
  return { partners, refusal: null };
}

type ClipWindow = { start: number | null; duration: number | null };

function grabbedBaselines(
  parsed: ParsedDocument,
  ids: HfId[],
  resolveTiming: (el: Element) => ClipWindow,
): (partner: Element) => ClipWindow | undefined {
  const byScope = new Map<Element | null, Map<string, ClipWindow>>();
  for (const id of ids) {
    const el = resolveScoped(parsed.document, id);
    const link = el?.getAttribute(MEDIA_LINK_ATTR);
    if (!el || !link) continue;
    const byLink = byScope.get(linkScopeOf(el)) ?? new Map<string, ClipWindow>();
    byLink.set(link, resolveTiming(el));
    byScope.set(linkScopeOf(el), byLink);
  }
  return (partner) => {
    const link = partner.getAttribute(MEDIA_LINK_ATTR);
    return link ? byScope.get(linkScopeOf(partner))?.get(link) : undefined;
  };
}
const ALIGN_EPSILON_S = 1e-3;
const ZERO_SNAP_EPSILON_S = 1e-9;

/**
 * A partner follows the edit without resyncing: a start change shifts it by the
 * same delta (keeping any offset); a duration change carries over only when the
 * partner's end sat at the edited clip's end.
 */
function partnerTiming(
  grabbed: ClipWindow,
  partner: ClipWindow,
  edit: { start?: number; duration?: number },
): { start?: number; duration?: number } {
  const timing: { start?: number; duration?: number } = {};
  const [gStart, pStart] = [grabbed.start ?? 0, partner.start ?? 0];
  if (edit.start !== undefined) {
    const shifted = pStart + (edit.start - gStart);
    timing.start = Math.abs(shifted) <= ZERO_SNAP_EPSILON_S ? 0 : shifted;
  }
  const duration = partnerDuration(grabbed, partner, edit, timing.start ?? pStart);
  if (duration !== undefined) timing.duration = duration;
  return timing;
}

function partnerDuration(
  grabbed: ClipWindow,
  partner: ClipWindow,
  edit: { start?: number; duration?: number },
  partnerStart: number,
): number | undefined {
  if (edit.duration === undefined) return undefined;
  const grabbedStart = grabbed.start ?? 0;
  const grabbedEnd = grabbedStart + (grabbed.duration ?? 0);
  const partnerEnd = (partner.start ?? 0) + (partner.duration ?? 0);
  if (Math.abs(partnerEnd - grabbedEnd) >= ALIGN_EPSILON_S) return undefined;
  return (edit.start ?? grabbedStart) + edit.duration - partnerStart;
}

export function applyOp(
  parsed: ParsedDocument,
  op: EditOp,
  externalRefs?: HoldsCompositionRootOptions,
): MutationResult {
  const gsap = applyGsapOp(parsed, op);
  if (gsap !== undefined) return gsap;
  switch (op.type) {
    case "setStyle":
      return handleSetStyle(parsed, targets(op.target), { ...op.styles });
    case "setText":
      return handleSetText(parsed, targets(op.target), op.value);
    case "setAttribute":
      return handleSetAttribute(parsed, targets(op.target), op.name, op.value);
    case "setTiming":
      return applySetTiming(parsed, op);
    case "setHold":
      return handleSetHold(parsed, targets(op.target), op.hold);
    case "moveElement":
      return handleMoveElement(parsed, targets(op.target), op.x, op.y);
    case "removeElement":
      return handleRemoveElement(parsed, targets(op.target), externalRefs);
    case "addElement":
      return handleAddElement(parsed, op.parent, op.index, op.html);
    case "reorderElements":
      return handleReorderElements(parsed, op.entries);
    case "setCompositionMetadata":
      return handleSetCompositionMetadata(parsed, op);
    case "setVariableValue":
      return handleSetVariableValue(parsed, op.id, op.value);
    case "declareVariable":
      return handleDeclareVariable(parsed, op.declaration);
    case "updateVariableDeclaration":
      return handleUpdateVariableDeclaration(parsed, op.id, op.declaration);
    case "removeVariableDeclaration":
      return handleRemoveVariableDeclaration(parsed, op.id);
    case "removeVariable":
      // #2098 alias — delegate to the canonical handler so its patch grammar
      // and undo inverse match the rest of the variable-declaration ops.
      return handleRemoveVariableDeclaration(parsed, op.id);
    case "setClassStyle":
      return handleSetClassStyle(parsed, op.selector, op.styles);
    case "addLabel":
      return handleAddLabel(parsed, op.name, op.position);
    case "removeLabel":
      return handleRemoveLabel(parsed, op.name);
    default:
      throw new UnsupportedOpError((op as EditOp).type);
  }
}

// ─── Op handlers ────────────────────────────────────────────────────────────

function validateStyles(styles: Record<string, string | null>): CanResult {
  for (const [prop, value] of Object.entries(styles)) {
    if (!isSingleStyleEntry(prop, value))
      return canErr(
        "E_INVALID_ARGS",
        `setStyle: expected one CSS property and value for "${prop}".`,
      );
  }
  return CAN_OK;
}

function handleSetStyle(
  parsed: ParsedDocument,
  ids: HfId[],
  styles: Record<string, string | null>,
): MutationResult {
  const check = validateStyles(styles);
  if (!check.ok) throw new Error(check.message);
  const result: MutationResult = { forward: [], inverse: [] };
  for (const id of ids) {
    const el = resolveEditable(parsed.document, id);
    if (!el) continue;
    const old = getElementStyles(el);
    const clearedAt = setElementStyles(el, styles);
    for (const [prop, value] of Object.entries(styles)) {
      // Normalize to the camelCase key the style map + patch grammar use. A
      // hyphenated op key ("transform-origin") otherwise misses the camelCase
      // store, so oldValue is always null → undo deletes/loses the prior value,
      // a removal skips its inverse patch entirely (DOM/patch-log desync), and
      // the patch path/override-set key diverge from the camelCase grammar.
      const key = toCamel(prop);
      const path = stylePath(id, key);
      const oldValue = old[key] ?? null;
      if (value !== null) {
        const p = scalarChange(path, oldValue, value);
        result.forward.push(p.forward);
        result.inverse.push(p.inverse);
      } else if (oldValue !== null) {
        const p = scalarDelete(path, oldValue);
        result.forward.push(p.forward);
        result.inverse.push({ ...p.inverse, styleIndex: clearedAt.get(key) });
      }
    }
  }
  return result;
}

function handleMoveElement(
  parsed: ParsedDocument,
  ids: HfId[],
  x: number,
  y: number,
): MutationResult {
  // HF elements are positioned via data-x / data-y (parsed by htmlParser.ts,
  // emitted by hyperframes generator). CSS left/top is not the convention.
  //
  // The pre-edit values are captured once per element into
  // data-hf-edit-base-x/y. The runtime (core runtime/positionEdits.ts) renders
  // the edit as translate(data-x − base, data-y − base), which composes with
  // GSAP-animated transforms instead of being overwritten per-axis.
  const parts: MutationResult[] = [];
  for (const id of ids) {
    const el = resolveEditable(parsed.document, id);
    if (!el) continue;
    if (el.getAttribute(EDIT_BASE_X_ATTR) === null) {
      parts.push(
        handleSetAttribute(parsed, [id], EDIT_BASE_X_ATTR, el.getAttribute("data-x") ?? "0"),
      );
    }
    if (el.getAttribute(EDIT_BASE_Y_ATTR) === null) {
      parts.push(
        handleSetAttribute(parsed, [id], EDIT_BASE_Y_ATTR, el.getAttribute("data-y") ?? "0"),
      );
    }
  }
  parts.push(handleSetAttribute(parsed, ids, "data-x", String(x)));
  parts.push(handleSetAttribute(parsed, ids, "data-y", String(y)));
  return {
    forward: parts.flatMap((p) => p.forward),
    inverse: parts
      .slice()
      .reverse()
      .flatMap((p) => p.inverse),
  };
}

function handleSetText(parsed: ParsedDocument, ids: HfId[], value: string): MutationResult {
  const result: MutationResult = { forward: [], inverse: [] };
  for (const id of ids) {
    const el = resolveEditable(parsed.document, id);
    if (!el) continue;
    const oldText = getOwnText(el);
    if (!setOwnText(el, value)) continue;
    const path = textPath(id);
    // getOwnText always returns string ("" for empty) — use it directly so
    // the forward patch is always op:'replace', not op:'add'. An op:'add' on
    // a text path is semantically wrong for external JSON-patch consumers
    // (the path already exists; add would fail on strict appliers).
    const p = scalarChange(path, oldText, value);
    result.forward.push(p.forward);
    result.inverse.push(p.inverse);
  }
  return result;
}

function replaceAssetId(
  parsed: ParsedDocument,
  el: Element,
  id: HfId,
  value: string,
  result: MutationResult,
) {
  const replacementId = replacementTimelineAssetId(parsed.document, el, value);
  if (replacementId === null) return;
  const patch = scalarChange(attrPath(id, "id"), el.getAttribute("id"), replacementId);
  el.setAttribute("id", replacementId);
  result.forward.push(patch.forward);
  result.inverse.push(patch.inverse);
}

function handleSetAttribute(
  parsed: ParsedDocument,
  ids: HfId[],
  name: string,
  value: string | null,
): MutationResult {
  validateSetAttribute(name, value);
  const result: MutationResult = { forward: [], inverse: [] };
  for (const id of ids) {
    const el = resolveEditable(parsed.document, id);
    if (!el) continue;
    const oldValue = el.getAttribute(name);
    const path = attrPath(id, name);
    if (value !== null) {
      if (name === "data-duration" && el.hasAttribute("data-end")) {
        // A panel field edits one element. A timeline trim also retimes linked clips and tweens.
        const change = handleSetTiming(parsed, [id], { duration: Number(value) }, "attribute");
        result.forward.push(...change.forward);
        result.inverse.push(...change.inverse);
        continue;
      }
      if (name === "src") replaceAssetId(parsed, el, id, value, result);
      el.setAttribute(name, value);
      const p = scalarChange(path, oldValue, value);
      result.forward.push(p.forward);
      result.inverse.push(p.inverse);
    } else if (oldValue !== null) {
      el.removeAttribute(name);
      const p = scalarDelete(path, oldValue);
      result.forward.push(p.forward);
      result.inverse.push(p.inverse);
    }
  }
  return name === "data-duration" ? updateAnchoredClips(parsed, ids, result) : result;
}

function updateAnchoredClips(
  parsed: ParsedDocument,
  ids: HfId[],
  result: MutationResult,
): MutationResult {
  if (!querySelectorAllDeep(parsed.document, "[data-end][data-duration]").length) return result;
  const anchors = ids.flatMap((id) => resolveEditable(parsed.document, id) ?? []);
  const affected = dependentClipEnds(
    parsed.document,
    anchors,
    querySelectorAllDeep(parsed.document, "[data-start]"),
    resolveReferenceIdTarget,
  );
  const dependents = affected.flatMap((el) => scopedIdForElement(el) ?? []);
  return dependents.length
    ? concatResults(result, handleSetTiming(parsed, dependents, {}, "attribute"))
    : result;
}

function clipSelectors(el: Element, id: HfId): string[] {
  const hfId = el.getAttribute("data-hf-id") ?? id;
  const domId = el.getAttribute("id");
  const own = [`[data-hf-id="${hfId}"]`, `[data-hf-id='${hfId}']`, `#${hfId}`];
  return domId ? [...own, `#${domId}`] : own;
}

/** What a timing change asks of the clip's tweens: a new length scales them, a new start alone shifts them. */
function clipRetime(
  targetSelector: string[],
  was: { start: number | null; duration: number | null },
  next: { start?: number; duration?: number },
): ClipTweenRetime | null {
  // A clip with no readable data-start plays from 0.
  const oldStart = Number.isFinite(was.start) ? Number(was.start) : 0;
  const newStart = next.start ?? oldStart;
  if (was.duration && next.duration && next.duration !== was.duration) {
    const timing = { oldStart, oldDuration: was.duration, newStart, newDuration: next.duration };
    return { kind: "scale", targetSelector, ...timing };
  }
  const delta = newStart - oldStart;
  return delta === 0 ? null : { kind: "shift", targetSelector, delta };
}

const tweenRoot = (parsed: ParsedDocument, { slot }: ScriptEdit) =>
  slot.element ? clipQueryRoot(slot.element) : parsed.document;

/** The animations a move would leave at their old time, moved in the steps `applySetTiming` takes. */
function leftBehindBy(parsed: ParsedDocument, steps: PartnerEdit[][]): string[] {
  const scripts = scriptEdits(parsed);
  const resolveTiming = createClipTimingResolver(parsed.document);
  const all = new Map<ScriptEdit, ClipTweenRetime[]>();
  for (const step of steps) {
    const retimes = new Map<ScriptEdit, ClipTweenRetime[]>();
    for (const { id, timing } of step) {
      const el = resolveEditable(parsed.document, id);
      const edit = el && scripts.of(el);
      const retime = edit && clipRetime(clipSelectors(el, id), resolveTiming(el), timing);
      if (retime) retimes.set(edit, [...(retimes.get(edit) ?? []), retime]);
    }
    for (const [edit, list] of retimes) {
      edit.after = retimeClipTweensInScript(edit.after, list, tweenRoot(parsed, edit)).script;
      all.set(edit, [...(all.get(edit) ?? []), ...list]);
    }
  }
  return [...all].flatMap(([edit, list]) =>
    tweensLeftBehind(edit.before, edit.after, list, tweenRoot(parsed, edit)),
  );
}

function validateTiming(
  parsed: ParsedDocument,
  ids: HfId[],
  op: Extract<EditOp, { type: "setTiming" }>,
): CanResult {
  const linked = op.linked === false ? null : planLinkedTiming(parsed, ids, op);
  if (linked?.refusal) return canErr("E_LINKED_PARTNER_CROSSED", linked.refusal);
  const own = ids.map((id) => ({ id, timing: op }));
  const partners = linked?.partners ?? [];
  const leftBehind = leftBehindBy(parsed, [own, ...partners.map((partner) => [partner])]);
  return leftBehind.length > 0 ? { ok: true, animationsLeftBehind: leftBehind } : CAN_OK;
}

// fallow-ignore-next-line complexity
function handleSetTiming(
  parsed: ParsedDocument,
  ids: HfId[],
  timing: { start?: number; duration?: number; trackIndex?: number },
  timingBefore: Map<Element, ClipTiming> | "attribute",
): MutationResult {
  const result: MutationResult = { forward: [], inverse: [] };

  const scripts = scriptEdits(parsed);
  const retimes = new Map<ScriptEdit, ClipTweenRetime[]>();

  for (const id of ids) {
    const el = resolveEditable(parsed.document, id);
    if (!el) continue;
    const edit = timingBefore === "attribute" ? null : scripts.of(el);

    const beforeAttributes = {
      start: el.getAttribute("data-start"),
      duration: el.getAttribute("data-duration"),
      end: el.getAttribute("data-end"),
      trackIndex: el.getAttribute("data-track-index"),
      layer: el.getAttribute("data-layer"),
    };
    const oldTiming =
      timingBefore === "attribute"
        ? readClipTiming(el)
        : (timingBefore.get(el) ?? readClipTiming(el));

    writeClipTiming(el, timing, () =>
      beforeAttributes.end != null && timing.start !== undefined ? oldTiming.duration : null,
    );
    const afterAttributes = {
      start: el.getAttribute("data-start"),
      duration: el.getAttribute("data-duration"),
      end: el.getAttribute("data-end"),
      trackIndex: el.getAttribute("data-track-index"),
      layer: el.getAttribute("data-layer"),
    };

    const recordAttributeChange = (
      path: string,
      before: string | null,
      after: string | null,
      numeric: boolean,
    ) => {
      if (before === after) return;
      const toPatchValue = (value: string): string | number => {
        if (!numeric) return value;
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : value;
      };
      if (after === null) {
        if (before === null) return;
        const patch = scalarDelete(path, toPatchValue(before));
        result.forward.push(patch.forward);
        result.inverse.push(patch.inverse);
        return;
      }
      const oldValue = before === null ? null : toPatchValue(before);
      const newValue = toPatchValue(after);
      const patch = scalarChange(path, oldValue, newValue);
      result.forward.push(patch.forward);
      result.inverse.push(patch.inverse);
    };

    recordAttributeChange(
      timingPath(id, "start"),
      beforeAttributes.start,
      afterAttributes.start,
      true,
    );
    recordAttributeChange(
      timingPath(id, "duration"),
      beforeAttributes.duration,
      afterAttributes.duration,
      true,
    );
    recordAttributeChange(timingPath(id, "end"), beforeAttributes.end, afterAttributes.end, true);
    recordAttributeChange(
      timingPath(id, "trackIndex"),
      beforeAttributes.trackIndex,
      afterAttributes.trackIndex,
      true,
    );
    recordAttributeChange(
      attrPath(id, "data-layer"),
      beforeAttributes.layer,
      afterAttributes.layer,
      false,
    );

    // The timeline rebuilds from its script on every seek, so a clip's tweens have to move with its attributes.
    const retime = edit && clipRetime(clipSelectors(el, id), oldTiming, timing);
    if (retime) retimes.set(edit, [...(retimes.get(edit) ?? []), retime]);
  }

  for (const [edit, list] of retimes)
    edit.after = retimeClipTweensInScript(edit.before, list, tweenRoot(parsed, edit)).script;

  scripts.flush(result);

  return timingBefore !== "attribute" &&
    (timing.start !== undefined || timing.duration !== undefined)
    ? updateAnchoredClips(parsed, ids, result)
    : result;
}

function handleSetHold(
  parsed: ParsedDocument,
  ids: HfId[],
  hold: { start: number; end: number; fill: "freeze" | "loop" },
): MutationResult {
  const result: MutationResult = { forward: [], inverse: [] };
  for (const id of ids) {
    const el = resolveEditable(parsed.document, id);
    if (!el) continue;

    const fields: Array<["start" | "end" | "fill", string]> = [
      ["start", String(hold.start)],
      ["end", String(hold.end)],
      ["fill", hold.fill],
    ];

    for (const [field, newVal] of fields) {
      const attrName = `data-hold-${field}`;
      const oldVal = el.getAttribute(attrName);
      const path = holdPath(id, field);
      el.setAttribute(attrName, newVal);
      const p = scalarChange(path, oldVal, newVal);
      result.forward.push(p.forward);
      result.inverse.push(p.inverse);
    }
  }
  return result;
}

function resolveRemovable(
  document: Document,
  id: HfId,
  externalRefs?: HoldsCompositionRootOptions,
): Element | null {
  const el = resolveScoped(document, id);
  return el && !holdsCompositionRoot(document, el, externalRefs) ? el : null;
}

function handleRemoveElement(
  parsed: ParsedDocument,
  ids: HfId[],
  externalRefs?: HoldsCompositionRootOptions,
): MutationResult {
  const result: MutationResult = { forward: [], inverse: [] };
  const scripts = scriptEdits(parsed);
  const removedByScript = new Map<
    string,
    { edit: ScriptEdit; hfSelectors: Set<string>; domIdSelectors: Set<string> }
  >();

  for (const id of ids) {
    const el = resolveRemovable(parsed.document, id, externalRefs);
    if (!el) continue;
    const edit = scripts.of(el);
    const parentEl = el.parentElement;
    const parentId = parentEl ? scopedIdForElement(parentEl) : null;
    const siblingIndex = getSiblingIndex(el);
    const childNodeIndex = getChildNodeIndex(el);
    const html = el.outerHTML;
    const subtree = collectSubtreeSelectors(el);

    el.remove();

    const path = elementPath(id);
    result.forward.push(patchRemove(path));
    result.inverse.push(patchAdd(path, { html, parentId, siblingIndex, childNodeIndex }));

    if (edit) recordRemovedSelectors(removedByScript, edit, subtree);
  }

  for (const { edit, hfSelectors, domIdSelectors } of removedByScript.values()) {
    dropSurvivingSelectors(parsed.document, edit.slot.path, domIdSelectors);
    dropSurvivingSelectors(parsed.document, edit.slot.path, hfSelectors);
    if (hfSelectors.size > 0 || domIdSelectors.size > 0) {
      edit.after = cascadeRemoveAnimations(edit.after, hfSelectors, domIdSelectors);
    }
  }

  scripts.flush(result);

  return result;
}

// ─── addElement handler ───────────────────────────────────────────────────────

/**
 * Stamp data-hf-id onto every un-stamped element in `root` and its
 * descendants, minting ids against `assigned` (the live document's id set).
 * Returns the minted id of `root` (or its existing id if already stamped).
 */
function mintFragmentIds(root: Element, assigned: Set<string>): string {
  const elements = [root, ...querySelectorAllDeep(root, "*")];
  for (const el of elements) {
    const pinned = el.getAttribute("data-hf-id");
    if (pinned) assigned.add(pinned);
  }
  for (const el of elements) {
    if (el.getAttribute("data-hf-id") || EXCLUDED_TAGS.has(el.tagName.toLowerCase())) continue;
    el.setAttribute("data-hf-id", mintHfId(el, assigned));
  }
  return root.getAttribute("data-hf-id") ?? "";
}

/**
 * Insert an HTML fragment (single-root) as a child of `parent` at `index`.
 * Mints ids against the LIVE document's existing id set so new ids can never
 * collide with elements already in the composition. Returns the minted root id
 * via result.meta.newId — mirrors the `animationId` pattern in addGsapTween.
 *
 * Inverse = patchRemove of the new element's path; mirrors handleRemoveElement's
 * inverse = patchAdd. Forward/inverse are thus symmetric with that handler.
 */
/**
 * Parse an HTML fragment in the target document and return its single root
 * element, or null when it is empty, multi-root, or contains a <script>.
 * The dispatch path skips validateOp, so these guards are re-enforced here:
 * never insert raw <script>, never silently drop extra roots.
 */
function parseInsertableFragment(parent: Element, html: string): Element | null {
  // Same holder as apply-patches.ts to avoid cross-document issues.
  const tmp = holderUnder(parent);
  tmp.innerHTML = html;
  if (queryIncludingTemplates(tmp, "script").length > 0) return null;
  const node = tmp.firstElementChild;
  if (!node || node.nextElementSibling || isNonContentElement(node)) return null;
  return node;
}

const CONTEXT_A_PAGE_READS_DIFFERENTLY =
  /^(?:svg|math|foreignobject|desc|title|textarea|xmp|noscript|iframe|noembed|noframes)$/i;

/** Whether a page with `html` under `parent` opens again: setting it with innerHTML never refuses. */
function opensInAPage(html: string, parent: Element | null): boolean {
  let page = html;
  let wrappers = 0;
  for (let up = parent; up; up = up.parentElement)
    if (CONTEXT_A_PAGE_READS_DIFFERENTLY.test(up.localName)) {
      page = `<${up.localName}>${page}</${up.localName}>`;
      wrappers++;
    }
  try {
    let at: Node | null = parseHTML(page).document;
    for (; at && wrappers > 0; wrappers--) {
      const leftByStrayEndTag = at.childNodes.length !== 1;
      if (leftByStrayEndTag) return false;
      at = at.firstChild;
    }
    return true;
  } catch (error) {
    if (error instanceof HtmlReadUnlikeBrowserError) return false;
    throw error;
  }
}

function handleAddElement(
  parsed: ParsedDocument,
  parent: HfId | null,
  index: number,
  html: string,
): MutationResult {
  // Resolve parent element (null → document body). Narrow rather than assert:
  // _dispatch does not run validateOp, so a bad parent id must not crash here.
  const parentEl =
    parent === null
      ? ((parsed.document as Document & { body?: Element | null }).body ?? null)
      : resolveEditable(parsed.document, parent);
  if (!parentEl || !opensInAPage(html, parentEl)) return EMPTY;

  const node = parseInsertableFragment(parentEl, html);
  if (!node) return EMPTY;

  // Mint ids against the LIVE doc's existing id set (the #1 landmine — a fresh
  // ensureHfIds(fragment) is blind to existing doc ids and can collide).
  // Order: mint → capture outerHTML → insert → build patch (id needed for path).
  const assigned = hfIdsOf(parsed.document);
  const newId = mintFragmentIds(node, assigned);
  const stampedHtml = node.outerHTML;

  // Insert at `index` — append if index >= childCount (RFC-6902 insert semantics).
  const ref = Array.from(parentEl.children)[index] ?? null;
  parentEl.insertBefore(node, ref);

  // parentId for the inverse/replay patch: preserve the caller's id verbatim
  // (scoped "hf-host/hf-leaf" path or composition id), not the bare data-hf-id —
  // apply-patches resolves it via findById→resolveScoped, so dropping the host
  // prefix would re-insert under the wrong (canonical) parent on redo/replay.
  const parentId = parent;

  const path = elementPath(newId);
  return {
    forward: [patchAdd(path, { html: stampedHtml, parentId, siblingIndex: index })],
    inverse: [patchRemove(path)],
    meta: { newId },
  };
}

function handleReorderElements(
  parsed: ParsedDocument,
  entries: Array<{ target: HfId; zIndex: number }>,
): MutationResult {
  const result: MutationResult = { forward: [], inverse: [] };
  // Last write wins per target — a duplicated target collapses to one zIndex
  // patch instead of emitting redundant same-path patches in one dispatch.
  const lastByTarget = new Map<HfId, number>();
  for (const { target, zIndex } of entries) lastByTarget.set(target, zIndex);
  for (const [target, zIndex] of lastByTarget) {
    const sub = handleSetStyle(parsed, [target], { zIndex: String(zIndex) });
    result.forward.push(...sub.forward);
    result.inverse.push(...sub.inverse);
  }
  return result;
}

// fallow-ignore-next-line complexity
function handleSetCompositionMetadata(
  parsed: ParsedDocument,
  op: { width?: number; height?: number; duration?: number },
): MutationResult {
  const result: MutationResult = { forward: [], inverse: [] };
  const root = findRoot(parsed.document);
  if (!root) return result;

  // The runtime treats data-width/data-height as a FORCED override of inline
  // style when present (core/runtime/init.ts applyCompositionSizing). So:
  // style is always written; the data-* attribute is updated only when the
  // composition already carries it — otherwise a style-only write would be
  // clobbered on load. Absent attributes stay absent (keeps inverses exact).
  if (op.width !== undefined) {
    const styles = getElementStyles(root);
    const oldAttr = root.getAttribute("data-width");
    const oldWidth = oldAttr ?? styles["width"] ?? null;
    const newVal = `${op.width}px`;
    setElementStyles(root, { width: newVal });
    if (oldAttr !== null) root.setAttribute("data-width", String(op.width));
    const path = metaPath("width");
    const p = scalarChange(path, oldWidth !== null ? parseFloat(oldWidth) : null, op.width);
    result.forward.push(p.forward);
    result.inverse.push(p.inverse);
  }

  if (op.height !== undefined) {
    const styles = getElementStyles(root);
    const oldAttr = root.getAttribute("data-height");
    const oldHeight = oldAttr ?? styles["height"] ?? null;
    const newVal = `${op.height}px`;
    setElementStyles(root, { height: newVal });
    if (oldAttr !== null) root.setAttribute("data-height", String(op.height));
    const path = metaPath("height");
    const p = scalarChange(path, oldHeight !== null ? parseFloat(oldHeight) : null, op.height);
    result.forward.push(p.forward);
    result.inverse.push(p.inverse);
  }

  if (op.duration !== undefined) {
    const oldDur = root.getAttribute("data-duration");
    const oldVal = oldDur !== null ? parseFloat(oldDur) : null;
    root.setAttribute("data-duration", String(op.duration));
    const path = metaPath("duration");
    const p = scalarChange(path, oldVal, op.duration);
    result.forward.push(p.forward);
    result.inverse.push(p.inverse);
  }

  return result;
}

// ─── Variable JSON model helpers ─────────────────────────────────────────────
// readVariableDefault / writeVariableDefault now live in ./variableModel.ts,
// shared with the patch-replay path (apply-patches.ts) so the model shape can't
// diverge between forward mutation and replay.

/**
 * True when the value is a FontValue or ImageValue object
 * (object-valued; must NOT be written as a CSS custom property).
 */
function isObjectVariableValue(
  value: string | number | boolean | FontValue | ImageValue,
): value is FontValue | ImageValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A declared id is always settable; an undeclared one lives only as `--{id}`, so CSS must be able to name it. */
function canSetVariable(parsed: ParsedDocument, id: string): boolean {
  if (isStylePropertyName(id)) return true;
  const declEl = declarationElement(parsed.document, parsed.wrapped, id);
  return declEl !== null && findVariableDeclaration(declEl, id) !== undefined;
}

function handleSetVariableValue(
  parsed: ParsedDocument,
  id: string,
  value: string | number | boolean | FontValue | ImageValue,
): MutationResult {
  const root = findRoot(parsed.document);
  if (!root) return EMPTY;
  if (!canSetVariable(parsed, id)) return EMPTY;
  const declEl = declarationElement(parsed.document, parsed.wrapped, id);

  const modelPath = variablePath(id);
  const oldVarDefault = readVariableDefault(declEl, id);

  // Update the JSON model (B1 — drives the runtime) and keep the CSS custom
  // prop as secondary / compat for compositions that CSS-bind directly to
  // --{id}. Object values (font / image) are not valid CSS custom property
  // values (LOCKED §7) — cssCompatChange clears any stale scalar prop instead.
  // Emitting separate model + style patches keeps apply-patches.ts pure per
  // path type, so inverse patches restore the exact pre-call state.
  writeVariableDefault(declEl, id, value);
  const modelP = valueChange(modelPath, oldVarDefault ?? null, value);
  const forward: JsonPatchOp[] = [modelP.forward];
  const inverse: JsonPatchOp[] = [modelP.inverse];

  const css = cssCompatChange(parsed, id, isObjectVariableValue(value) ? null : value);
  if (css) {
    forward.push(css.forward);
    inverse.push(css.inverse);
  }

  return { forward, inverse };
}

/**
 * Keep the `--{id}` CSS compat custom property on the root in sync with a
 * scalar default (same secondary channel handleSetVariableValue maintains).
 * Pass null to clear. Returns the patch pair, or null when there is no root
 * or nothing to change.
 */
function cssCompatChange(
  parsed: ParsedDocument,
  id: string,
  value: string | number | boolean | null,
): { forward: JsonPatchOp; inverse: JsonPatchOp } | null {
  const newVal = variableCssValue(value);
  const root = findRoot(parsed.document);
  const rootId = root?.getAttribute("data-hf-id");
  if (!root || !rootId || !isStylePropertyName(id)) return null;
  const cssVar = `--${id}`;
  const oldCssValue = getElementStyles(root)[cssVar] ?? null;
  if (newVal !== null) {
    if (oldCssValue === newVal) return null;
    setElementStyles(root, { [cssVar]: newVal });
    return scalarChange(stylePath(rootId, cssVar), oldCssValue, newVal);
  }
  if (oldCssValue === null) {
    if (typeof value !== "string") return null;
    const clearHostCopy = patchRemove(stylePath(rootId, cssVar));
    return { forward: clearHostCopy, inverse: clearHostCopy };
  }
  setElementStyles(root, { [cssVar]: null });
  return scalarDelete(stylePath(rootId, cssVar), oldCssValue);
}

/**
 * Declaration ops need an element that survives serialize() to carry
 * `data-composition-variables`. Full-document comps use `<html>`; wrapped
 * template/fragment comps use their composition root div (the synthetic
 * `<html>` is stripped on save). Only a wrapped input with no root element at
 * all (an empty body) has nowhere durable to write.
 */
function fragmentCompositionErr(parsed: ParsedDocument): CanResult | null {
  if (declarationElement(parsed.document, parsed.wrapped)) return null;
  return canErr(
    "E_FRAGMENT_COMPOSITION",
    "Fragment compositions cannot carry variable declarations.",
    "The composition has no root element to hold data-composition-variables. Add a composition root or convert to a full HTML document.",
  );
}

function invalidDeclarationErr(): CanResult {
  return canErr(
    "E_INVALID_ARGS",
    "Not a valid variable declaration.",
    "Requires id, label, type (string|number|color|boolean|enum|font|image), and a default matching the type; enum also requires options[].",
  );
}

// A variable id becomes a CSS custom-property name (`--{id}`), a `data-var-*`
// attribute value, and a CLI `--variables` key. isCompositionVariable only
// checks it is a non-empty string, so the SDK — the last gate before Studio /
// CSS / CLI make those assumptions — enforces a safe identifier shape here.
const VALID_VARIABLE_ID = /^[A-Za-z_][A-Za-z0-9_-]*$/;

function isValidVariableId(id: string): boolean {
  return VALID_VARIABLE_ID.test(id);
}

function invalidVariableIdErr(id: string): CanResult {
  return canErr(
    "E_INVALID_VARIABLE_ID",
    `Variable id ${JSON.stringify(id)} is not a valid identifier.`,
    "Ids must match /^[A-Za-z_][A-Za-z0-9_-]*$/ because they become CSS custom-property names (--id), data-var-* attribute values, and CLI --variables keys.",
  );
}

/**
 * Shared can() precondition for declareVariable/updateVariableDeclaration:
 * refuse fragment compositions, non-declaration shapes, and malformed ids.
 * Returns the CanResult to surface, or null when the declaration is well-formed.
 * The shape check runs before the id access so a null/non-object declaration
 * yields a CanResult, not a TypeError.
 */
function declarationPreconditionErr(
  parsed: ParsedDocument,
  declaration: CompositionVariable,
): CanResult | null {
  const fragmentErr = fragmentCompositionErr(parsed);
  if (fragmentErr) return fragmentErr;
  if (!isCompositionVariable(declaration)) return invalidDeclarationErr();
  if (!isValidVariableId(declaration.id)) return invalidVariableIdErr(declaration.id);
  return null;
}

function handleDeclareVariable(
  parsed: ParsedDocument,
  declaration: CompositionVariable,
): MutationResult {
  // Defensive re-check of can(): never write an invalid or duplicate
  // declaration into the schema. Resolve the element that survives serialize
  // (root div for wrapped template comps, <html> otherwise); no element = a
  // bare fragment where a declaration would be lost on save.
  const declEl = declarationElement(parsed.document, parsed.wrapped);
  if (!declEl) return EMPTY;
  if (!isCompositionVariable(declaration)) return EMPTY;
  if (!isValidVariableId(declaration.id)) return EMPTY;
  const existing = declarationElement(parsed.document, parsed.wrapped, declaration.id);
  if (findVariableDeclaration(existing, declaration.id) !== undefined) return EMPTY;
  if (!writeVariableDeclaration(declEl, declaration)) return EMPTY;
  const path = variableDeclPath(declaration.id);
  const result: MutationResult = {
    forward: [patchAdd(path, declaration)],
    inverse: [patchRemove(path)],
  };
  // Same CSS compat channel every other variable op maintains — a composition
  // CSS-bound to var(--id) must resolve regardless of which op set the value.
  if (isScalar(declaration.default)) {
    const css = cssCompatChange(parsed, declaration.id, declaration.default);
    if (css) {
      result.forward.push(css.forward);
      result.inverse.push(css.inverse);
    }
  }
  return result;
}

function handleUpdateVariableDeclaration(
  parsed: ParsedDocument,
  id: string,
  declaration: CompositionVariable,
): MutationResult {
  const declEl = declarationElement(parsed.document, parsed.wrapped, id);
  if (!declEl) return EMPTY;
  if (!isCompositionVariable(declaration) || declaration.id !== id) return EMPTY;
  const old = findVariableDeclaration(declEl, id);
  if (old === undefined) return EMPTY;
  writeVariableDeclaration(declEl, declaration);
  const p = valueChange(variableDeclPath(id), old, declaration);
  const result: MutationResult = { forward: [p.forward], inverse: [p.inverse] };

  // Default changed → keep the CSS compat prop in sync (set for scalars,
  // clear when the new default is object-valued font/image), and emit the
  // paired /variables value patch so the T3 override-set's var.{id} entry
  // agrees with the varDecl.{id} snapshot regardless of replay order.
  const oldDefault = old.default;
  const newDefault = declaration.default;
  if (JSON.stringify(oldDefault) !== JSON.stringify(newDefault)) {
    const valueP = valueChange(variablePath(id), oldDefault ?? null, newDefault);
    result.forward.push(valueP.forward);
    result.inverse.push(valueP.inverse);
    const css = cssCompatChange(parsed, id, isScalar(newDefault) ? newDefault : null);
    if (css) {
      result.forward.push(css.forward);
      result.inverse.push(css.inverse);
    }
  }
  return result;
}

function handleRemoveVariableDeclaration(parsed: ParsedDocument, id: string): MutationResult {
  const declEl = declarationElement(parsed.document, parsed.wrapped, id);
  if (!declEl) return EMPTY;
  const old = findVariableDeclaration(declEl, id);
  if (old === undefined) return EMPTY;
  removeVariableDeclarationEntry(declEl, id);
  const path = variableDeclPath(id);
  const result: MutationResult = {
    forward: [patchRemove(path)],
    inverse: [patchAdd(path, old)],
  };
  const css = cssCompatChange(parsed, id, null);
  if (css) {
    result.forward.push(css.forward);
    result.inverse.push(css.inverse);
  }
  return result;
}

// ─── GSAP selector helpers ───────────────────────────────────────────────────

const SIMPLE_CSS_ID_RE = /^[^\s.#,>+~:[\]()'"\\]+$/;

function attrSelectors(attr: "id" | "data-hf-id", value: string): string[] {
  const escapedDouble = escapeHfId(value);
  const escapedSingle = value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  const selectors = [`[${attr}="${escapedDouble}"]`, `[${attr}='${escapedSingle}']`];
  if (SIMPLE_CSS_ID_RE.test(value)) selectors.push(`#${value}`);
  return selectors;
}

function elementSelectors(el: Element): { hf: string[]; domId: string[] } {
  const hfId = el.getAttribute("data-hf-id");
  const domId = el.getAttribute("id");
  return {
    hf: hfId ? attrSelectors("data-hf-id", hfId) : [],
    domId: domId ? attrSelectors("id", domId) : [],
  };
}

function collectSubtreeSelectors(el: Element): { hf: string[]; domId: string[] } {
  const collected = elementSelectors(el);
  for (const child of querySelectorAllDeep(el, "[data-hf-id], [id]")) {
    const childSelectors = elementSelectors(child);
    collected.hf.push(...childSelectors.hf);
    collected.domId.push(...childSelectors.domId);
  }
  return collected;
}

function recordRemovedSelectors(
  removedByScript: Map<
    string,
    { edit: ScriptEdit; hfSelectors: Set<string>; domIdSelectors: Set<string> }
  >,
  edit: ScriptEdit,
  subtree: { hf: string[]; domId: string[] },
): void {
  let bucket = removedByScript.get(edit.slot.path);
  if (!bucket) {
    bucket = { edit, hfSelectors: new Set(), domIdSelectors: new Set() };
    removedByScript.set(edit.slot.path, bucket);
  }
  for (const s of subtree.hf) bucket.hfSelectors.add(s);
  for (const s of subtree.domId) bucket.domIdSelectors.add(s);
}

function dropSurvivingSelectors(
  document: Document,
  slotPath: string,
  candidates: Set<string>,
): void {
  if (candidates.size === 0) return;
  const body = (document as Document & { body?: Element | null }).body ?? null;
  const elements = [...(body ? [body] : []), ...querySelectorAllDeep(document, "[id]")];
  for (const el of elements) {
    const selectors = elementSelectors(el).domId;
    if (!selectors.some((s) => candidates.has(s))) continue;
    if (gsapScriptFor(document, el).path !== slotPath) continue;
    for (const s of selectors) candidates.delete(s);
    if (candidates.size === 0) return;
  }
}

function cascadeRemoveAnimations(
  script: string,
  hfSelectors: ReadonlySet<string>,
  domIdSelectors: ReadonlySet<string>,
): string {
  let current = script;
  for (;;) {
    const located = parseGsapScriptAcornForWrite(current)?.located ?? [];
    const hfRemove = located.filter(({ animation }) => hfSelectors.has(animation.targetSelector));
    const remaining = located.filter(
      ({ animation }) =>
        !hfSelectors.has(animation.targetSelector) && !domIdSelectors.has(animation.targetSelector),
    );
    const domRemove =
      domIdSelectors.size > 0 && !hasTimelineRelativePlacement(current, remaining)
        ? located.filter(({ animation }) => domIdSelectors.has(animation.targetSelector))
        : [];
    const remove = [...new Set([...hfRemove, ...domRemove].map(({ id }) => id))];
    if (remove.length === 0) return current;
    const next = editAnimationsInScript(current, { remove });
    if (next === current) return current;
    current = next;
  }
}

// ─── addWithKeyframes / replaceWithKeyframes handlers ────────────────────────

function handleAddWithKeyframes(
  parsed: ParsedDocument,
  op: Extract<EditOp, { type: "addWithKeyframes" }>,
): MutationResult {
  const slot = scriptOfSelector(parsed, op.targetSelector);
  const script = slot.text;
  if (!script) throw new Error("No GSAP script block found in the composition.");
  // Dispatch skips validateOp — re-enforce the empty-keyframes guard here so we
  // never emit a degenerate `keyframes: {}` tween.
  if (op.keyframes.length === 0) return EMPTY;
  const { script: newScript, id: animationId } = addAnimationWithKeyframesToScript(
    script,
    op.targetSelector,
    op.position,
    op.duration,
    op.keyframes,
    op.ease,
  );
  if (!animationId) return EMPTY;
  return { ...writeScript(slot, script, newScript), meta: { animationId } };
}

function handleReplaceWithKeyframes(
  parsed: ParsedDocument,
  op: Extract<EditOp, { type: "replaceWithKeyframes" }>,
): MutationResult {
  const slot = scriptHolding(parsed, op.animationId);
  const script = slot.text;
  if (!script) throw new Error("No GSAP script block found in the composition.");
  if (op.keyframes.length === 0) return EMPTY;
  // #11: tween IDs are position-derived and re-point after any structural edit,
  // so a stale `animationId` can resolve to a DIFFERENT tween. Require the
  // located animation to still target the selector the caller expects; if it is
  // absent or now points at another element, bail rather than silently replace
  // the wrong tween. (validateOp's gsapAnimationMissing only catches absent ids.)
  const located = locateGsapAnimation(parsed, op.animationId);
  if (!located || located.animation.targetSelector !== op.targetSelector) return EMPTY;
  // Step 1: remove the existing tween. Position-derived IDs renumber, so the
  // inverse patch restores the full GSAP script rather than trying to re-insert
  // by ID (handled by the coarse writeScript patch pair).
  const afterRemove = removeAnimationFromScript(script, op.animationId);
  // Defense in depth: if the id resolved to nothing the script is unchanged —
  // bail rather than degrade the replace into a plain add (duplicate tween).
  if (afterRemove === script) return EMPTY;
  // Step 2: insert the replacement keyframed tween.
  const { script: newScript, id: animationId } = addAnimationWithKeyframesToScript(
    afterRemove,
    op.targetSelector,
    op.position,
    op.duration,
    op.keyframes,
    op.ease,
  );
  if (!animationId) return EMPTY;
  return { ...writeScript(slot, script, newScript), meta: { animationId } };
}

// ─── setClassStyle handler ────────────────────────────────────────────────────

function handleSetClassStyle(
  parsed: ParsedDocument,
  selector: string,
  styles: Record<string, string | null>,
): MutationResult {
  const oldCss = getStyleSheet(parsed.document);
  const newCss = upsertCssRule(oldCss, selector, styles);
  if (newCss === oldCss) return EMPTY;
  setStyleSheet(parsed.document, newCss);
  const path = styleSheetPath();
  return {
    forward: [
      oldCss === "" ? { op: "add", path, value: newCss } : { op: "replace", path, value: newCss },
    ],
    inverse: [oldCss === "" ? { op: "remove", path } : { op: "replace", path, value: oldCss }],
  };
}

// ─── GSAP script patch helpers ───────────────────────────────────────────────

/** Writes `newScript` into the slot's composition and records the patch pair that undoes it. */
function writeScript(slot: GsapScriptSlot, oldScript: string, newScript: string): MutationResult {
  slot.write(newScript);
  return {
    forward: [{ op: "replace", path: slot.path, value: newScript }],
    inverse: [{ op: "replace", path: slot.path, value: oldScript }],
  };
}

/** The script of the composition that the element `id` belongs to. */
const scriptOfElement = (parsed: ParsedDocument, id: string) =>
  gsapScriptFor(parsed.document, resolveScoped(parsed.document, id));

/** The script of the composition that the first element `selector` matches belongs to. */
const scriptOfSelector = (parsed: ParsedDocument, selector: string) =>
  gsapScriptFor(parsed.document, querySelectorAllDeep(parsed.document, selector)[0] ?? null);

const scriptHolding = (parsed: ParsedDocument, animationId: string) =>
  gsapScriptWhere(parsed.document, (script) =>
    Boolean(
      parseGsapScriptAcornForWrite(script)?.located.some(
        (l) => l.id === animationId || l.sharedIds?.includes(animationId),
      ),
    ),
  );

const scriptHoldingLabel = (parsed: ParsedDocument, name: string) =>
  gsapScriptWhere(parsed.document, (script) =>
    extractGsapLabels(script).some((l) => l.name === name),
  );

const topLevelScript = (parsed: ParsedDocument) => gsapScriptFor(parsed.document, null);

interface ScriptEdit {
  slot: GsapScriptSlot;
  before: string;
  after: string;
}

/** The scripts an op edits, one per composition, each read once and written back once with its own patch pair. */
function scriptEdits(parsed: ParsedDocument) {
  const open = new Map<string, ScriptEdit>();
  return {
    of(el: Element) {
      const slot = gsapScriptFor(parsed.document, el);
      if (slot.text === null) return null;
      let edit = open.get(slot.path);
      if (!edit) {
        edit = { slot, before: slot.text, after: slot.text };
        open.set(slot.path, edit);
      }
      return edit;
    },
    flush(result: MutationResult) {
      for (const { slot, before, after } of open.values()) {
        if (after === before) continue;
        const change = writeScript(slot, before, after);
        result.forward.push(...change.forward);
        result.inverse.push(...change.inverse);
      }
    },
  };
}

// ─── Phase 3b handlers ───────────────────────────────────────────────────────

// Build the GSAP target selector for an add op. New SDK tweens always emit the
// canonical [data-hf-id="…"] form.
//
// Resolve the target first: a normal element resolves to itself (hf-id ==
// target). A sub-composition ROOT addressed by its composition id resolves —
// via resolveScoped's comp-id fallback — to the host element, whose own
// data-hf-id we then emit. The fidelity resolver unifies this with the server
// writer's [data-composition-id="…"] form because both querySelector to the
// same host node.
function gsapTargetSelector(
  document: Parameters<typeof resolveScoped>[0],
  bareTarget: string,
): string {
  const el = resolveScoped(document, bareTarget);
  if (!el) return `[data-hf-id="${escapeHfId(bareTarget)}"]`;
  const hfId = el.getAttribute("data-hf-id");
  if (hfId) return `[data-hf-id="${escapeHfId(hfId)}"]`;
  // Resolved a sub-comp root that carries data-composition-id but no own
  // data-hf-id (rare/defensive) — address it by its composition id.
  const compId = el.getAttribute("data-composition-id");
  if (compId) return `[data-composition-id="${escapeHfId(compId)}"]`;
  return `[data-hf-id="${escapeHfId(bareTarget)}"]`;
}

// fallow-ignore-next-line complexity
function handleAddGsapTween(
  parsed: ParsedDocument,
  target: HfId,
  tween: GsapTweenSpec,
): MutationResult {
  const slot = scriptOfElement(parsed, target);
  const script = slot.text;
  if (!script) throw new Error("No GSAP script block found in the composition.");

  const extras: Record<string, unknown> = {};
  if (tween.repeat !== undefined) extras.repeat = tween.repeat;
  if (tween.yoyo !== undefined) extras.yoyo = tween.yoyo;
  if (tween.stagger !== undefined) extras.stagger = tween.stagger;

  // A fromTo's destination may arrive as either `toProperties` or `properties`
  // (the Studio add path sets `properties`). Fall back the same way for every
  // method — the old fromTo-only branch read `toProperties` alone and wrote an
  // empty to-vars object, so fromTo animations added via cutover animated to {}.
  const toProps = (tween.toProperties ?? tween.properties ?? {}) as Record<string, number | string>;

  // Scoped ids like "hf-host/hf-leaf" must use the bare leaf id in the GSAP
  // selector — only the leaf part is written as data-hf-id on the DOM element.
  const bareTarget = target.includes("/") ? (target.split("/").at(-1) ?? target) : target;
  const animation: Omit<GsapAnimation, "id"> = {
    targetSelector: gsapTargetSelector(parsed.document, bareTarget),
    method: tween.method,
    position: tween.position ?? 0,
    ...(tween.duration !== undefined ? { duration: tween.duration } : {}),
    ...(tween.ease ? { ease: tween.ease } : {}),
    properties: toProps,
    ...(tween.fromProperties
      ? { fromProperties: tween.fromProperties as Record<string, number | string> }
      : {}),
    ...(Object.keys(extras).length > 0 ? { extras } : {}),
  };

  const { script: newScript, id: animationId } = addAnimationToScript(script, animation);
  if (!animationId) return EMPTY;
  return { ...writeScript(slot, script, newScript), meta: { animationId } };
}

// fallow-ignore-next-line complexity
function handleSetGsapTween(
  parsed: ParsedDocument,
  animationId: string,
  properties: Partial<GsapTweenSpec>,
): MutationResult {
  const slot = scriptHolding(parsed, animationId);
  const script = slot.text;
  if (!script) throw new Error("No GSAP script block found in the composition.");

  const updates: Partial<GsapAnimation> = {};
  if (properties.duration !== undefined) updates.duration = properties.duration;
  if (properties.ease !== undefined) updates.ease = properties.ease;
  if (properties.position !== undefined) updates.position = properties.position;

  const toProps = properties.toProperties ?? properties.properties;
  if (toProps) updates.properties = toProps as Record<string, number | string>;
  if (properties.fromProperties)
    updates.fromProperties = properties.fromProperties as Record<string, number | string>;

  const extras: Record<string, unknown> = {};
  if (properties.repeat !== undefined) extras.repeat = properties.repeat;
  if (properties.yoyo !== undefined) extras.yoyo = properties.yoyo;
  if (properties.stagger !== undefined) extras.stagger = properties.stagger;
  if (Object.keys(extras).length > 0) updates.extras = extras;

  const newScript = updateAnimationInScript(script, animationId, updates);
  if (newScript === script) return EMPTY;
  return writeScript(slot, script, newScript);
}

function handleRemoveGsapProperty(
  parsed: ParsedDocument,
  animationId: string,
  property: string,
  from: boolean | undefined,
): MutationResult {
  const slot = scriptHolding(parsed, animationId);
  const script = slot.text;
  if (!script) return EMPTY;
  const newScript = removePropertyFromAnimation(script, animationId, property, from ?? false);
  if (newScript === script) return EMPTY;
  return writeScript(slot, script, newScript);
}

function handleRemoveGsapTween(parsed: ParsedDocument, animationId: string): MutationResult {
  const slot = scriptHolding(parsed, animationId);
  const script = slot.text;
  if (!script) throw new Error("No GSAP script block found in the composition.");
  const newScript = removeAnimationFromScript(script, animationId);
  if (newScript === script) return EMPTY;
  return writeScript(slot, script, newScript);
}

function handleRemoveAllKeyframes(parsed: ParsedDocument, animationId: string): MutationResult {
  const slot = scriptHolding(parsed, animationId);
  const script = slot.text;
  if (!script) return EMPTY;
  const newScript = removeAllKeyframesFromScript(script, animationId);
  if (newScript === script) return EMPTY;
  return writeScript(slot, script, newScript);
}

function handleConvertToKeyframes(
  parsed: ParsedDocument,
  animationId: string,
  resolvedFromValues?: Record<string, number | string>,
): MutationResult {
  const slot = scriptHolding(parsed, animationId);
  const script = slot.text;
  if (!script) return EMPTY;
  const newScript = convertToKeyframesFromScript(script, animationId, resolvedFromValues);
  if (newScript === script) return EMPTY;
  return writeScript(slot, script, newScript);
}

function handleMaterializeKeyframes(
  parsed: ParsedDocument,
  animationId: string,
  keyframes: Array<{
    percentage: number;
    properties: Record<string, number | string>;
    ease?: string;
  }>,
  easeEach?: string,
  resolvedSelector?: string,
): MutationResult {
  const slot = scriptHolding(parsed, animationId);
  const script = slot.text;
  if (!script) return EMPTY;
  const newScript = materializeKeyframesFromScript(
    script,
    animationId,
    keyframes,
    easeEach,
    resolvedSelector,
  );
  if (newScript === script) return EMPTY;
  return writeScript(slot, script, newScript);
}

function handleSplitIntoPropertyGroups(
  parsed: ParsedDocument,
  animationId: string,
): MutationResult {
  const slot = scriptHolding(parsed, animationId);
  const script = slot.text;
  if (!script) return EMPTY;
  const { script: newScript } = splitIntoPropertyGroupsFromScript(script, animationId);
  if (newScript === script) return EMPTY;
  return writeScript(slot, script, newScript);
}

function handleSplitAnimations(
  parsed: ParsedDocument,
  op: Extract<EditOp, { type: "splitAnimations" }>,
): MutationResult {
  const slot = scriptOfElement(parsed, op.originalId);
  const script = slot.text;
  if (!script) return EMPTY;
  const { script: newScript } = splitAnimationsInScript(script, {
    originalId: op.originalId,
    newId: op.newId,
    splitTime: op.splitTime,
    elementStart: op.elementStart,
    elementDuration: op.elementDuration,
  });
  if (newScript === script) return EMPTY;
  return writeScript(slot, script, newScript);
}

function handleArcPathScript(
  slot: GsapScriptSlot,
  oldScript: string,
  newScript: string,
): MutationResult {
  if (newScript === oldScript) return EMPTY;
  return writeScript(slot, oldScript, newScript);
}

function handleDeleteAllForSelector(parsed: ParsedDocument, selector: string): MutationResult {
  const slot = scriptOfSelector(parsed, selector);
  const script = slot.text;
  if (!script) return EMPTY;
  const parsedForWrite = parseGsapScriptAcornForWrite(script);
  if (!parsedForWrite) return EMPTY;
  // Compare quote-insensitively: [data-hf-id='x'] and [data-hf-id="x"] are the
  // same selector. A strict === missed the alternate quote style and matched
  // nothing while can() reported ok.
  const wanted = selector.replace(/'/g, '"');
  const matching = parsedForWrite.located.filter(
    (l) => l.animation.targetSelector.replace(/'/g, '"') === wanted,
  );
  if (matching.length === 0) return EMPTY;
  let newScript = script;
  for (const m of [...matching].reverse()) {
    newScript = removeAnimationFromScript(newScript, m.id);
  }
  if (newScript === script) return EMPTY;
  // ponytail: skips stripStudioEditsFromTarget (data-hf-studio-path-offset cleanup) —
  // studio path offset is cosmetic once all animations are gone; session reloads after write
  return writeScript(slot, script, newScript);
}

function resolveKeyframe(parsed: ParsedDocument, animationId: string, keyframeIndex: number) {
  const slot = scriptHolding(parsed, animationId);
  const script = slot.text;
  if (!script) return null;
  const parsedForWrite = parseGsapScriptAcornForWrite(script);
  const located = locateTween(parsedForWrite, animationId);
  const kfs = located?.animation.keyframes?.keyframes;
  const kf = kfs?.[keyframeIndex];
  if (!kfs || !kf || keyframeIndex < 0) return null;
  return { slot, script, kf, kfs };
}

// fallow-ignore-next-line complexity
function handleSetGsapKeyframe(
  parsed: ParsedDocument,
  animationId: string,
  keyframeIndex: number,
  position: number | undefined,
  value: Record<string, unknown> | undefined,
  ease: string | undefined,
): MutationResult {
  const resolved = resolveKeyframe(parsed, animationId, keyframeIndex);
  if (!resolved) return EMPTY;
  const { slot, script, kf: existingKf } = resolved;
  const currentPct = existingKf.percentage;
  const targetPct = position ?? currentPct;
  const props: Record<string, number | string> = value
    ? (value as Record<string, number | string>)
    : { ...existingKf.properties };
  const resolvedEase = ease ?? existingKf.ease;

  let newScript = script;
  if (targetPct !== currentPct) {
    newScript = removeKeyframeFromScript(newScript, animationId, currentPct);
    // Thread the same backfill defaults the add path uses so a move (remove +
    // re-add at a new percentage) seeds new props into sibling keyframes the same
    // way, keeping both entry points behaviorally identical.
    newScript = addKeyframeToScript(
      newScript,
      animationId,
      targetPct,
      props,
      resolvedEase,
      deriveKeyframeBackfillDefaults(props),
    );
  } else {
    newScript = updateKeyframeInScript(newScript, animationId, currentPct, props, resolvedEase);
  }

  if (newScript === script) return EMPTY;
  return writeScript(slot, script, newScript);
}

function handleAddGsapKeyframe(
  parsed: ParsedDocument,
  animationId: string,
  percentage: number,
  value: Record<string, unknown>,
): MutationResult {
  const slot = scriptHolding(parsed, animationId);
  const script = slot.text;
  if (!script) throw new Error("No GSAP script block found in the composition.");
  const props = value as Record<string, number | string>;
  const newScript = addKeyframeToScript(
    script,
    animationId,
    percentage,
    props,
    undefined,
    deriveKeyframeBackfillDefaults(props),
  );
  if (newScript === script) return EMPTY;
  return writeScript(slot, script, newScript);
}

function handleRemoveGsapKeyframeByPercentage(
  parsed: ParsedDocument,
  animationId: string,
  percentage: number,
): MutationResult {
  const slot = scriptHolding(parsed, animationId);
  const script = slot.text;
  if (!script) return EMPTY;
  const parsedForWrite = parseGsapScriptAcornForWrite(script);
  const located = locateTween(parsedForWrite, animationId);
  const kfs = located?.animation.keyframes?.keyframes;
  if (!kfs) return EMPTY;
  // No-op on ambiguity: duplicate-percentage keyframes can't be disambiguated.
  const TOLERANCE = 0.001;
  const matches = kfs.filter((k) => Math.abs(k.percentage - percentage) <= TOLERANCE);
  const sole = matches[0];
  if (matches.length !== 1 || !sole) return EMPTY;
  const pct = sole.percentage;
  const newScript = removeKeyframeFromScript(script, animationId, pct);
  if (newScript === script) return EMPTY;
  return writeScript(slot, script, newScript);
}

function handleAddLabel(parsed: ParsedDocument, name: string, position: number): MutationResult {
  const slot = topLevelScript(parsed);
  const script = slot.text;
  if (!script) return EMPTY;
  const newScript = addLabelToScript(script, name, position);
  if (newScript === script) return EMPTY;
  return writeScript(slot, script, newScript);
}

function handleRemoveLabel(parsed: ParsedDocument, name: string): MutationResult {
  const slot = scriptHoldingLabel(parsed, name);
  const script = slot.text;
  if (!script) return EMPTY;
  const newScript = removeLabelFromScript(script, name);
  if (newScript === script) return EMPTY;
  return writeScript(slot, script, newScript);
}

// ─── Validation (can(op)) ────────────────────────────────────────────────────

const CAN_OK: CanResult = { ok: true };

function canErr(code: string, message: string, hint?: string): CanResult {
  return hint ? { ok: false, code, message, hint } : { ok: false, code, message };
}

/** E_NO_GSAP_SCRIPT CanResult when the composition has no GSAP script, else null. */
function gsapScriptMissing(slot: GsapScriptSlot): CanResult | null {
  return slot.text === null
    ? canErr(
        "E_NO_GSAP_SCRIPT",
        "No GSAP script block found in the composition.",
        "This composition does not use GSAP animations.",
      )
    : null;
}

/** The located GSAP animation for `animationId`, or undefined. */
function locateGsapAnimation(parsed: ParsedDocument, animationId: string) {
  const script = scriptHolding(parsed, animationId).text;
  if (!script) return undefined;
  return locateTween(parseGsapScriptAcornForWrite(script), animationId);
}

/**
 * E_TARGET_NOT_FOUND CanResult when no GSAP animation resolves to `animationId`,
 * else null. Without this, can() returned ok for stale/positional ids that then
 * no-op'd at apply — the caller believed the edit would land.
 */
function unrollVerdict(call: Parameters<typeof isStandaloneTweenCall>[0], animationId: string) {
  if (isStandaloneTweenCall(call)) return null;
  return canErr(
    "E_TARGET_CHAINED",
    `Animation "${animationId}" shares its statement with other code, such as a tween chained to it; unrolling it would delete that code.`,
    "Split the chain into separate statements in the script, then unroll.",
  );
}

function gsapAnimationMissing(
  parsed: ParsedDocument,
  animationId: string,
  { forUnroll = false }: { forUnroll?: boolean } = {},
): CanResult | null {
  const slot = scriptHolding(parsed, animationId);
  if (slot.text === null) return gsapScriptMissing(slot);
  const written = parseGsapScriptAcornForWrite(slot.text);
  const unrolled = forUnroll && written ? unrollTarget(written, animationId) : undefined;
  if (unrolled) return unrollVerdict(unrolled.call, animationId);
  const located = written?.located ?? [];
  if (
    located.some((l) => l.sharedIds && (l.id === animationId || l.sharedIds.includes(animationId)))
  )
    return canErr(
      "E_TARGET_SHARED",
      `Animation "${animationId}" is made by code that runs more than once (a helper or a loop); edit it in the script.`,
    );
  return locateTween(written, animationId)
    ? null
    : canErr(
        "E_TARGET_NOT_FOUND",
        `No GSAP animation found with id "${animationId}".`,
        "Animation ids are positional and shift after edits. Re-read them from comp before dispatching.",
      );
}

/** Validate updateArcSegment: the tween must have an enabled arc with that segment. */
function validateArcSegment(
  parsed: ParsedDocument,
  op: Extract<EditOp, { type: "updateArcSegment" }>,
): CanResult {
  const arc = locateGsapAnimation(parsed, op.animationId)?.animation.arcPath;
  if (!arc?.enabled)
    return canErr(
      "E_ARC_NOT_ENABLED",
      `Animation "${op.animationId}" has no enabled arc path.`,
      "Call setArcPath({ enabled: true }) before updating a segment.",
    );
  if (op.segmentIndex < 0 || op.segmentIndex >= arc.segments.length)
    return canErr(
      "E_INVALID_ARGS",
      `Segment index ${op.segmentIndex} is out of range (0..${arc.segments.length - 1}).`,
    );
  return CAN_OK;
}

/** Dry-run validation — returns CanResult for the given op against current document state. */
// fallow-ignore-next-line complexity
export function validateOp(
  parsed: ParsedDocument,
  op: EditOp,
  externalRefs?: HoldsCompositionRootOptions,
): CanResult {
  switch (op.type) {
    case "setStyle":
    case "setText":
    case "setAttribute":
    case "setTiming":
    case "setHold":
    case "moveElement":
    case "removeElement": {
      const ids = targets(op.target);
      if (ids.length === 0) return canErr("E_TARGET_NOT_FOUND", "No target ids provided.");
      // fallow-ignore-next-line code-duplication
      const missing = ids.filter((id) => resolveScoped(parsed.document, id) === null);
      if (missing.length > 0)
        return canErr(
          "E_TARGET_NOT_FOUND",
          `Element(s) not found: ${missing.join(", ")}.`,
          "Verify the id against comp.getElements() or comp.find().",
        );
      if (op.type === "setStyle") return validateStyles(op.styles);
      if (op.type === "removeElement") {
        const protectedIds = ids.filter(
          (id) => resolveRemovable(parsed.document, id, externalRefs) === null,
        );
        if (protectedIds.length > 0)
          return canErr(
            "E_INVALID_ARGS",
            `Cannot remove composition root: ${protectedIds.join(", ")}.`,
          );
      }
      return op.type === "setTiming" ? validateTiming(parsed, ids, op) : CAN_OK;
    }
    case "addElement": {
      const parent = op.parent === null ? null : resolveScoped(parsed.document, op.parent);
      if (op.parent !== null && parent === null)
        return canErr(
          "E_TARGET_NOT_FOUND",
          `Parent element not found: "${op.parent}".`,
          "Verify the parent id against comp.getElements() or comp.find().",
        );
      if (op.index < 0) return canErr("E_INVALID_ARGS", `index must be >= 0 (got ${op.index}).`);
      if (!op.html || op.html.trim().length === 0)
        return canErr("E_INVALID_HTML", "html must not be empty.");
      // Parse to check for <script> and zero-element fragments.
      const tmp = holderUnder(parent ?? parsed.document.body);
      tmp.innerHTML = op.html;
      if (tmp.firstElementChild === null)
        return canErr("E_INVALID_HTML", "html parses to zero element nodes.");
      if (tmp.firstElementChild.nextElementSibling !== null)
        return canErr("E_INVALID_HTML", "html must have one root element.", "Wrap it in one.");
      if (queryIncludingTemplates(tmp, "script").length > 0)
        return canErr(
          "E_INVALID_HTML",
          "<script> elements are not permitted in addElement html.",
          "GSAP is managed by the composition's single script block; add tweens via addGsapTween.",
        );
      if (isNonContentElement(tmp.firstElementChild))
        return canErr("E_INVALID_HTML", "addElement requires an editable root element.");
      if (!opensInAPage(op.html, parent))
        return canErr(
          "E_INVALID_HTML",
          "HTML that a browser reads differently is not permitted in addElement html.",
          `${new HtmlReadUnlikeBrowserError().message} A stray end tag is refused too.`,
        );
      return CAN_OK;
    }
    case "reorderElements": {
      if (op.entries.length === 0) return CAN_OK;
      // fallow-ignore-next-line code-duplication
      const missing = op.entries
        .map((e) => e.target)
        .filter((id) => resolveScoped(parsed.document, id) === null);
      if (missing.length > 0)
        return canErr(
          "E_TARGET_NOT_FOUND",
          `Element(s) not found: ${missing.join(", ")}.`,
          "Verify the id against comp.getElements() or comp.find().",
        );
      return CAN_OK;
    }
    case "setVariableValue":
    case "removeVariable":
      if (findRoot(parsed.document) === null)
        return canErr("E_NO_ROOT", "Composition root element not found.");
      if (op.type === "setVariableValue" && !canSetVariable(parsed, op.id))
        return canErr(
          "E_INVALID_VARIABLE_ID",
          `Variable id ${JSON.stringify(op.id)} is not declared and cannot name a CSS custom property.`,
        );
      return CAN_OK;
    case "declareVariable": {
      const preErr = declarationPreconditionErr(parsed, op.declaration);
      if (preErr) return preErr;
      if (
        findVariableDeclaration(
          declarationElement(parsed.document, parsed.wrapped, op.declaration.id),
          op.declaration.id,
        ) !== undefined
      )
        return canErr(
          "E_DUPLICATE_VARIABLE",
          `Variable "${op.declaration.id}" is already declared.`,
          "Use updateVariableDeclaration to change it, or setVariableValue to change its default.",
        );
      return CAN_OK;
    }
    case "updateVariableDeclaration": {
      const preErr = declarationPreconditionErr(parsed, op.declaration);
      if (preErr) return preErr;
      if (op.declaration.id !== op.id)
        return canErr(
          "E_INVALID_ARGS",
          `declaration.id ("${op.declaration.id}") must match id ("${op.id}").`,
          "Variable ids are immutable. Rename via removeVariableDeclaration + declareVariable.",
        );
      if (
        findVariableDeclaration(
          declarationElement(parsed.document, parsed.wrapped, op.id),
          op.id,
        ) === undefined
      )
        return canErr(
          "E_VARIABLE_NOT_FOUND",
          `Variable "${op.id}" is not declared.`,
          "Check comp.getVariableDeclarations(), or add it with declareVariable.",
        );
      return CAN_OK;
    }
    case "removeVariableDeclaration": {
      const fragmentErr = fragmentCompositionErr(parsed);
      if (fragmentErr) return fragmentErr;
      if (
        findVariableDeclaration(
          declarationElement(parsed.document, parsed.wrapped, op.id),
          op.id,
        ) === undefined
      )
        return canErr(
          "E_VARIABLE_NOT_FOUND",
          `Variable "${op.id}" is not declared.`,
          "Check comp.getVariableDeclarations().",
        );
      return CAN_OK;
    }
    case "setCompositionMetadata":
    case "setClassStyle":
      return CAN_OK;
    case "addGsapTween":
    case "addLabel": {
      if (op.type === "addGsapTween" && resolveScoped(parsed.document, op.target) === null)
        return canErr(
          "E_TARGET_NOT_FOUND",
          `Element not found: ${op.target}.`,
          "Verify the id against comp.getElements() or comp.find().",
        );
      const script = (
        op.type === "addGsapTween" ? scriptOfElement(parsed, op.target) : topLevelScript(parsed)
      ).text;
      if (!script)
        return canErr(
          "E_NO_GSAP_SCRIPT",
          "No GSAP script block found in the composition.",
          "This composition does not use GSAP animations.",
        );
      const p = parseGsapScriptAcornForWrite(script);
      if (!p || !p.hasTimeline)
        return canErr(
          "E_NO_GSAP_TIMELINE",
          "No gsap.timeline() declaration found in the GSAP script.",
          "addGsapTween / addLabel require a timeline variable (e.g. var tl = gsap.timeline(...)).",
        );
      return CAN_OK;
    }
    case "setGsapTween":
    case "setGsapKeyframe":
    case "addGsapKeyframe":
    case "removeGsapKeyframe":
    case "removeGsapProperty":
    case "removeGsapTween":
    case "removeAllKeyframes":
    case "convertToKeyframes":
    case "splitIntoPropertyGroups":
    case "setArcPath":
    case "removeArcPath":
      return gsapAnimationMissing(parsed, op.animationId) ?? CAN_OK;
    case "updateArcSegment":
      return gsapAnimationMissing(parsed, op.animationId) ?? validateArcSegment(parsed, op);
    case "splitAnimations":
      return gsapScriptMissing(scriptOfElement(parsed, op.originalId)) ?? CAN_OK;
    case "deleteAllForSelector":
      return gsapScriptMissing(scriptOfSelector(parsed, op.selector)) ?? CAN_OK;
    case "removeLabel":
      return gsapScriptMissing(scriptHoldingLabel(parsed, op.name)) ?? CAN_OK;
    case "addWithKeyframes":
      return (
        gsapScriptMissing(scriptOfSelector(parsed, op.targetSelector)) ??
        (op.keyframes.length === 0
          ? canErr(
              "E_INVALID_ARGS",
              "addWithKeyframes requires at least one keyframe.",
              "An empty keyframe list would create an animation with no keyframes.",
            )
          : CAN_OK)
      );
    case "replaceWithKeyframes":
      return (
        gsapAnimationMissing(parsed, op.animationId) ??
        (op.keyframes.length === 0
          ? canErr(
              "E_INVALID_ARGS",
              "replaceWithKeyframes requires at least one keyframe.",
              "An empty keyframe list would create an animation with no keyframes.",
            )
          : CAN_OK)
      );
    case "unrollDynamicAnimations":
      return (
        gsapAnimationMissing(parsed, op.animationId, { forUnroll: true }) ??
        (op.elements.length === 0
          ? canErr(
              "E_INVALID_ARGS",
              "unrollDynamicAnimations requires at least one element.",
              "An empty element list would delete the animation; pass the resolved element list.",
            )
          : CAN_OK)
      );
    case "materializeKeyframes":
      return (
        gsapAnimationMissing(parsed, op.animationId) ??
        (op.keyframes.length === 0
          ? canErr(
              "E_INVALID_ARGS",
              "materializeKeyframes requires at least one keyframe.",
              "An empty keyframe list would empty the animation; pass the resolved keyframes.",
            )
          : CAN_OK)
      );
    default:
      return canErr("E_UNKNOWN_OP", `Unknown op type: "${(op as EditOp).type}".`);
  }
}
