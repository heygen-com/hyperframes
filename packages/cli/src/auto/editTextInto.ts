// Text put into a script that has not run becomes its code, and into a style its rules: a write counts as new unless
// it lands in an element made from, or found by a selector naming, another tag, which no later script can change.
import { words } from "./editPieces.js";
import { type Ast, boundBy, childrenOf, isAst, isFunctionNode, nameOf } from "./editScope.js";

export const TEXT_INTO = words("textContent innerText outerText nodeValue data text");

export const NODES_INTO = words(
  "append prepend before after replaceChildren replaceWith appendChild insertBefore replaceChild " +
    "insertAdjacentText insertAdjacentElement appendData insertData replaceData deleteData moveBefore insertNode " +
    "surroundContents",
);

const BESIDE = words("before after replaceWith insertAdjacentText insertAdjacentElement outerText");
const FIRST_PUT = words(
  "appendChild insertBefore replaceChild moveBefore insertNode surroundContents",
);
const ALL_PUT = words("append prepend replaceChildren before after replaceWith");

export const LOOKUPS = words(
  "querySelector querySelectorAll closest createElement createElementNS getElementsByTagName getElementById " +
    "getElementsByClassName item at find filter slice forEach map some every flatMap",
);

const EACH = words("forEach map filter find some every flatMap");
const ROOTS = words("body head documentElement");
const TRUSTED = new Set([...LOOKUPS, ...ROOTS, "dataset"]);
const FOUND_LISTS = words("querySelectorAll getElementsByTagName getElementsByClassName");

const localName = (tag: string) => tag.toLowerCase().split(":").pop() ?? "";
const reads = (tag: string) => ["script", "style"].includes(localName(tag));

const literalText = (node: unknown): string | null =>
  isAst(node) && node.type === "Literal" && typeof node.value === "string" ? node.value : null;

/** Brackets, parentheses and quotes blanked out, so commas and spaces inside them do not split the selector. */
function blanked(selector: string): string | null {
  const open: string[] = [];
  let out = "";
  for (const ch of selector) out += blankedChar(ch, open);
  return open.length ? null : out;
}

const CLOSES = new Map([
  ["[", "]"],
  ["(", ")"],
  ['"', '"'],
  ["'", "'"],
]);

function blankedChar(ch: string, open: string[]): string {
  const top = open.at(-1);
  if (top === '"' || top === "'") {
    if (ch === top) open.pop();
    return "_";
  }
  const close = CLOSES.get(ch);
  if (close) {
    open.push(close);
    return open.length === 1 ? ch : "_";
  }
  if (ch !== top) return open.length ? "_" : ch;
  open.pop();
  return open.length === 0 ? ch : "_";
}

