import { tagsOutsideCommentsAndRawText } from "@hyperframes/core/compiler/html-document";

/** Finds the composition root's opening tag. A comment or script may hold the same tag as text. */
export function findCompositionRootOpenTag(source: string): { index: number; text: string } | null {
  for (const { start, endAfterBracket, closing } of tagsOutsideCommentsAndRawText(source)) {
    const text = source.slice(start, endAfterBracket);
    if (!closing && /\sdata-composition-id(?=[\s=/>])/i.test(text)) return { index: start, text };
  }
  return null;
}
