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
  isFunctionBody,
  isFunctionNode,
  nameOf,
  patternLeaves,
  scopeOf,
} from "./editScope.js";
import { callSinks, outside, type Sunk, writeSinks } from "./editSinks.js";

export interface Flow {
  /** Callees of calls to such functions, with the indexes of the arguments that reach a tag or markup. */
  callees: WeakMap<Ast, number[]>;
  fns: WeakSet<Ast>;
  /** Scripts whose flow cannot be followed. */
  opaque: WeakSet<Ast>;
  /** The parts of what reaches a sink that are not themselves read from a name. */
  reached: WeakSet<Ast>;
}

export interface Makers {
  tags: Flow;
  markup: Flow;
  /** What reaches an address, a style that can load a file, a node's text or a library call. */
  values: Flow;
  /** Functions whose parameter's keys, or text, become the names or values of attributes or properties. */
  lists: Flow;
  /** Names handed to a call that are constants bound to literal text, with that text. */
  consts: WeakMap<Ast, Ast>;
}

interface Source {
  values: Ast[];
  frames: Frame[];
  /** Whether the name is given the value itself, not a part of it or a value joined with it. */
  plain: boolean;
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
  followed: WeakMap<Source[], Set<string>>;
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

interface Keyed {
  key: unknown;
  frames: Frame[];
  tree: Ast;
  sink: (texts: string[]) => unknown[];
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
  keyed: Keyed[];
  returns: Map<Ast, Source[]>;
  /** What a classic script's top-level names and undeclared names are given, shared by every script. */
  globals: Map<string, Source[]>;
  callbacks: WeakMap<Ast, Source>;
  consts: WeakMap<Ast, Ast>;
  tags: Kind;
  markup: Kind;
  values: Kind;
  valued: Sink[];
  receivers: Sink[];
  lists: Kind;
  listSinks: Sink[];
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
const MARKUP_NAMES = new Set([...MARKUP_PROPS, ...MARKUP_ARGS.keys()]);
const MUTATORS = new Set(["push", "unshift", "splice", "assign"]);
const ATTR_CALLS = new Map([
  ["setAttribute", 0],
  ["setAttributeNS", 1],
  ["setProperty", 0],
]);
const KEY_READS = new Set(["keys", "entries", "values", "assign", "getOwnPropertyNames"]);
export const NUMBER_OPS = new Set(["-", "*", "/", "%", "**", "|", "&", "^", "<<", ">>", ">>>"]);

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
  if (isFunctionBody(node)) return new Map(hoisted(node, []));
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

/** The functions a name may reach: the one its scope binds, or, when no scope declares it, any the page names so. */
function fnsCalled(name: string, frames: Frame[], scan: Scan): Ast[] {
  const fn = resolve(name, frames);
  return fn === undefined ? (scan.byName.get(name) ?? []) : fn ? [fn] : [];
}

const fnsNamed = (node: Ast, name: string, frames: Frame[], scan: Scan) =>
  node.type === "Identifier" ? fnsCalled(name, frames, scan) : (scan.byName.get(name) ?? []);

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

const NUMBERS: Record<string, (node: Ast) => boolean> = {
  UpdateExpression: () => true,
  UnaryExpression: (node) => ["-", "+", "~"].includes(String(node.operator)),
  BinaryExpression: (node) => NUMBER_OPS.has(String(node.operator)),
};

function nameTexts(name: string, frames: Frame[], scan: Scan): string[] | null {
  const sources = paramAt(name, frames) ? undefined : writesOf(name, frames, scan).get(name);
  if (!sources?.every((one) => one.plain && one.values.every(constantTag))) return null;
  return sources.flatMap((one) => one.values.flatMap(tagTexts));
}

/** Every text a computed key can be: literal text, a number, or a name only ever given literal text. */
function keyTexts(key: unknown, frames: Frame[], scan: Scan): string[] | null {
  if (!isAst(key)) return null;
  if (constantTag(key)) return tagTexts(key);
  if (NUMBERS[key.type]?.(key)) return [];
  return key.type === "Identifier" ? nameTexts(String(key.name), frames, scan) : null;
}

const keyName = (node: Ast) => (node.computed ? null : nameOf(node.key));

const NAMED: Record<string, (node: Ast) => unknown> = {
  Literal: (node) => node.value,
  TemplateElement: (node) => (node.value as { cooked?: unknown }).cooked,
  Property: keyName,
  PropertyDefinition: keyName,
  MethodDefinition: keyName,
};

/** The markup names written as text or as an object's key: the ones a key read at run time could be. */
function markupNames(node: Ast, into: Set<string>): Set<string> {
  const name = NAMED[node.type]?.(node);
  if (typeof name === "string" && MARKUP_NAMES.has(name)) into.add(name);
  for (const child of childrenOf(node)) markupNames(child, into);
  return into;
}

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

interface Trace {
  tree: Ast;
  kind: Kind;
  scan: Scan;
  /** Functions followed through their return, whose own parameters are read at each call instead. */
  past: Ast[];
  /** Whether an element is followed to where it is found, and not on to the calls that hand it in. */
  defs?: boolean;
}

/** How many sets of functions one source is followed past before it is followed past none, which reads more. */
const PASTS = 8;
const ids = new WeakMap<Ast, number>();
let count = 0;

function idOf(node: Ast): number {
  const id = ids.get(node) ?? (count += 1);
  ids.set(node, id);
  return id;
}

/** The functions followed past that hold the sources, the only ones whose parameters they can name. */
function pastOf(sources: Source[], past: Ast[], seen: Set<string>): Ast[] {
  const holding = new Set(sources.flatMap((one) => one.frames.map((frame) => frame.node)));
  return seen.size < PASTS ? past.filter((fn) => holding.has(fn)) : [];
}

const buildsItsOwnText = (one: Ast) =>
  one.type === "Property" && (one.kind !== "init" || isFnNode(one.value));

const PARTS: Record<string, (node: Ast) => unknown[] | null> = {
  ArrayExpression: (node) => node.elements as unknown[],
  ObjectExpression: (node) =>
    (node.properties as Ast[]).some(buildsItsOwnText)
      ? null
      : (node.properties as Ast[]).map((one) => (one.type === "Property" ? one.value : one)),
  SpreadElement: (node) => [node.argument],
  ConditionalExpression: (node) => [node.consequent, node.alternate],
  LogicalExpression: (node) => [node.left, node.right],
  SequenceExpression: (node) => (node.expressions as unknown[]).slice(-1),
  AssignmentExpression: (node) => [node.right],
  ChainExpression: (node) => [node.expression],
  AwaitExpression: (node) => [node.argument],
};

const READ_ROOTS = new Set(["Identifier", "ThisExpression"]);
const followedRead = (node: Ast): boolean =>
  READ_ROOTS.has(node.type) ||
  (node.type === "MemberExpression" && isAst(node.object) && followedRead(node.object));

// What decides a value without being part of it: a choice's test, an index, a number's or a comparison's operands.
const UNCARRIED: Record<string, (node: Ast) => string[] | null> = {
  ConditionalExpression: () => ["test"],
  MemberExpression: () => ["property"],
  BinaryExpression: (node) => (node.operator === "+" ? [] : null),
  UnaryExpression: () => null,
  UpdateExpression: () => null,
};

const uncarried = (node: Ast) => UNCARRIED[node.type]?.(node) ?? [];

function reachData(value: Ast, kind: Kind): void {
  const parts = PARTS[value.type]?.(value);
  if (parts) for (const one of parts) reach(one, kind);
  else if (!followedRead(value) && uncarried(value)) kind.out.reached.add(value);
}

function reach(value: unknown, kind: Kind): void {
  if (isData(value)) reachData(value, kind);
}

const followKey = (own: Ast[], trace: Trace) =>
  `${trace.defs ? "defs " : ""}${own.map(idOf).sort().join(" ")}`;

function followed(sources: Source[] | undefined, trace: Trace, past = trace.past): void {
  const seen = sources && (trace.kind.followed.get(sources) ?? new Set<string>());
  if (!sources || !seen) return;
  const own = pastOf(sources, past, seen);
  const key = followKey(own, trace);
  if (seen.has(key)) return;
  trace.kind.followed.set(sources, seen.add(key));
  trace.kind.queue.push(() => {
    for (const one of sources)
      for (const value of one.values) {
        reach(value, trace.kind);
        namesInto(value, one.frames, { ...trace, past: own });
      }
  });
}

/** A callback's parameter is given what the call it is handed to reads. */
function markupParam([fn, at]: [Ast, number], trace: Trace): void {
  const call = mark(trace.kind, fn, at, trace.scan) ? trace.scan.callbacks.get(fn) : undefined;
  if (call) followed([call], trace);
}

const returnsOf = (fn: Ast, trace: Trace) =>
  followed(
    trace.scan.returns.get(fn),
    trace,
    trace.past.includes(fn) ? trace.past : [...trace.past, fn],
  );

function markupBound(name: string, frames: Frame[], trace: Trace): void {
  const { scan } = trace;
  if (name === "arguments" && !frameOf(name, frames)) trace.kind.out.opaque.add(trace.tree);
  followed(writesOf(name, frames, scan).get(name), trace);
  for (const fn of fnsCalled(name, frames, scan)) returnsOf(fn, trace);
}

function listLeafAt(name: string, frame: Frame, trace: Trace): [Ast, number] | null {
  if (trace.kind !== trace.scan.lists || !isFunctionNode(frame.node)) return null;
  const at = (frame.node.params as unknown[]).findIndex((one) => boundBy(one).includes(name));
  return at < 0 ? null : [frame.node, at];
}

function markupOwn(name: string, frame: Frame, frames: Frame[], trace: Trace): void {
  const param = paramAt(name, frames) ?? listLeafAt(name, frame, trace);
  if (param) markupParam(param, trace);
  else if (patternParam(name, frame)) trace.kind.hidden.push([frame.node, trace.tree]);
}

function markupName(name: string, frames: Frame[], trace: Trace): void {
  const frame = frameOf(name, frames);
  if (frame && !trace.defs && !trace.past.includes(frame.node))
    markupOwn(name, frame, frames, trace);
  markupBound(name, frames, trace);
}

const globalRoot = (root: unknown, frames: Frame[]) =>
  isAst(root) &&
  (root.type === "ThisExpression" ||
    (root.type === "Identifier" && !frameOf(String(root.name), frames)));

/** A property read off `this` or a global, which any script may have written. */
const globalRead = (node: Ast, frames: Frame[]) =>
  node.type === "MemberExpression" && !node.computed && globalRoot(node.object, frames)
    ? nameOf(node.property)
    : null;

function methodReturns(node: Ast, trace: Trace): void {
  const call = effectiveCall(node);
  if (call.callee.type === "MemberExpression")
    for (const fn of trace.scan.byName.get(call.name) ?? []) returnsOf(fn, trace);
}

function globalInto(node: Ast, frames: Frame[], trace: Trace): void {
  const read = globalRead(node, frames);
  if (read) followed(trace.scan.globals.get(read), trace);
}

type Read = (node: Ast, frames: Frame[], trace: Trace) => void;
const READS: Record<string, Read> = {
  Identifier: (node, frames, trace) => markupName(String(node.name), frames, trace),
  MemberExpression: globalInto,
  CallExpression: (node, _, trace) => methodReturns(node, trace),
};

const framesIn = (node: Ast, frames: Frame[]) => {
  const names = scopeOf(node);
  return names ? [...frames, frameAt(node, names)] : frames;
};

function namesInto(value: unknown, frames: Frame[], trace: Trace): void {
  const unread = isAst(value) ? uncarried(value) : null;
  if (!isAst(value) || !unread) return;
  const inner = framesIn(value, frames);
  READS[value.type]?.(value, inner, trace);
  for (const child of childrenOf(value, [...skipped(value), ...unread]))
    if (value.type === "CallExpression" || !isFunctionNode(child)) namesInto(child, inner, trace);
}

const markupFrom: Follow = (value, frames, tree, kind, scan) => {
  if (value === null) kind.out.opaque.add(tree);
  reach(value, kind);
  namesInto(value, frames, { tree, kind, scan, past: [] });
};

function sunkInto(sunk: Sunk, frames: Frame[], scan: Scan): void {
  for (const value of sunk.values) scan.valued.push({ value, frames, tree: scan.tree });
  for (const value of sunk.receivers) scan.receivers.push({ value, frames, tree: scan.tree });
}

const localCall = (call: Call, frames: Frame[]) =>
  call.callee.type === "Identifier" && resolve(call.name, frames) !== undefined;

const libraryCall = (call: Call, fns: Ast[], frames: Frame[]) =>
  !fns.length && !localCall(call, frames) && outside(call);

function onNew(node: Ast, frames: Frame[], scan: Scan): void {
  const call = effectiveCall(node);
  const library = libraryCall(call, fnsNamed(call.callee, call.name, frames, scan), frames);
  sunkInto(callSinks(call, node.arguments as unknown[], library), frames, scan);
}

const sinkInto = (value: unknown, frames: Frame[], scan: Scan) =>
  scan.sinks.push({ value, frames, tree: scan.tree });

function keyedInto(
  member: Ast,
  key: string,
  frames: Frame[],
  scan: Scan,
  sink: Keyed["sink"],
): void {
  if (member.computed) scan.keyed.push({ key: member[key], frames, tree: scan.tree, sink });
  else for (const value of sink([nameOf(member[key]) ?? ""])) sinkInto(value, frames, scan);
}

const markupValue = (value: unknown) => (texts: string[]) =>
  texts.some((one) => MARKUP_PROPS.has(one)) ? [value] : [];

function markupArgs(call: Call, texts: string[]): unknown[] {
  const picks = texts.flatMap((one) => MARKUP_ARGS.get(one) ?? []);
  if (!picks.length) return [];
  return call.unknown ? [null] : picks.flatMap((pick) => pick(call.args));
}

function tagSink(call: Call, frames: Frame[], scan: Scan): void {
  const at = call.callee.type === "MemberExpression" ? CREATES.get(call.name) : undefined;
  if (at !== undefined)
    tagFrom(call.unknown ? null : call.args[at], frames, scan.tree, scan.tags, scan);
}

const baseOf = (member: Ast): Ast =>
  isAst(member.object) && member.object.type === "MemberExpression"
    ? baseOf(member.object)
    : member;

function memberLanding(
  member: Ast,
  frames: Frame[],
  scan: Scan,
): [Map<string, Source[]>, string] | null {
  const base = baseOf(member);
  const root = nameOf(base.object);
  if (root && frameOf(root, frames)) return [writesOf(root, frames, scan), root];
  const prop = base.computed ? null : nameOf(base.property);
  return prop && globalRoot(base.object, frames) ? [scan.globals, prop] : null;
}

/** Where a write lands: the name a target binds, the name of the object it writes into, or a global's property. */
function landing(leaf: Ast, frames: Frame[], scan: Scan): [Map<string, Source[]>, string] | null {
  if (leaf.type === "MemberExpression") return memberLanding(leaf, frames, scan);
  const name = leaf.type === "Identifier" ? String(leaf.name) : null;
  return name === null ? null : [writesOf(name, frames, scan), name];
}

function wrote(
  target: unknown,
  values: unknown[],
  frames: Frame[],
  scan: Scan,
  plain = false,
): void {
  const direct = isAst(target) && target.type === "Identifier";
  const source = { values: values.filter(isData), frames, plain: plain && direct };
  for (const leaf of patternLeaves(target)) {
    const at = landing(leaf, frames, scan);
    if (at) addTo(at[0], at[1], source);
  }
}

function returned(value: unknown, frames: Frame[], scan: Scan): void {
  const fn = [...frames].reverse().find((one) => isFunctionNode(one.node))?.node;
  if (fn && isData(value)) addTo(scan.returns, fn, { values: [value], frames, plain: false });
}

function callWrites(call: Call, frames: Frame[], scan: Scan): void {
  if (call.callee.type !== "MemberExpression" || !MUTATORS.has(call.name)) return;
  const [target, ...values] =
    call.name === "assign" ? call.args : [call.callee.object, ...call.args];
  wrote(target, values, frames, scan);
}

function callbacksOf(call: Call, frames: Frame[], scan: Scan): void {
  const source = { values: [call.callee, ...call.args].filter(isData), frames, plain: false };
  for (const one of call.args) if (isFnNode(one)) scan.callbacks.set(one, source);
}

const listInto = (value: unknown, frames: Frame[], scan: Scan) =>
  void scan.listSinks.push({ value, frames, tree: scan.tree });

function setterSink(call: Call, frames: Frame[], scan: Scan): void {
  const at = ATTR_CALLS.get(call.name);
  const name = at === undefined ? null : call.args[at];
  if (at !== undefined && !(isAst(name) && name.type === "Literal"))
    for (const one of [name, call.args[at + 1]]) listInto(one, frames, scan);
}

const objectGlobal = (node: unknown, frames: Frame[]) =>
  isAst(node) && node.type === "Identifier" && node.name === "Object" && !frameOf("Object", frames);

function listSinks(call: Call, frames: Frame[], scan: Scan): void {
  const callee = call.callee;
  if (callee.type !== "MemberExpression" || call.unknown) return;
  setterSink(call, frames, scan);
  if (objectGlobal(callee.object, frames) && KEY_READS.has(call.name))
    for (const one of call.args) listInto(one, frames, scan);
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
  if (call.callee.type === "MemberExpression")
    keyedInto(call.callee, "property", frames, scan, (texts) => markupArgs(call, texts));
  callWrites(call, frames, scan);
  callbacksOf(call, frames, scan);
  constArgs(call, frames, scan);
  const library = libraryCall(call, site.fns, frames);
  sunkInto(callSinks(call, node.arguments as unknown[], library), frames, scan);
  listSinks(call, frames, scan);
}

function markupTarget(target: unknown, value: unknown, frames: Frame[], scan: Scan): void {
  for (const leaf of patternLeaves(target))
    if (leaf.type === "MemberExpression")
      keyedInto(leaf, "property", frames, scan, markupValue(value));
}

function onAssign(node: Ast, frames: Frame[], scan: Scan): void {
  const left = node.left as Ast;
  scan.called.add(left);
  wrote(left, [node.right], frames, scan, node.operator === "=");
  markupTarget(left, node.right, frames, scan);
  sunkInto(writeSinks(left, node.right), frames, scan);
}

const onKey = (node: Ast, frames: Frame[], scan: Scan) =>
  keyedInto(node, "key", frames, scan, markupValue(node.value));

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
  markupTarget(node.left, node.right, frames, scan);
  sunkInto(writeSinks(loopTarget(node.left as Ast), node.right), frames, scan);
}

const onArrow: Visit = (node, frames, scan) => {
  seenFn(node, frames, scan);
  if (node.expression) returned(node.body, frames, scan);
};

const VISITS: Record<string, Visit> = {
  CallExpression: onCall,
  NewExpression: onNew,
  Identifier: (node, frames, scan) =>
    heldInto(node, fnsNamed(node, String(node.name), frames, scan), scan),
  MemberExpression: (node, _, scan) => onProperty(node, scan),
  ObjectPattern: (node, _, scan) => onPattern(node, scan),
  AssignmentExpression: onAssign,
  VariableDeclarator: (node, frames, scan) => wrote(node.id, [node.init], frames, scan, true),
  ReturnStatement: (node, frames, scan) => returned(node.argument, frames, scan),
  ForOfStatement: onLoop,
  ForInStatement: (node, frames, scan) => {
    onLoop(node, frames, scan);
    listInto(node.right, frames, scan);
  },
  Property: onKey,
  FunctionDeclaration: seenFn,
  FunctionExpression: seenFn,
  ArrowFunctionExpression: onArrow,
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
  followed: new WeakMap(),
  out: {
    callees: new WeakMap(),
    fns: new WeakSet(),
    opaque: new WeakSet(),
    reached: new WeakSet(),
  },
  follow,
  unnamed,
});

