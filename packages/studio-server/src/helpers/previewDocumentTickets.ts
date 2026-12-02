import { randomBytes } from "node:crypto";
import { RUNTIME_BOOTSTRAP_ATTR } from "@hyperframes/core/compiler";
import {
  headContentStart,
  tagsOutsideCommentsAndRawText,
} from "@hyperframes/core/compiler/html-document";
import { PREVIEW_DOCUMENT_HANDOFF } from "@hyperframes/core/studio-preview-mark";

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

// An event handler on any tag before the runtime can run while the runtime's own file is still on its way.
const HANDLER_ATTR = /[\s"'/]on[a-z]+\s*=/i;
// A non-synchronous runtime tag would run after the post-runtime wipe script.
const NON_SYNC_RUNTIME_ATTR = /[\s/](?:async|defer|nomodule|type)\b/i;
const SRC_ATTR = /[\s/]src\s*=/i;
// A CSP meta tag could block our inline handoff/wipe scripts while letting external composition scripts read them.
const CSP_META_ATTR =
  /[\s"'/]http-equiv\s*=\s*(?:"[^"]*(?:content-security-policy|&#)[^"]*"|'[^']*(?:content-security-policy|&#)[^']*'|[^\s>]*(?:content-security-policy|&#)[^\s>]*)/i;
const CLOSING_SCRIPT = /^\s*<\/script\s*>/i;

const jsString = (value: string) =>
  JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\//g, "\\u002f")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

function handoffScript(secret: string): string {
  const key = jsString(PREVIEW_DOCUMENT_HANDOFF);
  return `<script>(function(s){var c=document.currentScript;if(c)c.remove();var k=${key};Object.defineProperty(window,k,{configurable:true,value:function(){var v=s;s=null;delete window[k];return v}})})(${jsString(secret)})</script>`;
}

function wipeScript(): string {
  const key = jsString(PREVIEW_DOCUMENT_HANDOFF);
  return `<script>(function(){var c=document.currentScript;if(c)c.remove();var k=${key},t=window[k];if(typeof t==="function")t();delete window[k]})()</script>`;
}

function syncRuntimeEnd(html: string, start: number, endAfterBracket: number): number {
  const stripped = html.slice(start, endAfterBracket).replace(/"[^"]*"|'[^']*'/g, '""');
  if (!SRC_ATTR.test(stripped) || NON_SYNC_RUNTIME_ATTR.test(stripped)) return -1;
  const close = CLOSING_SCRIPT.exec(html.slice(endAfterBracket));
  return close ? endAfterBracket + close[0].length : -1;
}

function hasCspMeta(html: string): boolean {
  for (const tag of tagsOutsideCommentsAndRawText(html)) {
    if (
      !tag.closing &&
      tag.lowercaseName === "meta" &&
      CSP_META_ATTR.test(html.slice(tag.start, tag.endAfterBracket))
    ) {
      return true;
    }
  }
  return false;
}

function findRuntimeSpan(html: string, head: number): { start: number; end: number } | null {
  const runtimeTag = `<script ${RUNTIME_BOOTSTRAP_ATTR}="1"`;
  for (const tag of tagsOutsideCommentsAndRawText(html)) {
    if (tag.closing) continue;
    if (HANDLER_ATTR.test(html.slice(tag.start, tag.endAfterBracket))) return null;
    if (tag.start < head || !html.startsWith(runtimeTag, tag.start)) continue;
    const end = syncRuntimeEnd(html, tag.start, tag.endAfterBracket);
    return end === -1 ? null : { start: tag.start, end };
  }
  return null;
}

export function withDocumentSecret(html: string, secret: string): string {
  const head = headContentStart(html);
  if (HANDLER_ATTR.test(html.slice(0, head)) || hasCspMeta(html)) return html;
  const span = findRuntimeSpan(html, head);
  if (!span) return html;
  return `${html.slice(0, span.start)}${handoffScript(secret)}${html.slice(span.start, span.end)}${wipeScript()}${html.slice(span.end)}`;
}
