import type { CallExpression } from "acorn";
import { urlHashRefMatches } from "@hyperframes/parsers/css-url-scans";
import { simple } from "acorn-walk";
import { findSceneTemplate, isHtmlTemplate } from "@hyperframes/parsers/sub-composition-validity";
import { parseLintHtml } from "../readableHtml";
import { buildLintContext, type HyperframeLintFinding, type LintContext } from "../context";
import {
  blankInlinedLibraries,
  executableScriptType,
  parseScript,
  parseTagAttributes,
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
    yield { tag, src, svg: drawing.some((parent) => parent.name === "svg") };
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

function addReferences(raw: string, references: Set<string>) {
  for (const [name, value] of parseTagAttributes(raw, true)) {
    if ((name === "href" || name.endsWith(":href")) && value.startsWith("#"))
      references.add(value.slice(1));
    if (name !== "data-hf-svg-reference-aliases")
      for (const { parts } of urlHashRefMatches(value)) references.add(parts[3]);
  }
}

function selectRoot(html: string) {
  const { tags, styles } = buildLintContext(html);
  const roots = new Map<string, LintContext["tags"][number]>();
  for (const { tag } of liveTags(tags)) {
    const id = readDecodedAttr(tag.raw, "data-composition-id");
    if (id !== null && !roots.has(id)) roots.set(id, tag);
  }
  const head = tags.find((tag) => tag.name === "head");
  const headStyles = head
    ? styles.filter((style) => style.index > head.index && style.index < (head.closeIndex ?? 0))
    : [];
  const visits = new Map<number, number>();
  return (hostId: string | null) => {
    const root = hostId ? roots.get(hostId) : roots.values().next().value;
    const key = root?.index ?? -1;
    const count = visits.get(key) ?? 0;
    if (count >= 2) return;
    visits.set(key, count + 1);
    if (!root) return { group: tags, styles, headStyles };
    const children = tags.filter(
      (tag) => tag.index > root.index && tag.index < (root.closeIndex ?? Infinity),
    );
    return { group: children, styles, headStyles };
  };
}

function mountedHtml(src: string, ancestry: string[], scenes?: ReadonlyMap<string, string>) {
  if (ancestry.length >= MAX_SUB_COMPOSITION_DEPTH || ancestry.includes(src)) return;
  return scenes?.get(src);
}

function* visibleGroup(
  group: LintContext["tags"],
  ancestry: string[],
  scenes?: ReadonlyMap<string, string>,
) {
  let replacedEnd = -1;
  for (const { tag, src, svg } of liveTags(group)) {
    if (tag.index < replacedEnd) continue;
    const html = src && mountedHtml(src, ancestry, scenes);
    if (html) replacedEnd = tag.closeIndex ?? tag.index;
    yield { tag, svg, mount: html && src ? { html, src } : undefined };
  }
}

function sceneReferences(
  entries: {
    tag: LintContext["tags"][number];
    svg?: boolean;
    mount?: { html: string; src: string };
  }[],
  styles: LintContext["styles"],
  headStyles: LintContext["styles"],
) {
  const references = new Set<string>();
  if (!entries.some((entry) => entry.svg)) return references;
  const active = new Set(headStyles.map((style) => style.index));
  for (const { tag, mount } of entries) {
    if (mount) continue;
    if (tag.name === "style") active.add(tag.index);
    addReferences(tag.raw, references);
  }
  for (const style of styles) {
    if (!active.has(style.index)) continue;
    for (const { parts } of urlHashRefMatches(style.content)) references.add(parts[3]);
  }
  return references;
}

function* mountedTags(tags: LintContext["tags"], scenes?: ReadonlyMap<string, string>) {
  const empty: LintContext["styles"] = [];
  const queue = [{ group: tags, styles: empty, headStyles: empty, ancestry: [] as string[] }];
  const contents = new Map<string, ReturnType<typeof sceneContent>>();
  for (const { group, styles, headStyles, ancestry } of queue) {
    const entries = [...visibleGroup(group, ancestry, scenes)];
    const local = group === tags;
    const references = local ? undefined : sceneReferences(entries, styles, headStyles);
    for (const { tag, svg, mount } of entries) {
      yield { tag, local, references: svg ? references : undefined };
      if (!mount) continue;
      const { html, src } = mount;
      const select = contents.get(html) ?? sceneContent(html);
      contents.set(html, select);
      const children = select(readDecodedAttr(tag.raw, "data-composition-id"));
      if (children) queue.push({ ...children, ancestry: [...ancestry, src] });
    }
  }
}

function documentIds(tags: LintContext["tags"], scenes?: ReadonlyMap<string, string>) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const liveScripts = new Set<number>();
  for (const { tag, local, references } of mountedTags(tags, scenes)) {
    if (local && tag.name === "script" && executableScriptType(readDecodedAttr(tag.raw, "type"))) {
      liveScripts.add(tag.index);
    }
    const id = readDecodedAttr(tag.raw, "id");
    if (!id || references?.has(id)) continue;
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
