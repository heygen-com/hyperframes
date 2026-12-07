/** The crop lift is a stylesheet rule, so the inline clip-path is still the committed one. */
export function committedClipPath(element: Element): string | null {
  const style = element.getAttribute("style") ?? "";
  const match = /(?:^|;)\s*clip-path\s*:\s*([^;]+)/i.exec(style);
  return match?.[1]?.trim() ?? null;
}
