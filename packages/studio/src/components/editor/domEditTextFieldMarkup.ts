import { escapeHtmlText } from "./domEditingLayers";
import type { DomEditTextField } from "./domEditingTypes";

function serializeTextFieldStyle(field: DomEditTextField): string {
  const entries = Object.entries(field.inlineStyles).filter(([, value]) => Boolean(value));
  if (entries.length === 0) return "";
  return entries.map(([key, value]) => `${key}: ${value}`).join("; ");
}

const isKept = (markup: string | undefined) => Boolean(markup?.trim());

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
      .map((field, at) => (field.source === "self" ? "" : before[at] + markupOf(field)))
      .join("") + after
  );
}

export const serializeTextChange = (fields: DomEditTextField[], original: DomEditTextField[]) =>
  serializeDomEditTextFields(fields, original, (field) => {
    if (!original.includes(field)) return serializeTextField(field);
    return field.untouched ?? (field.value ? serializeTextField(field) : "");
  });

function originsOf(fields: DomEditTextField[], original: DomEditTextField[]) {
  const free = original.filter((field) => !fields.includes(field));
  return fields.map((field) => {
    if (original.includes(field)) return field;
    const at = free.findIndex((candidate) => candidate.key === field.key);
    return at === -1 ? null : free.splice(at, 1)[0]!;
  });
}

function besideEach(fields: DomEditTextField[], original: DomEditTextField[]) {
  const origins = originsOf(fields, original);
  const before = fields.map(() => "");
  let carried = "";
  for (const field of original) {
    const at = origins.indexOf(field);
    if (at !== -1 || isKept(field.unlistedBefore)) carried += field.unlistedBefore ?? "";
    if (at !== -1) {
      before[at] = carried;
      carried = "";
    }
    if (at !== -1 || isKept(field.unlistedAfter)) carried += field.unlistedAfter ?? "";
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
