// Functions that pass a parameter on to where it becomes a tag (createElement's argument) or markup (innerHTML's
// value), directly or through another such function. Each call to one is judged by what it passes there. A script that
// makes an element from a tag no parameter carries, or holds such a function as a value, is judged whole.
import {
  type Ast,
  boundBy,
  type Call,
  calledName,
  childrenOf,
  effectiveCall,
  forwards,
  isAst,
  isFunctionBody,
  isFunctionNode,
  nameOf,
  patternLeaves,
  scopeFor,
  scopeOf,
  settingsAt,
} from "./editScope.js";
import {
  addTo,
  Aliases,
  allItems,
  ANY,
  below,
  inside,
  ITEM,
  type Named,
  type Place,
  spread,
  step,
} from "./editAliases.js";
import { FANOUT, ITERATES, paramsOf } from "./editFlows.js";
import {
  callSinks,
  framesWithin,
  holdsTweenVars,
  outside,
  quietCss,
  styleSink,
  type Sunk,
  writeSinks,
} from "./editSinks.js";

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
  /** Scripts that read objects written through more names than a read follows. */
  tangled: WeakSet<Ast>;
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
  fns: Map<string, Ast[]>;
  consts: Map<string, Ast>;
  writes: Map<string, Source[]>;
}

type Slot = Named<Map<string, Source[]>>;
type Spot = Place<Map<string, Source[]>>;

interface Site {
  call: Call;
  fns: Ast[];
  frames: Frame[];
  tree: Ast;
}

interface Handing {
  fns: Ast[];
  args: unknown[];
  unknown: boolean;
  receivers: unknown[];
  frames: Frame[];
  elements: unknown[];
}

/** How a value reaches its sink: whether a function it may be is shown as its code, and whether it is run there. */
interface Shown {
  shows: boolean;
  runs: boolean;
}

type Follow = (
  value: unknown,
  frames: Frame[],
  tree: Ast,
  kind: Kind,
  scan: Scan,
  how?: Shown,
) => void;

interface Kind {
  index: Map<Ast, number[]>;
  queue: (() => void)[];
  /** Functions whose parameter inside a pattern or a rest reaches markup, which no argument can be matched to. */
  hidden: [Ast, Ast][];
  followed: WeakMap<Source[], Set<string>>;
  marked: Set<string>;
  out: Flow;
  follow: Follow;
  shows: boolean;
  fnValues: boolean;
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
  shows?: boolean;
}

interface Keyed {
  key: unknown;
  frames: Frame[];
  tree: Ast;
  sink: (texts: string[]) => unknown[];
}

interface KeyName {
  key: string;
  name: string;
  frames: Frame[];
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
  callbacks: WeakMap<Ast, Source[]>;
  heldNames: Map<object, Set<string>>;
  boundTo: WeakMap<Ast, [string, object]>;
  unresolved: Source[];
  consts: WeakMap<Ast, Ast>;
  tags: Kind;
  markup: Kind;
  values: Kind;
  valued: Sink[];
  receivers: Sink[];
  lists: Kind;
  listSinks: Sink[];
  /** Functions assigned to a plain name anywhere, which a call to that name may reach. */
  assigned: Map<string, Ast[]>;
  /** Names, and keys, given a value that may be a function no scan follows to them. */
  loose: Set<string>;
  looseKeys: Set<string>;
  keyNames: KeyName[];
  treeOf: WeakMap<Ast, Ast>;
  fnFrames: WeakMap<Ast, Frame>;
  aliases: Aliases<Map<string, Source[]>, Source>;
  /** Names read only for a property of what they hold. */
  partial: WeakSet<Ast>;
  tangled: WeakSet<Ast>;
  handing: Handing[];
  tweened: Tweened[];
  defaulted: { vars: unknown; frames: Frame[] }[];
  writes: [Ast, () => void][];
  run: WeakSet<Ast>;
  classes: Map<string, Ast[]>;
  instances: WeakMap<Ast, Map<string, Source[]>>;
  statics: WeakMap<Ast, Map<string, Source[]>>;
  memberClass: WeakMap<Ast, Ast>;
  baseFns: WeakMap<Ast, Ast[]>;
  memberKeys: Set<string>;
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
/** Methods that write what they are given into their object, or `Object.assign` into its first argument. */
const MUTATORS = new Map([
  ["push", ITEM],
  ["unshift", ITEM],
  ["splice", ITEM],
  ["fill", ITEM],
  ["assign", ANY],
  ["set", ANY],
]);
const NAMED_MUTATORS = new Set(["push", "unshift", "splice", "assign"]);
// gsap sets its settings' keys on a plain object it is given, as it does on an element.
const TWEEN_VARS = new Map([
  ["to", [1]],
  ["from", [1]],
  ["set", [1]],
  ["fromTo", [1, 2]],
]);
const ATTR_CALLS = new Map([
  ["setAttribute", 0],
  ["setAttributeNS", 1],
  ["setProperty", 0],
]);
const KEY_READS = new Set(["keys", "entries", "values", "assign", "getOwnPropertyNames"]);
export const NUMBER_OPS = new Set(["-", "*", "/", "%", "**", "|", "&", "^", "<<", ">>", ">>>"]);

const isFnNode = (value: unknown): value is Ast => isAst(value) && isFunctionNode(value);

const isFnValue = (value: unknown): value is Ast =>
  isFnNode(value) && value.type !== "FunctionDeclaration";

const isData = (value: unknown): value is Ast => isAst(value) && !isFunctionNode(value);

const isNamed = (value: unknown): value is Ast => isAst(value) && value.type === "Identifier";

function declared(statement: Ast): [string, Ast][] {
  if (statement.type === "FunctionDeclaration") return [[nameOf(statement.id) ?? "", statement]];
  if (statement.type !== "VariableDeclaration") return [];
  return (statement.declarations as Ast[]).flatMap((one): [string, Ast][] =>
    isAst(one.id) && one.id.type === "Identifier" && isFnValue(one.init)
      ? [[String(one.id.name), one.init]]
      : [],
  );
}

// Below the top of a function, a script or a static block, a var and a block function reach its scope; a let, a const
// or a class stays in its own block.
const lifts = (node: Ast) =>
  node.type === "FunctionDeclaration" ||
  (node.type === "VariableDeclaration" && node.kind === "var");

function lifted(node: Ast, into: [string, Ast][]): [string, Ast][] {
  for (const child of childrenOf(node)) {
    if (lifts(child)) into.push(...declared(child));
    if (!isFunctionNode(child)) lifted(child, into);
  }
  return into;
}

const holdsVars = (node: Ast) =>
  isFunctionBody(node) || node.type === "Program" || node.type === "StaticBlock";

const STATEMENTS: Record<string, (node: Ast) => unknown[]> = {
  Program: (node) => node.body as unknown[],
  BlockStatement: (node) => node.body as unknown[],
  StaticBlock: (node) => node.body as unknown[],
  SwitchStatement: (node) => (node.cases as Ast[]).flatMap((one) => one.consequent as unknown[]),
};

const statementsOf = (node: Ast) => (STATEMENTS[node.type]?.(node) ?? []).filter(isAst);

function functionsOf(node: Ast): Map<string, Ast[]> {
  const own = statementsOf(node).flatMap(declared);
  const fns = new Map<string, Ast[]>();
  for (const [name, fn] of holdsVars(node) ? [...own, ...lifted(node, [])] : own)
    if (!fns.get(name)?.includes(fn)) addTo(fns, name, fn);
  return fns;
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
  fns = new Map<string, Ast[]>(),
  consts = new Map<string, Ast>(),
): Frame => ({ node, names, fns, consts, writes: new Map() });

const boundName = (param: Ast) => nameOf(param.type === "AssignmentPattern" ? param.left : param);

const frameOf = (name: string, frames: Frame[]) =>
  [...frames].reverse().find((one) => one.names.has(name));

// A sloppy block's function may be copied to its function's or script's name, whatever scope that name resolves to.
const liftedFns = (name: string, frames: Frame[], from: number) =>
  frames.slice(from).flatMap((one) => (holdsVars(one.node) ? (one.fns.get(name) ?? []) : []));

/** Every function `name` may hold where it is used, or undefined when no scope declares it. */
function resolve(name: string, frames: Frame[], scan: Scan): Ast[] | undefined {
  const frame = frameOf(name, frames);
  if (!frame) return undefined;
  const own = [
    ...(frame.fns.get(name) ?? []),
    ...liftedFns(name, frames, frames.indexOf(frame) + 1),
  ];
  return [...new Set([...own, ...(scan.assigned.get(name) ?? [])])];
}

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
  return (
    resolve(name, frames, scan) ?? [...(scan.byName.get(name) ?? []), ...liftedFns(name, frames, 0)]
  );
}

const NAMED_BY: Record<string, (node: Ast, name: string, frames: Frame[], scan: Scan) => Ast[]> = {
  Identifier: (_, name, frames, scan) => fnsCalled(name, frames, scan),
  FunctionExpression: (node) => [node],
  ArrowFunctionExpression: (node) => [node],
};

const crowded = (fns: Ast[]) => fns.length > FANOUT;

function liveNamed(name: string, scan: Scan): Ast[] {
  const fns = scan.byName.get(name) ?? [];
  scan.byName.set(name, fns);
  return fns;
}

const fnsNamed = (node: Ast, name: string, frames: Frame[], scan: Scan): Ast[] =>
  NAMED_BY[node.type]?.(node, name, frames, scan) ?? liveNamed(name, scan);

