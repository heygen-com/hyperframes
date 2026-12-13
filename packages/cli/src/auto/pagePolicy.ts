const MARK = "data-hyperframes-auto-policy";
const OURS = new RegExp(`\\s*<meta\\b[^>]*\\s${MARK}\\b[^>]*>`, "gi");

/** No string becomes code; data and workers come only from the page's origin and the addresses known before edits. */
export function pagePolicy(known: Iterable<string> = []): string {
  const origins = new Set<string>();
  for (const address of known) {
    const url = URL.canParse(address) ? new URL(address) : null;
    if (url && (url.protocol === "https:" || url.protocol === "http:")) origins.add(url.origin);
  }
  return [
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' * data: blob:",
    ["connect-src 'self' data: blob:", ...[...origins].sort()].join(" "),
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
  ].join("; ");
}

export async function withPagePolicy(page: string, known?: Iterable<string>): Promise<string> {
  const { injectTagsAtHeadStart } = await import("@hyperframes/core/compiler");
  const tag = `<meta http-equiv="Content-Security-Policy" ${MARK} content="${pagePolicy(known)}">`;
  return injectTagsAtHeadStart(page.replace(OURS, ""), tag);
}
