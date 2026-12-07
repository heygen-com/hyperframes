// Script names resolve by scope: a declaration covers only the uses inside its own function or block. Globals such as
// Object or console count as new names unless the page already uses them.
import { parse } from "acorn";
import {
  ADDRESS_ATTRS,
  bump,
  LIST_ATTRS,
  LOADERS,
  offsiteInto,
  type Reach,
  textAddresses,
} from "./editAddress.js";

const words = (text: string) => new Set(text.split(" "));
const CHANNELS =
  "RTCPeerConnection webkitRTCPeerConnection RTCDataChannel WebTransport WebSocketStream";
const DANGER = words(
  "fetch eval Function importScripts XMLHttpRequest WebSocket EventSource navigator location open postMessage " +
    "setTimeout setInterval Reflect Proxy globalThis self Worker SharedWorker " +
    CHANNELS,
);
const SAFE_GLOBALS = words(
  "Math Number String Boolean Array JSON Date parseFloat parseInt isNaN isFinite undefined NaN Infinity " +
    "gsap document requestAnimationFrame cancelAnimationFrame arguments",
);
const MEMBER_DENY = words(
  "innerHTML outerHTML insertAdjacentHTML srcdoc setAttribute setAttributeNS setAttributeNode write writeln open " +
    "fetch sendBeacon importScripts eval Function constructor prototype __proto__ defaultView location cookie " +
    "domain navigator XMLHttpRequest WebSocket EventSource Worker SharedWorker serviceWorker postMessage " +
    "createContextualFragment DOMParser parseFromString setHTMLUnsafe Reflect Proxy getOwnPropertyDescriptor " +
    "defineProperty opener cssText setProperty attributeStyleMap insertRule attributes getNamedItem " +
    "adoptedStyleSheets submit requestSubmit click setTimeout setInterval " +
    CHANNELS,
);
for (const name of [...ADDRESS_ATTRS, ...LIST_ATTRS]) if (name !== "data") MEMBER_DENY.add(name);
const ATTR_DENY = new Set([...MEMBER_DENY].map((name) => name.toLowerCase()));
const MEMBER_WORDS = words(
  "to from fromTo set timeline add addLabel call play pause resume seek progress totalProgress duration " +
    "totalDuration delay repeat repeatDelay yoyo kill restart reverse reversed time totalTime timeScale then " +
    "getById getProperty quickSetter quickTo utils toArray clamp mapRange interpolate random snap wrap " +
    "wrapYoyo distribute normalize registerPlugin context revert isActive invalidate vars targets labels " +
    "querySelector querySelectorAll getElementById getElementsByClassName getElementsByTagName closest matches " +
    "children firstElementChild lastElementChild nextElementSibling previousElementSibling parentElement " +
    "parentNode body documentElement classList className id dataset style textContent innerText " +
    "getBoundingClientRect offsetWidth offsetHeight offsetLeft offsetTop clientWidth clientHeight scrollWidth " +
    "scrollHeight getComputedStyle getTotalLength getPointAtLength getBBox appendChild append prepend after " +
    "before remove removeChild replaceChildren insertBefore createElement createElementNS createTextNode toggle " +
    "contains length push pop shift unshift map filter forEach reduce find findIndex some every includes indexOf " +
    "lastIndexOf join split slice splice concat sort flat flatMap fill keys values entries at trim toUpperCase " +
    "toLowerCase padStart padEnd startsWith endsWith charAt repeat replace replaceAll match test toFixed " +
    "toString min max round floor ceil abs sqrt pow sin cos tan atan2 PI sign hypot trunc now opacity " +
    "transform transformOrigin display visibility color backgroundColor borderColor fontSize fontWeight " +
    "fontFamily lineHeight letterSpacing textAlign left top right bottom width height zIndex margin padding " +
    "borderRadius borderWidth boxShadow textShadow whiteSpace overflow position inset gap innerWidth innerHeight",
);
const ATTR_WORDS = words(
  "x y x1 y1 x2 y2 cx cy r rx ry d points width height viewbox fill stroke stroke-width stroke-dasharray " +
    "stroke-dashoffset stroke-linecap stroke-linejoin opacity fill-opacity stroke-opacity transform offset " +
    "stop-color stop-opacity class id font-size text-anchor dx dy rotate textlength startoffset pathlength",
);
const WINDOWS = words("window self globalThis top parent frames opener");
const WINDOW_MEMBERS = words(
  "window self globalThis parent frames opener defaultView contentWindow",
);
const STYLE_ADDRESS =
  /^(?!.*color$).*(image|mask|background|cursor|shape|liststyle)|^(content|style)$/i;
