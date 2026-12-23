import { escapeHtmlText } from "./domEditingLayers";
import type { DomEditTextField } from "./domEditingTypes";

function serializeTextFieldStyle(field: DomEditTextField): string {
  const entries = Object.entries(field.inlineStyles).filter(([, value]) => Boolean(value));
  if (entries.length === 0) return "";
  return entries.map(([key, value]) => `${key}: ${value}`).join("; ");
}

const isKept = (markup: string | undefined) => Boolean(markup?.includes("data-hf-keep"));

export const keepsUnlisted = (fields: DomEditTextField[]) =>
  fields.some((field) => isKept(field.unlistedBefore) || isKept(field.unlistedAfter));

export function serializeDomEditTextFields(
  fields: DomEditTextField[],
  original: DomEditTextField[] = fields,
  markupOf: (field: DomEditTextField) => string = serializeTextField,
): string {
  const [before, after] = besideEach(fields, original);
  return (
    fields
      .filter((field) => field.source !== "self")
      .map((field) => (before.get(field.key) ?? "") + markupOf(field))
      .join("") + after
  );
}

export const serializeTextChange = (fields: DomEditTextField[], original: DomEditTextField[]) =>
  serializeDomEditTextFields(
    fields,
    original,
    (field) => (original.includes(field) && field.untouched) || serializeTextField(field),
  );

function besideEach(fields: DomEditTextField[], original: DomEditTextField[]) {
  const left = new Set(fields.map((field) => field.key));
  const before = new Map<string, string>();
  let carried = "";
  for (const field of original) {
    const stays = left.has(field.key);
    if (stays || isKept(field.unlistedBefore)) carried += field.unlistedBefore ?? "";
    if (stays) {
      before.set(field.key, carried);
      carried = "";
    }
    if (stays || isKept(field.unlistedAfter)) carried += field.unlistedAfter ?? "";
  }
  return [before, carried] as const;
}

function serializeTextField(field: DomEditTextField): string {
  if (field.source === "text-node") return escapeHtmlText(field.value);
  const attrs = [
    ...field.attributes.filter((attribute) => attribute.name !== "data-hf-text-key"),
    { name: "data-hf-text-key", value: field.key },
  ]
    .map((attribute) => ` ${attribute.name}="${attribute.value.replace(/"/g, "&quot;")}"`)
    .join("");
  const style = serializeTextFieldStyle(field);
  const styleAttr = style ? ` style="${style.replace(/"/g, "&quot;")}"` : "";
  return `<${field.tagName}${attrs}${styleAttr}>${escapeHtmlText(field.value)}</${field.tagName}>`;
}
