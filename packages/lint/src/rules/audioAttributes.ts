import type { LintContext, HyperframeLintFinding } from "../context";
import {
  hasAttrName,
  isAudibleVideoTag,
  readAttr,
  readDecodedAttr,
  truncateSnippet,
  type OpenTag,
} from "../utils";

export type AudioAttribute = "data-automation" | "data-fx-chain";

// The renderer parses these in @hyperframes/core, which depends on this package, so the envelope is restated
// here; core's audioAttributeLintParity test fails if the two drift apart.
const AUDIO_ATTRIBUTES: Record<AudioAttribute, { list: string; noun: string; item: string }> = {
  "data-automation": { list: "lanes", noun: "automation", item: "Lane" },
  "data-fx-chain": { list: "nodes", noun: "chain", item: "Node" },
};
const AUDIO_ATTRIBUTE_VERSION = 1;
export const MAX_AUDIO_FX_CHAIN_NODES = 64;
export const AUDIO_FX_TYPES: readonly string[] = [
  "gain",
  "peaking",
  "lowshelf",
  "highshelf",
  "highpass",
  "lowpass",
  "compressor",
  "limiter",
  "truepeak",
  "gate",
  "saturate",
  "bitcrush",
  "pitchshift",
  "delay",
  "chorus",
  "phaser",
  "reverb",
];
const LANE_TARGET = /^(?:volume|rate|fx\.[^.]+\.[^.]+)$/;

/** Why the renderer would refuse an audio attribute's value, or null when it reads. */
export function audioAttributeShapeError(attr: AudioAttribute, json: string): string | null {
  const { list, noun, item } = AUDIO_ATTRIBUTES[attr];
  const parsed = parseEnvelope(json);
  if (typeof parsed === "string") return parsed;
  if (parsed.version !== AUDIO_ATTRIBUTE_VERSION) {
    return `unsupported ${noun} version: ${String(parsed.version)}`;
  }
  const entries = parsed[list];
  if (!Array.isArray(entries)) return `it is missing a \`${list}\` array`;
  if (attr === "data-fx-chain" && entries.length > MAX_AUDIO_FX_CHAIN_NODES) {
    return `chain has ${entries.length} nodes; at most ${MAX_AUDIO_FX_CHAIN_NODES} nodes are allowed`;
  }
  for (const [i, entry] of entries.entries()) {
    const reason = entryShapeError(attr, item, i, entry);
    if (reason) return reason;
  }
  return null;
}

function parseEnvelope(json: string): ({ version?: unknown } & Record<string, unknown>) | string {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (err) {
    return `it is not valid JSON (${(err as Error).message})`;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return "it is not a JSON object";
  return raw as { version?: unknown } & Record<string, unknown>;
}

const quoted = (word: string) => JSON.stringify(word.slice(0, 200));

function entryShapeError(
  attr: AudioAttribute,
  item: string,
  i: number,
  entry: unknown,
): string | null {
  if (typeof entry !== "object" || entry === null) return `${item} ${i} is not an object`;
  const fields = entry as Record<string, unknown>;
  if (attr === "data-fx-chain") {
    if (typeof fields.type !== "string") return `Node ${i} has no effect \`type\``;
    if (AUDIO_FX_TYPES.includes(fields.type)) return null;
    return `Node ${i} has the unknown effect type ${quoted(fields.type)} (use ${AUDIO_FX_TYPES.join(", ")})`;
  }
  if (typeof fields.target !== "string") return `Lane ${i} has no \`target\``;
  if (!LANE_TARGET.test(fields.target)) {
    return `Lane ${i} has the unknown target ${quoted(fields.target)} (use "volume", "rate", "fx.<node id>.<parameter>" or "fx.preset.<preset id>")`;
  }
  if (!Array.isArray(fields.points)) return `Lane ${i} is missing a \`points\` array`;
  return null;
}

const holds = (outer: OpenTag, tag: OpenTag) =>
  outer.index < tag.index && tag.index < (outer.closeIndex ?? Number.POSITIVE_INFINITY);

const isHidden = (ctx: LintContext, tag: OpenTag) =>
  ctx.tags.some((at) => hasAttrName(at.raw, "data-hidden") && (at === tag || holds(at, tag)));

const hasSource = (ctx: LintContext, tag: OpenTag) =>
  ctx.tags.some(
    (at) =>
      (at === tag || (at.name === "source" && holds(tag, at))) && readDecodedAttr(at.raw, "src"),
  );

function hasNoLength(tag: OpenTag): boolean {
  const read = (name: string) => Number(readDecodedAttr(tag.raw, name) || Number.NaN);
  return read("data-duration") <= 0 || read("data-end") <= (read("data-start") || 0);
}

function isInHiddenGroup(ctx: LintContext, tag: OpenTag): boolean {
  const id = readDecodedAttr(tag.raw, "data-audio-group");
  const group = ctx.tags.find(
    (at) => id && at.name === "hf-audio-group" && readDecodedAttr(at.raw, "id") === id,
  );
  return group !== undefined && hasAttrName(group.raw, "data-hidden");
}

const hasSound = ({ name, raw }: OpenTag) =>
  name === "audio" || (name === "video" && isAudibleVideoTag(raw));

const isMixed = (ctx: LintContext, tag: OpenTag) =>
  hasSound(tag) &&
  Boolean(readDecodedAttr(tag.raw, "id")) &&
  hasSource(ctx, tag) &&
  !hasNoLength(tag) &&
  !isHidden(ctx, tag) &&
  !isInHiddenGroup(ctx, tag);

/** Whether the export's sound mix reads the attribute there. Only then does an unreadable one fail the render. */
function isReadByMix(ctx: LintContext, tag: OpenTag, attr: AudioAttribute): boolean {
  if (tag === ctx.rootTag) return attr === "data-fx-chain" && !ctx.options.isSubComposition;
  if (tag.name !== "hf-audio-group") return isMixed(ctx, tag);
  const group = readDecodedAttr(tag.raw, "id");
  return ctx.tags.some(
    (at) => group && readDecodedAttr(at.raw, "data-audio-group") === group && isMixed(ctx, at),
  );
}

function unreadableFinding(
  ctx: LintContext,
  tag: OpenTag,
  attr: AudioAttribute,
): HyperframeLintFinding | null {
  const value = readDecodedAttr(tag.raw, attr);
  const reason = value ? audioAttributeShapeError(attr, value) : null;
  if (!reason) return null;
  const id = readAttr(tag.raw, "id");
  const fails = isReadByMix(ctx, tag, attr);
  return {
    code: "audio_attribute_unreadable",
    severity: fails ? "error" : "warning",
    message: `${id ? `#${id}` : `<${tag.name}>`} has a \`${attr}\` the render cannot read: ${reason}. ${fails ? "The render fails on it, locally and in the cloud." : "The render ignores it."}`,
    elementId: id || undefined,
    fixHint: `Correct what the message names and keep the form {"version": ${AUDIO_ATTRIBUTE_VERSION}, "${AUDIO_ATTRIBUTES[attr].list}": [...]}, or remove the attribute.`,
    snippet: truncateSnippet(tag.raw),
  };
}

export function findUnreadableAudioAttributeFindings(ctx: LintContext): HyperframeLintFinding[] {
  return ctx.tags.flatMap((tag) =>
    (Object.keys(AUDIO_ATTRIBUTES) as AudioAttribute[]).flatMap(
      (attr) => unreadableFinding(ctx, tag, attr) ?? [],
    ),
  );
}
