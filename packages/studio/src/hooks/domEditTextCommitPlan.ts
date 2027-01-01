import {
  buildDomEditRichTextPatchOperation,
  buildDomEditTextPatchOperation,
  serializeDomEditTextFields,
  type DomEditTextField,
} from "../components/editor/domEditing";
import { serializeTextChange } from "../components/editor/domEditTextFieldMarkup";
import type { PatchOperation } from "../utils/sourcePatcher";
import { buildTextFieldChildOperations } from "./domEditTextFieldCommitOps";

interface DomTextCommitPlan {
  usesSerializedTextFields: boolean;
  nextContent: string;
  change: string;
  operations: PatchOperation[];
}

export function buildNextDomTextFields(
  textFields: DomEditTextField[],
  value: string,
  fieldKey?: string,
): DomEditTextField[] {
  if (textFields.length === 0) return [];
  return textFields.map((field) => (field.key === fieldKey ? { ...field, value } : field));
}

export const usesSerializedTextFields = (fields: DomEditTextField[]) =>
  fields.length > 1 || fields.some((field) => field.source === "child");

export function planDomTextCommit(
  originalTextFields: DomEditTextField[],
  nextTextFields: DomEditTextField[],
  plainTextContent: string,
): DomTextCommitPlan {
  const serialized =
    usesSerializedTextFields(nextTextFields) || usesSerializedTextFields(originalTextFields);
  const nextContent = serialized
    ? serializeDomEditTextFields(nextTextFields, originalTextFields)
    : plainTextContent;
  const change = serialized ? serializeTextChange(nextTextFields, originalTextFields) : nextContent;
  const childOperations = serialized
    ? buildTextFieldChildOperations(originalTextFields, nextTextFields)
    : null;
  // Per-child operations when the layers still line up one-for-one. Structure
  // changes write the element's markup because no stable child address exists.
  const operations =
    childOperations ??
    (serialized
      ? [buildDomEditRichTextPatchOperation(change)]
      : [buildDomEditTextPatchOperation(nextContent)]);

  return { usesSerializedTextFields: serialized, nextContent, change, operations };
}
