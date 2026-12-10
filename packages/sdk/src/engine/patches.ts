/**
 * RFC 6902 patch path grammar (F2) and override-set key mapping (F2 item 7).
 *
 * Path grammar:
 *   /elements/{hfId}/inlineStyles/{camelCaseProp}
 *   /elements/{hfId}/text
 *   /elements/{hfId}/attributes/{name}
 *   /elements/{hfId}/timing/{start|end|duration|trackIndex}   ← end = computed absolute data-end
 *   /elements/{hfId}/hold/{start|end|fill}
 *   /elements/{hfId}                        ← whole subtree (removeElement)
 *   /variables/{variableId}                 ← declaration's default value
 *   /variableDeclarations/{variableId}      ← whole declaration object
 *   /metadata/{width|height|duration}
 *   /script/gsap[/{hostHfId}]               ← a composition's GSAP script textContent (no id: top level)
 *   /style/css[/{n}]                        ← the nth <style> element's textContent (no n: the first)
 *
 * Override-set key mapping:
 *   /elements/hf-x/inlineStyles/fontSize    → "hf-x.style.fontSize"
 *   /elements/hf-x/text                     → "hf-x.text"
 *   /elements/hf-x/attributes/src           → "hf-x.attr.src"
 *   /elements/hf-x/timing/start             → "hf-x.timing.start"
 *   /elements/hf-x/hold/start               → "hf-x.hold.start"
 *   /elements/hf-x                          → "hf-x"  (null = removal marker)
 *   /variables/brand-color-primary          → "var.brand-color-primary"
 *   /variableDeclarations/brand-color-primary → "varDecl.brand-color-primary"
 *   /metadata/width                         → "meta.width"
 *   /script/gsap                            → "script.gsap"
 *   /style/css                              → "style.css"
 */

import type { JsonPatchOp, PatchEvent } from "../types.js";

// ─── Path builders ────────────────────────────────────────────────────────────

/**
 * RFC 6902 JSON Pointer escaping for an hf-id (bare or scoped).
 * Scoped ids contain "/" which must be encoded as "~1" in a path segment.
 * "~" must be encoded as "~0" first (order matters per RFC 6902 §3).
 */