function wideInto(kind: Kind, scan: Scan, done: Set<Site>): boolean {
  const hidden = new Set(kind.hidden.map(([fn]) => fn));
  const wide = (site: Site) =>
    site.fns.some((fn) => hidden.has(fn) || (site.call.unknown && kind.index.has(fn)));
  const sites = scan.sites.filter((site) => !done.has(site) && wide(site));
  for (const site of sites) {
    done.add(site);
    for (const arg of site.call.args) kind.follow(arg, site.frames, site.tree, kind, scan);
  }
  return sites.length > 0;
}

function valuesInto(scan: Scan): void {
  const kind = scan.values;
  for (const one of scan.valued) markupFrom(one.value, one.frames, one.tree, kind, scan);
  for (const one of scan.receivers) {
    reach(one.value, kind);
    namesInto(one.value, one.frames, { tree: one.tree, kind, scan, past: [], defs: true });
  }
  const done = new Set<Site>();
  do follow(kind);
  while (wideInto(kind, scan, done));
}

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
    keyed: [],
    returns: new Map(),
    globals: new Map(),
    callbacks: new WeakMap(),
    consts: new WeakMap(),
    tags: kindOf(tagFrom, true),
    markup: kindOf(markupFrom, false),
    values: kindOf(markupFrom, false),
    valued: [],
    receivers: [],
    lists: kindOf(markupFrom, false),
    listSinks: [],
  };
  namesOf(trees, scan);
  for (const tree of trees) {
    scan.tree = tree;
    walk(tree, [], scan);
  }
  const named = [...trees.reduce((into, tree) => markupNames(tree, into), new Set<string>())];
  for (const one of scan.keyed)
    for (const value of one.sink(keyTexts(one.key, one.frames, scan) ?? named))
      scan.sinks.push({ value, frames: one.frames, tree: one.tree });
  for (const one of scan.sinks) markupFrom(one.value, one.frames, one.tree, scan.markup, scan);
  for (const one of scan.listSinks) markupFrom(one.value, one.frames, one.tree, scan.lists, scan);
  for (const kind of [scan.tags, scan.markup, scan.lists]) {
    follow(kind);
    calleesInto(kind, scan);
    opaqueInto(kind, scan);
  }
  valuesInto(scan);
  return {
    tags: scan.tags.out,
    markup: scan.markup.out,
    values: scan.values.out,
    lists: scan.lists.out,
    consts: scan.consts,
  };
}
