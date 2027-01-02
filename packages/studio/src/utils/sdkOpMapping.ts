/**
 * Studio PatchOperation[] → SDK EditOp[] mapping.
 *
 * Lives in its own module so both the cutover path (sdkCutover.ts) and the
 * resolver-shadow tripwire (sdkResolverShadow.ts) can use it without a circular
 * import between those two.
 *
 * Multiple inline-style ops are coalesced into a single setStyle (the SDK
 * batches style changes naturally). One SDK op is emitted per non-style op.
 */

import type { Composition, EditOp } from "@hyperframes/sdk";
import type { PatchOperation } from "./sourcePatcher";

export type TimingChange = {
  hfId: string;
  timingUpdate: { start?: number; duration?: number; trackIndex?: number };
};

/** A group can move the anchor first. Read lengths from the original selection. */
export function snapshotTimingChanges(
  session: Composition,
  changes: TimingChange[],
): TimingChange[] {
  let ranges: ReturnType<Composition["getElementTimings"]> | undefined;
  return changes.map((change) => {
    const { hfId, timingUpdate } = change;
    if (timingUpdate.start == null || timingUpdate.duration != null) return change;
    const attrs = session.getElement(hfId)?.attributes;
    if (attrs?.["data-end"] == null || attrs["data-duration"] != null) return change;
    ranges ??= session.getElementTimings();
    const range = ranges[hfId];
    return range
      ? { hfId, timingUpdate: { ...timingUpdate, duration: range.exitAt - range.enterAt } }
      : change;
  });
}

export function patchOpsToSdkEditOps(hfId: string, ops: PatchOperation[]): EditOp[] {
  const result: EditOp[] = [];
  const styles: Record<string, string | null> = {};
  let hasStyles = false;

  for (const op of ops) {
    if (op.type === "inline-style") {
      styles[op.property] = op.value;
      hasStyles = true;
    } else if (op.type === "text-content") {
      result.push({ type: "setText", target: hfId, value: op.value ?? "" });
    } else if (op.type === "attribute") {
      result.push({
        type: "setAttribute",
        target: hfId,
        name: op.property.startsWith("data-") ? op.property : `data-${op.property}`,
        value: op.value,
      });
    } else if (op.type === "html-attribute") {
      result.push({ type: "setAttribute", target: hfId, name: op.property, value: op.value });
    }
  }

  if (hasStyles) {
    result.unshift({ type: "setStyle", target: hfId, styles });
  }

  return result;
}
