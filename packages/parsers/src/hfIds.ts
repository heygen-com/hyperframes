/**
 * Stable hf- element id minting (R1). Node-safe (linkedom only, not browser DOM).
 *
 * Two surfaces share these helpers:
 *  - ensureHfIds(html): node-id surface — mints data-hf-id on every element.
 *  - mintHfId(el, assigned): shared by htmlParser for clip ids.
 *
 * Hash is CONTENT ONLY (tag + sorted attrs + own text) — no sibling position,
 * so inserting a non-identical sibling never shifts another element's id.
 */
import { isEmptyTag, parseHTML } from "./linkedom.js";
import { EXCLUDED_TAGS, assignHfIds, getChildElements } from "./hfIdAssignment.js";
export {
  EXCLUDED_TAGS,
  assignHfIds,
  isNonContentElement,
  dropHfIds,
  hfIdsOf,
  mintHfId,
  isCompositionTemplate,
  walkCompositionDescendants,
} from "./hfIdAssignment.js";

export function ensureHfIds(html: string): string {
  if (alreadyStamped(html)) return html;
  const { document, wrapped } = parseFragmentOrDocument(html);
  if (!document.body) return html;
  assignHfIds(document.body);
  return wrapped ? document.body.innerHTML || "" : document.toString();
}

const isFragment = (html: string) =>
  !/^(?:<!doctype|<html[\s>/])/i.test(html.replace(/^(?:\s|<!--(?:>|->|[\s\S]*?-->))*/, ""));

function isPureAscii(html: string): boolean {
  for (let i = 0; i < html.length; i++) {
    if (html.charCodeAt(i) > 127) return false;
  }
  return true;
}

function alreadyStamped(html: string): boolean {
  const tags = startTags(html);
  if (!tags) return false;
  const body = isFragment(html) ? -1 : tags.findIndex((tag) => tag.name === "body");
  if (!isFragment(html) && !opensHeadThenBody(html, tags, body)) return false;
  return tags
    .slice(body + 1)
    .every(
      (tag) =>
        !IMPLIED.has(tag.name) &&
        tag.name !== "table" &&
        (EXCLUDED_TAGS.has(tag.name) || hasHfId(html, tag)),
    );
}

const HEAD_CONTENT = new Set(["meta", "link", "base", "title", "style", "script"]);

// The parse path's document.body read adds any missing <head>/<body>, and callers re-parsing its output expect both.
function opensHeadThenBody(html: string, tags: StartTag[], body: number): boolean {
  const [first, head] = tags;
  if (body < 0 || first?.name !== "html" || head?.name !== "head") return false;
  const inHead = tags.slice(2, body);
  return (
    inHead.every((tag) => HEAD_CONTENT.has(tag.name)) &&
    closesHead(html, inHead.at(-1) ?? head, tags[body]!)
  );
}

function closesHead(html: string, last: StartTag, body: StartTag): boolean {
  const from = RAW_TEXT_END_RE.has(last.name)
    ? rawTextEnd(html, last.name, last.bracket)
    : last.bracket;
  const between = html.slice(from, html.lastIndexOf("<", body.nameEnd));
  const marks = between.matchAll(/<!--[\s\S]*?-->|<\/head\s*>/gi);
  return from >= 0 && [...marks].some((mark) => !mark[0].startsWith("<!--"));
}

function hasHfId(html: string, tag: StartTag): boolean {
  const open = html.slice(tag.nameEnd, tag.bracket);
  const name = /\sdata-hf-id\s*=\s*/i.exec(outsideQuotes(open));
  if (!name) return false;
  const value = open.slice(name.index + name[0].length);
  const quote = value[0] === '"' || value[0] === "'" ? value[0] : "";
  return quote ? value.length > 1 && value[1] !== quote : /^[^\s>]/.test(value);
}

function parseFragmentOrDocument(html: string) {
  // Wrap fragments so every body element participates in stable ID assignment.
  const wrapped = isFragment(html);
  const { document } = wrapped
    ? parseHTML(`<!DOCTYPE html><html><head></head><body>${html}</body></html>`)
    : parseHTML(html);
  return { document, wrapped };
}

