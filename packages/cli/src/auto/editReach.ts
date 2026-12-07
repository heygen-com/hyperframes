// An allow-list: an edit may add addresses on the page's own origin and, in scripts, names it declares itself, names
// the page already uses and members off a deny-list. Any other address, loader, handler, global or lookup is refused.
import { parse } from "acorn";
import { parseHTML } from "@hyperframes/parsers/linkedom";

const BASE = new URL("http://page.invalid/effect/index.html");
const LOADERS = new Set([
  "script",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "portal",
  "applet",
  "link",
  "base",
  "meta",
  "form",
]);
const ADDRESS_ATTRS = new Set([
  "src",
  "href",
  "xlink:href",
  "action",
  "formaction",
  "poster",
  "data",
  "background",
  "cite",
  "longdesc",
  "manifest",
  "codebase",
  "lowsrc",
  "dynsrc",
  "usemap",
  "icon",
]);
const LIST_ATTRS = new Set(["srcset", "imagesrcset", "ping", "archive"]);
const DESCRIPTOR = /^\d*\.?\d+[wxh]$/i;
const words = (text: string) => new Set(text.split(" "));
const DANGER = words(
  "fetch eval Function importScripts XMLHttpRequest WebSocket EventSource navigator location open postMessage " +
    "setTimeout setInterval Reflect Proxy globalThis self Worker SharedWorker",
);
const SAFE_GLOBALS = words(
  "Math Number String Boolean Array JSON Date parseFloat parseInt isNaN isFinite undefined NaN Infinity " +
    "gsap document requestAnimationFrame cancelAnimationFrame",
);
const MEMBER_DENY = words(
  "innerHTML outerHTML insertAdjacentHTML srcdoc setAttribute setAttributeNS setAttributeNode write writeln open " +
    "fetch sendBeacon importScripts eval Function constructor prototype __proto__ defaultView location cookie " +
    "domain navigator XMLHttpRequest WebSocket EventSource Worker SharedWorker serviceWorker postMessage " +
    "createContextualFragment DOMParser parseFromString setHTMLUnsafe Reflect Proxy getOwnPropertyDescriptor " +
    "defineProperty opener cssText setProperty attributeStyleMap insertRule " +
    "adoptedStyleSheets submit requestSubmit click setTimeout setInterval",
);
for (const name of [...ADDRESS_ATTRS, ...LIST_ATTRS]) if (name !== "data") MEMBER_DENY.add(name);
const STYLE_ADDRESS = words(
  "background backgroundImage borderImage borderImageSource listStyle listStyleImage mask maskImage " +
    "webkitMaskImage cursor content style",
);
const TIMERS = new Set(["setTimeout", "setInterval"]);
const LOADS_CODE = [
  "ImportExpression",
  "ImportDeclaration",
  "ExportAllDeclaration",
  "ExportNamedDeclaration",
  "WithStatement",
];

interface Reach {
  loaders: Map<string, number>;
  exact: Set<string>;
  offsite: Set<string>;
  names: Map<string, number>;
  members: Map<string, number>;
  forms: Map<string, number>;
}

const bump = (counts: Map<string, number>, key: string) =>
  counts.set(key, (counts.get(key) ?? 0) + 1);

function offsite(address: string): string | null {
  try {
    const url = new URL(address, BASE);
    return url.origin === BASE.origin ? null : url.href;
  } catch {
    return null;
  }
}

const decodedCss = (css: string) =>
  css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (_, hex: string) =>
      String.fromCodePoint(Math.min(Number.parseInt(hex, 16), 0x10ffff) || 0xfffd),
    )
    .replace(/\\\n/g, "")
    .replace(/\\(.)/g, "$1");

