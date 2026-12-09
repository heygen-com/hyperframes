// Script names resolve by scope: a declaration covers only the uses inside its own function or block. Globals such as
// Object or console count as new names unless the page already uses them.
import { parse } from "acorn";
import {
  ADDRESS_ATTRS,
  bump,
  emptyReach,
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
const NAME_TEXT = words(
  "innerHTML outerHTML insertAdjacentHTML setHTMLUnsafe createContextualFragment cssText constructor prototype " +
    "__proto__ eval Function fetch importScripts XMLHttpRequest WebSocket EventSource Worker SharedWorker " +
    "defaultView contentWindow opener sendBeacon postMessage setTimeout setInterval Reflect Proxy globalThis " +
    "setAttribute setAttributeNS insertRule " +
    CHANNELS,
);
const ATTR_TEXT = words("src href srcset srcdoc formaction xlink:href");
const NOT_HANDLERS = words(
  "one ones once only onto online onset onsets onward onwards ongoing onion onions",
);
const SAFE_OBJECT = words("keys freeze isFrozen is");
const TEXT_SETTERS = words("textContent innerText outerText nodeValue data text");
const TEXT_KEYS = words("textContent innerText");
const TEXT_CALLS = words("append prepend before after replaceChildren replaceWith createTextNode");
const MADE_NODES = words("createElement createElementNS createTextNode cloneNode");
const NUMBER_CALLS = words("Number parseInt parseFloat");
const NUMBER_OPS = words("- * / % ** | & ^ << >> >>>");
const NUMBER_METHODS = words("toFixed toPrecision");
const ATTR_SETTERS = words("setAttribute setAttributeNS setProperty");
const handlerName = (name: string) => /^on[a-z]/.test(name);
const pinnedName = (name: string) =>
  MEMBER_DENY.has(name) || (handlerName(name) && !NOT_HANDLERS.has(name.toLowerCase()));
const URL_ATTRS = words(
  "style fill stroke mask clip-path filter marker-start marker-mid marker-end cursor",
);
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
  Program: (node) => [
    ...(node.sourceType === "module" ? varsIn(node, new Set()) : []),
    ...lexicalIn(node.body as unknown[]),
  ],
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

const isGlobal = (node: unknown, name: string, scopes: Set<string>[]) =>
  isAst(node) &&
  node.type === "Identifier" &&
  node.name === name &&
  !scopes.some((one) => one.has(name));

function madeTag(node: Ast, called: string): boolean {
  if (called !== "createElement" && called !== "createElementNS") return true;
  const tag = (node.arguments as unknown[])[called === "createElement" ? 0 : 1];
  const value = isAst(tag) && tag.type === "Literal" ? tag.value : null;
  if (typeof value !== "string") return false;
  const local = value.toLowerCase().split(":").pop() ?? "";
  return !LOADERS.has(local) && local !== "style";
}

type Test = (node: Ast, scopes: Set<string>[]) => boolean;

const numericCall: Test = (node, scopes) => {
  const callee = node.callee as Ast;
  if (callee.type === "Identifier")
    return NUMBER_CALLS.has(String(callee.name)) && isGlobal(callee, String(callee.name), scopes);
  if (callee.type !== "MemberExpression" || callee.computed) return false;
  return (
    isGlobal(callee.object, "Math", scopes) ||
    (NUMBER_METHODS.has(nameOf(callee.property) ?? "") && numeric(callee.object, scopes))
  );
};

const NUMERIC = new Map<string, Test>([
  ["Literal", (node) => typeof node.value === "number"],
  ["UpdateExpression", () => true],
  ["UnaryExpression", (node) => ["-", "+", "~"].includes(String(node.operator))],
  [
    "ConditionalExpression",
    (node, scopes) => numeric(node.consequent, scopes) && numeric(node.alternate, scopes),
  ],
  [
    "BinaryExpression",
    (node, scopes) =>
      NUMBER_OPS.has(String(node.operator)) ||
      (node.operator === "+" && numeric(node.left, scopes) && numeric(node.right, scopes)),
  ],
  ["CallExpression", numericCall],
]);

function numeric(node: unknown, scopes: Set<string>[]): boolean {
  return isAst(node) && (NUMERIC.get(node.type)?.(node, scopes) ?? false);
}

function foldSum(node: Ast, scopes: Set<string>[]): string | null {
  const [left, right] = [foldText(node.left, scopes), foldText(node.right, scopes)];
  return left === null || right === null ? null : left + right;
}

function foldTemplate(node: Ast, scopes: Set<string>[]): string | null {
  const parts = (node.expressions as unknown[]).map((one) => foldText(one, scopes));
  if (parts.some((one) => one === null)) return null;
  return (node.quasis as Ast[])
    .map((one, k) => String((one.value as { cooked?: unknown }).cooked ?? "") + (parts[k] ?? ""))
    .join("");
}

/** The text an expression builds from literals and numbers alone ("0" for a number), or null. */
function foldText(node: unknown, scopes: Set<string>[]): string | null {
  if (!isAst(node)) return null;
  if (numeric(node, scopes)) return "0";
  if (node.type === "Literal") return String(node.value);
  if (node.type === "BinaryExpression" && node.operator === "+") return foldSum(node, scopes);
  return node.type === "TemplateLiteral" ? foldTemplate(node, scopes) : null;
}

const madeNode = (node: unknown) =>
  isAst(node) && node.type === "CallExpression" && MADE_NODES.has(calledName(node.callee) ?? "");

/** Counts what `node` adds, and names the fields not to walk into, or null to walk none of them. */
type Handler = (node: Ast, into: Reach, scopes: Set<string>[]) => string[] | null;

const STYLE_BUILT = "a style value built in code";
const COMPUTED = "a computed lookup ([...])";
const WINDOW_VALUE = "the window held as a value";
const REFLECT = "a reflection helper";
const TEXT_BUILT = "text or children set from a value built in code";
const DENIED_USE = "a restricted member";
const ATTR_BUILT = "an attribute set from a name or value built in code";

// Nodes read through a dot (window.x): every other use of the window or of Object hands the object itself on.
const HELD = new WeakSet<object>();
let source = "";

const pin = (into: Reach, label: string, node: Ast) =>
  bump(into.forms, `${label} (${source.slice(Number(node.start), Number(node.end))})`);

const handlerText = (text: string) =>
  /^on[a-z]+$/i.test(text) && !/^On[a-z]+$/.test(text) && !NOT_HANDLERS.has(text.toLowerCase());

function textInto(text: string, into: Reach): void {
  for (const one of textAddresses(text)) offsiteInto(one, into);
  if (/<[a-z!?/]/i.test(text)) into.markup.push(text);
  if (NAME_TEXT.has(text) || ATTR_TEXT.has(text.toLowerCase()) || handlerText(text))
    bump(into.forms, `the name "${text}" written as text`);
}

// What text joined in code reaches is counted apart: the page writes none of its addresses.
function builtText(text: string, into: Reach): void {
  const found = emptyReach();
  textInto(text, found);
  for (const one of found.offsite) into.built.add(one);
  for (const [form] of found.forms) bump(into.forms, form);
  into.builtMarkup.push(...found.markup);
}

const styleBuilt = (name: string | null, value: unknown, into: Reach) => {
  if (STYLE_ADDRESS.test(name ?? "") && !isPlain(value)) bump(into.forms, STYLE_BUILT);
};

const onIdentifier: Handler = (node, into, scopes) => {
  const name = String(node.name);
  const free = !scopes.some((one) => one.has(name));
  if (DANGER.has(name) || free) bump(into.names, name);
  if (free && !HELD.has(node) && (WINDOWS.has(name) || name === "Object"))
    bump(into.forms, name === "Object" ? "Object held as a value" : WINDOW_VALUE);
  return null;
};

const onThis: Handler = (node, into) => {
  if (!HELD.has(node)) bump(into.forms, WINDOW_VALUE);
  return null;
};

const onLiteral: Handler = (node, into) => {
  if (typeof node.value === "string") textInto(node.value, into);
  return null;
};

const onTemplate: Handler = (node, into) => {
  textInto(String((node.value as { cooked?: unknown }).cooked ?? ""), into);
  return null;
};

const onFolded: Handler = (node, into, scopes) => {
  const text =
    node.type === "TemplateLiteral" || node.operator === "+" ? foldText(node, scopes) : null;
  if (text !== null) builtText(text, into);
  return [];
};

const onAssignment: Handler = (node, into, scopes) => {
  const left = node.left;
  if (!isAst(left) || left.type !== "MemberExpression") return [];
  if (left.computed) {
    pin(into, COMPUTED, node);
    return [];
  }
  const name = nameOf(left.property) ?? "";
  styleBuilt(name, node.right, into);
  if (foldText(node.right, scopes) !== null) return [];
  if (pinnedName(name)) pin(into, DENIED_USE, node);
  else if (TEXT_SETTERS.has(name)) pin(into, TEXT_BUILT, node);
  return [];
};

const reflective = (object: unknown, name: string, scopes: Set<string>[]) =>
  (isGlobal(object, "Object", scopes) && !SAFE_OBJECT.has(name)) ||
  (isGlobal(object, "JSON", scopes) && name === "parse");

const isWindow = (node: unknown, scopes: Set<string>[]): boolean => {
  if (!isAst(node)) return false;
  if (node.type === "ThisExpression") return true;
  if (node.type === "Identifier")
    return WINDOWS.has(String(node.name)) && !scopes.some((one) => one.has(String(node.name)));
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    WINDOW_MEMBERS.has(nameOf(node.property) ?? "")
  );
};