const ownFunction = (frames: Frame[]) =>
  [...frames]
    .reverse()
    .find((one) => isFunctionNode(one.node) && one.node.type !== "ArrowFunctionExpression");

const isClass = (node: unknown): node is Ast =>
  isAst(node) && (node.type === "ClassDeclaration" || node.type === "ClassExpression");

const slotIn = (maps: WeakMap<Ast, Map<string, Source[]>>, cls: Ast): Slot => {
  const map = maps.get(cls) ?? new Map<string, Source[]>();
  maps.set(cls, map);
  return { map, name: "this" };
};

const classSlot = (member: Ast, scan: Scan): Slot[] => {
  const cls = scan.memberClass.get(member);
  if (!cls) return [];
  const shared = member.static === true || member.type === "StaticBlock";
  return [slotIn(shared ? scan.statics : scan.instances, cls)];
};

const IN_CLASS = new Set(["PropertyDefinition", "StaticBlock"]);

// An arrow reads the `this` around it, up to a field's initialiser or a static block, where `this` is the class's.
function thisSlot(frames: Frame[], scan: Scan): Slot[] {
  for (const one of [...frames].reverse()) {
    if (IN_CLASS.has(one.node.type)) return classSlot(one.node, scan);
    if (isFunctionNode(one.node) && one.node.type !== "ArrowFunctionExpression")
      return [{ map: one.writes, name: "this" }];
  }
  return [];
}

function nameSlot(name: string, frames: Frame[], scan: Scan): Slot {
  const fn = name === "arguments" && !frameOf(name, frames) ? ownFunction(frames) : undefined;
  return { map: fn ? fn.writes : writesOf(name, frames, scan), name };
}

function globalSlot(node: Ast, frames: Frame[], scan: Scan): Slot[] {
  const read = globalRead(node, frames);
  return read ? [{ map: scan.globals, name: read }] : [];
}

const whole = (slot: Slot): Spot => ({ ...slot, from: [], at: [] });

const literalKey = (node: unknown) =>
  isAst(node) && node.type === "Literal" ? String(node.value) : null;

const keyOf = (member: Ast) =>
  step(member.computed ? literalKey(member.property) : nameOf(member.property));

const PATTERN_KEYS: Record<string, (node: Ast) => [unknown, string | null][]> = {
  ObjectPattern: (node) =>
    (node.properties as Ast[]).map((one) =>
      one.type === "Property" ? [one.value, step(keyName(one))] : [one, null],
    ),
  ArrayPattern: (node) => (node.elements as unknown[]).map((one) => [one, ITEM]),
  RestElement: (node) => [[node.argument, null]],
  AssignmentPattern: (node) => [[node.left, null]],
};

function leavesOf(target: unknown, path: string[] = []): [Ast, string[]][] {
  if (!isAst(target)) return [];
  const parts = PATTERN_KEYS[target.type];
  if (!parts) return [[target, path]];
  return parts(target).flatMap(([one, key]) => leavesOf(one, key === null ? path : [...path, key]));
}

const project = (places: Spot[], path: string[]): Spot[] =>
  places.flatMap((one) => path.reduce<Spot | null>((at, key) => at && below(at, key), one) ?? []);

type Places = (node: Ast, frames: Frame[], scan: Scan, seen: Set<Ast>) => Spot[];

const placesIn = (nodes: unknown[], frames: Frame[], scan: Scan, seen: Set<Ast>) =>
  nodes.flatMap((one) => placesOf(one, frames, scan, seen));

const heldIn = (one: unknown, key: string, frames: Frame[], scan: Scan, seen: Set<Ast>) =>
  isAst(one) && one.type === "SpreadElement"
    ? placesOf(one.argument, frames, scan, seen).map((at) => spread(at, key))
    : placesOf(one, frames, scan, seen).map((at) => inside(at, key));

function fnsReturned(fns: Ast[], scan: Scan, seen: Set<Ast>): Spot[] {
  const fresh = fns.filter((fn) => !seen.has(fn));
  for (const fn of fresh) seen.add(fn);
  return fresh.flatMap((fn) =>
    (scan.returns.get(fn) ?? []).flatMap((one) => placesIn(one.values, one.frames, scan, seen)),
  );
}

function propertyPlaces(one: Ast, frames: Frame[], scan: Scan, seen: Set<Ast>): Spot[] {
  if (one.type !== "Property") return heldIn(one, ANY, frames, scan, seen);
  const key = step(keyName(one));
  if (one.kind !== "get") return heldIn(one.value, key, frames, scan, seen);
  return fnsReturned([one.value as Ast], scan, seen).map((at) => inside(at, key));
}

const propertyHeld: Places = (node, frames, scan, seen) =>
  (node.properties as Ast[]).flatMap((one) => propertyPlaces(one, frames, scan, seen));

// What a method's result holds of its object: the object itself, a new list of its elements, or one element.
const SAME_OBJECT = (own: Spot[]) => own;
const RESULTS = new Map<string, (own: Spot[]) => Spot[]>([
  ...["reverse", "sort", "fill", "copyWithin"].map((name) => [name, SAME_OBJECT] as const),
  ...["filter", "slice", "concat", "toSorted", "toReversed", "flat", "values"].map(
    (name) => [name, (own: Spot[]) => own.map((one) => spread(one, ITEM))] as const,
  ),
  ...["find", "findLast", "at", "pop", "shift"].map(
    (name) => [name, (own: Spot[]) => project(own, [ITEM])] as const,
  ),
]);

const heldBy = (one: Spot): Spot[] => (one.at[0] === ANY ? [one] : [one, inside(one, ANY)]);

const argValue = (one: unknown) =>
  isAst(one) && one.type === "SpreadElement" ? one.argument : one;

// What a call no rule covers gives back may hold its object, any argument, or what a function it is handed returns.
function unknownPlaces(call: Call, frames: Frame[], scan: Scan, seen: Set<Ast>): Spot[] {
  const own = call.callee.type === "MemberExpression" ? [call.callee.object] : [];
  const handed = call.args.flatMap((one) => handedFns(one, frames, scan));
  return [
    ...placesIn([...own, ...call.args.map(argValue)], frames, scan, seen),
    ...fnsReturned(handed, scan, seen),
  ].flatMap(heldBy);
}

// A joined list also holds each argument: a list's elements, or the argument itself.
const joined = (call: Call, frames: Frame[], scan: Scan, seen: Set<Ast>): Spot[] =>
  call.name === "concat"
    ? placesIn(call.args.map(argValue), frames, scan, seen).flatMap((one) => [
        spread(one, ITEM),
        inside(one, ITEM),
      ])
    : [];

interface Called {
  call: Call;
  known: boolean;
  frames: Frame[];
}

function methodPlaces(
  node: Ast,
  { call, known, frames }: Called,
  scan: Scan,
  seen: Set<Ast>,
): Spot[] {
  const callee = node.callee as Ast;
  const name = calledName(callee) ?? "";
  if (name === "assign")
    return placesIn((node.arguments as unknown[]).slice(0, 1), frames, scan, seen);
  const result = callee.type === "MemberExpression" ? RESULTS.get(name) : undefined;
  if (result)
    return [
      ...result(placesOf(callee.object, frames, scan, seen)),
      ...joined(call, frames, scan, seen),
    ];
  return known ? [] : unknownPlaces(call, frames, scan, seen);
}

class TooLong extends Error {}
/** Past this many functions an object is followed back through, the script it is followed for is judged whole. */
const CHAIN = 200;

function bounded(trees: (Ast | undefined)[], scan: Scan, run: () => void): void {
  try {
    run();
  } catch (error) {
    if (!(error instanceof TooLong)) throw error;
    for (const tree of trees) if (tree) scan.tangled.add(tree);
  }
}

const ownThis = (fn: Ast, scan: Scan): Slot[] => {
  const frame = scan.fnFrames.get(fn);
  return frame ? [{ map: frame.writes, name: "this" }] : [];
};

function constructorOf(cls: Ast): Ast | undefined {
  const value = ((cls.body as Ast).body as Ast[]).find((one) => one.kind === "constructor")?.value;
  return isAst(value) ? value : undefined;
}

function classesNamed(callee: unknown, scan: Scan): Ast[] {
  if (isClass(callee)) return [callee];
  if (!isAst(callee)) return [];
  if (callee.type === "MemberExpression")
    return callee.computed ? [] : (scan.classes.get(nameOf(callee.property) ?? "") ?? []);
  return namesChosen(callee).flatMap((name) => scan.classes.get(name) ?? []);
}

function instanceSlots(cls: Ast, scan: Scan, seen = new Set<Ast>()): Slot[] {
  if (seen.has(cls)) return [];
  seen.add(cls);
  const ctor = constructorOf(cls);
  return [
    slotIn(scan.instances, cls),
    ...(ctor ? ownThis(ctor, scan) : []),
    ...(scan.baseFns.get(cls) ?? []).flatMap((fn) => ownThis(fn, scan)),
    ...classesNamed(cls.superClass, scan).flatMap((one) => instanceSlots(one, scan, seen)),
  ];
}

// With classes on the page, a class or `new` built from what the check cannot tie to one may be any of them. Only a
// name no script declares, and a chain off one with no key a script writes, is the browser's.
function freeRoot(node: unknown, scan: Scan): unknown {
  if (!isAst(node) || node.type !== "MemberExpression" || node.computed) return node;
  return scan.memberKeys.has(nameOf(node.property) ?? "") ? null : freeRoot(node.object, scan);
}

