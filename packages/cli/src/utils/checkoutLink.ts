function isHyperFramesHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "hyperframes.studio" ||
    host.endsWith(".hyperframes.studio") ||
    host === "hyperframes.dev" ||
    host.endsWith(".hyperframes.dev") ||
    host === "hyperframes.heygen.com"
  );
}

/** Marks an HTTPS HyperFrames link with `from=cli`, `utm_source=cli`, and an optional `skill`. */
export function markCliCheckoutLink(link: string, skill?: string): string {
  if (!URL.canParse(link)) return link;
  const url = new URL(link);
  if (url.protocol !== "https:" || !isHyperFramesHost(url.hostname)) return link;
  if (!url.searchParams.has("from")) url.searchParams.set("from", "cli");
  if (skill && !url.searchParams.has("skill")) url.searchParams.set("skill", skill);
  if (!url.searchParams.has("utm_source")) url.searchParams.set("utm_source", "cli");
  return url.toString();
}