const onIndex: Handler = (node, into, scopes) => {
  const key = node.property as Ast;
  const index = key.type === "Literal" && typeof key.value === "number";
  if (!index || isWindow(node.object, scopes)) pin(into, COMPUTED, node);
  return [];
};

function memberForms(node: Ast, name: string, into: Reach, scopes: Set<string>[]): void {
  if (isWindow(node.object, scopes)) bump(into.globals, name);
  if (WINDOW_MEMBERS.has(name) && !HELD.has(node)) bump(into.forms, WINDOW_VALUE);
  if (MEMBER_DENY.has(name) || reflective(node.object, name, scopes)) pin(into, DENIED_USE, node);
}

const onMember: Handler = (node, into, scopes) => {
  if (node.computed) return onIndex(node, into, scopes);
  const property = node.property as Ast;
  if (property.type === "PrivateIdentifier") return ["property"];
  const name = nameOf(property) ?? "";
  HELD.add(node.object as Ast);
  bump(into.members, name);
  memberForms(node, name, into, scopes);
  return ["property"];
};

const attrsInto = (value: unknown, into: Reach) => {
  if (!isAst(value) || value.type !== "ObjectExpression") return;
  for (const one of value.properties as Ast[])
    if (one.type === "Property" && !one.computed)
      bump(into.attrs, (nameOf(one.key) ?? "").toLowerCase());
};

