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
  /** Names handed to a call that are constants bound to literal text, with that text. */
  consts: WeakMap<Ast, Ast>;
}

interface Source {
  values: Ast[];
  frames: Frame[];
}

interface Frame {
  node: Ast;
  names: Set<string>;
  fns: Map<string, Ast>;
  consts: Map<string, Ast>;
  writes: Map<string, Source[]>;
}

interface Site {
  call: Call;
  fns: Ast[];
  frames: Frame[];
  tree: Ast;
}

type Follow = (value: unknown, frames: Frame[], tree: Ast, kind: Kind, scan: Scan) => void;

interface Kind {
  index: Map<Ast, number[]>;
  queue: (() => void)[];
  /** Functions whose parameter inside a pattern or a rest reaches markup, which no argument can be matched to. */
  hidden: [Ast, Ast][];
  followed: WeakSet<Source[]>;
  out: Flow;
  follow: Follow;
  /** Whether a marked function bound to no name makes its script opaque. */
  unnamed: boolean;
}

interface Held {
  fns: Ast[];
  tree: Ast;
}

interface Sink {
  value: unknown;
  frames: Frame[];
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
  sinks: Sink[];
  /** What a classic script's top-level names and undeclared names are given, shared by every script. */
  globals: Map<string, Source[]>;
  callbacks: WeakMap<Ast, Source>;
  consts: WeakMap<Ast, Ast>;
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
const MUTATORS = new Set(["push", "unshift", "splice", "assign"]);

function addTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

const isFnNode = (value: unknown): value is Ast => isAst(value) && isFunctionNode(value);

const isFnValue = (value: unknown): value is Ast =>
  isFnNode(value) && value.type !== "FunctionDeclaration";

const isData = (value: unknown): value is Ast => isAst(value) && !isFunctionNode(value);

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

const statementsOf = (node: Ast) => (STATEMENTS[node.type]?.(node) ?? []).filter(isAst);

function functionsOf(node: Ast): Map<string, Ast> {
  if (isFunctionNode(node)) return new Map(hoisted(node.body as Ast, []));
  return new Map(statementsOf(node).flatMap(declared));
}

const literalConst = (one: Ast): [string, Ast][] =>
  isAst(one.id) && one.id.type === "Identifier" && isAst(one.init) && constantTag(one.init)
    ? [[String(one.id.name), one.init]]
    : [];

function constsOf(node: Ast): Map<string, Ast> {
  const consts = statementsOf(node).filter(
    (one) => one.type === "VariableDeclaration" && one.kind === "const",
  );
  return new Map(consts.flatMap((one) => (one.declarations as Ast[]).flatMap(literalConst)));
}

const frameAt = (
  node: Ast,
  names: Set<string>,
  fns = new Map<string, Ast>(),
  consts = new Map<string, Ast>(),
): Frame => ({ node, names, fns, consts, writes: new Map() });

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

const constOf = (node: unknown, frames: Frame[]) =>
  isAst(node) && node.type === "Identifier"
    ? frameOf(String(node.name), frames)?.consts.get(String(node.name))
    : undefined;

const shared = (node: Ast) => node.type === "Program" && node.sourceType !== "module";

function writesOf(name: string, frames: Frame[], scan: Scan): Map<string, Source[]> {
  const frame = frameOf(name, frames);
  return frame && !shared(frame.node) ? frame.writes : scan.globals;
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

const keyTexts = (key: unknown, computed: unknown, frames: Frame[]): string[] =>
  computed ? tagTexts(constOf(key, frames) ?? key) : [nameOf(key) ?? ""];

const argAt = (site: Site, at: number) => (site.call.unknown ? null : site.call.args[at]);

function mark(kind: Kind, fn: Ast, at: number, scan: Scan): boolean {
  const now = kind.index.get(fn) ?? [];
  if (now.includes(at)) return false;
  kind.index.set(fn, [...now, at]);
  kind.queue.push(() => {
    for (const site of scan.callers.get(fn) ?? [])
      kind.follow(argAt(site, at), site.frames, site.tree, kind, scan);
  });
  return true;
}

const tagFrom: Follow = (tag, frames, tree, kind, scan) => {
  if (constantTag(tag)) return;
  const param = isAst(tag) && tag.type === "Identifier" ? paramAt(String(tag.name), frames) : null;
  if (param) mark(kind, param[0], param[1], scan);
  else kind.out.opaque.add(tree);
};

const patternParam = (name: string, frame: Frame) =>
  isFunctionNode(frame.node) && (frame.node.params as unknown[]).flatMap(boundBy).includes(name);

function followInto(source: Source, tree: Ast, kind: Kind, scan: Scan): void {
  for (const value of source.values) markupFrom(value, source.frames, tree, kind, scan);
}

function followed(sources: Source[] | undefined, tree: Ast, kind: Kind, scan: Scan): void {
  if (!sources || kind.followed.has(sources)) return;
  kind.followed.add(sources);
  kind.queue.push(() => {
    for (const one of sources) followInto(one, tree, kind, scan);
  });
}

/** A callback's parameter is given what the call it is handed to reads. */
function markupParam([fn, at]: [Ast, number], tree: Ast, kind: Kind, scan: Scan): void {
  const call = mark(kind, fn, at, scan) ? scan.callbacks.get(fn) : undefined;
  if (call) followed([call], tree, kind, scan);
}

function markupBound(name: string, frames: Frame[], tree: Ast, kind: Kind, scan: Scan): void {
  if (name === "arguments" && !frameOf(name, frames)) kind.out.opaque.add(tree);
  followed(writesOf(name, frames, scan).get(name), tree, kind, scan);
}

function markupName(name: string, frames: Frame[], tree: Ast, kind: Kind, scan: Scan): void {
  const param = paramAt(name, frames);
  const frame = frameOf(name, frames);
  if (param) markupParam(param, tree, kind, scan);
  else if (frame && patternParam(name, frame)) kind.hidden.push([frame.node, tree]);
  markupBound(name, frames, tree, kind, scan);
}

function namesIn(node: unknown, frames: Frame[], visit: (name: string, at: Frame[]) => void): void {
  if (!isAst(node)) return;
  const names = scopeOf(node);
  const inner = names ? [...frames, frameAt(node, names)] : frames;
  if (node.type === "Identifier") visit(String(node.name), inner);
  for (const child of childrenOf(node, skipped(node)))
    if (node.type === "CallExpression" || !isFunctionNode(child)) namesIn(child, inner, visit);
}

const markupFrom: Follow = (value, frames, tree, kind, scan) => {
  if (value === null) kind.out.opaque.add(tree);
  namesIn(value, frames, (name, at) => markupName(name, at, tree, kind, scan));
};

const calleeNames = (callee: Ast, frames: Frame[]) =>
  callee.type === "MemberExpression" ? keyTexts(callee.property, callee.computed, frames) : [];

function markupArgs(call: Call, frames: Frame[]): unknown[] {
  const picks = calleeNames(call.callee, frames).flatMap((one) => MARKUP_ARGS.get(one) ?? []);
  if (!picks.length) return [];
  return call.unknown ? [null] : picks.flatMap((pick) => pick(call.args));
}

function tagSink(call: Call, frames: Frame[], scan: Scan): void {
  const at = call.callee.type === "MemberExpression" ? CREATES.get(call.name) : undefined;
  if (at !== undefined)
    tagFrom(call.unknown ? null : call.args[at], frames, scan.tree, scan.tags, scan);
}

const sinkInto = (value: unknown, frames: Frame[], scan: Scan) =>
  scan.sinks.push({ value, frames, tree: scan.tree });

function rootName(target: unknown): string | null {
  let at = target;
  while (isAst(at) && at.type === "MemberExpression") at = at.object;
  return at === target ? null : nameOf(at);
}

/** Records what `target` is given: a name a declaration, an assignment or a loop binds, or the name an object written
 * into is held in. */
function wrote(target: unknown, values: unknown[], frames: Frame[], scan: Scan): void {
  const source = { values: values.filter(isData), frames };
  const root = rootName(target);
  const names = root && frameOf(root, frames) ? [root] : boundBy(target);
  for (const name of names) addTo(writesOf(name, frames, scan), name, source);
}

function callWrites(call: Call, frames: Frame[], scan: Scan): void {
  if (call.callee.type !== "MemberExpression" || !MUTATORS.has(call.name)) return;
  const [target, ...values] =
    call.name === "assign" ? call.args : [call.callee.object, ...call.args];
  wrote(target, values, frames, scan);
}

function callbacksOf(call: Call, frames: Frame[], scan: Scan): void {
  const source = { values: [call.callee, ...call.args].filter(isData), frames };
  for (const one of call.args) if (isFnNode(one)) scan.callbacks.set(one, source);
}

function constArgs(call: Call, frames: Frame[], scan: Scan): void {
  for (const one of call.args.filter(isAst)) {
    const init = constOf(one, frames);
    if (init) scan.consts.set(one, init);
  }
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
  for (const one of markupArgs(call, frames)) sinkInto(one, frames, scan);
  callWrites(call, frames, scan);
  callbacksOf(call, frames, scan);
  constArgs(call, frames, scan);
}

const markupKey = (key: unknown, computed: unknown, frames: Frame[]) =>
  keyTexts(key, computed, frames).some((one) => MARKUP_PROPS.has(one));

const TARGETS: Record<string, (node: Ast) => unknown[]> = {
  ObjectPattern: (node) =>
    (node.properties as Ast[]).map((one) => (one.type === "Property" ? one.value : one)),
  ArrayPattern: (node) => node.elements as unknown[],
  RestElement: (node) => [node.argument],
  AssignmentPattern: (node) => [node.left],
};

function markupTarget(target: unknown, frames: Frame[]): boolean {
  if (!isAst(target)) return false;
  if (target.type === "MemberExpression")
    return markupKey(target.property, target.computed, frames);
  return (TARGETS[target.type]?.(target) ?? []).some((one) => markupTarget(one, frames));
}

function onAssign(node: Ast, frames: Frame[], scan: Scan): void {
  const left = node.left as Ast;
  scan.called.add(left);
  wrote(left, [node.right], frames, scan);
  if (markupTarget(left, frames)) sinkInto(node.right, frames, scan);
}

function onKey(node: Ast, frames: Frame[], scan: Scan): void {
  if (markupKey(node.key, node.computed, frames)) sinkInto(node.value, frames, scan);
}

const loopTarget = (left: Ast) =>
  left.type === "VariableDeclaration" ? (left.declarations as Ast[])[0]?.id : left;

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
function onLoop(node: Ast, frames: Frame[], scan: Scan): void {
  wrote(loopTarget(node.left as Ast), [node.right], frames, scan);
  if (markupTarget(node.left, frames)) sinkInto(node.right, frames, scan);
}

const VISITS: Record<string, Visit> = {
  CallExpression: onCall,
  Identifier: (node, frames, scan) =>
    heldInto(node, fnsNamed(node, String(node.name), frames, scan), scan),
  MemberExpression: (node, _, scan) => onProperty(node, scan),
  ObjectPattern: (node, _, scan) => onPattern(node, scan),
  AssignmentExpression: onAssign,
  VariableDeclarator: (node, frames, scan) => wrote(node.id, [node.init], frames, scan),
  ForOfStatement: onLoop,
  ForInStatement: onLoop,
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
  const inner = names
    ? [...frames, frameAt(node, names, functionsOf(node), constsOf(node))]
    : frames;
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

function follow(kind: Kind): void {
  for (let next = kind.queue.pop(); next; next = kind.queue.pop()) next();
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
  followed: new WeakSet(),
  out: { callees: new WeakMap(), fns: new WeakSet(), opaque: new WeakSet() },
  follow,
  unnamed,
});

/** The page's tag- and markup-passing functions and the calls that reach them, across all its scripts. Each function
 * and each name is followed once, from the calls and writes that reach it. */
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
    sinks: [],
    globals: new Map(),
    callbacks: new WeakMap(),
    consts: new WeakMap(),
    tags: kindOf(tagFrom, true),
    markup: kindOf(markupFrom, false),
  };
  namesOf(trees, scan);
  for (const tree of trees) {
    scan.tree = tree;
    walk(tree, [], scan);
  }
  for (const one of scan.sinks) markupFrom(one.value, one.frames, one.tree, scan.markup, scan);
  for (const kind of [scan.tags, scan.markup]) {
    follow(kind);
    calleesInto(kind, scan);
    opaqueInto(kind, scan);
  }
  return { tags: scan.tags.out, markup: scan.markup.out, consts: scan.consts };
}