/** ensureHfIds for a file someone edits: the same ids, inserted into the source text so nothing else in it changes.
 * Markup whose tags the parser did not keep one-to-one falls back to ensureHfIds. */
export function stampHfIdsInPlace(html: string): string {
  const { document, wrapped } = parseFragmentOrDocument(html);
  if (!document.body) return html;
  const elements: Element[] = [];
  if (wrapped) {
    for (const child of getChildElements(document.body)) collectInDocumentOrder(child, elements);
  } else {
    collectInDocumentOrder(document.documentElement, elements);
  }
  const existing = elements.map((el) => el.getAttribute("data-hf-id"));
  const pinned = existing.map((id) => id !== null && id.length > 0);
  assignHfIds(document.body);
  const minted = elements.map((el, n) => (pinned[n] ? null : el.getAttribute("data-hf-id")));
  const tags = startTags(html);
  const inserts = tags && alignInserts(html, tags, elements, minted, existing);
  return inserts ? spliceIds(html, inserts) : ensureHfIds(html);
}

function collectInDocumentOrder(el: Element, out: Element[]): void {
  out.push(el);
  for (const child of getChildElements(el)) collectInDocumentOrder(child, out);
}

const RAW_TEXT_END_RE = new Map<string, RegExp>([
  ["script", /<\/script(?=[\s/>]|$)/gi],
  ["style", /<\/style(?=[\s/>]|$)/gi],
  ["textarea", /<\/textarea(?=[\s/>]|$)/gi],
  ["title", /<\/title(?=[\s/>]|$)/gi],
  ["xmp", /<\/xmp(?=[\s/>]|$)/gi],
  ["noembed", /<\/noembed(?=[\s/>]|$)/gi],
  ["noframes", /<\/noframes(?=[\s/>]|$)/gi],
]);
const IMPLIED = new Set(["html", "head", "body", "tbody"]);

type StartTag = { name: string; nameEnd: number; bracket: number };

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiRegexSpace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

function isTagNameTerminator(code: number): boolean {
  return isAsciiRegexSpace(code) || code === 47 || code === 62;
}

function scanTagNameEnd(html: string, lt: number): number {
  const limit = Math.min(html.length, lt + 128);
  if (lt + 1 >= limit || !isAsciiLetter(html.charCodeAt(lt + 1))) return -1;
  let end = lt + 2;
  while (end < limit && !isTagNameTerminator(html.charCodeAt(end))) end++;
  return end;
}

function matchTagNameEnd(html: string, lt: number, ascii: boolean): number {
  if (ascii) return scanTagNameEnd(html, lt);
  if (html.startsWith("<!--", lt)) return -1;
  const match = /^<([a-zA-Z][^\s/>]*)/.exec(html.slice(lt, lt + 128));
  return match ? lt + match[0].length : -1;
}

function startTags(html: string, ascii = isPureAscii(html)): StartTag[] | null {
  const tags: StartTag[] = [];
  let i = html.indexOf("<");
  while (i >= 0) {
    const nameEnd = matchTagNameEnd(html, i, ascii);
    if (nameEnd < 0) {
      i = nextTagAfter(html, i);
      continue;
    }
    const end = closingBracket(html, nameEnd);
    if (end < 0) return null;
    const tag = html.slice(i + 1, nameEnd).toLowerCase();
    tags.push({ name: tag, nameEnd, bracket: end });
    const after = RAW_TEXT_END_RE.has(tag) ? rawTextEnd(html, tag, end) : end;
    i = after < 0 ? -1 : html.indexOf("<", after + 1);
  }
  return tags;
}

function rawTextEnd(html: string, tag: string, from: number): number {
  const endTag = RAW_TEXT_END_RE.get(tag);
  if (!endTag) return -1;
  endTag.lastIndex = from;
  return endTag.exec(html)?.index ?? -1;
}

function nextTagAfter(html: string, lt: number): number {
  const comment = html.startsWith("<!--", lt);
  const end = comment ? html.indexOf("-->", lt + 4) : html.indexOf(">", lt);
  return end < 0 ? -1 : html.indexOf("<", end + 1);
}

