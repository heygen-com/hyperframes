// What a page's scripts put into it while Chrome plays it: handler attributes, loader elements and the addresses in
// address attributes, noted as they appear. A page may hold only what the pages it is made from write themselves.
import type { Page } from "puppeteer-core";
import { ADDRESS_ATTRS, LIST_ATTRS, LOADERS } from "./editAddress.js";
import { OffOrigin } from "./sameOrigin.js";

const NOTED = "__hyperframesAdded";
// The runtime and the bundler make scripts, links and metas themselves; a model's markup is cut before it can.
const PLAY_LOADERS = [...LOADERS].filter((tag) => !["script", "link", "meta"].includes(tag));

/** The page gained, as it played, a handler, a loader or an address that the pages it is made from do not write. */
export class AddedInPlay extends OffOrigin {}

/** Runs in the page before its own scripts. Each note is `on <name>`, `tag <name>` or `at <address>`. */
export function noteAdded(
  name: string,
  loaders: string[],
  single: string[],
  lists: string[],
): void {
  const Observer = MutationObserver;
  const noted = new Set<string>();
  const loader = new Set(loaders);
  const [one, many] = [new Set(single), new Set(lists)];
  const watched = (key: string) => key.startsWith("on") || one.has(key) || many.has(key);
  const at = (value: string) => {
    try {
      noted.add(`at ${new URL(value.trim(), document.baseURI).href}`);
    } catch {
      noted.add(`at ${value.trim()}`);
    }
  };
  const attr = (key: string, value: string | null) => {
    if (key.startsWith("on")) noted.add(`on ${key}`);
    else if (value && one.has(key)) at(value);
    else if (value && many.has(key))
      for (const part of value.split(/[\s,]+/))
        if (part && !/^\d*\.?\d+[wxh]$/i.test(part)) at(part);
  };
  const element = (el: Element) => {
    if (loader.has(el.localName)) noted.add(`tag ${el.localName}`);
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
  new Observer((records) => {
    for (const record of records) {
      const key = record.attributeName?.toLowerCase();
      if (record.type !== "attributes") record.addedNodes.forEach(added);
      else if (key && watched(key) && record.target.nodeType === 1) {
        const el = record.target as Element;
        attr(key, el.getAttributeNS(record.attributeNamespace, record.attributeName ?? ""));
      }
    }
  }).observe(document, { subtree: true, childList: true, attributes: true });
  Object.defineProperty(window, name, { value: () => [...noted] });
}

export const noteAddedIn = (page: Page): Promise<unknown> =>
  page.evaluateOnNewDocument(noteAdded, NOTED, PLAY_LOADERS, [...ADDRESS_ATTRS], [...LIST_ATTRS]);

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function unwritten(note: string, own: string, has: (href: string) => boolean): string | null {
  const space = note.indexOf(" ");
  const [kind, value] = [note.slice(0, space), note.slice(space + 1)];
  const name = escapeRe(value);
  if (kind === "on")
    return new RegExp(`(?:^|[\\s"'/])${name}\\s*=|["'\`]${name}["'\`]`, "i").test(own)
      ? null
      : `an ${value} handler`;
  if (kind === "tag")
    return new RegExp(`<${name}\\b|["'\`]${name}["'\`]`, "i").test(own)
      ? null
      : `a <${value}> element`;
  return kind !== "at" || has(value) ? null : `the address ${value.slice(0, 120)}`;
}

/** Refuses the page when it gained, as it played, something `own` (the pages it is made from) does not write. */
export async function addedInPlay(
  page: Page,
  own: string[],
  has: (href: string) => boolean,
): Promise<void> {
  const notes = await page.evaluate(
    (name: string) => (window as unknown as Record<string, (() => string[]) | undefined>)[name]?.(),
    NOTED,
  );
  if (!Array.isArray(notes))
    throw new AddedInPlay(
      "the page gave no record of what it made as it played, so the page is not kept",
    );
  const text = own.join("\n");
  const found = notes.map((note) => unwritten(String(note), text, has)).find(Boolean);
  if (found)
    throw new AddedInPlay(
      `the page made ${found} as it played, which the pages it is made from do not write, so the page is not kept`,
    );
}
