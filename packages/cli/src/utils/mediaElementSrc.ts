export function mediaSrc(element: Element): string | null {
  return (
    element.getAttribute("src") ??
    Array.from(element.attributes).find((attribute) => attribute.name.toLowerCase() === "src")
      ?.value ??
    null
  );
}

export function childMediaSrc(element: Element): string | null {
  let remote: string | null = null;
  for (const source of element.querySelectorAll("source")) {
    const src = mediaSrc(source);
    if (!src) continue;
    if (!/^https?:\/\//i.test(src)) return src;
    remote ??= src;
  }
  return remote;
}
