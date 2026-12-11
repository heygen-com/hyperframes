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
import { parseHTML } from "./linkedom.js";
import { EXCLUDED_TAGS, assignHfIds, getChildElements } from "./hfIdAssignment.js";
export {
  EXCLUDED_TAGS,
  assignHfIds,
  isNonContentElement,
  mintHfId,
  isCompositionTemplate,
  walkCompositionDescendants,
} from "./hfIdAssignment.js";

export function ensureHfIds(html: string): string {
  if (alreadyStamped(html, false)) return html;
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

const BROWSER_DIFF_TAGS = new Set(["noscript", "iframe", "noembed", "noframes"]);
const FOREIGN_CONTAINERS = new Set(["svg", "math"]);
const FOREIGN_TEXT_TAGS = new Set(["title", "style", "script", "textarea", "xmp"]);

function mayDifferFromBrowserParser(html: string, tags: StartTag[]): boolean {
  if (html.includes("--!>") || html.includes("<![CDATA[")) return true;
  let sawForeign = false;
  for (const tag of tags) {
    if (BROWSER_DIFF_TAGS.has(tag.name)) return true;
    if (FOREIGN_CONTAINERS.has(tag.name)) sawForeign = true;
    else if (sawForeign && FOREIGN_TEXT_TAGS.has(tag.name)) return true;
  }
  return false;
}

function alreadyStamped(html: string, strict: boolean): boolean {
  const ascii = isPureAscii(html);
  if (strict && !ascii) return false;
  const tags = startTags(html, ascii);
  if (!tags) return false;
  if (strict && mayDifferFromBrowserParser(html, tags)) return false;
  const body = isFragment(html) ? -1 : tags.findIndex((tag) => tag.name === "body");
  if (!isFragment(html) && !opensHeadThenBody(html, tags, body)) return false;
  return tags
    .slice(body + 1)
    .every(
      (tag) =>
        !IMPLIED.has(tag.name) &&
        tag.name !== "table" &&
        (EXCLUDED_TAGS.has(tag.name) || hasHfId(html, tag, strict, ascii)),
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

function isAsciiSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
}

function skipAsciiSpaces(html: string, i: number, end: number): number {
  while (i < end && isAsciiSpace(html.charCodeAt(i))) i++;
  return i;
}

function isCleanAttrNameChar(c: number): boolean {
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 45 ||
    c === 95 ||
    c === 58
  );
}

function isCleanUnquotedChar(c: number): boolean {
  return isCleanAttrNameChar(c) || c === 46;
}

function isQuoteCloseBoundary(html: string, after: number, end: number): boolean {
  if (after >= end) return true;
  const ch = html.charCodeAt(after);
  return isAsciiSpace(ch) || (after + 1 === end && ch === 47);
}

function scanStrictQuotedValue(
  html: string,
  i: number,
  end: number,
  q: number,
): { next: number; nonEmpty: boolean } | null {
  const close = html.indexOf(q === 34 ? '"' : "'", i + 1);
  if (close < 0 || close >= end) return null;
  if (!isQuoteCloseBoundary(html, close + 1, end)) return null;
  return { next: close + 1, nonEmpty: close > i + 1 };
}

function scanStrictUnquotedValue(
  html: string,
  i: number,
  end: number,
): { next: number; nonEmpty: boolean } | null {
  let next = i;
  while (next < end && !isAsciiSpace(html.charCodeAt(next))) {
    if (!isCleanUnquotedChar(html.charCodeAt(next))) return null;
    next++;
  }
  return next > i ? { next, nonEmpty: true } : null;
}

function scanStrictValue(
  html: string,
  i: number,
  end: number,
): { next: number; nonEmpty: boolean } | null {
  if (i >= end) return null;
  const q = html.charCodeAt(i);
  return q === 34 || q === 39
    ? scanStrictQuotedValue(html, i, end, q)
    : scanStrictUnquotedValue(html, i, end);
}

function scanStrictName(html: string, i: number, end: number): number {
  let next = i;
  while (next < end && isCleanAttrNameChar(html.charCodeAt(next))) next++;
  return next;
}

type StrictAttrStep = { ok: false } | { ok: true; next: number; isHfId: boolean };

function classifyStrictAttr(
  html: string,
  i: number,
  nameEnd: number,
  alreadyHasHfId: boolean,
): "bad" | "hfid" | "other" {
  if (nameEnd === i) return "bad";
  if (nameEnd - i !== 10) return "other";
  const raw = html.slice(i, nameEnd);
  if (raw === "data-hf-id") return alreadyHasHfId ? "bad" : "hfid";
  return raw.toLowerCase() === "data-hf-id" ? "bad" : "other";
}

function scanStrictBare(
  html: string,
  nameEnd: number,
  afterName: number,
  end: number,
  isHfId: boolean,
): StrictAttrStep {
  if (isHfId) return { ok: false };
  const cleanEnd =
    afterName >= end || isAsciiSpace(html.charCodeAt(nameEnd)) || html.charCodeAt(afterName) === 47;
  return cleanEnd ? { ok: true, next: nameEnd, isHfId: false } : { ok: false };
}

function scanStrictAttr(
  html: string,
  i: number,
  end: number,
  alreadyHasHfId: boolean,
): StrictAttrStep {
  const nameEnd = scanStrictName(html, i, end);
  const kind = classifyStrictAttr(html, i, nameEnd, alreadyHasHfId);
  if (kind === "bad") return { ok: false };
  const isHfId = kind === "hfid";
  const afterName = skipAsciiSpaces(html, nameEnd, end);
  if (afterName >= end || html.charCodeAt(afterName) !== 61) {
    return scanStrictBare(html, nameEnd, afterName, end, isHfId);
  }
  const value = scanStrictValue(html, skipAsciiSpaces(html, afterName + 1, end), end);
  if (!value || (isHfId && !value.nonEmpty)) return { ok: false };
  return { ok: true, next: value.next, isHfId };
}

function nextStrictAttrStart(html: string, i: number, end: number): number {
  const next = skipAsciiSpaces(html, i, end);
  return next >= end || next > i ? next : -1;
}

function hasLowerHfIdToken(html: string, start: number, end: number): boolean {
  const quick = html.indexOf("data-hf-id", start);
  return quick >= 0 && quick < end;
}

/** Fast path only for unambiguous tags with a single clean lowercase non-empty `data-hf-id`; everything else returns
 * false so strict callers fall back to the full parser and legacy callers fall back to the regex path. */
function hasHfIdStrict(html: string, tag: StartTag): boolean {
  const end = tag.bracket;
  if (!hasLowerHfIdToken(html, tag.nameEnd, end)) return false;
  let i = tag.nameEnd;
  let foundValid = false;
  while (i < end) {
    i = nextStrictAttrStart(html, i, end);
    if (i < 0) return false;
    if (i >= end) return foundValid;
    if (html.charCodeAt(i) === 47) return i + 1 === end ? foundValid : false;
    const step = scanStrictAttr(html, i, end, foundValid);
    if (!step.ok) return false;
    foundValid = foundValid || step.isHfId;
    i = step.next;
  }
  return foundValid;
}

function hasHfIdLegacy(html: string, tag: StartTag): boolean {
  const open = html.slice(tag.nameEnd, tag.bracket);
  const name = /\sdata-hf-id\s*=\s*/i.exec(outsideQuotes(open));
  if (!name) return false;
  const value = open.slice(name.index + name[0].length);
  const quote = value[0] === '"' || value[0] === "'" ? value[0] : "";
  return quote ? value.length > 1 && value[1] !== quote : /^[^\s>]/.test(value);
}

function hasHfId(html: string, tag: StartTag, strict: boolean, ascii: boolean): boolean {
  if (ascii && hasHfIdStrict(html, tag)) return true;
  return strict ? false : hasHfIdLegacy(html, tag);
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
  if (alreadyStamped(html, true)) return html;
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
    if (!take(state, html, tags, el, minted[n] ?? null, existing[n] === "")) return null;
  }
  return state;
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