function escapeIdForPath(id: string): string {
  return id.replace(/~/g, "~0").replace(/\//g, "~1");
}

/** Decode a path segment that may contain RFC 6902-escaped characters back to an hf-id. */
function decodePathSegment(segment: string): string {
  // RFC 6902 §3: unescape ~1 → /, then ~0 → ~ (reverse order)
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

export function stylePath(id: string, prop: string): string {
  return `/elements/${escapeIdForPath(id)}/inlineStyles/${prop}`;
}

export function textPath(id: string): string {
  return `/elements/${escapeIdForPath(id)}/text`;
}

export function attrPath(id: string, name: string): string {
  // RFC 6902 JSON Pointer: ~ → ~0, / → ~1
  const escapedName = name.replace(/~/g, "~0").replace(/\//g, "~1");
  return `/elements/${escapeIdForPath(id)}/attributes/${escapedName}`;
}

export function timingPath(id: string, field: "start" | "end" | "duration" | "trackIndex"): string {
  return `/elements/${escapeIdForPath(id)}/timing/${field}`;
}

export function holdPath(id: string, field: "start" | "end" | "fill"): string {
  return `/elements/${escapeIdForPath(id)}/hold/${field}`;
}

export function elementPath(id: string): string {
  return `/elements/${escapeIdForPath(id)}`;
}

export function variablePath(id: string): string {
  return `/variables/${id}`;
}

/** Whole-declaration path — distinct from /variables/{id}, which is the default *value*. */
export function variableDeclPath(id: string): string {
  return `/variableDeclarations/${id}`;
}

export function metaPath(field: "width" | "height" | "duration"): string {
  return `/metadata/${field}`;
}

export function gsapScriptPath(compositionId: string | null = null): string {
  return compositionId === null ? "/script/gsap" : `/script/gsap/${compositionId}`;
}

export function styleSheetPath(index = 0): string {
  return index === 0 ? "/style/css" : `/style/css/${index}`;
}

// ─── Override-set key mapping ─────────────────────────────────────────────────

/**
 * Maps an RFC 6902 patch path to its override-set key.
 * Returns null for paths that don't correspond to override-set entries.
 */
export function pathToKey(path: string): string | null {
  // /elements/{id}/inlineStyles/{prop} → "{id}.style.{prop}"
  // id segment may contain ~1 (RFC 6902-escaped "/") for scoped ids
  const styleMatch = /^\/elements\/([^/]+)\/inlineStyles\/(.+)$/.exec(path);
  if (styleMatch) return `${decodePathSegment(styleMatch[1]!)}.style.${styleMatch[2]}`;

  // /elements/{id}/text → "{id}.text"
  const textMatch = /^\/elements\/([^/]+)\/text$/.exec(path);
  if (textMatch) return `${decodePathSegment(textMatch[1]!)}.text`;

  // /elements/{id}/attributes/{name} → "{id}.attr.{name}"
  const attrMatch = /^\/elements\/([^/]+)\/attributes\/(.+)$/.exec(path);
  if (attrMatch) return `${decodePathSegment(attrMatch[1]!)}.attr.${attrMatch[2]}`;

  // /elements/{id}/timing/{field} → "{id}.timing.{field}"
  // Note: field "end" maps to the computed data-end attribute value.
  const timingMatch = /^\/elements\/([^/]+)\/timing\/(.+)$/.exec(path);
  if (timingMatch) return `${decodePathSegment(timingMatch[1]!)}.timing.${timingMatch[2]}`;

  // /elements/{id}/hold/{field} → "{id}.hold.{field}"
  const holdMatch = /^\/elements\/([^/]+)\/hold\/(.+)$/.exec(path);
  if (holdMatch) return `${decodePathSegment(holdMatch[1]!)}.hold.${holdMatch[2]}`;

  // /elements/{id} (whole element) → "{id}"
  const elemMatch = /^\/elements\/([^/]+)$/.exec(path);
  if (elemMatch) return decodePathSegment(elemMatch[1]!);

  // /variableDeclarations/{id} → "varDecl.{id}" (checked before /variables/)
  const varDeclMatch = /^\/variableDeclarations\/(.+)$/.exec(path);
  if (varDeclMatch) return `varDecl.${varDeclMatch[1]}`;

  // /variables/{id} → "var.{id}"
  const varMatch = /^\/variables\/(.+)$/.exec(path);
  if (varMatch) return `var.${varMatch[1]}`;

  // /metadata/{field} → "meta.{field}"
  const metaMatch = /^\/metadata\/(.+)$/.exec(path);
  if (metaMatch) return `meta.${metaMatch[1]}`;

  // /script/gsap → "script.gsap", /script/gsap/{id} → "script.gsap.{id}"
  if (path === "/script/gsap") return "script.gsap";
  const scriptMatch = /^\/script\/gsap\/(.+)$/.exec(path);
  if (scriptMatch) return `script.gsap.${scriptMatch[1]}`;

  // /style/css → "style.css"
  if (path === "/style/css") return "style.css";
  const sheetMatch = /^\/style\/css\/(\d+)$/.exec(path);
  if (sheetMatch) return `style.css.${sheetMatch[1]}`;

  return null;
}

// Exhaustive element-key dispatch keeps both ID grammars on the same path rules.
// fallow-ignore-next-line complexity
function elementKeyToPath(key: string, allowDots = false): string | null {
  const separator = /\.(style|attr|timing|hold)\./.exec(key);
  if (!separator) {
    const id = key.endsWith(".text") ? key.slice(0, -5) : "";
    return id && (allowDots || !id.includes(".")) ? textPath(id) : null;
  }

  const id = key.slice(0, separator.index);
  const prop = key.slice(separator.index + separator[0].length);
  if (!id || !prop || (!allowDots && id.includes("."))) return null;

  switch (separator[1]) {
    case "style":
      return stylePath(id, prop);
    case "attr":
      // Attribute names are already RFC 6902-encoded by pathToKey.
      return `/elements/${escapeIdForPath(id)}/attributes/${prop}`;
    case "timing":
      if (prop === "start" || prop === "end" || prop === "duration" || prop === "trackIndex")
        return timingPath(id, prop);
      return null;
    case "hold":
      if (prop === "start" || prop === "end" || prop === "fill") return holdPath(id, prop);
      return null;
    default:
      return null;
  }
}

/** Map a stored override key to its RFC 6902 path when reopening a base document. */
export function keyToPath(key: string): string | null {
  const element = elementKeyToPath(key);
  if (element) return element;

  const varDecl = /^varDecl\.(.+)$/.exec(key);
  if (varDecl?.[1]) return variableDeclPath(varDecl[1]);

  const variable = /^var\.(.+)$/.exec(key);
  if (variable?.[1]) return variablePath(variable[1]);

  const meta = /^meta\.(width|height|duration)$/.exec(key);
  if (meta) return metaPath(meta[1] as "width" | "height" | "duration");

  if (key === "script.gsap") return gsapScriptPath();
  const script = /^script\.gsap\.(.+)$/.exec(key);
  if (script) return gsapScriptPath(script[1]);
  if (key === "style.css") return styleSheetPath();
  const style = /^style\.css\.(\d+)$/.exec(key);
  if (style) return styleSheetPath(Number(style[1]));

  // Existing namespaces keep precedence over the dotted-ID fallback.
  return elementKeyToPath(key, true) ?? elementPath(key);
}

// ─── Patch event builder ──────────────────────────────────────────────────────

export function buildPatchEvent(
  forward: readonly JsonPatchOp[],
  inverse: readonly JsonPatchOp[],
  origin: unknown,
  opTypes: readonly string[],
): PatchEvent {
  return { formatVersion: 1, patches: forward, inversePatches: inverse, origin, opTypes };
}

// ─── Replace/add/remove helpers ───────────────────────────────────────────────

function patchReplace(path: string, value: unknown): JsonPatchOp {
  return { op: "replace", path, value };
}

export function patchAdd(path: string, value: unknown): JsonPatchOp {
  return { op: "add", path, value };
}

export function patchRemove(path: string): JsonPatchOp {
  return { op: "remove", path };
}

/** Emit forward (replace or add) + inverse (replace or remove) for a scalar change. */
export function scalarChange(
  path: string,
  oldValue: string | number | boolean | null | undefined,
  newValue: string | number | boolean,
): { forward: JsonPatchOp; inverse: JsonPatchOp } {
  const forward = oldValue == null ? patchAdd(path, newValue) : patchReplace(path, newValue);
  const inverse = oldValue == null ? patchRemove(path) : patchReplace(path, oldValue ?? null);
  return { forward, inverse };
}

/**
 * Emit forward (replace or add) + inverse (replace or remove) for any JSON-serializable value.
 * Use instead of scalarChange when the value may be an object (e.g. font/image variable).
 * The old value is captured whole — no sub-key diffing.
 */
export function valueChange(
  path: string,
  oldValue: unknown,
  newValue: unknown,
): { forward: JsonPatchOp; inverse: JsonPatchOp } {
  const forward = oldValue == null ? patchAdd(path, newValue) : patchReplace(path, newValue);
  const inverse = oldValue == null ? patchRemove(path) : patchReplace(path, oldValue);
  return { forward, inverse };
}

/** Emit forward remove + inverse add for a deletion. */
export function scalarDelete(
  path: string,
  oldValue: string | number | boolean,
): { forward: JsonPatchOp; inverse: JsonPatchOp } {
  return {
    forward: patchRemove(path),
    inverse: patchAdd(path, oldValue),
  };
}
