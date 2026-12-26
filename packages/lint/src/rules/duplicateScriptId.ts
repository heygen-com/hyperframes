import type { CallExpression } from "acorn";
import { simple } from "acorn-walk";
import type { HyperframeLintFinding, LintContext, OpenTag } from "../context";
import { blankInlinedLibraries, parseScript, readDecodedAttr } from "../utils";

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

// Project lint reads each local file once, even when its script tags use different query strings.
function scriptKey(tag: string, index: number): string | number {
  const src = readDecodedAttr(tag, "src");
  return src === null ? index : src.split(/[?#]/, 1)[0]!.replace(/^\.\//, "");
}

function documentIds(tags: LintContext["tags"]) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const liveScripts = new Set<number | string>();
  let templateEnd = -1;
  for (const tag of tags) {
    if (tag.index < templateEnd) continue;
    if (tag.name === "template") templateEnd = tag.closeIndex ?? Infinity;
    if (isScript(tag)) {
      liveScripts.add(scriptKey(tag.raw, tag.index));
    }
    const id = readDecodedAttr(tag.raw, "id");
    if (!id) continue;
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }

  return { duplicates, liveScripts };
}

function isScript(tag: OpenTag): boolean {
  if (tag.name !== "script") return false;
  const type = readDecodedAttr(tag.raw, "type")?.trim() ?? "";
  return !type || /^(module|(text|application)\/(java|ecma)script)$/i.test(type);
}

export function duplicateScriptId({ tags, scripts, locate }: LintContext): HyperframeLintFinding[] {
  const candidates = scripts.filter(({ content }) => /getElementById|querySelector/.test(content));
  if (!candidates.length) return [];
  const { duplicates, liveScripts } = documentIds(tags);
  const findings: HyperframeLintFinding[] = [];
  for (const script of candidates) {
    if (!duplicates.size) break;
    // Project lint also supplies files linked only inside templates. Only direct, live script tags count.
    if (!liveScripts.has(scriptKey(`<script ${script.attrs}>`, script.index))) continue;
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