function unfollowed(from: unknown, frames: Frame[], scan: Scan): boolean {
  const root = freeRoot(from, scan);
  if (scan.classes.size === 0 || !isAst(from)) return false;
  return !isNamed(root) || frameOf(String(root.name), frames) !== undefined;
}

function instancePlaces(node: Ast, call: Call, fns: Ast[], frames: Frame[], scan: Scan): Spot[] {
  if (node.type !== "NewExpression") return [];
  const classes = classesNamed(call.callee, scan);
  const guessed = !fns.length || freeRoot(call.callee, scan) === null;
  if (!classes.length && guessed && unfollowed(call.callee, frames, scan)) throw new TooLong();
  return [
    ...classes.flatMap((cls) => instanceSlots(cls, scan)),
    ...fns.flatMap((fn) => ownThis(fn, scan)),
  ].map(whole);
}

function returnedPlaces(node: Ast, frames: Frame[], scan: Scan, seen: Set<Ast>): Spot[] {
  if (seen.size > CHAIN) throw new TooLong();
  const call = effectiveCall(node);
  const fns = fnsNamed(call.callee, call.name, frames, scan);
  const known = call.callee.type !== "MemberExpression" && fns.length > 0;
  return [
    ...instancePlaces(node, call, fns, frames, scan),
    ...methodPlaces(node, { call, known, frames }, scan, seen),
    ...fnsReturned(fns, scan, seen),
  ];
}

const taggedPlaces: Places = (node, frames, scan, seen) => [
  ...fnsReturned(fnsNamed(node.tag as Ast, calledName(node.tag) ?? "", frames, scan), scan, seen),
  ...placesIn((node.quasi as Ast).expressions as unknown[], frames, scan, seen).flatMap(heldBy),
];

const LOGICAL_ASSIGN = new Set(["||=", "&&=", "??="]);

const assigned = (node: Ast): unknown[] =>
  LOGICAL_ASSIGN.has(String(node.operator)) ? [node.left, node.right] : [node.right];

const PLACES: Record<string, Places> = {
  Identifier: (node, frames, scan) => [whole(nameSlot(String(node.name), frames, scan))],
  ThisExpression: (_, frames, scan) => thisSlot(frames, scan).map(whole),
  ClassExpression: (node, _, scan) => [whole(slotIn(scan.statics, node))],
  MemberExpression: (node, frames, scan, seen) => [
    ...globalSlot(node, frames, scan).map(whole),
    ...placesOf(node.object, frames, scan, seen).flatMap((one) => below(one, keyOf(node)) ?? []),
  ],
  ConditionalExpression: (node, ...rest) => placesIn([node.consequent, node.alternate], ...rest),
  LogicalExpression: (node, ...rest) => placesIn([node.left, node.right], ...rest),
  SequenceExpression: (node, ...rest) =>
    placesIn((node.expressions as unknown[]).slice(-1), ...rest),
  AssignmentExpression: (node, ...rest) => placesIn(assigned(node), ...rest),
  ChainExpression: (node, ...rest) => placesIn([node.expression], ...rest),
  AwaitExpression: (node, ...rest) => placesIn([node.argument], ...rest),
  ArrayExpression: (node, ...rest) =>
    (node.elements as unknown[]).flatMap((one) => heldIn(one, ITEM, ...rest)),
  ObjectExpression: propertyHeld,
  CallExpression: returnedPlaces,
  NewExpression: returnedPlaces,
  TaggedTemplateExpression: taggedPlaces,
};