const TIMERS = new Set(["setTimeout", "setInterval"]);
const LOADS_CODE = [
  "ImportExpression",
  "ImportDeclaration",
  "ExportAllDeclaration",
  "ExportNamedDeclaration",
  "WithStatement",
];

export interface Ast {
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

const isFunctionNode = (node: Ast) =>
  node.type === "FunctionDeclaration" || node.type.endsWith("FunctionExpression");

const varNames = (node: Ast): string[] =>
  node.type === "VariableDeclaration" && node.kind === "var"
    ? (node.declarations as Ast[]).flatMap((one) => boundBy(one.id))
    : node.type === "FunctionDeclaration"
      ? boundBy(node.id)
      : [];

function varsIn(node: Ast, into: Set<string>): Set<string> {
  for (const child of childrenOf(node)) {
    for (const name of varNames(child)) into.add(name);
    if (!isFunctionNode(child)) varsIn(child, into);
  }
  return into;
}

const lexicalIn = (statements: unknown[]): string[] =>
  statements.filter(isAst).flatMap((one) => {
    if (one.type === "VariableDeclaration" && one.kind !== "var")
      return (one.declarations as Ast[]).flatMap((d) => boundBy(d.id));
    return one.type === "ClassDeclaration" || one.type === "FunctionDeclaration"
      ? boundBy(one.id)
      : [];
  });

const SCOPES: Record<string, (node: Ast) => string[]> = {
  Program: (node) => [...varsIn(node, new Set()), ...lexicalIn(node.body as unknown[])],
  BlockStatement: (node) => lexicalIn(node.body as unknown[]),
  StaticBlock: (node) => lexicalIn(node.body as unknown[]),
  SwitchStatement: (node) => lexicalIn((node.cases as Ast[]).flatMap((one) => one.consequent)),
  ForStatement: (node) => lexicalIn([node.init]),
  ForInStatement: (node) => lexicalIn([node.left]),
  ForOfStatement: (node) => lexicalIn([node.left]),
  CatchClause: (node) => boundBy(node.param),
  ClassExpression: (node) => boundBy(node.id),
};

/** The names `node` declares for the code inside it, or null when it opens no scope. */
function scopeOf(node: Ast): Set<string> | null {
  if (isFunctionNode(node))
    return new Set([
      ...(node.type === "FunctionDeclaration" ? [] : boundBy(node.id)),
      ...(node.params as unknown[]).flatMap(boundBy),
      ...varsIn(node, new Set()),
    ]);
  const names = SCOPES[node.type];
  return names ? new Set(names(node)) : null;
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
type Handler = (node: Ast, into: Reach, scopes: Set<string>[]) => string[] | null;

const STYLE_BUILT = "a style value built in code";
const COMPUTED = "a computed lookup ([...])";

const addressesIn = (text: string, into: Reach) => {
  for (const one of textAddresses(text)) offsiteInto(one, into);
};

const styleBuilt = (name: string | null, value: unknown, into: Reach) => {
  if (STYLE_ADDRESS.test(name ?? "") && !isPlain(value)) bump(into.forms, STYLE_BUILT);
};

const onIdentifier: Handler = (node, into, scopes) => {
  const name = String(node.name);
  if (DANGER.has(name) || !scopes.some((one) => one.has(name))) bump(into.names, name);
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
  if (isAst(left) && left.type === "MemberExpression" && !left.computed)
    styleBuilt(nameOf(left.property), node.right, into);
  return [];
};

const isWindow = (node: unknown, scopes: Set<string>[]): boolean => {
  if (!isAst(node)) return false;
  if (node.type === "Identifier")
    return WINDOWS.has(String(node.name)) && !scopes.some((one) => one.has(String(node.name)));
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    WINDOW_MEMBERS.has(nameOf(node.property) ?? "")
  );
};

const onMember: Handler = (node, into, scopes) => {
  if (node.computed) {
    bump(into.forms, COMPUTED);
    return [];
  }
  const property = node.property as Ast;
  if (property.type === "PrivateIdentifier") return ["property"];
  const name = nameOf(property) ?? "";
  bump(into.members, name);
  if (isWindow(node.object, scopes)) bump(into.globals, name);
  return ["property"];
};

const attrsInto = (value: unknown, into: Reach) => {
  if (!isAst(value) || value.type !== "ObjectExpression") return;
  for (const one of value.properties as Ast[])
    if (one.type === "Property" && !one.computed)
      bump(into.attrs, (nameOf(one.key) ?? "").toLowerCase());
};

const onKey: Handler = (node, into) => {
  if (node.computed) {
    bump(into.forms, COMPUTED);
    return [];
  }
  const name = nameOf(node.key);
  bump(into.keys, name ?? "");
  if (node.type === "Property") styleBuilt(name, node.value, into);
  if (name === "attr") attrsInto(node.value, into);
  return ["key"];
};

const onCall: Handler = (node, into, scopes) => {
  const called = calledName(node.callee) ?? "";
  if (!madeTag(node, called)) bump(into.forms, "an element made from a loading or computed tag");
  if (!TIMERS.has(called) || !isFunction((node.arguments as unknown[])[0])) return [];
  const callee = node.callee as Ast;
  if (callee.type !== "Identifier") scriptWalk(callee.object as Ast, scopes, into);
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
  MemberExpression: onMember,
  Property: onKey,
  PropertyDefinition: onKey,
  MethodDefinition: onKey,
  CallExpression: onCall,
  ...Object.fromEntries(LOADS_CODE.map((type) => [type, onLoadsCode])),
};

function scriptWalk(node: Ast, scopes: Set<string>[], into: Reach): void {
  const own = scopeOf(node);
  const inner = own ? [...scopes, own] : scopes;
  const except = (HANDLERS[node.type] ?? walkAll)(node, into, inner);
  if (except) for (const child of childrenOf(node, except)) scriptWalk(child, inner, into);
}

/** The script's tree, or null when it parses neither as a script nor as a module. */
export function scriptTree(code: string): Ast | null {
  const options = {
    ecmaVersion: "latest",
    allowReturnOutsideFunction: true,
    allowHashBang: true,
  } as const;
  for (const sourceType of ["script", "module"] as const) {
    try {
      return parse(code, { ...options, sourceType }) as unknown as Ast;
    } catch {
      continue;
    }
  }
  return null;
}

/** The names a page's scripts declare at their top level: every script on the page sees them. */
export const pageNames = (trees: Ast[]): Set<string> =>
  new Set(trees.flatMap((tree) => [...(scopeOf(tree) ?? [])]));

export const scriptReach = (tree: Ast, page: Set<string>, into: Reach): void =>
  scriptWalk(tree, [page], into);

const grown = (
  before: Map<string, number>,
  after: Map<string, number>,
  counts: (key: string) => boolean,
) => [...after].find(([key, count]) => counts(key) && count > (before.get(key) ?? 0))?.[0];

const handlerName = (name: string) => /^on[a-z]/.test(name);

function memberAdded(was: Reach, now: Reach): string | null {
  const denied = grown(was.members, now.members, (m) => MEMBER_DENY.has(m) || handlerName(m));
  if (denied) return `".${denied}" in a script, used more often than the page did`;
  const known = (m: string) => MEMBER_WORDS.has(m) || was.members.has(m) || was.keys.has(m);
  const fresh = grown(was.members, now.members, (m) => !known(m));
  if (fresh) return `".${fresh}" in a script, a member the page's scripts do not use`;
  const global = grown(was.globals, now.globals, (m) => !was.globals.has(m));
  if (global) return `".${global}" read off the window, which the page's scripts do not read there`;
  const key = grown(was.keys, now.keys, (k) => MEMBER_DENY.has(k) || handlerName(k));
  if (key) return `the key "${key}" in a script, used more often than the page did`;
  const attr = grown(was.attrs, now.attrs, (a) => ATTR_DENY.has(a) || a.startsWith("on"));
  if (attr) return `the attribute "${attr}" set from a script`;
  const newAttr = grown(was.attrs, now.attrs, (a) => !ATTR_WORDS.has(a) && !was.attrs.has(a));
  return newAttr
    ? `the attribute "${newAttr}" set from a script, which the page does not set`
    : null;
}

/** What `now`'s scripts can reach that `was`'s could not, or null. */
export function scriptAdded(was: Reach, now: Reach): string | null {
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
  return memberAdded(was, now);
}
