import { createHash } from "node:crypto";

const PLAIN_SEGMENT = /^(?!\.{1,2}$)[^/\\:]+$/;
const GENERATED_SUFFIX = /~[0-9a-f]{12}$/;
const READABLE_MAX_BYTES = 64;

/**
 * The one path segment a media id names on disk. A plain id of at most 64 bytes maps to itself. Any other
 * id maps to a byte-capped readable form plus a digest of the whole id, so the two namespaces never meet
 * and every work-file name built on it fits one file-name component.
 */
export function mediaIdPathSegment(id: string): string {
  if (
    PLAIN_SEGMENT.test(id) &&
    Buffer.byteLength(id, "utf8") <= READABLE_MAX_BYTES &&
    !GENERATED_SUFFIX.test(id) &&
    survivesCaseAndUnicodeFoldingOnMacAndWindowsDisks(id)
  )
    return id;
  const readable = truncateUtf8(id.replace(/[/\\:]/g, "_"), READABLE_MAX_BYTES);
  const digest = createHash("sha256").update(id).digest("hex").slice(0, 12);
  return `${readable}~${digest}`;
}

function survivesCaseAndUnicodeFoldingOnMacAndWindowsDisks(id: string): boolean {
  return id === id.toLowerCase() && id === id.normalize("NFC");
}

function truncateUtf8(text: string, maxBytes: number): string {
  let bytes = 0;
  let out = "";
  for (const char of text) {
    bytes += Buffer.byteLength(char, "utf8");
    if (bytes > maxBytes) break;
    out += char;
  }
  return out;
}