const SELECTOR_PART =
  /([ \t\n\r\f]*[>+~][ \t\n\r\f]*|[ \t\n\r\f]+)|([a-z][a-z0-9-]*|\*)|([#.][a-z_-][\w-]*|\[_*\]|::?[a-z-]+(?:\(_*\))?)/iy;

const BLANK = " \t\n\r\f";

function trimmed(part: string): string {
  let [start, end] = [0, part.length];
  while (start < end && BLANK.includes(part.charAt(start))) start++;
  while (end > start && BLANK.includes(part.charAt(end - 1))) end--;
  return part.slice(start, end);
}

function subjectTag(selector: string): string | null {
  SELECTOR_PART.lastIndex = 0;
  let [tag, started]: [string | null, boolean] = [null, false];
  while (SELECTOR_PART.lastIndex < selector.length) {
    const m = SELECTOR_PART.exec(selector);
    if (!m || (started ? m[2] : m[1]) !== undefined) return null;
    [tag, started] = m[1] === undefined ? [m[2] ?? tag, true] : [null, false];
  }
  return started ? tag : null;
}

/** A selector each of whose matches is an element of a named tag other than script or style. */
export function otherSelector(selector: string): boolean {
  const flat = /[\\|]|\/\*/.test(selector) ? null : blanked(selector);
  if (flat === null) return false;
  return flat.split(",").every((part) => otherTag(subjectTag(trimmed(part))));
}

const otherTag = (tag: string | null) => tag !== null && tag !== "*" && !reads(tag);

interface Bound {
  value: unknown;
  scope: Ast;
  how: "value" | "item";
  fixed: boolean;
}

interface Index {
  parents: WeakMap<object, Ast>;
  bound: Map<string, Bound | null>;
}

const INDEXES = new WeakMap<Ast, Index>();
let index: Index = { parents: new WeakMap(), bound: new Map() };

const SCOPE_TYPES = words(
  "BlockStatement Program ForStatement ForInStatement ForOfStatement SwitchStatement StaticBlock",
);
const VAR_SCOPES = words(
  "Program StaticBlock FunctionDeclaration FunctionExpression ArrowFunctionExpression",
);

function scopeAbove(node: Ast, types: Set<string>, parents: WeakMap<object, Ast>): Ast {
  let at = parents.get(node);
  while (at && !types.has(at.type)) at = parents.get(at);
  return at ?? node;
}

type Sites = Map<string, (Bound | null)[]>;

function site(sites: Sites, name: string, bound: Bound | null): void {
  sites.set(name, [...(sites.get(name) ?? []), bound]);
}

function loopOver(node: Ast, parents: WeakMap<object, Ast>): Ast | null {
  const parent = parents.get(node);
  return parent?.type === "ForOfStatement" && parent.left === node ? parent : null;
}

function declared(node: Ast, sites: Sites, parents: WeakMap<object, Ast>): void {
  const loop = loopOver(node, parents);
  const types = node.kind === "var" ? VAR_SCOPES : SCOPE_TYPES;
  for (const one of node.declarations as Ast[]) {
    const id = one.id as Ast;
    const scope = scopeAbove(node, types, parents);
    const bound: Bound = {
      value: loop ? loop.right : one.init,
      scope,
      how: loop ? "item" : "value",
      fixed: node.kind === "const" || scope.type !== "Program",
    };
    for (const name of boundBy(id)) site(sites, name, id.type === "Identifier" ? bound : null);
  }
}

function eachCall(fn: Ast, parents: WeakMap<object, Ast>): Ast | null {
  const call = parents.get(fn);
  if (call?.type !== "CallExpression" || (call.arguments as unknown[])[0] !== fn) return null;
  const callee = call.callee as Ast;
  const each =
    callee.type === "MemberExpression" &&
    !callee.computed &&
    EACH.has(nameOf(callee.property) ?? "");
  return each ? (callee.object as Ast) : null;
}

/** A callback with no way to reach the list it is given: an arrow taking at most an item and its index. */
const closedCallback = (fn: unknown) =>
  isAst(fn) &&
  fn.type === "ArrowFunctionExpression" &&
  (fn.params as Ast[]).length <= 2 &&
  (fn.params as Ast[]).every((one) => one.type === "Identifier");

function params(fn: Ast, sites: Sites, parents: WeakMap<object, Ast>): void {
  for (const name of boundBy(fn.id)) site(sites, name, null);
  const list = closedCallback(fn) ? eachCall(fn, parents) : null;
  (fn.params as Ast[]).forEach((param, k) => {
    const item = k === 0 && list && param.type === "Identifier";
    for (const name of boundBy(param))
      site(sites, name, item ? { value: list, scope: fn, how: "item", fixed: true } : null);
  });
}

const ASSIGNED: Record<string, (node: Ast) => unknown[]> = {
  AssignmentExpression: (node) => [node.left],
  UpdateExpression: (node) => [node.argument],
  ForInStatement: (node) => ((node.left as Ast).type === "VariableDeclaration" ? [] : [node.left]),
  ForOfStatement: (node) => ((node.left as Ast).type === "VariableDeclaration" ? [] : [node.left]),
};

function visit(
  node: Ast,
  sites: Sites,
  assigned: Set<string>,
  parents: WeakMap<object, Ast>,
): void {
  if (node.type === "VariableDeclaration") declared(node, sites, parents);
  else if (isFunctionNode(node)) params(node, sites, parents);
  else if (/^Class|CatchClause|^Import/.test(node.type)) namedSites(node, sites);
  for (const name of assignedNames(node)) assigned.add(name);
}

function namedSites(node: Ast, sites: Sites): void {
  for (const name of boundBy(node.id ?? node.param ?? node.local)) site(sites, name, null);
}

const assignedNames = (node: Ast): string[] =>
  (ASSIGNED[node.type]?.(node) ?? []).flatMap((one) => boundBy(one));

function indexOf(tree: Ast): Index {
  const parents = new WeakMap<object, Ast>();
  const sites: Sites = new Map();
  const assigned = new Set<string>();
  const walk = (node: Ast) => {
    for (const child of childrenOf(node)) parents.set(child, node);
    visit(node, sites, assigned, parents);
    for (const child of childrenOf(node)) walk(child);
  };
  walk(tree);
  const bound = new Map<string, Bound | null>();
  for (const [name, all] of sites)
    bound.set(name, all.length === 1 && !assigned.has(name) ? (all[0] ?? null) : null);
  return { parents, bound };
}

export function textIntoScript(tree: Ast): void {
  const found = INDEXES.get(tree) ?? indexOf(tree);
  INDEXES.set(tree, found);
  index = found;
}

const within = (node: Ast, scope: Ast) => {
  for (let at: Ast | undefined = node; at; at = index.parents.get(at))
    if (at === scope) return true;
  return false;
};

/** What a name holds where it is used: its one declaration in this script, never assigned again, or null. */
function boundAt(node: Ast): Bound | null {
  const bound = index.bound.get(String(node.name));
  return bound && within(node, bound.scope) ? bound : null;
}

const unbound = (node: unknown, name: string) =>
  isAst(node) && node.type === "Identifier" && node.name === name && !index.bound.has(name);

const unwrap = (node: unknown): unknown =>
  isAst(node) && node.type === "ChainExpression" ? node.expression : node;

/** What an expression holds: an element known not to be a script (`other`), any node the browser made (`node`), or a
 * list of either; null when the check cannot tell. */
type Held = "other" | "node" | "others" | "nodes" | null;

const LIMIT = 8;
const made = (held: Held) => held === "other" || held === "node";
const itemOf = (held: Held): Held =>
  held === "others" ? "other" : held === "nodes" ? "node" : null;
const kind = (other: boolean, one: boolean): Held =>
  one ? (other ? "other" : "node") : other ? "others" : "nodes";

type Lookup = (args: unknown[], object: Held, on: unknown) => Held;

const LOOKED: Record<string, Lookup> = {
  createElement: (args, _, on) =>
    unbound(on, "document") ? kind(otherTag(literalText(args[0])), true) : null,
  createElementNS: (args, _, on) =>
    unbound(on, "document") ? kind(otherTag(literalText(args[1])), true) : null,
  querySelector: (args, object) => (made(object) ? kind(otherSelectorOf(args[0]), true) : null),
  closest: (args, object) => (made(object) ? kind(otherSelectorOf(args[0]), true) : null),
  getElementById: (_, object) => (made(object) ? "node" : null),
  querySelectorAll: (args, object) => (made(object) ? kind(otherSelectorOf(args[0]), false) : null),
  getElementsByTagName: (args, object) =>
    made(object) ? kind(otherTag(literalText(args[0])), false) : null,
  getElementsByClassName: (_, object) => (made(object) ? "nodes" : null),
  item: (_, object) => itemOf(object),
  at: (_, object) => itemOf(object),
  find: ([test], object) => (closedTest(test) ? itemOf(object) : null),
  filter: ([test], object) => (made(object) || !closedTest(test) ? null : object),
  slice: (_, object) => (made(object) ? null : object),
};

const closedTest = (test: unknown) => unbound(test, "Boolean") || closedCallback(test);

function otherSelectorOf(node: unknown): boolean {
  const selector = literalText(node);
  return selector !== null && otherSelector(selector);
}

function called(node: Ast, depth: number): Held {
  const callee = node.callee as Ast;
  if (callee.type !== "MemberExpression" || callee.computed) return null;
  const lookup = LOOKED[nameOf(callee.property) ?? ""];
  if (!lookup) return null;
  return lookup(node.arguments as unknown[], heldBy(callee.object, depth + 1), callee.object);
}

function membered(node: Ast, depth: number): Held {
  if (node.computed) return itemOf(heldBy(node.object, depth + 1));
  return unbound(node.object, "document") && ROOTS.has(nameOf(node.property) ?? "")
    ? "other"
    : null;
}

function named(node: Ast, depth: number): Held {
  if (unbound(node, "document")) return "other";
  const bound = boundAt(node);
  if (!bound?.fixed) return null;
  const held = heldBy(bound.value, depth + 1);
  if (bound.how === "item") return itemOf(held);
  return made(held) || memberCall(bound.value, FOUND_LISTS) ? held : null;
}

function listed(node: Ast, depth: number): Held {
  const items = (node.elements as unknown[]).map((one) =>
    isAst(one) && one.type === "SpreadElement"
      ? itemOf(heldBy(one.argument, depth + 1))
      : heldBy(one, depth + 1),
  );
  if (items.every((one) => one === "other")) return "others";
  return items.every(made) ? "nodes" : null;
}

const HELD_BY: Record<string, (node: Ast, depth: number) => Held> = {
  CallExpression: called,
  MemberExpression: membered,
  Identifier: named,
  ArrayExpression: listed,
};

function heldBy(node: unknown, depth = 0): Held {
  const at = unwrap(node);
  if (!isAst(at) || depth > LIMIT) return null;
  return HELD_BY[at.type]?.(at, depth) ?? null;
}

const plainType = (node: unknown) => isAst(node) && node.type === "ObjectExpression";

function assignedFresh(at: Ast): boolean {
  if (at.type !== "CallExpression") return false;
  const callee = at.callee as Ast;
  return (
    callee.type === "MemberExpression" &&
    unbound(callee.object, "Object") &&
    nameOf(callee.property) === "assign" &&
    plainType((at.arguments as unknown[])[0])
  );
}

function plainMade(value: unknown): boolean {
  const at = unwrap(value);
  return isAst(at) && (plainType(at) || assignedFresh(at));
}

/** A receiver that holds no node: an element's dataset, or a name that only ever holds an object written out. */
export function plainReceiver(receiver: unknown): boolean {
  const at = unwrap(receiver);
  if (!isAst(at)) return false;
  if (at.type === "MemberExpression")
    return !at.computed && nameOf(at.property) === "dataset" && made(heldBy(at.object));
  const bound = at.type === "Identifier" ? boundAt(at) : null;
  return bound?.how === "value" && bound.fixed && plainMade(bound.value);
}

export function destructured(key: Ast): unknown {
  const pattern = index.parents.get(key);
  const holder = pattern && index.parents.get(pattern);
  if (holder?.type === "VariableDeclarator" && holder.id === pattern) return holder.init;
  return holder?.type === "AssignmentExpression" && holder.left === pattern ? holder.right : null;
}

/** What a receiver name was given, where no script can give it another value; null otherwise. */
export function fixedValue(receiver: unknown): Ast | null {
  const at = unwrap(receiver);
  const bound = isAst(at) && at.type === "Identifier" ? boundAt(at) : null;
  return bound?.fixed && isAst(bound.value) ? bound.value : null;
}

export const landsInOther = (name: string, receiver: unknown): boolean =>
  (!BESIDE.has(name) && heldBy(receiver) === "other") || plainReceiver(receiver);

const MAKES = words("createElement createElementNS");

function memberCall(node: unknown, names: Set<string>): Ast | null {
  const at = unwrap(node);
  if (!isAst(at) || at.type !== "CallExpression") return null;
  const callee = at.callee as Ast;
  const onMember = callee.type === "MemberExpression" && !callee.computed;
  return onMember && names.has(nameOf(callee.property) ?? "") ? callee : null;
}

/** An element made where it is put in: new, so it holds no text a script or a style could read. */
function madeElement(node: unknown): boolean {
  const callee = memberCall(node, MAKES);
  return callee !== null && unbound(callee.object, "document");
}

function elementsOnly(name: string, args: unknown[]): boolean {
  const put = FIRST_PUT.has(name) ? args.slice(0, 1) : ALL_PUT.has(name) ? args : [];
  return put.length > 0 && put.every(madeElement);
}

export const lookupsDefined = (node: Ast): Ast[] =>
  node.superClass
    ? ((node.body as Ast).body as Ast[]).filter(
        (one) => !one.computed && TRUSTED.has(nameOf(one.key) ?? ""),
      )
    : [];

export const callLandsInOther = (name: string, receiver: unknown, args: unknown[]): boolean =>
  elementsOnly(name, args) || landsInOther(name, receiver);
