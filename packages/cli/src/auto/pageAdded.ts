// What a page's scripts put into it while Chrome plays it: handler attributes, loader elements, the addresses in
// address attributes, script code and meta directives, noted as they appear. A page may hold only what the pages it
// is made from write themselves, and run only the code it was served with.
import { type DefaultTreeAdapterMap, parse } from "parse5";
import type { Page } from "puppeteer-core";
import { ADDRESS_ATTRS, LIST_ATTRS, LOADERS } from "./editAddress.js";
import { readOwnWorld, runInOwnWorld, shadowRootsIn } from "./playWorld.js";
import { OffOrigin } from "./sameOrigin.js";

const NOTED = "__hyperframesAdded";
const PLAY_LOADERS = [...LOADERS].filter((tag) => !["script", "link", "meta"].includes(tag));

/** The page gained, as it played, a handler, a loader or an address that the pages it is made from do not write. */
export class AddedInPlay extends OffOrigin {}

/**
 * Runs in the page's own world for the record before its scripts. Each note is `on <name>`, `tag <name>`,
 * `at <address>`, `script <code>`, `meta <http-equiv> <content>` or `shadow root`. Code is noted each time a script
 * holds it, so code a script ran and then dropped is noted too; an open shadow root is watched like the document.
 */
export function noteAdded(
  name: string,
  loaders: string[],
  single: string[],
  lists: string[],
): void {
  const noted = new Set<string>();
  const loader = new Set(loaders);
  const [one, many] = [new Set(single), new Set(lists)];
  const wasInScript = new WeakSet<Node>();
  const roots = new WeakSet<ShadowRoot>();
  const options = {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
    characterDataOldValue: true,
  };
  const watched = (key: string) => key.startsWith("on") || one.has(key) || many.has(key);
  const at = (value: string) => {
    const read = value.replace(/[\t\n\r]/g, "").replace(/^[\p{Cc} ]+/u, "");
    try {
      const own = !/^[a-z][a-z0-9+.-]*:/i.test(read);
      noted.add(`at ${(own ? new URL(read, document.baseURI) : new URL(read)).href}`);
    } catch {
      noted.add(`at ${read}`);
    }
  };
  const attr = (key: string, value: string | null) => {
    if (key.startsWith("on")) noted.add(`on ${key}`);
    else if (value && one.has(key)) at(value);
    else if (value && many.has(key))
      for (const part of value.split(/[\s,]+/))
        if (part && !/^\d*\.?\d+[wxh]$/i.test(part)) at(part);
  };
  const isScript = (node: Node | null) =>
    node?.nodeType === 1 && (node as Element).localName === "script";
  const code = (text: string | null | undefined) => noted.add(`script ${text ?? ""}`);
  const script = (el: Element) => {
    for (const child of Array.from(el.childNodes)) wasInScript.add(child);
    code(el.textContent);
  };
  const meta = (el: Element) => {
    const equiv = el.getAttribute("http-equiv");
    if (equiv !== null)
      noted.add(`meta ${equiv.trim().toLowerCase()} ${el.getAttribute("content") ?? ""}`);
  };
  const shadow = (el: Element) => {
    const root = el.shadowRoot;
    if (!root || roots.has(root)) return;
    roots.add(root);
    noted.add("shadow root");
    observer.observe(root, options);
    for (const child of Array.from(root.children)) added(child);
  };
  const hosts = (node: Node) => {
    if (node.nodeType !== 1) return;
    shadow(node as Element);
    for (const inner of Array.from((node as Element).querySelectorAll("*"))) shadow(inner);
  };
  const element = (el: Element) => {
    shadow(el);
    if (loader.has(el.localName)) noted.add(`tag ${el.localName}`);
    if (el.localName === "script") script(el);
    if (el.localName === "meta") meta(el);
    for (const pair of Array.from(el.attributes)) {
      const key = pair.name.toLowerCase();
      if (watched(key)) attr(key, pair.value);
    }
  };
  const added = (node: Node) => {
    if (node.nodeType !== 1) return;
    element(node as Element);
    for (const inner of Array.from((node as Element).querySelectorAll("*"))) element(inner);
  };
  const attributeChanged = (record: MutationRecord) => {
    const key = record.attributeName?.toLowerCase();
    if (!key || record.target.nodeType !== 1) return;
    const el = record.target as Element;
    if (el.localName === "meta") meta(el);
    if (watched(key)) attr(key, el.getAttributeNS(record.attributeNamespace, key));
  };
  const textChanged = (record: MutationRecord) => {
    const parent = record.target.parentNode;
    if (!wasInScript.has(record.target) && !isScript(parent)) return;
    wasInScript.add(record.target);
    code(record.oldValue);
    if (isScript(parent)) code(parent?.textContent);
  };
  const childrenChanged = (record: MutationRecord) => {
    if (isScript(record.target)) {
      for (const gone of Array.from(record.removedNodes)) {
        wasInScript.add(gone);
        code(gone.textContent);
      }
      script(record.target as Element);
    }
    record.removedNodes.forEach(hosts);
    record.addedNodes.forEach(added);
  };
  const observer = new MutationObserver((records) => {
    for (const record of records)
      if (record.type === "attributes") attributeChanged(record);
      else if (record.type === "characterData") textChanged(record);
      else childrenChanged(record);
  });
  observer.observe(document, options);
  const now = () => {
    if (document.documentElement) hosts(document.documentElement);
    return [...noted];
  };
  Object.defineProperty(globalThis, name, { value: now });
}