function placesOf(node: unknown, frames: Frame[], scan: Scan, seen = new Set<Ast>()): Spot[] {
  return isData(node) ? (PLACES[node.type]?.(node, frames, scan, seen) ?? []) : [];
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

const HIDDEN: Shown = { shows: false, runs: false };

function mark(kind: Kind, fn: Ast, at: number, scan: Scan, given = HIDDEN): boolean {
  const now = kind.index.get(fn) ?? [];
  if (!now.includes(at)) kind.index.set(fn, [...now, at]);
  const how = kind.fnValues ? given : HIDDEN;
  const key = `${idOf(fn)} ${at} ${how.shows} ${how.runs}`;
  if (kind.marked.has(key)) return false;
  kind.marked.add(key);
  kind.queue.push(() => {
    for (const site of scan.callers.get(fn) ?? [])
      kind.follow(argAt(site, at), site.frames, site.tree, kind, scan, how);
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

interface Trace extends Shown {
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
  AssignmentExpression: assigned,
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

function reachData(value: Ast, trace: Trace): void {
  const parts = PARTS[value.type]?.(value);
  if (parts) for (const one of parts) reach(one, trace);
  else if (!followedRead(value) && uncarried(value)) trace.kind.out.reached.add(value);
}

const shown = (trace: Trace) => trace.kind.fnValues && trace.shows && !trace.runs;

function reachFn(fn: Ast, trace: Trace): void {
  if (shown(trace)) trace.kind.out.reached.add(fn);
  else if (trace.kind.fnValues) returnsOf(fn, trace);
}

function reach(value: unknown, trace: Trace): void {
  if (isFnNode(value)) reachFn(value, trace);
  else if (isData(value)) reachData(value, trace);
}

const flagsOf = (trace: Trace) =>
  trace.kind.fnValues ? `${trace.shows ? "s" : ""}${trace.runs ? "r" : ""}` : "";

const followKey = (own: Ast[], trace: Trace) =>
  `${trace.defs ? "d" : ""}${flagsOf(trace)} ${own.map(idOf).sort().join(" ")}`;

function followed(sources: Source[] | undefined, trace: Trace, past = trace.past): void {
  const seen = sources && (trace.kind.followed.get(sources) ?? new Set<string>());
  if (!sources || !seen) return;
  const own = pastOf(sources, past, seen);
  const key = followKey(own, trace);
  if (seen.has(key)) return;
  trace.kind.followed.set(sources, seen.add(key));
  const next = { ...trace, past: own };
  trace.kind.queue.push(() => {
    for (const one of sources)
      for (const value of one.values) {
        reach(value, next);
        if (!isFnNode(value)) namesInto(value, one.frames, next);
      }
  });
}

/** A callback's parameter is given what the call it is handed to reads. */
function markupParam([fn, at]: [Ast, number], trace: Trace): void {
  const how = { shows: trace.shows, runs: trace.runs };
  const marked = mark(trace.kind, fn, at, trace.scan, how);
  if (marked) followed(trace.scan.callbacks.get(fn), trace);
}

const returnsOf = (fn: Ast, trace: Trace) =>
  followed(
    trace.scan.returns.get(fn),
    { ...trace, runs: false },
    trace.past.includes(fn) ? trace.past : [...trace.past, fn],
  );

const READ_METHODS = new Set(
  "join map flatMap flat filter find findLast slice concat at reduce reduceRight toString values entries get pop shift with toSorted toReversed toSpliced".split(
    " ",
  ),
);

function aliasReads(places: Spot[], trace: Trace): void {
  const { scan, tree } = trace;
  for (const one of places) {
    if (scan.tangled.has(tree)) return;
    const found = scan.aliases.read(one, one.from);
    if (found) followed(found, trace);
    else scan.tangled.add(tree);
  }
}

function fnsShown(fns: Ast[], trace: Trace): void {
  if (shown(trace)) for (const fn of fns) trace.kind.out.reached.add(fn);
}

function markupBound(name: string, frames: Frame[], trace: Trace, all: boolean): void {
  const { scan } = trace;
  if (name === "arguments" && !frameOf(name, frames)) trace.kind.out.opaque.add(trace.tree);
  followed(writesOf(name, frames, scan).get(name), trace);
  if (all) aliasReads([whole(nameSlot(name, frames, scan))], trace);
  const fns = fnsCalled(name, frames, scan);
  if (fns.length && scan.loose.has(name)) scan.tangled.add(trace.tree);
  if (all) fnsShown(fns, trace);
  for (const fn of fns) returnsOf(fn, trace);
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

function markupName(name: string, frames: Frame[], trace: Trace, all = true): void {
  const frame = frameOf(name, frames);
  if (frame && !trace.defs && !trace.past.includes(frame.node))
    markupOwn(name, frame, frames, trace);
  markupBound(name, frames, trace, all);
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
  if (call.callee.type !== "MemberExpression") return;
  const fns = trace.scan.byName.get(call.name) ?? [];
  const many = crowded(fns);
  if (fns.length && (many || trace.scan.looseKeys.has(call.name)))
    trace.scan.tangled.add(trace.tree);
  if (!many) for (const fn of fns) returnsOf(fn, trace);
}

type Read = (node: Ast, frames: Frame[], trace: Trace) => void;
const READS: Record<string, Read> = {
  Identifier: (node, frames, trace) =>
    markupName(String(node.name), frames, trace, !trace.scan.partial.has(node)),
  MemberExpression: (node, frames, trace) => {
    const { scan } = trace;
    for (const slot of globalSlot(node, frames, scan)) followed(slot.map.get(slot.name), trace);
    if (scan.partial.has(node)) return;
    const method = scan.called.has(node) && READ_METHODS.has(keyOf(node));
    const read = method ? { ...trace, runs: false } : trace;
    bounded([trace.tree], scan, () =>
      aliasReads(placesOf(method ? node.object : node, frames, scan), read),
    );
  },
  ThisExpression: (node, frames, trace) => {
    for (const slot of thisSlot(frames, trace.scan)) followed(slot.map.get(slot.name), trace);
    if (!trace.scan.partial.has(node)) aliasReads(thisSlot(frames, trace.scan).map(whole), trace);
  },
  CallExpression: (node, _, trace) => methodReturns(node, trace),
};

const framesIn = (node: Ast, frames: Frame[]) => {
  const names = scopeOf(node);
  return names ? [...frames, frameAt(node, names)] : frames;
};

const partOf = (value: Ast, scan: Scan) => {
  if (value.type === "MemberExpression" && isAst(value.object)) scan.partial.add(value.object);
};

const MORE_CARRIED: Record<string, (node: Ast) => unknown[]> = {
  AssignmentExpression: assigned,
  ChainExpression: (node) => [node.expression],
  AwaitExpression: (node) => [node.argument],
};

const carriedParts = (node: Ast) => (CHOSEN[node.type] ?? MORE_CARRIED[node.type])?.(node) ?? [];

const ranAt = (node: Ast, trace: Trace): Trace =>
  !trace.runs && trace.scan.run.has(node) ? { ...trace, runs: true } : trace;

const childTrace = (value: Ast, child: Ast, trace: Trace): Trace =>
  !trace.runs || carriedParts(value).includes(child) ? trace : { ...trace, runs: false };

function namesInto(value: unknown, frames: Frame[], trace: Trace): void {
  const unread = isAst(value) ? uncarried(value) : null;
  if (!isAst(value) || !unread) return;
  const inner = framesIn(value, frames);
  const here = ranAt(value, trace);
  partOf(value, trace.scan);
  READS[value.type]?.(value, inner, here);
  for (const child of childrenOf(value, [...skipped(value), ...unread]))
    if (value.type === "CallExpression" || !isFunctionNode(child))
      namesInto(child, scopeFor(value, child, frames, inner), childTrace(value, child, here));
}

const markupFrom: Follow = (value, frames, tree, kind, scan, how) => {
  if (value === null) kind.out.opaque.add(tree);
  const trace = { tree, kind, scan, past: [], ...(how ?? { shows: kind.shows, runs: false }) };
  reach(value, trace);
  namesInto(value, frames, trace);
};

function sunkInto(sunk: Sunk, frames: Frame[], scan: Scan, shows: boolean): void {
  for (const value of sunk.values) scan.valued.push({ value, frames, tree: scan.tree, shows });
  for (const value of sunk.receivers) scan.receivers.push({ value, frames, tree: scan.tree });
}

const localCall = (call: Call, frames: Frame[]) =>
  call.callee.type === "Identifier" && frameOf(call.name, frames) !== undefined;

const MADE = new Set([
  "ObjectExpression",
  "ClassExpression",
  "NewExpression",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

const madeAs = (one: Ast, name: string) =>
  isAst(one.id) && one.id.name === name && isAst(one.init) && MADE.has(one.init.type);

const madeConst = (frame: Frame, name: string) =>
  statementsOf(frame.node).some(
    (one) =>
      one.type === "VariableDeclaration" &&
      one.kind === "const" &&
      (one.declarations as Ast[]).some((declared) => madeAs(declared, name)),
  );

function pageObject(callee: Ast, frames: Frame[], scan: Scan): boolean {
  const object = callee.object;
  if (!isAst(object)) return false;
  if (object.type === "ThisExpression") return true;
  if (object.type !== "Identifier") return false;
  const name = String(object.name);
  const frame = frameOf(name, frames);
  if (frame && madeConst(frame, name)) return true;
  return scan.classes.has(name) || (frame?.fns.get(name)?.length ?? 0) > 0;
}

const libraryMayRun = (call: Call, fns: Ast[], frames: Frame[], scan: Scan) =>
  !fns.length ||
  (call.callee.type === "MemberExpression" && !pageObject(call.callee, frames, scan));

const libraryCall = (call: Call, fns: Ast[], frames: Frame[], scan: Scan) =>
  libraryMayRun(call, fns, frames, scan) && !localCall(call, frames) && outside(call);

const handing = (call: Call, fns: Ast[], frames: Frame[], receivers: unknown[]): Handing => ({
  fns,
  args: call.args,
  unknown: call.unknown,
  receivers,
  frames,
  elements: [],
});

const REDUCERS = new Set(["reduce", "reduceRight"]);
const TIMERS = new Set(["setTimeout", "setInterval"]);

const handedFns = (fn: unknown, frames: Frame[], scan: Scan): Ast[] => {
  if (isFnNode(fn)) return [fn];
  return isAst(fn) && fn.type === "Identifier" ? fnsCalled(String(fn.name), frames, scan) : [];
};

/** A callback is handed each element of the call's object, the arguments ahead of it, and what `reduce` or a timer adds. */
function callbacksHanded(call: Call, frames: Frame[], scan: Scan): void {
  const own = call.callee.type === "MemberExpression" ? [call.callee.object] : [];
  call.args.forEach((fn, at) => {
    const fns = handedFns(fn, frames, scan);
    if (!fns.length) return;
    const handsOn = call.unknown || REDUCERS.has(call.name) || TIMERS.has(call.name);
    const after = handsOn ? call.args.slice(at + 1) : [];
    const args = [...call.args.slice(0, at), ...after];
    scan.handing.push({ fns, args, unknown: true, receivers: [], frames, elements: own });
  });
}

const NESTS = new Set(["ObjectExpression", "ArrayExpression"]);

function leafValues(node: unknown): unknown[] {
  if (!isAst(node)) return [];
  const chosen = CHOSEN[node.type];
  if (chosen) return chosen(node).flatMap(leafValues);
  if (node.type === "ArrayExpression") return (node.elements as unknown[]).flatMap(leafValues);
  if (node.type !== "ObjectExpression") return [node];
  return (node.properties as Ast[]).flatMap((one) =>
    one.type === "Property" ? leafValues(one.value) : [],
  );
}

const listOf = (one: unknown): Ast => ({ type: "ArrayExpression", elements: [one] });

function nestedHanded(call: Call, fns: Ast[], frames: Frame[], scan: Scan): void {
  if (fns.length) return;
  call.args.forEach((arg, at) => {
    if (!isAst(arg) || !(NESTS.has(arg.type) || arg.type in CHOSEN)) return;
    const held = leafValues(arg).flatMap((one) => handedFns(one, frames, scan));
    if (!held.length) return;
    const others = call.args.filter((_, k) => k !== at);
    const args = [...others, ...others.map(listOf)];
    scan.handing.push({ fns: held, args, unknown: true, receivers: [], frames, elements: others });
  });
}

const UNNAMED = new Set(
  "CallExpression NewExpression TaggedTemplateExpression MemberExpression ChainExpression AwaitExpression YieldExpression ThisExpression ImportExpression".split(
    " ",
  ),
);

const unnamedValue = (value: unknown): boolean =>
  isAst(value) && (CHOSEN[value.type]?.(value).some(unnamedValue) ?? UNNAMED.has(value.type));

function unnamedName(name: string, frames: Frame[], scan: Scan): boolean {
  const given = writesOf(name, frames, scan).get(name) ?? [];
  if (scan.loose.has(name) || given.some((one) => one.values.some(unnamedValue))) return true;
  return frameOf(name, frames) !== undefined && !fnsCalled(name, frames, scan).length;
}

function unnamedCallee(call: Call, frames: Frame[], scan: Scan): boolean {
  const { callee } = call;
  if (callee.type === "Identifier") return unnamedName(call.name, frames, scan);
  if (callee.type === "MemberExpression")
    return forwards(callee) || (!callee.computed && scan.looseKeys.has(call.name));
  return callee.type !== "Super" && !isFnNode(callee);
}

const ANYWHERE = [ANY, ANY, ANY, ANY];

function writesAnywhere(
  node: Ast,
  given: unknown[],
  frames: Frame[],
  scan: Scan,
  when: () => boolean,
): void {
  const args = given.map(argValue).filter(isData);
  if (!args.length) return;
  const source = { values: [node], frames, plain: false };
  scan.writes.push([
    scan.tree,
    () => {
      if (!when()) return;
      for (const object of placesIn(args, frames, scan, new Set()))
        scan.aliases.write(object, ANYWHERE, source, []);
    },
  ]);
}

// A function no scan follows may write anything into what it is handed: each argument may hold what the call makes.
function unnamedWrites(node: Ast, call: Call, frames: Frame[], scan: Scan): void {
  const given = call.unknown ? (node.arguments as unknown[]) : call.args;
  writesAnywhere(node, given, frames, scan, () => unnamedCallee(call, frames, scan));
}

function paramsHanded(node: Ast, frames: Frame[], scan: Scan): void {
  for (const { at, fn, list, quiet } of paramsOf(node))
    if (isAst(fn) && isData(list)) paramHanded(at, fn, list, frames, scan, quiet);
}

function paramHanded(at: Ast, fn: Ast, list: Ast, frames: Frame[], scan: Scan, quiet: boolean) {
  const fns = handedFns(fn, frames, scan);
  scan.handing.push({ fns, args: [], unknown: true, receivers: [], frames, elements: [list] });
  handedOn(fn, { values: [list], frames, plain: false }, true, frames, scan);
  const call = { callee: fn, name: calledName(fn) ?? "", args: [list], unknown: false };
  if (!quiet && !isFnNode(fn)) unnamedWrites(at, call, frames, scan);
}

const RUNS_ARGS = new Set(
  "forEach map flatMap filter some every find findIndex findLast findLastIndex reduce reduceRight sort toSorted replace replaceAll then catch finally from addEventListener removeEventListener setTimeout setInterval requestAnimationFrame queueMicrotask call add eventCallback".split(
    " ",
  ),
);

function runParts(node: unknown, scan: Scan): void {
  if (!isAst(node)) return;
  scan.run.add(node);
  for (const one of carriedParts(node)) runParts(one, scan);
}

// A page's function is judged by where its parameter goes, so what it is handed is run there, not shown.
function ranBy(call: Call, fns: Ast[], scan: Scan): void {
  runParts(call.callee, scan);
  if (fns.length || RUNS_ARGS.has(call.name)) for (const one of call.args) runParts(one, scan);
}

function onNew(node: Ast, frames: Frame[], scan: Scan): void {
  const call = effectiveCall(node);
  const fns = fnsNamed(call.callee, call.name, frames, scan);
  ranBy(call, fns, scan);
  scan.handing.push(handing(call, fns, frames, []));
  callbacksHanded(call, frames, scan);
  nestedHanded(call, fns, frames, scan);
  unnamedWrites(node, call, frames, scan);
  sunkInto(
    callSinks(call, node.arguments as unknown[], libraryCall(call, fns, frames, scan)),
    frames,
    scan,
    false,
  );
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

const placesGiven = (source: Source, scan: Scan) =>
  source.values.flatMap((one) => placesOf(one, source.frames, scan));

function aliased(target: unknown, source: Source, scan: Scan, each: boolean): void {
  const given = placesGiven(source, scan);
  for (const [leaf, path] of leavesOf(target, each ? [ITEM] : [])) {
    const held = project(given, path);
    if (leaf.type === "Identifier")
      for (const one of held)
        scan.aliases.hold(one, nameSlot(String(leaf.name), source.frames, scan));
    if (leaf.type === "MemberExpression")
      for (const object of placesOf(leaf.object, source.frames, scan))
        scan.aliases.write(object, [keyOf(leaf)], source, held);
  }
}

/** Files a write under its name now, and into every object its target may be once every script is read and what
 * each call returns is known: `named` files it under the name only, `each` gives the target each element. */
function wrote(
  target: unknown,
  values: unknown[],
  frames: Frame[],
  scan: Scan,
  { plain = false, named = false, each = false } = {},
): void {
  const direct = isAst(target) && target.type === "Identifier";
  const source = { values: values.filter(isAst), frames, plain: plain && direct };
  for (const leaf of patternLeaves(target)) {
    const at = landing(leaf, frames, scan);
    if (at) addTo(at[0], at[1], source);
  }
  if (!named) scan.writes.push([scan.tree, () => aliased(target, source, scan, each)]);
}

function intoObject(
  target: unknown,
  frames: Frame[],
  path: string[],
  source: Source,
  scan: Scan,
  each = false,
) {
  const given = placesGiven(source, scan);
  const held = each ? project(given, [ANY]) : given;
  for (const object of placesOf(target, frames, scan))
    scan.aliases.write(object, path, source, held);
}

function wroteInto(
  target: unknown,
  path: string[],
  values: unknown[],
  frames: Frame[],
  scan: Scan,
  each = false,
) {
  const source = { values: values.filter(isAst), frames, plain: false };
  scan.writes.push([scan.tree, () => intoObject(target, frames, path, source, scan, each)]);
}

const tweenKey = (name: string) => !styleSink(name) && !quietCss(name);

function tweenSetting(one: Ast, frames: boolean): [string, unknown][] | null {
  if (one.type !== "Property") return null;
  const name = step(keyName(one));
  const nested = holdsTweenVars(name, one.value, frames)
    ? tweenSets(one.value, framesWithin(name, frames))
    : [];
  if (nested === null || nested.length) return nested;
  return tweenKey(name) ? [] : [[name, one.value]];
}

function tweenSets(vars: unknown, frames = false): [string, unknown][] | null {
  if (!isAst(vars) || vars.type !== "ObjectExpression") return null;
  const sets: [string, unknown][] = [];
  for (const one of vars.properties as Ast[]) {
    const set = tweenSetting(one, frames);
    if (set === null) return null;
    sets.push(...set);
  }
  return sets;
}

interface Tweened {
  target: unknown;
  frames: Frame[];
  tree: Ast;
}

const LIST_COPIES = new Set([
  "slice",
  "filter",
  "concat",
  "flat",
  "toSorted",
  "toReversed",
  "toSpliced",
  "with",
]);

const listCopy = (value: Ast) =>
  value.type === "CallExpression" && LIST_COPIES.has(calledName(value.callee) ?? "");

type Target = [unknown, Frame[], boolean];
type Seen = Set<unknown>;

const KNOWN_RESULTS = new Set([
  "assign",
  "getElementById",
  "querySelector",
  "querySelectorAll",
  "getElementsByClassName",
  "getElementsByTagName",
  "closest",
  "createElement",
  "createElementNS",
]);

const copiedArgs = (call: Ast) =>
  calledName(call.callee) === "concat" ? (call.arguments as unknown[]) : [];

const listShaped = (value: unknown): boolean =>
  isAst(value) &&
  (value.type in CHOSEN ||
    value.type in MORE_CARRIED ||
    [
      "ArrayExpression",
      "Identifier",
      "CallExpression",
      "NewExpression",
      "MemberExpression",
    ].includes(String(value.type)));

function opaqueCall(call: Ast, frames: Frame[], scan: Scan): boolean {
  const callee = call.callee as Ast;
  const name = calledName(callee) ?? "";
  if (call.type === "NewExpression" || callee.type !== "Identifier")
    return !KNOWN_RESULTS.has(name);
  return !fnsNamed(callee, name, frames, scan).length;
}

function unread(value: Ast, frames: Frame[], scan: Scan): boolean {
  if (value.type === "MemberExpression") return Boolean(value.computed);
  if (!isNamed(value)) return false;
  const name = String(value.name);
  return paramAt(name, frames) !== null || !writesOf(name, frames, scan).get(name)?.length;
}

function rootOf(node: unknown): unknown {
  return isAst(node) && node.type === "MemberExpression" ? rootOf(node.object) : node;
}

function libraryRoot(node: unknown, frames: Frame[]): boolean {
  const root = rootOf(node);
  return isNamed(root) && root.name !== "arguments" && globalRoot(root, frames);
}

function opaqueTargets(call: Ast, frames: Frame[]): Target[] {
  const callee = call.callee as Ast;
  const own = callee.type === "MemberExpression" ? [callee.object] : [];
  const handed = [...own, ...(call.arguments as unknown[])].filter(
    (one) => !libraryRoot(one, frames),
  );
  return handed.map((one): Target => [argValue(one), frames, true]);
}

function flattenedTargets(target: unknown, frames: Frame[], scan: Scan, seen: Seen): Target[] {
  const value = argValue(target);
  if (!isAst(value)) return [];
  const called =
    (value.type === "CallExpression" && !listCopy(value)) || value.type === "NewExpression";
  if (!called)
    return [[value, frames, unread(value, frames, scan)], ...listsIn(value, frames, scan, seen)];
  const opaque = opaqueCall(value, frames, scan) ? opaqueTargets(value, frames) : [];
  return [...opaque, ...returnedLists(value, frames, scan, seen)];
}

const innerTargets = (one: unknown, frames: Frame[], scan: Scan, seen: Seen) =>
  listShaped(argValue(one)) ? flattenedTargets(one, frames, scan, seen) : [];

function listsIn(value: Ast, frames: Frame[], scan: Scan, seen: Seen): Target[] {
  const inner = (one: unknown) => innerTargets(one, frames, scan, seen);
  const parts = CHOSEN[value.type] ?? MORE_CARRIED[value.type];
  if (parts) return parts(value).flatMap(inner);
  if (value.type === "ArrayExpression") return (value.elements as unknown[]).flatMap(inner);
  if (listCopy(value)) return [(value.callee as Ast).object, ...copiedArgs(value)].flatMap(inner);
  const name = isNamed(value) ? String(value.name) : null;
  if (name === null || seen.has(name)) return [];
  seen.add(name);
  return (writesOf(name, frames, scan).get(name) ?? []).flatMap((one) =>
    one.values.flatMap((held) => innerTargets(held, one.frames, scan, seen)),
  );
}

function returnedLists(call: Ast, frames: Frame[], scan: Scan, seen: Seen): Target[] {
  const callee = call.callee as Ast;
  const fns = fnsNamed(callee, calledName(callee) ?? "", frames, scan).filter(
    (fn) => !seen.has(fn),
  );
  for (const fn of fns) seen.add(fn);
  return fns.flatMap((fn) =>
    (scan.returns.get(fn) ?? []).flatMap((one) =>
      one.values.flatMap((held) => innerTargets(held, one.frames, scan, seen)),
    ),
  );
}

const tweenTargets = (tween: Tweened, scan: Scan): Target[] => [
  [tween.target, tween.frames, false],
  ...flattenedTargets(tween.target, tween.frames, scan, new Set()),
];

function tweenInto(tween: Tweened, key: string, source: Source, scan: Scan, each = false): void {
  const given = placesGiven(source, scan);
  const held = each ? project(given, [ANY]) : given;
  for (const [target, frames, opaque] of tweenTargets(tween, scan))
    for (const object of placesOf(target, frames, scan)) {
      scan.aliases.write(object, allItems(object.at) ? [...object.at, key] : [key], source, held);
      if (opaque) scan.aliases.writeUnderItems(object, key, source);
    }
}

function tweenSet(tween: Tweened, key: string, value: unknown, from: Frame[], scan: Scan): void {
  const sources = () =>
    isFnNode(value)
      ? (scan.returns.get(value) ?? [])
      : [{ values: [value].filter(isAst), frames: from, plain: false }];
  scan.writes.push([
    tween.tree,
    () => {
      for (const one of sources()) tweenInto(tween, key, one, scan);
    },
  ]);
}

function varsInto(tween: Tweened, vars: unknown, from: Frame[], scan: Scan): void {
  const sets = tweenSets(vars);
  if (sets) for (const [key, value] of sets) tweenSet(tween, key, value, from, scan);
  else {
    const source = { values: [vars].filter(isAst), frames: from, plain: false };
    scan.writes.push([tween.tree, () => tweenInto(tween, ANY, source, scan, true)]);
  }
}

const defaultsKey = (one: Ast) => one.type === "Property" && keyName(one) === "defaults";

function timelineDefaults(vars: unknown): unknown[] {
  const props = isAst(vars) && vars.type === "ObjectExpression" ? (vars.properties as Ast[]) : null;
  if (!props?.every((one) => one.type === "Property" && !one.computed)) return [vars];
  return props.filter(defaultsKey).map((one) => one.value);
}

function defaultsOf(call: Call, frames: Frame[], scan: Scan): void {
  if (call.name !== "timeline" && call.name !== "defaults") return;
  const given = call.unknown ? call.args : call.args.slice(0, 1);
  for (const one of given)
    for (const vars of call.name === "timeline" ? timelineDefaults(one) : [one])
      scan.defaulted.push({ vars, frames });
}

// Every defaults on the page is judged on every tween, not only on its own timeline's: stricter than gsap.
function defaultsInto(scan: Scan): void {
  for (const tween of scan.tweened)
    for (const { vars, frames } of scan.defaulted) varsInto(tween, vars, frames, scan);
}

function tweenWrites(call: Call, frames: Frame[], scan: Scan): void {
  if (call.callee.type !== "MemberExpression") return;
  defaultsOf(call, frames, scan);
  const at = TWEEN_VARS.get(call.name);
  if (!at) return;
  const tween = { target: call.args[0], frames, tree: scan.tree };
  scan.tweened.push(tween);
  const held = call.unknown
    ? call.args.slice(1)
    : settingsAt(call.name, call.args, at).map((k) => call.args[k]);
  for (const vars of held) varsInto(tween, vars, frames, scan);
}

function returned(value: unknown, frames: Frame[], scan: Scan): void {
  const fn = [...frames].reverse().find((one) => isFunctionNode(one.node))?.node;
  if (fn && isAst(value)) addTo(scan.returns, fn, { values: [value], frames, plain: false });
}

/** `gsap.set(el, { … })` and `tl.set(el, { … })` are tweens, not a map's or a typed array's `set`. */
const tweenCall = (call: Call, frames: Frame[]) =>
  call.name === "set" &&
  ((isAst(call.args[1]) && call.args[1].type === "ObjectExpression") ||
    globalRoot(call.callee.object, frames));

function callWrites(call: Call, frames: Frame[], scan: Scan): void {
  tweenWrites(call, frames, scan);
  const into = MUTATORS.get(call.name);
  if (call.callee.type !== "MemberExpression" || !into || tweenCall(call, frames)) return;
  const assign = call.name === "assign";
  const [target, ...values] = assign ? call.args : [call.callee.object, ...call.args];
  if (NAMED_MUTATORS.has(call.name)) wrote(target, values, frames, scan, { named: true });
  wroteInto(target, [into], values, frames, scan, assign);
}

function callbackGiven(fn: Ast, source: Source, scan: Scan): void {
  const sources = scan.callbacks.get(fn) ?? [];
  scan.callbacks.set(fn, sources);
  sources.push(source);
}

const choices = (value: unknown): unknown[] =>
  (isAst(value) ? CHOSEN[value.type]?.(value).flatMap(choices) : undefined) ?? [value];

const HANDS_OWN = new Set([...ITERATES, "then", "replace", "replaceAll", "sort", "toSorted"]);

// One handed by name is given the call's other arguments and, for a list's loop, the list.
function callbacksOf(call: Call, frames: Frame[], scan: Scan): void {
  const all = { values: [call.callee, ...call.args].filter(isData), frames, plain: false };
  const member = call.callee.type === "MemberExpression";
  const own = member && HANDS_OWN.has(call.name) ? [call.callee.object] : [];
  const runs = RUNS_ARGS.has(call.name) || call.name === "delayedCall";
  call.args.forEach((arg, at) => {
    const rest = [...own, ...call.args.filter((_, k) => k !== at)].filter(isData);
    const others = { values: rest, frames, plain: false };
    for (const one of choices(arg))
      if (isFnNode(one)) callbackGiven(one, all, scan);
      else handedOn(one, others, runs, frames, scan);
  });
}

function handedOn(one: unknown, source: Source, runs: boolean, frames: Frame[], scan: Scan): void {
  const fns = handedFns(one, frames, scan);
  for (const fn of fns) callbackGiven(fn, source, scan);
  if (runs && !fns.length && carries(one)) scan.unresolved.push(source);
}

function unresolvedInto(scan: Scan): void {
  const unbound = scan.seen.flatMap(([fn]) => (scan.bound.has(fn) ? [] : [fn]));
  const loose = new Set([...scan.held.flatMap((one) => one.fns), ...unbound]);
  for (const source of scan.unresolved) for (const fn of loose) callbackGiven(fn, source, scan);
}

const QUICK = new Set(["quickSetter", "quickTo"]);

// interpolate with its mutate flag writes each key of its end onto its start; the flag is not read.
function interpolated(node: Ast, call: Call, frames: Frame[], scan: Scan): void {
  if (call.unknown)
    return writesAnywhere(node, node.arguments as unknown[], frames, scan, () => true);
  const [start, end] = call.args;
  wrote(start, [end], frames, scan, { named: true });
  wroteInto(start, [ANY], [end], frames, scan, true);
}

const GLOBAL = {};

function bindingOf(name: string, frames: Frame[]): object {
  const frame = frameOf(name, frames);
  return frame && !shared(frame.node) ? frame : GLOBAL;
}

function nameHeld(node: Ast, frames: Frame[], scan: Scan): void {
  if (scan.called.has(node)) return;
  const name = String(node.name);
  const binding = bindingOf(name, frames);
  scan.heldNames.set(binding, (scan.heldNames.get(binding) ?? new Set()).add(name));
}

function setterBound(node: Ast, frames: Frame[], scan: Scan): void {
  const id = node.id;
  if (isNamed(id) && isAst(node.init))
    scan.boundTo.set(node.init, [String(id.name), bindingOf(String(id.name), frames)]);
}

const callsName = (site: Site, [name, binding]: [string, object]) =>
  isNamed(site.call.callee) && site.call.name === name && bindingOf(name, site.frames) === binding;

// A setter held other than by one name or a call at once may be given anything: the call that made it stands for that.
function setterGiven(node: Ast, frames: Frame[], scan: Scan): Source[] {
  const bound = scan.boundTo.get(node);
  const sites = scan.sites.filter(
    (site) => site.call.callee === node || (bound !== undefined && callsName(site, bound)),
  );
  const held = bound ? scan.heldNames.get(bound[1])?.has(bound[0]) : !sites.length;
  const unknown = { values: [node], frames, plain: false };
  return [
    ...(held ? [unknown] : []),
    ...sites.map((site) =>
      site.call.unknown
        ? unknown
        : { values: site.call.args.map(argValue).filter(isAst), frames: site.frames, plain: false },
    ),
  ];
}

function quickWrites(node: Ast, call: Call, frames: Frame[], scan: Scan): void {
  if (call.unknown)
    return writesAnywhere(node, node.arguments as unknown[], frames, scan, () => true);
  const key = step(literalKey(call.args[1]));
  scan.writes.push([
    scan.tree,
    () => {
      for (const source of setterGiven(node, frames, scan))
        for (const path of [[key], [ITEM, key]])
          intoObject(call.args[0], frames, path, source, scan);
    },
  ]);
}

function helperWrites(node: Ast, call: Call, fns: Ast[], frames: Frame[], scan: Scan): void {
  if (call.callee.type !== "MemberExpression" || !libraryMayRun(call, fns, frames, scan)) return;
  if (call.name === "interpolate") interpolated(node, call, frames, scan);
  if (QUICK.has(call.name)) quickWrites(node, call, frames, scan);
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

const FORWARDED = new Set(["call", "apply", "bind"]);

/** The `this` a call gives: the first argument of `call`, `apply` or `bind`, else the method's object. */
function receiversOf(node: Ast, call: Call): unknown[] {
  const callee = node.callee as Ast;
  if (callee.type === "MemberExpression" && FORWARDED.has(calledName(callee) ?? ""))
    return (node.arguments as unknown[]).slice(0, 1);
  return call.callee.type === "MemberExpression" ? [call.callee.object] : [];
}

function boundInto(node: Ast, frames: Frame[], scan: Scan): void {
  const callee = node.callee as Ast;
  const fn = callee.object;
  if (callee.type !== "MemberExpression" || calledName(callee) !== "bind" || !isAst(fn)) return;
  const args = node.arguments as unknown[];
  const fns = fnsNamed(fn, calledName(fn) ?? "", frames, scan);
  runParts(fn, scan);
  const unknown = args.some((one) => isAst(one) && one.type === "SpreadElement");
  scan.handing.push({
    fns,
    args: args.slice(1),
    unknown,
    receivers: args.slice(0, 1),
    frames,
    elements: [],
  });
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
  runParts(node.callee, scan);
  ranBy(call, site.fns, scan);
  scan.handing.push(handing(call, site.fns, frames, receiversOf(node, call)));
  callbacksHanded(call, frames, scan);
  nestedHanded(call, site.fns, frames, scan);
  unnamedWrites(node, call, frames, scan);
  paramsHanded(node, frames, scan);
  boundInto(node, frames, scan);
  if (!crowded(site.fns)) for (const fn of site.fns) addTo(scan.callers, fn, site);
  tagSink(call, frames, scan);
  if (call.callee.type === "MemberExpression")
    keyedInto(call.callee, "property", frames, scan, (texts) => markupArgs(call, texts));
  callWrites(call, frames, scan);
  helperWrites(node, call, site.fns, frames, scan);
  callbacksOf(call, frames, scan);
  constArgs(call, frames, scan);
  const library = libraryCall(call, site.fns, frames, scan);
  const shows = ATTR_CALLS.has(call.name);
  sunkInto(callSinks(call, node.arguments as unknown[], library), frames, scan, shows);
  listSinks(call, frames, scan);
}

function onTagged(node: Ast, frames: Frame[], scan: Scan): void {
  const quasi = node.quasi as Ast;
  const tag = node.tag as Ast;
  const name = calledName(tag) ?? "";
  const args = [quasi, ...(quasi.expressions as unknown[])];
  const call: Call = { callee: tag, name, args, unknown: false };
  const fns = fnsNamed(tag, name, frames, scan);
  ranBy(call, fns, scan);
  scan.handing.push(handing(call, fns, frames, []));
  unnamedWrites(node, call, frames, scan);
}

function markupTarget(target: unknown, value: unknown, frames: Frame[], scan: Scan): void {
  for (const leaf of patternLeaves(target))
    if (leaf.type === "MemberExpression")
      keyedInto(leaf, "property", frames, scan, markupValue(value));
}

function onAssign(node: Ast, frames: Frame[], scan: Scan): void {
  const left = node.left as Ast;
  if (left.type === "MemberExpression") nameGiven(propertyName(left), node.right, frames, scan);
  scan.called.add(left);
  namedFrom(left, node.right, frames, scan);
  wrote(left, [node.right], frames, scan, { plain: node.operator === "=" });
  markupTarget(left, node.right, frames, scan);
  sunkInto(writeSinks(left, node.right), frames, scan, true);
}

const onKey = (node: Ast, frames: Frame[], scan: Scan) =>
  keyedInto(node, "key", frames, scan, markupValue(node.value));

const loopTarget = (left: Ast) =>
  left.type === "VariableDeclaration" ? (left.declarations as Ast[])[0]?.id : left;

function heldInto(node: Ast, fns: Ast[], scan: Scan): void {
  if (!scan.called.has(node) && fns.length) scan.held.push({ fns, tree: scan.tree });
}

function readAs(node: Ast, name: string, scan: Scan): void {
  if (scan.called.has(node)) return;
  if (CREATES.has(name)) scan.tags.out.opaque.add(scan.tree);
  scan.held.push({ fns: liveNamed(name, scan), tree: scan.tree });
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
  const keys = node.type === "ForInStatement";
  wrote(loopTarget(node.left as Ast), [node.right], frames, scan, { named: keys, each: !keys });
  markupTarget(node.left, node.right, frames, scan);
  sunkInto(writeSinks(loopTarget(node.left as Ast), node.right), frames, scan, true);
}

const onArrow: Visit = (node, frames, scan) => {
  seenFn(node, frames, scan);
  if (node.expression) returned(node.body, frames, scan);
};

const CHOSEN: Record<string, (node: Ast) => unknown[]> = {
  ConditionalExpression: (node) => [node.consequent, node.alternate],
  LogicalExpression: (node) => [node.left, node.right],
  SequenceExpression: (node) => (node.expressions as unknown[]).slice(-1),
};

function namesChosen(value: unknown): string[] {
  if (!isAst(value)) return [];
  if (value.type === "Identifier") return [String(value.name)];
  return CHOSEN[value.type]?.(value).flatMap(namesChosen) ?? [];
}

/** A name given another name's value holds that name's functions, in the scope that binds it. */
function namedFrom(target: unknown, value: unknown, frames: Frame[], scan: Scan): void {
  if (!isAst(target) || target.type !== "Identifier") return;
  const name = String(target.name);
  const frame = frameOf(name, frames);
  const into = frame && !shared(frame.node) ? frame.fns : scan.assigned;
  for (const one of namesChosen(value))
    for (const fn of fnsCalled(one, frames, scan)) addTo(into, name, fn);
}

function nameGiven(key: string, value: unknown, frames: Frame[], scan: Scan): void {
  if (key && isNamed(value)) scan.keyNames.push({ key, name: String(value.name), frames });
}

const keyGiven = (node: Ast, frames: Frame[], scan: Scan) =>
  nameGiven(...keyed(node), frames, scan);

function onObject(node: Ast, frames: Frame[], scan: Scan): void {
  paramsHanded(node, frames, scan);
  for (const one of node.properties as Ast[])
    if (one.type === "Property") keyGiven(one, frames, scan);
}

function onClass(node: Ast, frames: Frame[], scan: Scan): void {
  for (const one of (node.body as Ast).body as Ast[]) scan.memberClass.set(one, node);
  const own = slotIn(scan.statics, node);
  const name = node.type === "ClassDeclaration" ? nameOf(node.id) : null;
  if (name) scan.aliases.hold(whole(own), nameSlot(name, frames, scan));
  const base = node.superClass;
  const fns = isNamed(base) ? fnsCalled(String(base.name), frames, scan) : [];
  scan.baseFns.set(node, fns);
  scan.writes.push([
    scan.tree,
    () => {
      const bases = classesNamed(base, scan);
      if (!bases.length && !fns.length && unfollowed(base, frames, scan)) throw new TooLong();
      for (const base of bases) scan.aliases.hold(whole(slotIn(scan.statics, base)), own);
    },
  ]);
}

function getterGiven(node: Ast, scan: Scan): void {
  const [slot] = classSlot(node, scan);
  if (!slot || node.kind !== "get" || !isAst(node.value)) return;
  const [fn, key] = [node.value, step(keyName(node))];
  scan.writes.push([
    scan.tree,
    () => {
      for (const one of scan.returns.get(fn) ?? [])
        scan.aliases.write(whole(slot), [key], one, placesGiven(one, scan));
    },
  ]);
}

function fieldGiven(node: Ast, frames: Frame[], scan: Scan): void {
  keyGiven(node, frames, scan);
  const [slot] = classSlot(node, scan);
  if (!slot || !isAst(node.value)) return;
  const source = { values: [node.value], frames, plain: false };
  const key = step(keyName(node));
  scan.writes.push([
    scan.tree,
    () => scan.aliases.write(whole(slot), [key], source, placesGiven(source, scan)),
  ]);
}

const VISITS: Record<string, Visit> = {
  CallExpression: onCall,
  NewExpression: onNew,
  Identifier: (node, frames, scan) => {
    heldInto(node, fnsNamed(node, String(node.name), frames, scan), scan);
    nameHeld(node, frames, scan);
  },
  MemberExpression: (node, _, scan) => onProperty(node, scan),
  ObjectPattern: (node, _, scan) => onPattern(node, scan),
  AssignmentExpression: onAssign,
  VariableDeclarator: (node, frames, scan) => {
    setterBound(node, frames, scan);
    namedFrom(node.id, node.init, frames, scan);
    wrote(node.id, [node.init], frames, scan, { plain: true });
  },
  ReturnStatement: (node, frames, scan) => returned(node.argument, frames, scan),
  YieldExpression: (node, frames, scan) => returned(node.argument, frames, scan),
  TaggedTemplateExpression: onTagged,
  ForOfStatement: onLoop,
  ForInStatement: (node, frames, scan) => {
    onLoop(node, frames, scan);
    listInto(node.right, frames, scan);
  },
  Property: onKey,
  ObjectExpression: onObject,
  PropertyDefinition: fieldGiven,
  MethodDefinition: (node, _, scan) => getterGiven(node, scan),
  ClassDeclaration: onClass,
  ClassExpression: onClass,
  // A name bound with a default may hold what the default is, as well as what it is given.
  AssignmentPattern: (node, frames, scan) => wrote(node.left, [node.right], frames, scan),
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

const scopeAt = (node: Ast) =>
  scopeOf(node) ?? (node.type === "PropertyDefinition" ? new Set<string>() : null);

function walk(node: Ast, frames: Frame[], scan: Scan): void {
  const names = scopeAt(node);
  const frame = names ? frameAt(node, names, functionsOf(node), constsOf(node)) : null;
  const inner = frame ? [...frames, frame] : frames;
  if (frame && isFunctionNode(node)) scan.fnFrames.set(node, frame);
  if (isFunctionNode(node)) scan.treeOf.set(node, scan.tree);
  VISITS[node.type]?.(node, inner, scan);
  for (const child of childrenOf(node, skipped(node)))
    walk(child, scopeFor(node, child, frames, inner), scan);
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

const CARRIERS = new Set(
  "Identifier MemberExpression CallExpression ConditionalExpression LogicalExpression SequenceExpression AwaitExpression AssignmentExpression ChainExpression".split(
    " ",
  ),
);

const carries = (value: unknown) => isAst(value) && CARRIERS.has(value.type);

function plainInto(name: string, value: unknown, scan: Scan): void {
  if (isFnValue(value)) addTo(scan.assigned, name, value as Ast);
  else if (carries(value)) scan.loose.add(name);
}

function looseInto(target: Ast, scan: Scan): void {
  for (const [leaf] of leavesOf(target))
    if (leaf.type === "MemberExpression") scan.looseKeys.add(propertyName(leaf));
    else if (leaf.type === "Identifier") scan.loose.add(String(leaf.name));
}

function assignedInto(target: unknown, value: unknown, scan: Scan): void {
  if (!isAst(target)) return;
  if (target.type === "Identifier") plainInto(String(target.name), value, scan);
  else if (target.type !== "MemberExpression" || (carries(value) && !isNamed(value)))
    looseInto(target, scan);
}

const LOOPS = new Set(["ForOfStatement", "ForInStatement"]);

function namesGiven(node: Ast, scan: Scan): void {
  if (node.type === "AssignmentExpression") assignedInto(node.left, node.right, scan);
  if (LOOPS.has(node.type) && isAst(node.left) && node.left.type !== "VariableDeclaration")
    looseInto(node.left, scan);
}

const KEYS = new Set(["Property", "PropertyDefinition", "MethodDefinition"]);

// A key given a call's result, a member or a getter may hold a function no scan follows to it.
function keyedLoose(node: Ast, [name, value]: [string, unknown], scan: Scan): void {
  if (KEYS.has(node.type) && name && (node.kind === "get" || (carries(value) && !isNamed(value))))
    scan.looseKeys.add(name);
}

const CLASS_NAMING: Record<string, (node: Ast) => [string, unknown]> = {
  ...NAMING,
  ClassDeclaration: (node) => [nameOf(node.id) ?? "", node],
  ClassExpression: (node) => [nameOf(node.id) ?? "", node],
  VariableDeclarator: (node) => [nameOf(node.id) ?? "", node.init],
};

function classNamed(node: Ast, scan: Scan): void {
  const [name, value] = CLASS_NAMING[node.type]?.(node) ?? ["", null];
  if (name && isClass(value)) addTo(scan.classes, name, value);
}

const WRITTEN = new Set(["AssignmentExpression", "ForOfStatement", "ForInStatement"]);

function collectNames(node: Ast, scan: Scan): void {
  classNamed(node, scan);
  const left = WRITTEN.has(node.type) ? node.left : null;
  for (const [one] of leavesOf(left))
    if (one.type === "MemberExpression" && !one.computed) scan.memberKeys.add(propertyName(one));
  const naming = NAMING[node.type]?.(node);
  if (naming) nameFunction(...naming, scan);
  if (naming) keyedLoose(node, naming, scan);
  namesGiven(node, scan);
  for (const child of childrenOf(node)) collectNames(child, scan);
}

// A key given a name holds what a call by that name runs; it is loose where no function, or not only those, is found.
function keysNamed(scan: Scan): void {
  const sites = new Map<Ast[], Site[]>();
  for (const site of scan.sites) addTo(sites, site.fns, site);
  for (const { key, name, frames } of scan.keyNames) {
    const fns = fnsCalled(name, frames, scan);
    if (!fns.length || unnamedName(name, frames, scan)) scan.looseKeys.add(key);
    for (const fn of fns) keyFn(key, fn, sites, scan);
  }
}

function keyFn(key: string, fn: Ast, sites: Map<Ast[], Site[]>, scan: Scan): void {
  const fns = liveNamed(key, scan);
  if (fns.includes(fn)) return;
  nameFunction(key, fn, scan);
  if (!crowded(fns)) for (const site of sites.get(fns) ?? []) addTo(scan.callers, fn, site);
}

/** Top-level classic declarations are the window's, so every script can call them by name. */
function namesOf(trees: Ast[], scan: Scan): void {
  for (const tree of trees) {
    collectNames(tree, scan);
    if (tree.sourceType === "module") continue;
    for (const [name, fn] of lifted(tree, [])) nameFunction(name, fn, scan);
  }
}

const givenAt = (hand: Handing, param: unknown, at: number) => {
  if (hand.unknown) return hand.args;
  return isAst(param) && param.type === "RestElement" ? hand.args.slice(at) : [hand.args[at]];
};

function handedTo(fn: Ast, hand: Handing, scan: Scan): void {
  const frame = scan.fnFrames.get(fn);
  if (!frame) return;
  const own = (name: string): Slot => ({ map: frame.writes, name });
  const placed = (values: unknown[]) => values.flatMap((one) => placesOf(one, hand.frames, scan));
  const elements = project(placed(hand.elements), [ITEM]);
  (fn.params as unknown[]).forEach((param, at) => {
    const given = [...placed(givenAt(hand, param, at)), ...elements];
    for (const [leaf, path] of leavesOf(param))
      if (leaf.type === "Identifier")
        for (const one of project(given, path)) scan.aliases.hold(one, own(String(leaf.name)));
  });
  for (const one of [...placed(hand.args), ...elements])
    scan.aliases.hold(one, own("arguments"), [ITEM]);
  for (const one of placed(hand.receivers)) scan.aliases.hold(one, own("this"));
  const receivers = hand.receivers.filter(isData);
  if (receivers.length)
    addTo(frame.writes, "this", { values: receivers, frames: hand.frames, plain: false });
}

// A call that may run too many functions is not followed into them: its script and theirs are judged whole.
function crowdedHand(hand: Handing, done: Set<Ast[]>, scan: Scan): boolean {
  if (!crowded(hand.fns)) return false;
  scan.tangled.add(hand.frames[0]?.node ?? scan.tree);
  if (!done.has(hand.fns)) for (const fn of hand.fns) tangledAt(scan.treeOf.get(fn), scan);
  done.add(hand.fns);
  return true;
}

function tangledAt(tree: Ast | undefined, scan: Scan): void {
  if (tree) scan.tangled.add(tree);
}

function handingInto(scan: Scan): void {
  const done = new Set<Ast[]>();
  for (const hand of scan.handing)
    if (!crowdedHand(hand, done, scan))
      bounded(
        [hand.frames[0]?.node ?? scan.tree, ...hand.fns.map((fn) => scan.treeOf.get(fn))],
        scan,
        () => {
          for (const fn of hand.fns) handedTo(fn, hand, scan);
        },
      );
}

function follow(kind: Kind): void {
  for (let next = kind.queue.pop(); next; next = kind.queue.pop()) next();
}

function calleesInto(kind: Kind, scan: Scan): void {
  for (const site of scan.sites) {
    if (crowded(site.fns)) continue;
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

const kindOf = (follow: Follow, unnamed: boolean, fnValues = false): Kind => ({
  index: new Map(),
  queue: [],
  hidden: [],
  followed: new WeakMap(),
  marked: new Set(),
  shows: fnValues,
  fnValues,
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
  const sites = scan.sites.filter((site) => !done.has(site) && !crowded(site.fns) && wide(site));
  for (const site of sites) {
    done.add(site);
    for (const arg of site.call.args) kind.follow(arg, site.frames, site.tree, kind, scan);
  }
  return sites.length > 0;
}

function valuesInto(scan: Scan): void {
  const kind = scan.values;
  for (const one of scan.valued)
    markupFrom(one.value, one.frames, one.tree, kind, scan, {
      shows: one.shows !== false,
      runs: false,
    });
  for (const one of scan.receivers) {
    const trace = { tree: one.tree, kind, scan, past: [], defs: true, ...HIDDEN };
    reach(one.value, trace);
    namesInto(one.value, one.frames, trace);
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
    heldNames: new Map(),
    boundTo: new WeakMap(),
    unresolved: [],
    consts: new WeakMap(),
    tags: kindOf(tagFrom, true),
    markup: kindOf(markupFrom, false, true),
    values: kindOf(markupFrom, false, true),
    valued: [],
    receivers: [],
    lists: kindOf(markupFrom, false),
    listSinks: [],
    assigned: new Map(),
    loose: new Set(),
    looseKeys: new Set(),
    keyNames: [],
    treeOf: new WeakMap(),
    fnFrames: new WeakMap(),
    aliases: new Aliases(),
    partial: new WeakSet(),
    tangled: new WeakSet(),
    handing: [],
    tweened: [],
    defaulted: [],
    writes: [],
    run: new WeakSet(),
    classes: new Map(),
    instances: new WeakMap(),
    statics: new WeakMap(),
    memberClass: new WeakMap(),
    baseFns: new WeakMap(),
    memberKeys: new Set(),
  };
  namesOf(trees, scan);
  for (const tree of trees) {
    scan.tree = tree;
    walk(tree, [], scan);
  }
  keysNamed(scan);
  defaultsInto(scan);
  for (const [tree, write] of scan.writes) bounded([tree], scan, write);
  handingInto(scan);
  unresolvedInto(scan);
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
    tangled: scan.tangled,
  };
}
