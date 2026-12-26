import type { CallExpression } from "acorn";
import { simple } from "acorn-walk";
import type { HyperframeLintFinding, LintContext } from "../context";
import {
  blankInlinedLibraries,
  executableScriptType,
  parseScript,
  readDecodedAttr,
} from "../utils";

const SIMPLE_ID = /^#((?:--|-?[a-zA-Z_\u0080-\u{10ffff}])[\w\u0080-\u{10ffff}-]*)$/u;

function documentMethod({ callee }: CallExpression): string | undefined {
  if (
    callee.type !== "MemberExpression" ||
    callee.computed ||
    callee.object.type !== "Identifier" ||
    callee.object.name !== "document" ||
    callee.property.type !== "Identifier"
  )
    return;
  return callee.property.name;
}

function singleTargetId(node: CallExpression): string | undefined {
  const arg = node.arguments[0];
  if (arg?.type !== "Literal" || typeof arg.value !== "string") return;
  const method = documentMethod(node);
  if (method === "getElementById") return arg.value;
  if (method === "querySelector") return SIMPLE_ID.exec(arg.value.trim())?.[1];
}

function documentIds(tags: LintContext["tags"]) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const liveScripts = new Set<number>();
  let inertEnd = -1;
  for (const tag of tags) {
    if (tag.index < inertEnd) continue;
    if (["template", "noscript", "iframe"].includes(tag.name))
      inertEnd = tag.closeIndex ?? Infinity;
    if (tag.name === "script" && executableScriptType(readDecodedAttr(tag.raw, "type"))) {
      liveScripts.add(tag.index);
    }
    const id = readDecodedAttr(tag.raw, "id");
    if (!id) continue;
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }

  return { duplicates, liveScripts };
}

export function duplicateScriptId({ tags, scripts, locate }: LintContext): HyperframeLintFinding[] {
  const candidates = scripts.filter(({ content }) => /getElementById|querySelector/.test(content));
  if (!candidates.length) return [];
  const { duplicates, liveScripts } = documentIds(tags);
  const findings: HyperframeLintFinding[] = [];
  for (const script of candidates) {
    if (!duplicates.size) break;
    if (script.index === -1 ? script.inactive : !liveScripts.has(script.index)) continue;
    const program = parseScript(blankInlinedLibraries(script.content));
    if (!program) continue;
    simple(program, {
      CallExpression(node) {
        const id = singleTargetId(node);
        if (!id || !duplicates.delete(id)) return;
        findings.push({
          ...locate(script, node.start),
          code: "duplicate_script_id",
          severity: "warning",
          elementId: id,
          message: `Several elements share id="${id}". This lookup returns only the first one.`,
          fixHint:
            "Give each element a unique id and update the script to target the intended element.",
        });
      },
    });
  }
  return findings;
}
