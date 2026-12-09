// Functions that pass a parameter on to where it becomes a tag (createElement's argument) or markup (innerHTML's
// value), directly or through another such function. Each call to one is judged by what it passes there. A script that
// makes an element from a tag no parameter carries, or holds such a function as a value, is judged whole.
import {
  type Ast,
  boundBy,
  type Call,
  childrenOf,
  effectiveCall,
  isAst,
  isFunctionNode,
  nameOf,
  scopeOf,
} from "./editScope.js";

export interface Flow {
  /** Callees of calls to such functions, with the indexes of the arguments that reach a tag or markup. */
  callees: WeakMap<Ast, number[]>;
  fns: WeakSet<Ast>;
  /** Scripts whose flow cannot be followed. */
  opaque: WeakSet<Ast>;
}

export interface Makers {
  tags: Flow;
  markup: Flow;
}

interface Frame {
  node: Ast;
  names: Set<string>;
  fns: Map<string, Ast>;
}

interface Site {
  call: Call;
  fns: Ast[];
  frames: Frame[];
  tree: Ast;
}

type Follow = (value: unknown, frames: Frame[], tree: Ast, kind: Kind) => void;

interface Kind {
  index: Map<Ast, number[]>;
  queue: [Ast, number][];
  /** Functions whose parameter inside a pattern or a rest reaches markup, which no argument can be matched to. */
  hidden: [Ast, Ast][];
  out: Flow;
  follow: Follow;
  /** Whether a marked function bound to no name makes its script opaque. */
  unnamed: boolean;
}

interface Held {
  fns: Ast[];
  tree: Ast;
}

interface Scan {
  tree: Ast;
  byName: Map<string, Ast[]>;
  bound: WeakSet<Ast>;
  called: WeakSet<Ast>;
  callers: Map<Ast, Site[]>;
  sites: Site[];
  held: Held[];
  seen: [Ast, Ast][];
  tags: Kind;
  markup: Kind;
}

export const CREATES = new Map([
  ["createElement", 0],
  ["createElementNS", 1],
]);
const MARKUP_PROPS = new Set(["innerHTML", "outerHTML", "srcdoc"]);
const first = (args: unknown[]) => [args[0]];
const MARKUP_ARGS = new Map<string, (args: unknown[]) => unknown[]>([
  ["insertAdjacentHTML", (args) => [args[1]]],
  ["setHTMLUnsafe", first],
  ["parseHTMLUnsafe", first],
  ["createContextualFragment", first],
  ["parseFromString", first],
  ["write", (args) => args],
  ["writeln", (args) => args],
]);

function addTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

const isFnNode = (value: unknown): value is Ast => isAst(value) && isFunctionNode(value);

const isFnValue = (value: unknown): value is Ast =>
  isFnNode(value) && value.type !== "FunctionDeclaration";

function declared(statement: Ast): [string, Ast][] {
  if (statement.type === "FunctionDeclaration") return [[nameOf(statement.id) ?? "", statement]];
  if (statement.type !== "VariableDeclaration") return [];
  return (statement.declarations as Ast[]).flatMap((one): [string, Ast][] =>
    isAst(one.id) && one.id.type === "Identifier" && isFnValue(one.init)
      ? [[String(one.id.name), one.init]]
      : [],
  );
}

function hoisted(node: Ast, into: [string, Ast][]): [string, Ast][] {
  for (const child of childrenOf(node)) {
    into.push(...declared(child));
    if (!isFunctionNode(child)) hoisted(child, into);
  }
  return into;
}

const STATEMENTS: Record<string, (node: Ast) => unknown[]> = {
  Program: (node) => node.body as unknown[],
  BlockStatement: (node) => node.body as unknown[],
  StaticBlock: (node) => node.body as unknown[],
  SwitchStatement: (node) => (node.cases as Ast[]).flatMap((one) => one.consequent as unknown[]),
};

function functionsOf(node: Ast): Map<string, Ast> {
  if (isFunctionNode(node)) return new Map(hoisted(node.body as Ast, []));
  const statements = STATEMENTS[node.type]?.(node) ?? [];
  return new Map(statements.filter(isAst).flatMap(declared));
}

/** The function `name` is bound to where it is used: undefined when no scope declares it, null when one does with
 * something other than a function. */
