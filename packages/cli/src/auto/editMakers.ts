// Functions that make an element from a tag they are given: `(tag, attrs, parent) => document.createElementNS(NS,
// tag)` and any function that passes its own parameter on to one. Each call to such a function is judged by the tag it
// passes. A script that makes an element from a tag no parameter carries, or holds such a function as a value, is judged
// whole.
import {
  type Ast,
  type Call,
  childrenOf,
  effectiveCall,
  isAst,
  isFunctionNode,
  nameOf,
  scopeOf,
} from "./editScope.js";

export interface Makers {
  /** Callees of calls to such functions, with the indexes of the arguments that become a tag. */
  callees: WeakMap<Ast, number[]>;
  /** The functions themselves. */
  fns: WeakSet<Ast>;
  /** Scripts whose tags cannot be followed. */
  opaque: WeakSet<Ast>;
}

interface Frame {
  node: Ast;
  names: Set<string>;
  fns: Map<string, Ast>;
}

interface Scan {
  tree: Ast;
  index: Map<Ast, number[]>;
  byName: Map<string, Ast[]>;
  bound: WeakSet<Ast>;
  called: WeakSet<Ast>;
  seen: Ast[];
  out: Makers;
  final: boolean;
}

const CREATES = new Map([
  ["createElement", 0],
  ["createElementNS", 1],
]);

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

function paramAt(name: string, frames: Frame[]): [Ast, number] | null {
  const frame = [...frames].reverse().find((one) => one.names.has(name));
  if (!frame || !isFunctionNode(frame.node)) return null;
  const at = (frame.node.params as Ast[]).findIndex((one) => boundName(one) === name);
  return at < 0 ? null : [frame.node, at];
}

const indexesOf = (fns: Ast[], scan: Scan) => fns.flatMap((fn) => scan.index.get(fn) ?? []);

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

function mark(scan: Scan, fn: Ast, at: number): void {
  const now = scan.index.get(fn) ?? [];
  if (!now.includes(at)) scan.index.set(fn, [...now, at]);
}

function tagFrom(tag: unknown, frames: Frame[], scan: Scan): void {
  if (constantTag(tag)) return;
  const param = isAst(tag) && tag.type === "Identifier" ? paramAt(String(tag.name), frames) : null;
  if (param) mark(scan, ...param);
  else scan.out.opaque.add(scan.tree);
}

function targetsOf(call: Call, frames: Frame[], scan: Scan): number[] {
  const made = call.callee.type === "MemberExpression" ? CREATES.get(call.name) : undefined;
  if (made !== undefined) return [made];
  const targets = indexesOf(fnsNamed(call.callee, call.name, frames, scan), scan);
  if (scan.final && targets.length) scan.out.callees.set(call.callee, targets);
  return targets;
}

function onCall(node: Ast, frames: Frame[], scan: Scan): void {
  const call = effectiveCall(node);
  scan.called.add(node.callee as Ast).add(call.callee);
  for (const at of targetsOf(call, frames, scan))
    tagFrom(call.unknown ? null : call.args[at], frames, scan);
}

function heldInto(node: Ast, fns: Ast[], scan: Scan): void {
  if (!scan.called.has(node) && indexesOf(fns, scan).length) scan.out.opaque.add(scan.tree);
}

function readAs(node: Ast, name: string, scan: Scan): void {
  if (CREATES.has(name) && !scan.called.has(node)) scan.out.opaque.add(scan.tree);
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
const seenFn: Visit = (node, _, scan) => void scan.seen.push(node);

const VISITS: Record<string, Visit> = {
  CallExpression: onCall,
  Identifier: (node, frames, scan) =>
    heldInto(node, fnsNamed(node, String(node.name), frames, scan), scan),
  MemberExpression: (node, _, scan) => onProperty(node, scan),
  ObjectPattern: (node, _, scan) => onPattern(node, scan),
  AssignmentExpression: (node, _, scan) => void scan.called.add(node.left as Ast),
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
  if (name) scan.byName.set(name, [...(scan.byName.get(name) ?? []), value]);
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

function scanAll(trees: Ast[], scan: Scan): void {
  for (const tree of trees) {
    scan.tree = tree;
    scan.seen = [];
    walk(tree, [], scan);
    if (scan.seen.some((fn) => scan.index.has(fn) && !scan.bound.has(fn)))
      scan.out.opaque.add(tree);
  }
}

const sizeOf = (index: Map<Ast, number[]>) =>
  [...index.values()].reduce((sum, one) => sum + one.length, 0);

/** The page's element-making functions and the calls that reach them, across all its scripts. */
export function makersOf(trees: Ast[]): Makers {
  const out: Makers = { callees: new WeakMap(), fns: new WeakSet(), opaque: new WeakSet() };
  const scan: Scan = {
    tree: trees[0] as Ast,
    index: new Map(),
    byName: new Map(),
    bound: new WeakSet(),
    called: new WeakSet(),
    seen: [],
    out,
    final: false,
  };
  namesOf(trees, scan);
  for (let size = -1; size !== sizeOf(scan.index); ) {
    size = sizeOf(scan.index);
    scanAll(trees, scan);
  }
  scan.final = true;
  scanAll(trees, scan);
  for (const fn of scan.index.keys()) out.fns.add(fn);
  return out;
}