const onKey: Handler = (node, into, scopes) => {
  if (node.computed) {
    pin(into, COMPUTED, node);
    return [];
  }
  const name = nameOf(node.key) ?? "";
  bump(into.keys, name);
  if (node.type !== "Property") return ["key"];
  styleBuilt(name, node.value, into);
  if (name === "attr") attrsInto(node.value, into);
  if (foldText(node.value, scopes) !== null) return ["key"];
  if (pinnedName(name)) pin(into, DENIED_USE, node);
  else if (TEXT_KEYS.has(name)) pin(into, TEXT_BUILT, node);
  return ["key"];
};

const onPattern: Handler = (node, into, scopes) => {
  for (const one of node.properties as Ast[]) {
    if (one.type !== "Property") scriptWalk(one, scopes, into);
    else if (one.computed) {
      pin(into, COMPUTED, one);
      scriptWalk(one.key as Ast, scopes, into);
    } else bump(into.members, nameOf(one.key) ?? "");
    if (one.type === "Property") scriptWalk(one.value as Ast, scopes, into);
  }
  return null;
};

function literalName(arg: unknown): string | null {
  const value = isAst(arg) && arg.type === "Literal" ? arg.value : null;
  return typeof value === "string" ? value.toLowerCase() : null;
}

const riskyAttr = (called: string, name: string) =>
  called === "setProperty"
    ? name.startsWith("--") || STYLE_ADDRESS.test(name.replaceAll("-", ""))
    : ATTR_DENY.has(name) || name.startsWith("on") || URL_ATTRS.has(name);