function resolve(name: string, frames: Frame[]): Ast | null | undefined {
  for (let k = frames.length - 1; k >= 0; k -= 1) {
    const frame = frames[k];
    if (frame?.names.has(name)) return frame.fns.get(name) ?? null;
  }
  return undefined;
}

const boundName = (param: Ast) => nameOf(param.type === "AssignmentPattern" ? param.left : param);

const frameOf = (name: string, frames: Frame[]) =>
  [...frames].reverse().find((one) => one.names.has(name));

function paramAt(name: string, frames: Frame[]): [Ast, number] | null {
  const frame = frameOf(name, frames);
  if (!frame || !isFunctionNode(frame.node)) return null;
  const at = (frame.node.params as Ast[]).findIndex((one) => boundName(one) === name);
  return at < 0 ? null : [frame.node, at];
}

const indexesOf = (fns: Ast[], kind: Kind) => fns.flatMap((fn) => kind.index.get(fn) ?? []);

/** The functions a call or a name may reach: the one its scope binds, or, when no scope declares it, any the page
 * names so. */
function fnsNamed(node: Ast, name: string, frames: Frame[], scan: Scan): Ast[] {
  const fn = node.type === "Identifier" ? resolve(name, frames) : undefined;
  return fn === undefined ? (scan.byName.get(name) ?? []) : fn ? [fn] : [];
}

/** Literal text, joined literals, or a choice between them. */
const CONSTANT: Record<string, (node: Ast) => boolean> = {
  Literal: (node) => typeof node.value === "string" || typeof node.value === "number",
  TemplateLiteral: (node) => (node.expressions as unknown[]).length === 0,
  ConditionalExpression: (node) => constantTag(node.consequent) && constantTag(node.alternate),
  BinaryExpression: (node) =>
    node.operator === "+" && constantTag(node.left) && constantTag(node.right),
};

export const constantTag = (node: unknown): boolean =>
  isAst(node) ? (CONSTANT[node.type]?.(node) ?? false) : node === undefined;

const TEXTS: Record<string, (node: Ast) => string[]> = {
  Literal: (node) => [String(node.value)],
  TemplateLiteral: (node) =>
    (node.quasis as Ast[]).map((one) => String((one.value as { cooked?: unknown }).cooked ?? "")),
  ConditionalExpression: (node) => [...tagTexts(node.consequent), ...tagTexts(node.alternate)],
  BinaryExpression: (node) =>
    tagTexts(node.left).flatMap((left) => tagTexts(node.right).map((right) => left + right)),
};

/** Every text a constant tag can be. */
export const tagTexts = (node: unknown): string[] =>
  isAst(node) ? (TEXTS[node.type]?.(node) ?? []) : [];

function mark(kind: Kind, fn: Ast, at: number): void {
  const now = kind.index.get(fn) ?? [];
  if (now.includes(at)) return;
  kind.index.set(fn, [...now, at]);
  kind.queue.push([fn, at]);
}

const tagFrom: Follow = (tag, frames, tree, kind) => {
  if (constantTag(tag)) return;
  const param = isAst(tag) && tag.type === "Identifier" ? paramAt(String(tag.name), frames) : null;
  if (param) mark(kind, ...param);
  else kind.out.opaque.add(tree);
};

const patternParam = (name: string, frame: Frame) =>
  isFunctionNode(frame.node) && (frame.node.params as unknown[]).flatMap(boundBy).includes(name);

function markupName(name: string, frames: Frame[], tree: Ast, kind: Kind): void {
  const param = paramAt(name, frames);
  if (param) return mark(kind, ...param);
  const frame = frameOf(name, frames);
  if (frame && patternParam(name, frame)) kind.hidden.push([frame.node, tree]);
}

function namesIn(node: unknown, frames: Frame[], visit: (name: string, at: Frame[]) => void): void {
  if (!isAst(node)) return;
  const names = scopeOf(node);
  const inner = names ? [...frames, { node, names, fns: new Map<string, Ast>() }] : frames;
  if (node.type === "Identifier") visit(String(node.name), inner);
  for (const child of childrenOf(node, skipped(node))) namesIn(child, inner, visit);
}

const markupFrom: Follow = (value, frames, tree, kind) => {
  if (value === null) kind.out.opaque.add(tree);
  namesIn(value, frames, (name, at) => markupName(name, at, tree, kind));
};

