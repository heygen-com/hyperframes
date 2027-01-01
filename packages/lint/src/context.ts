import { mappedHtmlSource, sourcePositions, type SourceLocation } from "./sourceCoordinates";
import type { HyperframeLintFinding, HyperframeLinterOptions } from "./types";
import { parseHtmlStructure, findRootTag, collectCompositionIds, readDecodedAttr } from "./utils";
import type { OpenTag, ExtractedBlock } from "./utils";

export type { OpenTag, ExtractedBlock };

export type LintContext = {
  locate: (block: ExtractedBlock, offset: number | undefined) => SourceLocation;
  source: string;
  rawSource: string;
  unwrappedTemplate?: boolean;
  tags: OpenTag[];
  styles: ExtractedBlock[];
  scripts: ExtractedBlock[];
  compositionIds: Set<string>;
  rootTag: OpenTag | null;
  rootCompositionId: string | null;
  options: HyperframeLinterOptions;
};

// Re-export for convenience so rule modules only need one import for the finding type
export type { HyperframeLintFinding };

export function buildLintContext(html: string, options: HyperframeLinterOptions = {}): LintContext {
  const rawSource = html || "";
  // Strip HTML comments before scanning so a commented-out <template> or tag can't
  // hijack the boundary match below. Linear + fixpoint (see stripHtmlComments) to
  // stay ReDoS-free and catch markers that re-form when a comment is removed.
  const mapped = mappedHtmlSource(rawSource);
  let source = mapped.source;
  let sourceStart = 0;
  const initialStructure = parseHtmlStructure(source);
  const templateTags = initialStructure.tags.filter(
    (tag) => tag.name === "template" && tag.closeIndex != null,
  );
  const template = templateTags[0];
  let structure = initialStructure;
  if (template) {
    let sourceWithoutTemplates = source;
    for (const tpl of [...templateTags].reverse()) {
      const end = tpl.endIndex ?? tpl.index;
      sourceWithoutTemplates =
        sourceWithoutTemplates.slice(0, tpl.index) +
        " ".repeat(end - tpl.index) +
        sourceWithoutTemplates.slice(end);
    }
    // Some sub-composition files are HTML shells whose real root lives inside a
    // <template>. Keep nested templates intact when the visible document already
    // has a composition root; only unwrap when no root exists outside templates.
    if (!findRootTag(sourceWithoutTemplates)) {
      sourceStart = template.index + template.raw.length;
      source = source.slice(sourceStart, template.closeIndex);
      structure = parseHtmlStructure(source);
    }
  }

  const tags = structure.tags;
  const styles = [
    ...structure.styles,
    ...(options.externalStyles ?? []).map((style) => ({
      attrs: `href="${style.href}"`,
      content: style.content,
      raw: style.content,
      index: -1,
      file: style.file ?? style.href,
      rootRelativePath: style.rootRelativePath,
    })),
  ];
  const scripts = [
    ...structure.scripts,
    ...(options.externalScripts ?? []).map((script) => ({
      attrs: script.attrs,
      inactive: script.inactive,
      content: script.content,
      raw: script.content,
      index: -1,
      file: script.file,
      rootRelativePath: script.rootRelativePath,
    })),
  ];
  const compositionIds = collectCompositionIds(tags);
  const rootTag = findRootTag(source, tags);
  const rootCompositionId = readDecodedAttr(rootTag?.raw || "", "data-composition-id");

  let rawPosition: ReturnType<typeof sourcePositions> | null = null;
  const blockPositions = new WeakMap<ExtractedBlock, ReturnType<typeof sourcePositions>>();
  const locate = (block: ExtractedBlock, offset: number | undefined): SourceLocation => {
    if (offset === undefined || offset < 0 || offset > block.content.length) return {};
    if (block.index === -1) {
      let position = blockPositions.get(block);
      if (!position) blockPositions.set(block, (position = sourcePositions(block.content)));
      return position(offset, block.file);
    }
    if (block.contentStart === undefined) return {};
    const originalOffset = mapped.originalOffset(sourceStart + block.contentStart + offset);
    if (originalOffset === undefined) return {};
    rawPosition ??= sourcePositions(rawSource);
    return rawPosition(originalOffset, options.filePath);
  };
  return {
    locate,
    source,
    rawSource,
    unwrappedTemplate: sourceStart > 0,
    tags,
    styles,
    scripts,
    compositionIds,
    rootTag,
    rootCompositionId,
    options,
  };
}