function closingBracket(html: string, from: number): number {
  let quote = "";
  for (let i = from; i < html.length; i++) {
    const c = html[i];
    if (quote) quote = c === quote ? "" : quote;
    else if (c === '"' || c === "'") quote = c;
    else if (c === ">") return i;
  }
  return -1;
}

type Insert = { at: number; text: string };

function alignInserts(
  html: string,
  tags: StartTag[],
  elements: Element[],
  minted: (string | null)[],
  existing: (string | null)[],
) {
  const walked = walkAlign(html, tags, elements, minted, existing);
  if (!walked) return null;
  return walked.next === tags.length ? walked.inserts : null;
}

function walkAlign(
  html: string,
  tags: StartTag[],
  elements: Element[],
  minted: (string | null)[],
  existing: (string | null)[],
) {
  const state = { inserts: [] as Insert[], next: 0 };
  for (const [n, el] of elements.entries()) {
    const isKeptPair = isEmptyTag(el, "head") && isEmptyTag(elements[n + 1] ?? null, "body");
    if (!isKeptPair) skipEmptyPairsTheReaderDropped(state, html, tags);
    if (!take(state, html, tags, el, minted[n] ?? null, existing[n] === "")) return null;
  }
  skipEmptyPairsTheReaderDropped(state, html, tags);
  return state;
}

function skipEmptyPairsTheReaderDropped(
  state: { next: number },
  html: string,
  tags: StartTag[],
): void {
  const isEmpty = (tag: StartTag | undefined, name: string) =>
    tag?.name === name &&
    /^(?:\s+data-hf-id\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?\s*$/i.test(
      html.slice(tag.nameEnd, tag.bracket),
    ) &&
    html.slice(tag.bracket + 1, tag.bracket + 3 + name.length).toLowerCase() === `</${name}`;
  while (isEmpty(tags[state.next], "head") && isEmpty(tags[state.next + 1], "body"))
    state.next += 2;
}

function take(
  state: { inserts: Insert[]; next: number },
  html: string,
  tags: StartTag[],
  el: Element,
  id: string | null,
  fillEmpty: boolean,
) {
  const step = alignOne(html, tags[state.next], el, id, fillEmpty);
  if (!step) return false;
  if (step.insert) state.inserts.push(step.insert);
  if (step.next) state.next += 1;
  return true;
}

function alignOne(
  html: string,
  tag: StartTag | undefined,
  el: Element,
  id: string | null,
  fillEmpty: boolean,
) {
  if (tag?.name === el.tagName.toLowerCase()) return matched(html, tag, id, fillEmpty);
  if (IMPLIED.has(el.tagName.toLowerCase()) && !id) return { insert: null, next: false };
  return null;
}

function matched(html: string, tag: StartTag, id: string | null, fillEmpty: boolean) {
  if (!id) return { insert: null, next: true };
  const placed = placeId(html, tag, id, fillEmpty);
  if (!placed) return null;
  return { insert: placed, next: true };
}

function placeId(html: string, tag: StartTag, id: string, fillEmpty: boolean) {
  if (!fillEmpty) return { at: tag.nameEnd, text: ` data-hf-id="${id}"` };
  const emptyAt = emptyHfIdValue(html, tag);
  if (emptyAt === null) return null;
  return { at: emptyAt, text: id };
}

function emptyHfIdValue(html: string, tag: StartTag): number | null {
  const open = outsideQuotes(html.slice(tag.nameEnd, tag.bracket));
  const match = /\sdata-hf-id\s*=\s*(["'])\1/i.exec(open);
  if (!match) return null;
  return tag.nameEnd + match.index + match[0].length - 1;
}

function outsideQuotes(open: string): string {
  return open.replace(/"[^"]*"?|'[^']*'?/g, (quoted) => {
    const closed = quoted.length > 1 && quoted.endsWith(quoted.charAt(0));
    return (
      quoted.charAt(0) +
      " ".repeat(quoted.length - (closed ? 2 : 1)) +
      (closed ? quoted.charAt(0) : "")
    );
  });
}

function spliceIds(html: string, inserts: Insert[]): string {
  let out = "";
  let from = 0;
  for (const { at, text } of inserts) {
    out += html.slice(from, at) + text;
    from = at;
  }
  return out + html.slice(from);
}