function markupArgs(call: Call): unknown[] {
  const pick = call.callee.type === "MemberExpression" ? MARKUP_ARGS.get(call.name) : undefined;
  if (!pick) return [];
  return call.unknown ? [null] : pick(call.args);
}

function tagSink(call: Call, frames: Frame[], scan: Scan): void {
  const at = call.callee.type === "MemberExpression" ? CREATES.get(call.name) : undefined;
  if (at !== undefined) tagFrom(call.unknown ? null : call.args[at], frames, scan.tree, scan.tags);
}

function onCall(node: Ast, frames: Frame[], scan: Scan): void {
  const call = effectiveCall(node);
  scan.called.add(node.callee as Ast).add(call.callee);
  const site = {
    call,
    fns: fnsNamed(call.callee, call.name, frames, scan),
    frames,
    tree: scan.tree,
  };
  scan.sites.push(site);
  for (const fn of site.fns) addTo(scan.callers, fn, site);
  tagSink(call, frames, scan);
  for (const one of markupArgs(call)) markupFrom(one, frames, scan.tree, scan.markup);
}

const markupKey = (key: unknown, computed: unknown) =>
  !computed && MARKUP_PROPS.has(nameOf(key) ?? "");

function onAssign(node: Ast, frames: Frame[], scan: Scan): void {
  const left = node.left as Ast;
  scan.called.add(left);
  if (left.type === "MemberExpression" && markupKey(left.property, left.computed))
    markupFrom(node.right, frames, scan.tree, scan.markup);
}

function onKey(node: Ast, frames: Frame[], scan: Scan): void {
  if (markupKey(node.key, node.computed)) markupFrom(node.value, frames, scan.tree, scan.markup);
}

function heldInto(node: Ast, fns: Ast[], scan: Scan): void {
  if (!scan.called.has(node) && fns.length) scan.held.push({ fns, tree: scan.tree });
}

function readAs(node: Ast, name: string, scan: Scan): void {
  if (CREATES.has(name) && !scan.called.has(node)) scan.tags.out.opaque.add(scan.tree);
  heldInto(node, scan.byName.get(name) ?? [], scan);
}

function onProperty(node: Ast, scan: Scan): void {
  const name = node.computed ? null : nameOf(node.property);
  if (name) readAs(node, name, scan);
}

function onPattern(node: Ast, scan: Scan): void {
  for (const one of node.properties as Ast[]) {
    const name = one.type === "Property" && !one.computed ? nameOf(one.key) : null;
    if (name) readAs(one, name, scan);
  }
}

type Visit = (node: Ast, frames: Frame[], scan: Scan) => void;
const seenFn: Visit = (node, _, scan) => void scan.seen.push([node, scan.tree]);

const VISITS: Record<string, Visit> = {
  CallExpression: onCall,
  Identifier: (node, frames, scan) =>
    heldInto(node, fnsNamed(node, String(node.name), frames, scan), scan),
  MemberExpression: (node, _, scan) => onProperty(node, scan),
  ObjectPattern: (node, _, scan) => onPattern(node, scan),
  AssignmentExpression: onAssign,
  Property: onKey,
  FunctionDeclaration: seenFn,
  FunctionExpression: seenFn,
  ArrowFunctionExpression: seenFn,
};

/** Keys whose names a walk does not read as references: a member's property, an object key, a declared name. */
const NOT_NAMES: Record<string, string[]> = {
  MemberExpression: ["property"],
  Property: ["key"],
  PropertyDefinition: ["key"],
  MethodDefinition: ["key"],
  MetaProperty: ["meta", "property"],
  LabeledStatement: ["label"],
  BreakStatement: ["label"],
  ContinueStatement: ["label"],
};
const BINDING = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ClassDeclaration",
  "ClassExpression",
  "VariableDeclarator",
]);

const bindingId = (node: Ast) => (BINDING.has(node.type) && nameOf(node.id) ? ["id"] : []);
const skipped = (node: Ast) =>
  node.computed ? [] : [...(NOT_NAMES[node.type] ?? []), ...bindingId(node)];