const NAMED = "self.__name = self.__name || ((fn) => fn);";

export const noteAddedIn = (page: Page): Promise<void> =>
  runInOwnWorld(
    page,
    `${NAMED}(${noteAdded.toString()})(${[NOTED, PLAY_LOADERS, [...ADDRESS_ATTRS], [...LIST_ATTRS]]
      .map((arg) => JSON.stringify(arg))
      .join(",")});`,
  );

type Node5 = DefaultTreeAdapterMap["node"];

/** What a document holds as script code and as meta directives, as Chrome's parser reads it. */
export interface Served {
  scripts: string[];
  metas: string[];
}

const textOf = (el: DefaultTreeAdapterMap["element"]) =>
  el.childNodes
    .map((node) => (node.nodeName === "#text" && "value" in node ? node.value : ""))
    .join("");

export function servedIn(html: string): Served {
  const out: Served = { scripts: [], metas: [] };
  const walk = (node: Node5): void => {
    if ("tagName" in node) {
      const attr = (key: string) => node.attrs.find((one) => one.name === key)?.value;
      if (node.tagName === "script") out.scripts.push(textOf(node));
      const equiv = node.tagName === "meta" ? attr("http-equiv") : undefined;
      if (equiv !== undefined)
        out.metas.push(`${equiv.trim().toLowerCase()} ${attr("content") ?? ""}`);
    }
    if ("content" in node) walk(node.content as Node5);
    if ("childNodes" in node) for (const child of node.childNodes) walk(child);
  };
  walk(parse(html));
  return out;
}

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function unwrittenTag(kind: string, value: string, own: string): string | null | undefined {
  const name = escapeRe(value);
  if (kind === "on")
    return new RegExp(`(?:^|[\\s"'/])${name}\\s*=|["'\`]${name}["'\`]`, "i").test(own)
      ? null
      : `an ${value} handler`;
  if (kind === "tag")
    return new RegExp(`<${name}\\b|["'\`]${name}["'\`]`, "i").test(own)
      ? null
      : `a <${value}> element`;
  if (kind === "shadow") return /attachShadow|shadowrootmode/i.test(own) ? null : "a shadow root";
  return undefined;
}

function unwrittenCode(kind: string, value: string, served: Served): string | null | undefined {
  // A prefix, because Chrome may note a served script before all of its code has arrived.
  if (kind === "script")
    return !value || served.scripts.some((code) => code.startsWith(value))
      ? null
      : "a <script> with code the page was not served with";
  if (kind === "meta")
    return served.metas.includes(value)
      ? null
      : `a <meta http-equiv> directive ${value.slice(0, 80)}`;
  return undefined;
}

function unwritten(
  note: string,
  own: string,
  has: (href: string) => boolean,
  served: Served,
): string | null {
  const space = note.indexOf(" ");
  const [kind, value] = [note.slice(0, space), note.slice(space + 1)];
  const tag = unwrittenTag(kind, value, own);
  if (tag !== undefined) return tag;
  const code = unwrittenCode(kind, value, served);
  if (code !== undefined) return code;
  return kind !== "at" || has(value) ? null : `the address ${value.slice(0, 120)}`;
}

/** Refuses the page when it gained, as it played, something `own` (the pages it is made from) does not write. */
export async function addedInPlay(
  page: Page,
  own: string[],
  has: (href: string) => boolean,
  served: Served,
): Promise<void> {
  const notes = await readOwnWorld(page, `globalThis[${JSON.stringify(NOTED)}]?.()`);
  const roots = Array.isArray(notes) ? await shadowRootsIn(page) : undefined;
  if (!Array.isArray(notes) || !roots)
    throw new AddedInPlay(
      "the page gave no record of what it made as it played, so the page is not kept",
    );
  if (roots.includes("closed"))
    throw new AddedInPlay(
      "the page holds a closed shadow root, whose contents the record cannot read, so the page is not kept",
    );
  const text = own.join("\n");
  if (roots.includes("open")) notes.push("shadow root");
  const found = notes.map((note) => unwritten(String(note), text, has, served)).find(Boolean);
  if (found)
    throw new AddedInPlay(
      `the page made ${found} as it played, which the pages it is made from do not write, so the page is not kept`,
    );
}