function attrSet(node: Ast, called: string, into: Reach, scopes: Set<string>[]): void {
  const args = node.arguments as unknown[];
  const at = called === "setAttributeNS" ? 1 : 0;
  const name = literalName(args[at]);
  if (name !== null && called !== "setProperty") bump(into.attrs, name);
  if (name === null || (riskyAttr(called, name) && foldText(args[at + 1], scopes) === null))
    pin(into, ATTR_BUILT, node);
}

const textBuilt = (node: Ast, called: string, scopes: Set<string>[]) =>
  TEXT_CALLS.has(called) &&
  (node.arguments as unknown[]).some((one) => !madeNode(one) && foldText(one, scopes) === null);

function callForms(node: Ast, called: string, into: Reach, scopes: Set<string>[]): void {
  const callee = node.callee as Ast;
  const member = callee.type === "MemberExpression";
  if (member && reflective(callee.object, called, scopes)) pin(into, REFLECT, node);
  if (member && callee.computed) pin(into, COMPUTED, node);
  if (ATTR_SETTERS.has(called)) attrSet(node, called, into, scopes);
  else if (textBuilt(node, called, scopes)) pin(into, TEXT_BUILT, node);
  else if (member && MEMBER_DENY.has(called)) pin(into, DENIED_USE, node);
}

const onCall: Handler = (node, into, scopes) => {
  const called = calledName(node.callee) ?? "";
  if (!madeTag(node, called))
    bump(into.forms, "an element made from a loading, style or computed tag");
  callForms(node, called, into, scopes);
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
  ThisExpression: onThis,
  Literal: onLiteral,
  TemplateElement: onTemplate,
  BinaryExpression: onFolded,
  TemplateLiteral: onFolded,
  MetaProperty: () => null,
  LabeledStatement: () => ["label"],
  BreakStatement: () => ["label"],
  ContinueStatement: () => ["label"],
  AssignmentExpression: onAssignment,
  MemberExpression: onMember,
  ObjectPattern: onPattern,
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

/** The script's tree in the goal a browser runs it in, or null when it does not parse there. */
export function scriptTree(code: string, goal: "script" | "module"): Ast | null {
  try {
    return parse(code, {
      ecmaVersion: "latest",
      allowReturnOutsideFunction: true,
      allowHashBang: true,
      sourceType: goal,
    }) as unknown as Ast;
  } catch {
    return null;
  }
}

/** The names classic scripts declare at their top level, which every script sees; a `var` there is the window's. */
export const pageNames = (trees: Ast[]): Set<string> =>
  new Set(
    trees
      .filter((tree) => tree.sourceType !== "module")
      .flatMap((tree) => [...(scopeOf(tree) ?? [])]),
  );

export function scriptReach(tree: Ast, code: string, page: Set<string>, into: Reach): void {
  source = code;
  if (tree.sourceType !== "module") {
    const lexical = new Set(lexicalIn(tree.body as unknown[]));
    for (const name of varsIn(tree, new Set()))
      if (!lexical.has(name)) bump(into.forms, `a var at a script's top level ("${name}")`);
  }
  scriptWalk(tree, [page], into);
}

const grown = (
  before: Map<string, number>,
  after: Map<string, number>,
  counts: (key: string) => boolean,
) => [...after].find(([key, count]) => counts(key) && count > (before.get(key) ?? 0))?.[0];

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
  if (form) return `${form.slice(0, 160)} in a script`;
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
