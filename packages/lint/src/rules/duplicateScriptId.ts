import type { CallExpression } from "acorn";
import { simple } from "acorn-walk";
import { findSceneTemplate, isHtmlTemplate } from "@hyperframes/parsers/sub-composition-validity";
import { parseLintHtml } from "../readableHtml";
import { buildLintContext, type HyperframeLintFinding, type LintContext } from "../context";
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

const MAX_SUB_COMPOSITION_DEPTH = 20;

function mountSource(tag: LintContext["tags"][number], drawing: LintContext["tags"]) {
  while ((drawing.at(-1)?.endIndex ?? Infinity) <= tag.index) drawing.pop();
  if (["svg", "foreignobject"].includes(tag.name)) drawing.push(tag);
  const metadata =
    tag.name !== "div" && (tag.name === "foreignobject" || drawing.at(-1)?.name === "svg");
  return metadata ? undefined : readDecodedAttr(tag.raw, "data-composition-src")?.trim();
}

function* liveTags(tags: LintContext["tags"]) {
  let inertEnd = -1;
  const drawing: LintContext["tags"] = [];
  for (const tag of tags) {
    if (tag.index < inertEnd) continue;
    if (["template", "noscript", "iframe"].includes(tag.name)) {
      inertEnd = tag.closeIndex ?? Infinity;
      yield { tag };
      continue;
    }
    const src = mountSource(tag, drawing);
    yield { tag, src };
  }
}

function sceneContent(html: string) {
  const { document } = parseLintHtml(html);
  const templates = [...document.querySelectorAll("template")].filter(isHtmlTemplate);
  const named = new Map<string, Element>();
  for (const template of templates) {
    if (template.id && !named.has(template.id)) named.set(template.id, template);
  }
  const fallback = findSceneTemplate(templates);
  const selections = new Map<Element | undefined, ReturnType<typeof selectRoot>>();
  return (hostId: string | null) => {
    const template = (hostId ? named.get(`${hostId}-template`) : undefined) ?? fallback;
    const select = selections.get(template) ?? selectRoot(template?.innerHTML ?? html);
    selections.set(template, select);
    return select(hostId);
  };
}

function selectRoot(html: string) {
  const { tags } = buildLintContext(html);
  const roots = new Map<string, LintContext["tags"][number]>();
  for (const { tag } of liveTags(tags)) {
    const id = readDecodedAttr(tag.raw, "data-composition-id");
    if (id !== null && !roots.has(id)) roots.set(id, tag);
  }
  const visits = new Map<number, number>();
  return (hostId: string | null) => {
    const root = hostId ? roots.get(hostId) : roots.values().next().value;
    const key = root?.index ?? -1;
    const count = visits.get(key) ?? 0;
    if (count >= 2) return;
    visits.set(key, count + 1);
    if (!root) return tags;
    return tags.filter(
      (tag) => tag.index > root.index && tag.index < (root.closeIndex ?? Infinity),
    );
  };
}

function mountedHtml(src: string, ancestry: string[], scenes?: ReadonlyMap<string, string>) {
  if (ancestry.length >= MAX_SUB_COMPOSITION_DEPTH || ancestry.includes(src)) return;
  return scenes?.get(src);
}

function* mountedTags(tags: LintContext["tags"], scenes?: ReadonlyMap<string, string>) {
  const queue = [{ group: tags, ancestry: [] as string[] }];
  const contents = new Map<string, ReturnType<typeof sceneContent>>();
  for (const { group, ancestry } of queue) {
    let replacedEnd = -1;
    for (const { tag, src } of liveTags(group)) {
      if (tag.index < replacedEnd) continue;
      yield { tag, local: group === tags };
      const html = src && mountedHtml(src, ancestry, scenes);
      if (!html) continue;
      replacedEnd = tag.closeIndex ?? tag.index;
      const select = contents.get(html) ?? sceneContent(html);
      contents.set(html, select);
      const children = select(readDecodedAttr(tag.raw, "data-composition-id"));
      if (children) queue.push({ group: children, ancestry: [...ancestry, src] });
    }
  }
}

function documentIds(tags: LintContext["tags"], scenes?: ReadonlyMap<string, string>) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const liveScripts = new Set<number>();
  for (const { tag, local } of mountedTags(tags, scenes)) {
    if (local && tag.name === "script" && executableScriptType(readDecodedAttr(tag.raw, "type"))) {
      liveScripts.add(tag.index);
    }
    const id = readDecodedAttr(tag.raw, "id");
    if (!id) continue;
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }

  return { duplicates, liveScripts };
}

export function duplicateScriptId({
  tags,
  scripts,
  locate,
  options,
}: LintContext): HyperframeLintFinding[] {
  const candidates = scripts.filter(({ content }) => /getElementById|querySelector/.test(content));
  if (!candidates.length) return [];
  const { duplicates, liveScripts } = documentIds(tags, options.sceneHtml);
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
