import type { LintContext, HyperframeLintFinding } from "../context";
import { readAttr, readDecodedAttr, truncateSnippet } from "../utils";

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

/** An audio attribute the renderer cannot parse fails the whole mix, locally and in the cloud. */
export function findUnreadableAudioAttributeFindings(ctx: LintContext): HyperframeLintFinding[] {
  const findings: HyperframeLintFinding[] = [];
  for (const tag of ctx.tags) {
    for (const attr of Object.keys(AUDIO_ATTRIBUTES) as AudioAttribute[]) {
      const value = readDecodedAttr(tag.raw, attr);
      if (value === null || value === "") continue;
      const reason = audioAttributeShapeError(attr, value);
      if (!reason) continue;
      const id = readAttr(tag.raw, "id");
      const { list } = AUDIO_ATTRIBUTES[attr];
      findings.push({
        code: "audio_attribute_unreadable",
        severity: "error",
        message: `${id ? `#${id}` : `<${tag.name}>`} has a \`${attr}\` the render cannot read: ${reason}. The render fails on it, locally and in the cloud.`,
        elementId: id || undefined,
        fixHint: `Correct what the message names and keep the form {"version": ${AUDIO_ATTRIBUTE_VERSION}, "${list}": [...]}, or remove the attribute.`,
        snippet: truncateSnippet(tag.raw),
      });
    }
  }
  return findings;
}