const FROM_TEXT = [
  /url\(\s*([^)'"]*?)\s*\)/gi,
  /"([^"]*)"|'([^']*)'/g,
  /(?:\b(?:https?|wss?|ftp|file|data|blob|javascript|vbscript|filesystem|about):|[/\\]{2})[^\s'"()]*/gi,
];

/** Every piece of CSS or attribute text a browser could read as an address, read loosely. */
function textAddresses(text: string): string[] {
  const out: string[] = [];
  for (const form of [text, decodedCss(text)].map((one) => one.replace(/[\t\n\r]/g, "")))
    for (const rule of FROM_TEXT)
      for (const m of form.matchAll(rule)) out.push(m[2] ?? m[1] ?? m[0]);
  return out;
}

function addressesOf(name: string, value: string): string[] {
  if (/^xmlns(?::|$)/.test(name)) return [];
  if (ADDRESS_ATTRS.has(name)) return [value];
  if (LIST_ATTRS.has(name)) return value.split(/[\s,]+/).filter((one) => !DESCRIPTOR.test(one));
  return textAddresses(value);
}

const offsiteInto = (address: string, into: Reach) => {
  const href = offsite(address);
  if (href) into.offsite.add(href);
};

const kept = (tag: string, name: string) =>
  /^on|^srcdoc$/.test(name) ||
  (LOADERS.has(tag) && (ADDRESS_ATTRS.has(name) || name === "content"));

function markupReach(el: Element, into: Reach): void {
  const tag = el.localName.toLowerCase();
  if (LOADERS.has(tag)) bump(into.loaders, tag);
  for (const raw of el.getAttributeNames()) {
    const name = raw.toLowerCase();
    const value = el.getAttribute(raw) ?? "";
    if (kept(tag, name)) into.exact.add(`<${tag} ${name}="${value}">`);
    for (const address of addressesOf(name, value)) offsiteInto(address, into);
  }
  if (tag === "style")
    for (const one of textAddresses(el.textContent ?? "")) offsiteInto(one, into);
}

interface Ast {
  type: string;
  [key: string]: unknown;
}

const isAst = (value: unknown): value is Ast =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { type?: unknown }).type === "string";

const childrenOf = (node: Ast, except: string[] = []): Ast[] =>
  Object.entries(node)
    .filter(([key]) => !except.includes(key))
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
    .filter(isAst);

function boundBy(node: unknown): string[] {
  if (!isAst(node)) return [];
  if (node.type === "Identifier") return [String(node.name)];
  if (node.type === "ObjectPattern")
    return (node.properties as Ast[]).flatMap((one) =>
      boundBy(one.type === "Property" ? one.value : one),
    );
  if (node.type === "ArrayPattern") return (node.elements as unknown[]).flatMap(boundBy);
  if (node.type === "RestElement") return boundBy(node.argument);
  if (node.type === "AssignmentPattern") return boundBy(node.left);
  return [];
}

function declaredIn(node: Ast, into = new Set<string>()): Set<string> {
  const bound =
    node.type === "VariableDeclarator"
      ? [node.id]
      : node.type === "CatchClause"
        ? [node.param]
        : /Function|Class/.test(node.type)
          ? [node.id, ...((node.params as unknown[] | undefined) ?? [])]
          : [];
  for (const name of bound.flatMap(boundBy)) into.add(name);
  for (const child of childrenOf(node)) declaredIn(child, into);
  return into;
}

const nameOf = (node: unknown): string | null =>
  !isAst(node)
    ? null
    : node.type === "Identifier" || node.type === "PrivateIdentifier"
      ? String(node.name)
      : node.type === "Literal"
        ? String(node.value)
        : null;

const isPlain = (node: unknown) => isAst(node) && node.type === "Literal";
const isFunction = (node: unknown) => isAst(node) && node.type.endsWith("FunctionExpression");

function calledName(callee: unknown): string | null {
  if (!isAst(callee)) return null;
  if (callee.type === "Identifier") return String(callee.name);
  return callee.type === "MemberExpression" && !callee.computed ? nameOf(callee.property) : null;
}

function madeTag(node: Ast, called: string): boolean {
  if (called !== "createElement" && called !== "createElementNS") return true;
  const tag = (node.arguments as unknown[])[called === "createElement" ? 0 : 1];
  const value = isAst(tag) && tag.type === "Literal" ? tag.value : null;
  return typeof value === "string" && !LOADERS.has(value.toLowerCase());
}

/** Counts what `node` adds, and names the fields not to walk into, or null to walk none of them. */
type Handler = (node: Ast, into: Reach, declared: Set<string>) => string[] | null;

const STYLE_BUILT = "a style value built in code";

const addressesIn = (text: string, into: Reach) => {
  for (const one of textAddresses(text)) offsiteInto(one, into);
};

const onIdentifier: Handler = (node, into, declared) => {
  const name = String(node.name);
  if (!declared.has(name) || DANGER.has(name)) bump(into.names, name);
  return null;
};

const onLiteral: Handler = (node, into) => {
  if (typeof node.value === "string") addressesIn(node.value, into);
  return null;
};

const onTemplate: Handler = (node, into) => {
  addressesIn(String((node.value as { cooked?: unknown }).cooked ?? ""), into);
  return null;
};

const onAssignment: Handler = (node, into) => {
  const left = node.left;
  const named =
    isAst(left) && left.type === "MemberExpression" && !left.computed
      ? nameOf(left.property)
      : null;
  if (STYLE_ADDRESS.has(named ?? "") && !isPlain(node.right)) bump(into.forms, STYLE_BUILT);
  return [];
};

