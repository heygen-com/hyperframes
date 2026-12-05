import { randomBytes } from "node:crypto";
import {
  headContentStart,
  tagsOutsideCommentsAndRawText,
} from "@hyperframes/core/compiler/html-document";
import { PREVIEW_DOCUMENT_HANDOFF } from "@hyperframes/core/studio-preview-mark";
import { previewRuntimeTag } from "./previewErrorPage.js";

export const PREVIEW_DOCUMENT_PARAM = "hf-doc";
const TICKET_TTL_MS = 60_000;

const token = () => randomBytes(32).toString("base64url");

interface TicketEntry {
  secret: string;
  until: number;
  project: string;
  path: string | undefined;
}

/** One ticket per sealed preview write; the first page asked for with it, and no other, carries its secret. */
export function createPreviewDocumentTickets(now = () => Date.now()) {
  const open = new Map<string, TicketEntry>();
  /** A ticket minted with no `path` goes to any page of its project. */
  const mint = (project: string, path?: string) => {
    for (const [ticket, entry] of open) if (entry.until < now()) open.delete(ticket);
    const ticket = token();
    const secret = token();
    open.set(ticket, { secret, until: now() + TICKET_TTL_MS, project, path });
    return { ticket, secret };
  };
  const spend = (ticket: string, project: string, path: string): string | null => {
    const entry = open.get(ticket);
    open.delete(ticket);
    if (!entry || entry.until < now() || entry.project !== project) return null;
    return entry.path === undefined || entry.path === path ? entry.secret : null;
  };
  return { mint, spend };
}

// A browser sends no Sec-Fetch headers to a plain-http LAN address; Accept tells a page from a read there.
export function frameDocumentLoad(headers: Headers): boolean {
  const dest = headers.get("sec-fetch-dest");
  return dest === null ? !!headers.get("accept")?.includes("text/html") : dest === "iframe";
}

// Studio's own frame load is same-origin; a plain-http LAN address sends no Sec-Fetch-Site to tell by.
export function loadAskedByStudio(headers: Headers): boolean {
  const site = headers.get("sec-fetch-site");
  return site === null || site === "same-origin";
}

// An event handler on any tag before the runtime can run while the runtime's own file is still on its way.
const HANDLER_ATTR = /[\s"'/]on[a-z]+\s*=/i;
// A CSP meta tag could block our inline handoff/wipe scripts while letting external composition scripts read them.
const CSP_META_ATTR =
  /[\s"'/]http-equiv\s*=\s*(?:"[^"]*(?:content-security-policy|&#)[^"]*"|'[^']*(?:content-security-policy|&#)[^']*'|[^\s>]*(?:content-security-policy|&#)[^\s>]*)/i;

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

function findRuntimeSpan(html: string, head: number, runtimeTag: string) {
  const start = html.indexOf(runtimeTag);
  // A second copy anywhere, in a comment or an attribute too, leaves no telling which one a browser runs.
  if (start < head || start !== html.lastIndexOf(runtimeTag)) return null;
  for (const tag of tagsOutsideCommentsAndRawText(html)) {
    if (tag.closing) continue;
    if (tag.start === start) return { start, end: start + runtimeTag.length };
    if (HANDLER_ATTR.test(html.slice(tag.start, tag.endAfterBracket))) return null;
  }
  return null;
}

/** The secret goes only around the one runtime tag the server wrote for `runtimeUrl`. */
export function withDocumentSecret(html: string, secret: string, runtimeUrl: string): string {
  const head = headContentStart(html);
  if (HANDLER_ATTR.test(html.slice(0, head)) || hasCspMeta(html)) return html;
  const span = findRuntimeSpan(html, head, previewRuntimeTag(runtimeUrl));
  if (!span) return html;
  return `${html.slice(0, span.start)}${handoffScript(secret)}${html.slice(span.start, span.end)}${wipeScript()}${html.slice(span.end)}`;
}
