import { randomBytes } from "node:crypto";
import { RUNTIME_BOOTSTRAP_ATTR } from "@hyperframes/core/compiler";
import {
  headContentStart,
  tagsOutsideCommentsAndRawText,
} from "@hyperframes/core/compiler/html-document";
import { PREVIEW_DOCUMENT_ATTR } from "@hyperframes/core/studio-preview-mark";

export const PREVIEW_DOCUMENT_PARAM = "hf-doc";
const TICKET_TTL_MS = 60_000;

const token = () => randomBytes(32).toString("base64url");

/** One ticket per sealed preview write; the first page asked for with it, and no other, carries its secret. */
export function createPreviewDocumentTickets(now = () => Date.now()) {
  const open = new Map<string, { secret: string; until: number }>();
  const mint = () => {
    for (const [ticket, entry] of open) if (entry.until < now()) open.delete(ticket);
    const ticket = token();
    const secret = token();
    open.set(ticket, { secret, until: now() + TICKET_TTL_MS });
    return { ticket, secret };
  };
  const spend = (ticket: string): string | null => {
    const entry = open.get(ticket);
    open.delete(ticket);
    return entry && entry.until >= now() ? entry.secret : null;
  };
  return { mint, spend };
}

// A browser sends no Sec-Fetch headers to a plain-http LAN address; Accept tells a page from a read there.
export function frameDocumentLoad(headers: Headers): boolean {
  const dest = headers.get("sec-fetch-dest");
  return dest === null ? !!headers.get("accept")?.includes("text/html") : dest === "iframe";
}

const RUNTIME_TAG = `<script ${RUNTIME_BOOTSTRAP_ATTR}="1"`;
// An <html> or <head> handler can run while the runtime's own file is still on its way.
const HANDLER_ATTR = /[\s"'/]on[a-z]+\s*=/i;

export function withDocumentSecret(html: string, secret: string): string {
  const head = headContentStart(html);
  if (HANDLER_ATTR.test(html.slice(0, head))) return html;
  for (const tag of tagsOutsideCommentsAndRawText(html.slice(head))) {
    const at = head + tag.start;
    if (!html.startsWith(RUNTIME_TAG, at)) continue;
    const attrs = at + "<script".length;
    return `${html.slice(0, attrs)} ${PREVIEW_DOCUMENT_ATTR}="${secret}"${html.slice(attrs)}`;
  }
  return html;
}