const onKeyed =
  (field: "property" | "key"): Handler =>
  (node, into) => {
    if (node.computed) {
      bump(into.forms, "a computed lookup ([...])");
      return [];
    }
    const name = nameOf(node[field]) ?? "";
    bump(into.members, name);
    if (node.type === "Property" && STYLE_ADDRESS.has(name) && !isPlain(node.value))
      bump(into.forms, STYLE_BUILT);
    return [field];
  };

const onCall: Handler = (node, into, declared) => {
  const called = calledName(node.callee) ?? "";
  if (!madeTag(node, called)) bump(into.forms, "an element made from a loading or computed tag");
  if (!TIMERS.has(called) || !isFunction((node.arguments as unknown[])[0])) return [];
  const callee = node.callee as Ast;
  if (callee.type !== "Identifier") scriptWalk(callee.object as Ast, declared, into);
  return ["callee"];
};

const onLoadsCode: Handler = (node, into) => {
  bump(into.forms, `an ${node.type}`);
  return [];
};

const walkAll: Handler = () => [];

const HANDLERS: Record<string, Handler> = {
  Identifier: onIdentifier,
  Literal: onLiteral,
  TemplateElement: onTemplate,
  MetaProperty: () => null,
  LabeledStatement: () => ["label"],
  BreakStatement: () => ["label"],
  ContinueStatement: () => ["label"],
  AssignmentExpression: onAssignment,
  MemberExpression: onKeyed("property"),
  Property: onKeyed("key"),
  PropertyDefinition: onKeyed("key"),
  MethodDefinition: onKeyed("key"),
  CallExpression: onCall,
  ...Object.fromEntries(LOADS_CODE.map((type) => [type, onLoadsCode])),
};

function scriptWalk(node: Ast, declared: Set<string>, into: Reach): void {
  const except = (HANDLERS[node.type] ?? walkAll)(node, into, declared);
  if (except) for (const child of childrenOf(node, except)) scriptWalk(child, declared, into);
}

function scriptReach(code: string, into: Reach): void {
  const options = {
    ecmaVersion: "latest",
    allowReturnOutsideFunction: true,
    allowHashBang: true,
  } as const;
  let root: Ast;
  try {
    root = parse(code, { ...options, sourceType: "script" }) as unknown as Ast;
  } catch {
    try {
      root = parse(code, { ...options, sourceType: "module" }) as unknown as Ast;
    } catch {
      into.exact.add(`<script>${code}</script>`);
      return;
    }
  }
  scriptWalk(root, declaredIn(root), into);
}

function elementsOf(html: string): Element[] {
  const whole = /<html[\s>]/i.test(html)
    ? html
    : `<!doctype html><html><body>${html}</body></html>`;
  const all = [...parseHTML(whole).document.querySelectorAll("*")];
  const inside = all
    .filter((el) => el.localName.toLowerCase() === "template")
    .flatMap((el) => elementsOf(el.innerHTML));
  return [...all, ...inside];
}

function reachOf(page: string): Reach {
  const out: Reach = {
    loaders: new Map(),
    exact: new Set(),
    offsite: new Set(),
    names: new Map(),
    members: new Map(),
    forms: new Map(),
  };
  for (const el of elementsOf(page)) {
    markupReach(el, out);
    if (el.localName.toLowerCase() === "script") scriptReach(el.textContent ?? "", out);
  }
  return out;
}

const grown = (
  before: Map<string, number>,
  after: Map<string, number>,
  counts: (key: string) => boolean,
) => [...after].find(([key, count]) => counts(key) && count > (before.get(key) ?? 0))?.[0];

const added = (before: Set<string>, after: Set<string>) =>
  [...after].find((one) => !before.has(one));

const deniedMember = (name: string) => MEMBER_DENY.has(name) || /^on[a-z]+$/.test(name);

/** What `after` can load or run that `before` could not, or null. */
export function reachAdded(before: string, after: string): string | null {
  const was = reachOf(before);
  const now = reachOf(after);
  const loader = grown(was.loaders, now.loaders, () => true);
  if (loader) return `a <${loader}> element`;
  const address = added(was.offsite, now.offsite);
  if (address) return `an address off the page's own origin (${address.slice(0, 120)})`;
  const exact = added(was.exact, now.exact);
  if (exact) return `a handler, source or script the page did not have (${exact.slice(0, 120)})`;
  const form = grown(was.forms, now.forms, () => true);
  if (form) return `${form} in a script`;
  const danger = grown(was.names, now.names, (name) => DANGER.has(name));
  if (danger) return `the name "${danger}" in a script, used more often than the page did`;
  const free = grown(
    was.names,
    now.names,
    (name) => !SAFE_GLOBALS.has(name) && !was.names.has(name),
  );
  if (free)
    return `the name "${free}" in a script, which the page did not use and the edit does not declare`;
  const member = grown(was.members, now.members, deniedMember);
  if (member) return `".${member}" in a script, used more often than the page did`;
  return null;
}