function walk(node: Ast, frames: Frame[], scan: Scan): void {
  const names = scopeOf(node);
  const inner = names ? [...frames, { node, names, fns: functionsOf(node) }] : frames;
  VISITS[node.type]?.(node, inner, scan);
  for (const child of childrenOf(node, skipped(node))) walk(child, inner, scan);
}

function nameFunction(name: string, value: unknown, scan: Scan): void {
  if (!isFnNode(value)) return;
  scan.bound.add(value);
  if (name) addTo(scan.byName, name, value);
}

const propertyName = (member: Ast) => (member.computed ? "" : (nameOf(member.property) ?? ""));
const assignedName = (left: Ast) =>
  left.type === "MemberExpression" ? propertyName(left) : (nameOf(left) ?? "");
const keyed = (node: Ast): [string, unknown] => [
  node.computed ? "" : (nameOf(node.key) ?? ""),
  node.value,
];

const NAMING: Record<string, (node: Ast) => [string, unknown]> = {
  AssignmentExpression: (node) => [assignedName(node.left as Ast), node.right],
  Property: keyed,
  PropertyDefinition: keyed,
  MethodDefinition: keyed,
  VariableDeclarator: (node) => ["", node.init],
  FunctionDeclaration: (node) => ["", node],
};

function collectNames(node: Ast, scan: Scan): void {
  const naming = NAMING[node.type];
  if (naming) nameFunction(...naming(node), scan);
  for (const child of childrenOf(node)) collectNames(child, scan);
}

/** Top-level classic declarations are the window's, so every script can call them by name. */
function namesOf(trees: Ast[], scan: Scan): void {
  for (const tree of trees) {
    collectNames(tree, scan);
    if (tree.sourceType === "module") continue;
    for (const [name, fn] of (tree.body as Ast[]).flatMap(declared)) nameFunction(name, fn, scan);
  }
}

const argAt = (site: Site, at: number) => (site.call.unknown ? null : site.call.args[at]);

function follow(kind: Kind, scan: Scan): void {
  for (let next = kind.queue.pop(); next; next = kind.queue.pop()) {
    const [fn, at] = next;
    for (const site of scan.callers.get(fn) ?? [])
      kind.follow(argAt(site, at), site.frames, site.tree, kind);
  }
}

function calleesInto(kind: Kind, scan: Scan): void {
  for (const site of scan.sites) {
    const targets = indexesOf(site.fns, kind);
    if (targets.length) kind.out.callees.set(site.call.callee, targets);
  }
  for (const fn of kind.index.keys()) kind.out.fns.add(fn);
}

function unnamedInto(kind: Kind, scan: Scan): void {
  for (const [fn, tree] of scan.seen)
    if (kind.index.has(fn) && !scan.bound.has(fn)) kind.out.opaque.add(tree);
}

function heldOpaque(kind: Kind, scan: Scan): void {
  for (const one of scan.held) if (indexesOf(one.fns, kind).length) kind.out.opaque.add(one.tree);
  for (const [fn, tree] of kind.hidden) if (scan.bound.has(fn)) kind.out.opaque.add(tree);
}

function opaqueInto(kind: Kind, scan: Scan): void {
  heldOpaque(kind, scan);
  if (kind.unnamed) unnamedInto(kind, scan);
}

const kindOf = (follow: Follow, unnamed: boolean): Kind => ({
  index: new Map(),
  queue: [],
  hidden: [],
  out: { callees: new WeakMap(), fns: new WeakSet(), opaque: new WeakSet() },
  follow,
  unnamed,
});

/** The page's tag- and markup-passing functions and the calls that reach them, across all its scripts. Each function
 * is followed once, from the calls that reach it. */
export function makersOf(trees: Ast[]): Makers {
  const scan: Scan = {
    tree: trees[0] as Ast,
    byName: new Map(),
    bound: new WeakSet(),
    called: new WeakSet(),
    callers: new Map(),
    sites: [],
    held: [],
    seen: [],
    tags: kindOf(tagFrom, true),
    markup: kindOf(markupFrom, false),
  };
  namesOf(trees, scan);
  for (const tree of trees) {
    scan.tree = tree;
    walk(tree, [], scan);
  }
  for (const kind of [scan.tags, scan.markup]) {
    follow(kind, scan);
    calleesInto(kind, scan);
    opaqueInto(kind, scan);
  }
  return { tags: scan.tags.out, markup: scan.markup.out };
}
