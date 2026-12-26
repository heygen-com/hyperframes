// A form is counted by its text, and the same text where its names stand for other values would pass as the page's
// own. Each name gets a label from how it is given values: its declaration, every write to it, and for a parameter
// every call that passes it one. Words and numbers are left out of a label, except, where a name's value is read as a
// key, words a lookup could use to reach what the check refuses, so an edit that changes only them keeps every label.
import { createHash } from "node:crypto";
import { addTo } from "./editAliases.js";
import {
  calleeName,
  FANOUT,
  ITERATES,
  keyLeaves,
  keyObjects,
  paramsOf,
  readAsKey,
  type Settings,
  spreadOf,
  valueLeaves,
  writtenAt,
} from "./editFlows.js";
import {
  type Ast,
  childrenOf,
  effectiveCall,
  forwards,
  isAst,
  isFunctionBody,
  liftedOut,
  nameOf,
  patternLeaves,
  scopeOf,
} from "./editScope.js";

interface Binding {
  name: string;
  scope: Ast | null;
  tree: number;
  sources: Source[];
  uses: Ast[];
  label: string;
}

interface Source {
  how: string;
  nodes: unknown[];
  site?: Ast;
  sites?: Set<Ast>;
  mask?: Ast;
  link?: Binding;
  maybe?: boolean;
}

interface Write {
  binding: Binding;
  source: Source;
}

interface Heap {
  binding: Binding;
  names: Binding[];
  read: boolean;
  writes: Source[];
  listed: boolean;
  opened: boolean;
  handed: Set<Heap>;
}

interface Spot {
  start: number;
  binding: Binding;
}

/** A call, or a named callback handed to a list's loop, with what each parameter is given. */
interface Site {
  callee: Ast;
  args: unknown[];
  node: Ast;
  /** Whether a callee nothing names leaves the arguments alone: it may be a method that only shares the name. */
  quiet?: boolean;
}

interface Page {
  refs: WeakMap<Ast, Binding>;
  parents: WeakMap<Ast, Ast | null>;
  trees: WeakMap<Ast, number>;
  locals: WeakMap<Ast, Map<string, Binding>>;
  globals: Map<string, Binding>;
  all: Binding[];
  nodes: Ast[];
  spots: Spot[][];
  kept: Kept;
  aliases: [Binding, Binding][];
  writes: Write[];
  keyed: Set<Binding>;
  results: Map<object, Binding>;
  settings: Settings;
  lifted: WeakMap<Ast, Binding>;
  calls: Site[];
  instances: WeakSet<Binding>;
}

type Kept = (word: string) => boolean;
type Change = [unknown, unknown[], string];

interface Frame {
  node: Ast;
  names: Set<string>;
}

const WINDOWS = new Set(["window", "self", "globalThis", "top", "parent", "frames"]);
const MUTATORS = new Set(["push", "unshift", "splice", "fill", "copyWithin"]);

const isName = (node: unknown): node is Ast => isAst(node) && node.type === "Identifier";
const isCall = (node: unknown): node is Ast =>
  isAst(node) && (node.type === "CallExpression" || node.type === "NewExpression");
const isFunctionLike = (node: Ast) =>
  node.type === "FunctionDeclaration" || node.type.endsWith("FunctionExpression");

const blank = (name: string, scope: Ast | null, tree: number): Binding => ({
  name,
  scope,
  tree,
  sources: [],
  uses: [],
  label: "",
});

function bindingIn(page: Page, scope: Ast | null, name: string, tree: number): Binding {
  const names = scope ? (page.locals.get(scope) ?? new Map<string, Binding>()) : page.globals;
  if (scope) page.locals.set(scope, names);
  let found = names.get(name);
  if (!found) {
    found = blank(name, scope, scope ? tree : -1);
    names.set(name, found);
    page.all.push(found);
  }
  return found;
}

/** What calling a function, or the function a name holds, gives back. */
function resultOf(page: Page, of: object): Binding {
  const found = page.results.get(of) ?? blank("", null, -1);
  page.results.set(of, found);
  return found;
}

// A function's `arguments` is its own; an arrow reads the one around it.
const holdsArguments = (node: Ast, name: string) =>
  name === "arguments" &&
  (node.type === "FunctionDeclaration" || node.type === "FunctionExpression");

function resolve(page: Page, name: string, frames: Frame[], tree: number): Binding {
  for (let k = frames.length - 1; k >= 0; k -= 1) {
    const frame = frames[k] as Frame;
    if (frame.names.has(name) || holdsArguments(frame.node, name))
      return bindingIn(page, frame.node, name, tree);
  }
  return bindingIn(page, null, name, tree);
}

const keyed = (node: Ast) => (node.computed ? [] : ["key"]);
const NOT_NAMES: Record<string, (node: Ast) => string[]> = {
  MemberExpression: (node) => (node.computed ? [] : ["property"]),
  Property: keyed,
  PropertyDefinition: keyed,
  MethodDefinition: keyed,
  LabeledStatement: () => ["label"],
  BreakStatement: () => ["label"],
  ContinueStatement: () => ["label"],
  MetaProperty: () => ["meta", "property"],
  ImportSpecifier: () => ["imported"],
  ExportSpecifier: () => ["exported"],
  ExportAllDeclaration: () => ["exported"],
};

const identifiers = (pattern: unknown) => patternLeaves(pattern).filter(isName);

function visitName(page: Page, node: Ast, frames: Frame[], tree: number, key: boolean): void {
  const binding = resolve(page, String(node.name), frames, tree);
  page.refs.set(node, binding);
  binding.uses.push(node);
  page.spots[tree]?.push({ start: Number(node.start), binding: spotOf(page, node, binding) });
  if (key) page.keyed.add(binding);
}

// In `window.x` or a property defined on the window by name, a form reads the global `x`: that is the label it carries.
function spotOf(page: Page, node: Ast, binding: Binding): Binding {
  const parent = page.parents.get(node) ?? null;
  const global =
    parent && parent.object === node ? globalAt(page, parent) : definedThrough(page, node);
  return global ?? binding;
}

// A list's or a string's length is a number whatever its words are.
const isLength = (node: Ast) =>
  node.type === "MemberExpression" && !node.computed && nameOf(node.property) === "length";
const keyBelow = (node: Ast, child: Ast, key: boolean) =>
  (key && !isLength(node)) || readAsKey(node, child);

function framesIn(node: Ast, frames: Frame[]): Frame[] {
  const own = scopeOf(node);
  // A classic script's top-level let and const are shared with every other script on the page.
  const shared = node.type === "Program" && node.sourceType !== "module";
  return own && !shared ? [...frames, { node, names: own }] : frames;
}

const holdsVars = (node: Ast) => isFunctionBody(node) || node.type === "Program";

// A sloppy block's function is copied, when its block runs, to the name its function or script declares.
function liftedTo(page: Page, node: Ast, frames: Frame[], tree: number): void {
  if (node.type !== "FunctionDeclaration" || !liftedOut(node)) return;
  let at = frames.length - 1;
  while (at >= 0 && !holdsVars((frames[at] as Frame).node)) at -= 1;
  page.lifted.set(node, resolve(page, nameOf(node.id) ?? "", frames.slice(0, at + 1), tree));
}

function visit(
  page: Page,
  node: Ast,
  frames: Frame[],
  parent: Ast | null,
  tree: number,
  key: boolean,
): void {
  page.parents.set(node, parent);
  page.trees.set(node, tree);
  if (node.type === "Identifier") return visitName(page, node, frames, tree, key);
  liftedTo(page, node, frames, tree);
  const inner = framesIn(node, frames);
  // A switch's cases declare names for the cases only: its discriminant is read in the scope around it.
  for (const child of childrenOf(node, NOT_NAMES[node.type]?.(node) ?? []))
    visit(
      page,
      child,
      child === node.discriminant ? frames : inner,
      node,
      tree,
      keyBelow(node, child, key),
    );
  page.nodes.push(node);
}

interface Context {
  how: string;
  nodes: unknown[];
  mask?: Ast;
  args?: unknown[];
  others?: unknown[];
}

function argumentsAt(context: Context, at: number): unknown[] {
  if (!context.args) return context.nodes;
  const spread = context.args.some((one) => isAst(one) && one.type === "SpreadElement");
  return spread ? context.args : [context.args[at] ?? null];
}

const NESTS = new Set([
  "Property",
  "ObjectExpression",
  "ArrayExpression",
  "ConditionalExpression",
  "LogicalExpression",
  "SequenceExpression",
]);

// A function written into a call's arguments, at any depth of an object or list there, is run by what was called.
function handedAt(page: Page, fn: Ast): [Ast, Ast] | null {
  let [at, up] = [fn, page.parents.get(fn) ?? null];
  while (up && NESTS.has(up.type)) [at, up] = [up, page.parents.get(up) ?? null];
  return isCall(up) && (up.arguments as unknown[]).includes(at) ? [up, at] : null;
}

// A parameter is labelled where its function is written: the call it runs in or is handed to there. A call by name
// elsewhere hands values the checks judge where they are used, so a new call to a page's helper keeps its labels.
function contextsOf(page: Page, fn: Ast): Context[] {
  const holder = page.parents.get(fn) ?? null;
  if (isCall(holder) && holder.callee === fn)
    return [{ how: "run", nodes: [], args: holder.arguments as unknown[] }];
  const handed = handedAt(page, fn);
  if (!handed) return [{ how: "declared", nodes: [] }];
  const [call, arg] = handed;
  const others = (call.arguments as unknown[]).filter((one) => one !== arg);
  return [{ how: "handed", nodes: [call], mask: fn, others }];
}

const stepOf = (up: Ast, at: Ast): string => {
  if (up.type === "ArrayPattern") return String((up.elements as unknown[]).indexOf(at));
  return up.type === "Property" && !up.computed ? (nameOf(up.key) ?? "") : up.type.charAt(0);
};

function placeOf(page: Page, site: Ast, pattern: unknown): string {
  const steps: string[] = [];
  let [at, up] = [site, page.parents.get(site) ?? null];
  while (at !== pattern && up) {
    steps.push(stepOf(up, at));
    [at, up] = [up, page.parents.get(up) ?? null];
  }
  return steps.reverse().join(".");
}

// The names a pattern binds share one label for the pattern and its value, each with its own place in it, so a long
// destructuring is shaped once.
function given(page: Page, pattern: unknown, how: string, nodes: unknown[], mask?: Ast): void {
  const leaves = identifiers(pattern);
  const sites = new Set(leaves);
  if (leaves.length < 2) {
    for (const site of leaves)
      page.refs.get(site)?.sources.push({ how, nodes: [pattern, ...nodes], site, sites, mask });
    return;
  }
  const whole = blank("", null, -1);
  page.all.push(whole);
  whole.sources.push({ how, nodes: [pattern, ...nodes], sites, mask });
  for (const site of leaves)
    page.refs
      .get(site)
      ?.sources.push({ how: `${how} ${placeOf(page, site, pattern)}`, nodes: [], link: whole });
}

const INDEX: Context = { how: "index", nodes: [] };

// A list's own loop hands its callback a counted index, whatever the list holds.
function indexAt(page: Page, fn: Ast): number {
  const call = page.parents.get(fn);
  if (!isCall(call) || (call.arguments as unknown[])[0] !== fn) return -1;
  const name = calleeName(call);
  if (!ITERATES.has(name)) return -1;
  return name.startsWith("reduce") ? 2 : 1;
}

function parameters(page: Page, fn: Ast): void {
  const params = fn.params as unknown[];
  if (!params.length) return;
  const [contexts, index] = [contextsOf(page, fn), indexAt(page, fn)];
  params.forEach((param, at) => {
    for (const context of at === index ? [INDEX] : contexts) {
      const args = argumentsAt(context, at);
      given(page, param, `parameter ${at} ${context.how}`, args, context.mask ?? fn);
      for (const arg of context.args ? args : (context.others ?? [])) linked(page, param, arg);
    }
  });
}

function sourced(page: Page, binding: Binding | undefined, node: Ast, how: string): void {
  if (!binding) return;
  binding.sources.push({ how, nodes: [node], site: node.id as Ast });
  page.aliases.push([resultOf(page, binding), resultOf(page, node)]);
}

const named = (page: Page, node: Ast, how: string) =>
  sourced(page, isName(node.id) ? page.refs.get(node.id) : undefined, node, how);

function declaredFunction(page: Page, node: Ast): void {
  named(page, node, "function");
  sourced(page, page.lifted.get(node), node, "lifted function");
}

const isWindow = (page: Page, node: unknown): boolean =>
  isName(node) && WINDOWS.has(String(node.name)) && !page.refs.get(node)?.scope;

const stringOf = (node: unknown): string | null =>
  isAst(node) && typeof node.value === "string" ? node.value : null;

// `window.x` and `window["x"]` are the global `x` a bare `x` the scripts never declare reads.
function globalAt(page: Page, node: Ast): Binding | null {
  if (node.type !== "MemberExpression") return null;
  const name = node.computed ? stringOf(node.property) : nameOf(node.property);
  if (name === null) return null;
  if (isWindow(page, node.object)) return bindingIn(page, null, name, -1);
  // Outside a method, `this` is the window too.
  return (node.object as Ast).type === "ThisExpression" ? (page.globals.get(name) ?? null) : null;
}

const listed = (one: Binding | undefined): Binding[] => (one ? [one] : []);

function holderOf(page: Page, leaf: Ast): Binding[] {
  if (leaf.type === "Identifier") return listed(page.refs.get(leaf));
  if (leaf.type === "ReturnOf") return [resultOf(page, leaf.fn as Ast)];
  if (leaf.type === "Carried") return holdersOf(page, leaf.node);
  const callee = leaf.callee as Ast;
  if (isFunctionLike(callee) || isClass(callee)) return [resultOf(page, callee)];
  const binding = isName(callee) ? page.refs.get(callee) : undefined;
  return listed(binding).map((one) => resultOf(page, one));
}

const CONTAINERS = new Set(["ObjectExpression", "ArrayExpression"]);
const PATTERNS = new Set(["ObjectPattern", "ArrayPattern", "Property", "RestElement"]);

const MADE = new Set(["NewExpression", "ClassDeclaration", "ClassExpression"]);

function holds(node: unknown): boolean {
  if (!isAst(node)) return false;
  if (MADE.has(node.type)) return true;
  if (CONTAINERS.has(node.type)) return valueLeaves(node).length > 0;
  if (node.type === "AssignmentPattern") return holds(node.left) || holds(node.right);
  return PATTERNS.has(node.type) && childrenOf(node).some(holds);
}

// A parameter's default is read where it is declared: its function is given its sources only after its body.
function defaultHolds(page: Page, use: Ast): boolean {
  const up = page.parents.get(use);
  return up?.type === "AssignmentPattern" && up.left === use && holds(up.right);
}

function holding(page: Page, binding: Binding, seen = new Set<Binding>()): boolean {
  if (seen.has(binding)) return false;
  seen.add(binding);
  if (page.instances.has(binding)) return true;
  if (binding.uses.some((use) => defaultHolds(page, use))) return true;
  const named = (node: unknown) =>
    isName(node) && listed(page.refs.get(node)).some((one) => holding(page, one, seen));
  return binding.sources.some((source) => source.nodes.some((one) => holds(one) || named(one)));
}

const rootOf = (node: unknown): unknown =>
  isAst(node) && node.type === "MemberExpression" ? rootOf(node.object) : node;

// An element's member is what its list holds. From a name, a named member is followed back only to an object the page
// makes, so writing an element's style or dataset leaves the element's names alone.
function holdersAt(page: Page, leaf: Ast): Binding[] {
  if (leaf.type !== "MemberExpression") return holderOf(page, leaf);
  const global = globalAt(page, leaf);
  if (global) return [global, ...instanceOf(page, leaf.object)];
  if (isWindow(page, leaf.object)) return [];
  const holders = holdersOf(page, leaf.object);
  if (leaf.computed || !isName(rootOf(leaf.object))) return holders;
  return holders.filter((one) => holding(page, one));
}

const isClass = (node: unknown): node is Ast =>
  isAst(node) && (node.type === "ClassDeclaration" || node.type === "ClassExpression");

function memberOf(page: Page, member: Ast | null): [Ast, boolean] | null {
  const cls = member ? page.parents.get(page.parents.get(member) ?? member) : null;
  if (!member || !isClass(cls)) return null;
  return [cls, member.static === true || member.type === "StaticBlock"];
}

const classHolders = (page: Page, [cls, shared]: [Ast, boolean]): Binding[] => {
  if (!shared) {
    const instance = resultOf(page, cls);
    page.instances.add(instance);
    return [instance];
  }
  const own = isName(cls.id) ? page.refs.get(cls.id) : undefined;
  const declarator = page.parents.get(cls);
  const name = declarator?.type === "VariableDeclarator" ? declarator.id : null;
  return [...listed(own), ...(isName(name) ? listed(page.refs.get(name)) : [])];
};

const CLASS_PARTS = new Set(["PropertyDefinition", "StaticBlock"]);

const classOf = (page: Page, member: Ast): Binding[] => {
  const found = memberOf(page, member);
  return found ? classHolders(page, found) : [];
};

function thisAt(page: Page, up: Ast, at: Ast): Binding[] | null {
  if (CLASS_PARTS.has(up.type) && up.key !== at) return classOf(page, up);
  if (!isFunctionLike(up) || up.type === "ArrowFunctionExpression") return null;
  const method = page.parents.get(up);
  return method?.type === "MethodDefinition" ? classOf(page, method) : [resultOf(page, up)];
}

// `this` is a class's instance, or in a static member the class; in a function run with `new`, what the call gives back.
function instanceOf(page: Page, node: unknown): Binding[] {
  if (!isAst(node) || node.type !== "ThisExpression") return [];
  let at: Ast = node;
  for (let up = page.parents.get(at); up; up = page.parents.get(at)) {
    const found = thisAt(page, up, at);
    if (found) return found;
    at = up;
  }
  return [];
}

// A name holding a function is linked through what calling it gives back, not as the function itself.
function linkLeaves(page: Page, target: Binding | undefined, leaves: Ast[]): void {
  if (!target) return;
  for (const leaf of leaves) {
    if (isFunctionLike(leaf)) page.aliases.push([resultOf(page, target), resultOf(page, leaf)]);
    else for (const other of holdersAt(page, leaf)) page.aliases.push([target, other]);
  }
}

const linkTo = (page: Page, target: Binding | undefined, value: unknown) =>
  linkLeaves(page, target, valueLeaves(value));

/** The names, and the calls' results, that hold the object `node` can be. */
function holdersOf(page: Page, node: unknown): Binding[] {
  const own = instanceOf(page, node);
  if (own.length) return own;
  const leaves = valueLeaves(node).filter((leaf) => !isFunctionLike(leaf));
  return [...methodResults(page, node), ...leaves.flatMap((leaf) => holdersAt(page, leaf))];
}

function methodResults(page: Page, node: unknown): Binding[] {
  const callee = isCall(node) ? (node.callee as Ast) : null;
  if (callee?.type !== "MemberExpression") return [];
  return holdersOf(page, callee.object)
    .filter((one) => one.scope || one.sources.length)
    .map((one) => resultOf(page, one));
}

/** Each name `pattern` binds, or each list an element of it is written into, holds what `value` can be. */
function linked(page: Page, pattern: unknown, value: unknown): void {
  const leaves = valueLeaves(value);
  if (!leaves.length) return;
  const [first, ...rest] = patternLeaves(pattern).flatMap((leaf) => holdersOf(page, leaf));
  linkLeaves(page, first, leaves);
  const functions = leaves.filter(isFunctionLike);
  for (const one of rest) {
    if (first) page.aliases.push([one, first]);
    linkLeaves(page, one, functions);
  }
}

function declared(page: Page, node: Ast): void {
  const declaration = page.parents.get(node) as Ast;
  const loop = page.parents.get(declaration);
  const kind = String(declaration.kind);
  if (loop && loop.left === declaration) {
    given(page, node.id, `${loop.type} ${kind}`, [loop.right]);
    if (loop.type === "ForOfStatement") linked(page, node.id, loop.right);
    return;
  }
  given(page, node.id, kind, [node.init ?? null]);
  linked(page, node.id, node.init);
  const binding = isName(node.id) ? page.refs.get(node.id) : undefined;
  if (binding && isClass(node.init))
    page.aliases.push([resultOf(page, binding), resultOf(page, node.init)]);
}

function field(page: Page, node: Ast): void {
  const member = memberOf(page, node);
  if (!member || !isAst(node.value)) return;
  const getter = node.kind === "get";
  if (node.type === "MethodDefinition" && !getter) return;
  for (const holder of classHolders(page, member))
    if (getter) page.aliases.push([holder, resultOf(page, node.value)]);
    else linkTo(page, holder, node.value);
}

function inherits(page: Page, cls: Ast): void {
  for (const base of holdersOf(page, cls.superClass)) {
    page.aliases.push([resultOf(page, cls), resultOf(page, base)]);
    for (const own of classHolders(page, [cls, true])) page.aliases.push([own, base]);
  }
}

const keyOf = (member: Ast): unknown =>
  member.computed ? member.property : { type: "Literal", value: nameOf(member.property) ?? "" };

const plainOf = (nodes: unknown[]) => nodes.every((one) => wordsIn(one, never) !== null);

function windowWrite(page: Page, member: Ast, value: unknown): void {
  if (member.computed) return;
  const global = bindingIn(page, null, nameOf(member.property) ?? "", -1);
  global.sources.push({ how: "window", nodes: [value], maybe: plainOf([value]) });
}

function memberGiven(page: Page, member: Ast, value: unknown): void {
  const nodes = [keyOf(member), value];
  if (nodes.every((one) => wordsOnly(one, page.kept))) return;
  const source = { how: "member", nodes, maybe: plainOf(nodes) };
  for (const binding of holdersOf(page, member.object)) {
    if (binding.scope || !WINDOWS.has(binding.name)) page.writes.push({ binding, source });
    else if (isName(member.object)) windowWrite(page, member, value);
  }
}

function written(page: Page, target: unknown, how: string, value: unknown): void {
  given(page, target, how, [value]);
  for (const leaf of patternLeaves(target))
    if (leaf.type === "MemberExpression") memberGiven(page, leaf, value);
}

const LINKS = new Set(["=", "||=", "&&=", "??="]);

function assigned(page: Page, node: Ast): void {
  written(page, node.left, `assign ${node.operator}`, node.right);
  if (LINKS.has(String(node.operator))) linked(page, node.left, node.right);
}

function looped(page: Page, loop: Ast): void {
  if ((loop.left as Ast).type === "VariableDeclaration") return;
  written(page, loop.left, loop.type, loop.right);
  if (loop.type === "ForOfStatement") linked(page, loop.left, loop.right);
}

function changedBy(call: Ast): Change | null {
  const callee = call.callee as Ast;
  if (callee.type !== "MemberExpression" || callee.computed) return null;
  const name = nameOf(callee.property) ?? "";
  const args = call.arguments as unknown[];
  if (isName(callee.object) && callee.object.name === "Object" && name === "assign")
    return [args[0], args.slice(1), "Object.assign"];
  return MUTATORS.has(name) ? [callee.object, args, `mutate ${name}`] : null;
}

function mutated(page: Page, call: Ast): void {
  const [target, args, how]: Change = changedBy(call) ?? [null, [], ""];
  const words = args.every((one) => wordsOnly(one, page.kept));
  for (const binding of holdersOf(page, target)) {
    if (!words) page.writes.push({ binding, source: { how, nodes: args, maybe: plainOf(args) } });
    if (how.startsWith("mutate")) for (const arg of args) linkTo(page, binding, arg);
  }
}

function listHanded(from: number, list: unknown): unknown[] {
  const args: unknown[] = [];
  args[from] = list;
  args[from + 2] = list;
  return args;
}

// A callback handed to a list's own loop is given the list's elements and the list.
function iterated(page: Page, call: Ast): void {
  const name = calleeName(call);
  const fn = (call.arguments as unknown[])[0];
  if (!ITERATES.has(name) || !isAst(fn)) return;
  const from = name.startsWith("reduce") ? 1 : 0;
  const list = (call.callee as Ast).object;
  if (isName(fn)) page.calls.push({ callee: fn, args: listHanded(from, list), node: call });
  if (!isFunctionLike(fn)) return;
  const params = fn.params as unknown[];
  linked(page, params[from], list);
  linked(page, params[from + 2], list);
}

// `Object.defineProperty(window, "x", …)` gives the global `x` a value, as `window.x = …` does.
function definedAt(page: Page, call: Ast | null): Binding | null {
  if (!isCall(call) || calleeName(call) !== "defineProperty") return null;
  const [target, name] = call.arguments as unknown[];
  const text = stringOf(name);
  return isWindow(page, target) && text !== null ? bindingIn(page, null, text, -1) : null;
}

function definedThrough(page: Page, node: Ast): Binding | null {
  const call = page.parents.get(node) ?? null;
  const global = definedAt(page, call);
  return global && call && (call.arguments as unknown[])[0] === node ? global : null;
}

function defined(page: Page, call: Ast): void {
  const global = definedAt(page, call);
  global?.sources.push({ how: "define", nodes: [(call.arguments as unknown[])[2] ?? null] });
}

function unlisted(node: Ast): unknown[] {
  const [first, ...rest] = node.arguments as unknown[];
  return isAst(first) && first.type === "SpreadElement" ? [first, ...rest] : rest.map(spreadOf);
}

function sited(page: Page, node: Ast): void {
  const call = effectiveCall(node);
  const args = call.unknown && !call.args.length ? unlisted(node) : call.args;
  page.calls.push({ callee: call.callee, args, node });
}

function paramsSites(page: Page, node: Ast): void {
  for (const { at, fn, list, quiet } of paramsOf(node))
    if (isAst(fn) && isAst(list))
      page.calls.push({ callee: fn, args: [spreadOf(list)], node: at, quiet });
}

function tagged(page: Page, node: Ast): void {
  const quasi = node.quasi as Ast;
  const args = [quasi, ...(quasi.expressions as unknown[])];
  page.calls.push({ callee: node.tag as Ast, args, node });
}

function called(page: Page, call: Ast): void {
  sited(page, call);
  paramsSites(page, call);
  mutated(page, call);
  iterated(page, call);
  defined(page, call);
}

function caughtBy(page: Page, node: Ast): unknown {
  let child = node;
  for (let at = page.parents.get(node); at && !isFunctionLike(at); at = page.parents.get(at)) {
    if (at.type === "TryStatement" && at.block === child && at.handler)
      return (at.handler as Ast).param;
    child = at;
  }
  return null;
}

function functionOf(page: Page, node: Ast): Ast | null {
  let at = page.parents.get(node) ?? null;
  while (at && !isFunctionLike(at)) at = page.parents.get(at) ?? null;
  return at;
}

function returned(page: Page, node: Ast): void {
  const fn = functionOf(page, node);
  if (fn) linkTo(page, resultOf(page, fn), node.argument);
}

// What the browser's own objects and functions hold or give back links none of the page's names to one another.
function browserNames(page: Page): Set<object> {
  const out = new Set<object>();
  for (const one of page.globals.values())
    if (!one.sources.length && !WINDOWS.has(one.name)) out.add(one);
  for (const [of, result] of page.results) if (out.has(of)) out.add(result);
  return out;
}

function sharing(page: Page): Map<Binding, Binding[]> {
  const edges = new Map<Binding, Binding[]>();
  const browser = browserNames(page);
  for (const [one, other] of page.aliases) {
    if (browser.has(one) || browser.has(other)) continue;
    addTo(edges, one, other);
    addTo(edges, other, one);
  }
  return edges;
}

interface Passed {
  fn: Ast;
  args: unknown[];
}

function addFn(fns: Map<Binding, Set<Ast>>, binding: Binding, fn: Ast): void {
  const known = fns.get(binding) ?? new Set<Ast>();
  fns.set(binding, known.add(fn));
}

function joined(fns: Map<Binding, Set<Ast>>, into: Binding, from: Ast[]): Ast[] {
  const known = fns.get(into) ?? new Set<Ast>();
  fns.set(into, known);
  const fresh = from.filter((fn) => !known.has(fn));
  for (const fn of fresh) known.add(fn);
  return fresh;
}

type Takers = Map<Binding, Binding[]>;

function givenFns(
  page: Page,
  binding: Binding,
  source: Source,
  fns: Map<Binding, Set<Ast>>,
  takers: Takers,
) {
  for (const leaf of source.nodes.flatMap(valueLeaves)) {
    const from = isName(leaf) ? page.refs.get(leaf) : undefined;
    if (isFunctionLike(leaf)) addFn(fns, binding, leaf);
    else if (from && from !== binding) addTo(takers, from, binding);
  }
  if (source.link) addTo(takers, source.link, binding);
}

/** The functions each name may hold: those it is given, directly or through other names. */
function fnsByName(page: Page): Map<Binding, Set<Ast>> {
  const fns = new Map<Binding, Set<Ast>>();
  const takers: Takers = new Map();
  for (const binding of page.all)
    for (const source of binding.sources) givenFns(page, binding, source, fns, takers);
  // Each name hands on only what it newly holds, so a long chain of names is walked once per function, not per round.
  const queue: [Binding, Ast[]][] = [...fns].map(([one, known]) => [one, [...known]]);
  for (let next = queue.pop(); next; next = queue.pop())
    for (const taker of takers.get(next[0]) ?? []) {
      const fresh = joined(fns, taker, next[1]);
      if (fresh.length) queue.push([taker, fresh]);
    }
  return fns;
}

function givenTo(param: unknown, at: number, args: unknown[]): unknown[] {
  if (args.some((one) => isAst(one) && one.type === "SpreadElement")) return args;
  return isAst(param) && param.type === "RestElement" ? args.slice(at) : [args[at]];
}

type Passes = Map<Binding, [unknown, Passed][]>;

function passedTo(page: Page, fn: Ast, args: unknown[], out: Passes): void {
  (fn.params as unknown[]).forEach((param, at) => {
    const handed = givenTo(param, at, args);
    for (const binding of identifiers(param).flatMap((leaf) => listed(page.refs.get(leaf))))
      for (const arg of handed) addTo(out, binding, [arg, { fn, args }]);
  });
  const own = page.locals.get(fn)?.get("arguments");
  if (own && holdsArguments(fn, "arguments"))
    for (const arg of args) addTo(out, own, [arg, { fn, args }]);
}

function once<T>(make: () => T): () => T {
  let made: T | undefined;
  return () => (made ??= make());
}

type Called = [Ast[], boolean];

interface Methods {
  fns: Map<string, Ast[]>;
  /** Keys given something other than a function written there, or a getter: what they hold no scan names. */
  unnamed: Set<string>;
}

interface Known {
  names: () => Map<Binding, Set<Ast>>;
  methods: () => Methods;
  held: Map<Binding, Called>;
}

const keyedFn = (node: Ast): [string | null, unknown] => [
  node.computed ? null : nameOf(node.key),
  node.value,
];

const KEYED_FNS: Record<string, (node: Ast) => [string | null, unknown]> = {
  Property: keyedFn,
  MethodDefinition: keyedFn,
  PropertyDefinition: keyedFn,
  AssignmentExpression: (node) => {
    const left = node.left as Ast;
    const named = left.type === "MemberExpression" && !left.computed;
    return [named ? nameOf(left.property) : null, node.right];
  },
};

// A key given a name holds what a call by that name would run, and may hold anything where that is no function.
function keyedFns(page: Page, leaf: Ast, known: Known): Called {
  if (isFunctionLike(leaf)) return [[leaf], false];
  if (leaf.type !== "Identifier") return [[], true];
  const [fns, unnamed] = namedFns(page.refs.get(leaf), known);
  return [fns, unnamed || !fns.length];
}

function keyInto(sets: Map<string, Set<Ast>>, out: Methods, key: string, [fns, unnamed]: Called) {
  const held = sets.get(key) ?? new Set<Ast>();
  sets.set(key, held);
  for (const fn of fns) held.add(fn);
  if (unnamed) out.unnamed.add(key);
}

/** The functions the page puts under each key, in an object, a class or a member, which a method call may run. */
function methodsOf(page: Page, known: Known): Methods {
  const out: Methods = { fns: new Map(), unnamed: new Set() };
  const sets = new Map<string, Set<Ast>>();
  for (const node of page.nodes) {
    const [key, value] = KEYED_FNS[node.type]?.(node) ?? [null, null];
    if (key === null) continue;
    keyInto(sets, out, key, [[], node.kind === "get"]);
    for (const leaf of valueLeaves(value)) keyInto(sets, out, key, keyedFns(page, leaf, known));
  }
  for (const [key, held] of sets) out.fns.set(key, [...held]);
  return out;
}

const unnamedLeaf = (leaf: Ast) => !isName(leaf) && !isFunctionLike(leaf);

// A page's name may hold a function nothing names where it is given a call's result or a member, or no function at all.
function unnamedIn(binding: Binding, fns: Ast[]): boolean {
  if (!binding.scope && !binding.sources.length) return false;
  if (!fns.length) return true;
  return binding.sources.some((one) => one.nodes.flatMap(valueLeaves).some(unnamedLeaf));
}

function namedFns(binding: Binding | undefined, known: Known): Called {
  if (!binding) return [[], false];
  const found = known.held.get(binding);
  if (found) return found;
  const fns = [...(known.names().get(binding) ?? [])];
  const out: Called = [fns, unnamedIn(binding, fns)];
  known.held.set(binding, out);
  return out;
}

function methodFns(callee: Ast, known: Known): Called {
  if (callee.computed) return [[], true];
  const name = nameOf(callee.property) ?? "";
  const { fns, unnamed } = known.methods();
  return [fns.get(name) ?? [], unnamed.has(name)];
}

/** The functions a call may run, and whether it may run one nothing names. */
function calleeFns(page: Page, callee: Ast, known: Known): Called {
  if (callee.type === "Identifier") return namedFns(page.refs.get(callee), known);
  if (callee.type === "MemberExpression")
    return forwards(callee) ? [[], true] : methodFns(callee, known);
  if (isFunctionLike(callee)) return [[callee], false];
  return [[], callee.type !== "Super"];
}

// What such a function does with what it is handed is unknown: each argument's object may be written.
function unnamedWrites(page: Page, { args, node }: Site): void {
  const source = { how: "unknown call", nodes: [node], maybe: false };
  for (const binding of args.flatMap((arg) => holdersOf(page, arg)))
    if (binding.scope || !WINDOWS.has(binding.name)) page.writes.push({ binding, source });
}

/** What each parameter is handed where its function is called. */
function passedBy(page: Page): Passes {
  const out: Passes = new Map();
  const known: Known = {
    names: once(() => fnsByName(page)),
    methods: once(() => methodsOf(page, known)),
    held: new Map(),
  };
  for (const site of page.calls) {
    const [fns, unnamed] = calleeFns(page, site.callee, known);
    const many = fns.length > FANOUT;
    if ((unnamed || many) && !site.quiet) unnamedWrites(page, site);
    if (!many) for (const fn of fns) passedTo(page, fn, site.args, out);
  }
  return out;
}

// A write of a parameter's value is words alone where every argument it stands for is.
function plainAt(page: Page, nodes: unknown[], { fn, args }: Passed): boolean {
  const params = fn.params as unknown[];
  const argOf = (node: unknown) =>
    isName(node)
      ? params.findIndex((one) => isName(one) && page.refs.get(one) === page.refs.get(node))
      : -1;
  return nodes.every(
    (node) => wordsOnly(node, page.kept) || wordsOnly(args[argOf(node)], page.kept),
  );
}

function listHeap(page: Page, heap: Heap): void {
  if (heap.listed) return;
  heap.listed = true;
  page.all.push(heap.binding);
  heap.binding.sources.push(...heap.writes);
}

function openHeap(page: Page, heap: Heap, own: Set<Binding>): void {
  listHeap(page, heap);
  if (heap.opened) return;
  heap.opened = true;
  for (const one of heap.names)
    if (own.has(one)) one.sources.push({ how: "shares", nodes: [], link: heap.binding });
}

interface Handing {
  from: Heap;
  arg: unknown;
  at: Passed;
}

function handedTo(
  page: Page,
  { from, arg, at }: Handing,
  heapAt: HeapAt,
  own: Set<Binding>,
): Heap[] {
  if (!from.handed.size && from.writes.every((source) => plainAt(page, source.nodes, at)))
    return [];
  const more: Heap[] = [];
  for (const into of holdersOf(page, arg).map(heapAt)) {
    if (!into.read || into === from || into.handed.has(from)) continue;
    into.handed.add(from);
    listHeap(page, from);
    openHeap(page, into, own);
    into.binding.sources.push({ how: "handed", nodes: [], link: from.binding });
    more.push(into);
  }
  return more;
}

// A called function writes into what it is handed: what is written into its parameter's object is written into each
// argument's, unless it is words alone once the parameters stand for the call's arguments. A heap that newly holds
// such a write hands it on, until none does.
function handedInto(page: Page, passed: Passes, heapAt: HeapAt, own: Set<Binding>) {
  const hands = new Map<Heap, Handing[]>();
  for (const [param, entries] of passed) {
    const from = heapAt(param);
    for (const [arg, at] of entries) addTo(hands, from, { from, arg, at });
  }
  const queue = [...hands.keys()];
  for (let heap = queue.pop(); heap; heap = queue.pop())
    for (const hand of hands.get(heap) ?? []) queue.push(...handedTo(page, hand, heapAt, own));
}

function reach(edges: Map<Binding, Binding[]>, starts: Iterable<Binding>): Set<Binding> {
  const seen = new Set(starts);
  for (const one of seen) for (const next of edges.get(one) ?? []) seen.add(next);
  return seen;
}

const above = (page: Page, node: Ast | null) => (node ? (page.parents.get(node) ?? null) : null);

// A name is read wherever its value is used: anywhere but where it is declared or written, or at the start of a member
// chain that is only written (`rows[0].x = v`). A reader the check does not model still counts.
function readAt(page: Page, node: Ast): boolean {
  let [at, parent] = [node, above(page, node)];
  while (parent?.type === "MemberExpression" && parent.object === at)
    [at, parent] = [parent, above(page, parent)];
  return !writtenAt(at, parent, above(page, parent));
}

// A write through one name changes the object every name it was copied to or from still holds, and counts unless no
// name holding that object is ever read. A global the scripts never declare (document, gsap) is the browser's, and a
// write to one of its members labels none of the page's names.
function spreadWrites(page: Page): void {
  const edges = sharing(page);
  const passed = passedBy(page);
  const own = new Set(page.all.filter((one) => one.scope || one.sources.length));
  const windows = wholeWindows(page);
  const read = readSet(page, windows.length > 0);
  const heaps = new Map<Binding, Heap>();
  const heapAt: HeapAt = (binding) =>
    heaps.get(binding) ?? heapOf([...reach(edges, [binding])], read, heaps);
  for (const { binding, source } of page.writes) heapAt(binding).writes.push(source);
  for (const heap of new Set(heaps.values())) if (heap.read) openHeap(page, heap, own);
  handedInto(page, passed, heapAt, own);
  holdAll(page, windows);
}

// `window.x`, `window["x"]` and `this.x` read the global `x`, and a window read whole may read any of them.
function readSet(page: Page, whole: boolean): Set<Binding> {
  const read = new Set(page.all.filter((one) => one.uses.some((use) => readAt(page, use))));
  for (const node of page.nodes) {
    const global = globalAt(page, node);
    if (global && readAt(page, node)) read.add(global);
  }
  if (whole) for (const one of page.globals.values()) read.add(one);
  return read;
}

const wholeWindows = (page: Page) =>
  [...page.globals.values()].filter(
    (one) =>
      WINDOWS.has(one.name) && !one.sources.length && one.uses.some((use) => readWhole(page, use)),
  );

// A window read whole holds every global, so a form reading it is labelled by all of them.
function holdAll(page: Page, windows: Binding[]): void {
  const globals = [...page.globals.values()].filter((one) => !windows.includes(one));
  for (const held of windows)
    for (const one of globals) held.sources.push({ how: "holds", nodes: [], link: one });
}

const ASKS = new Set(["typeof", "in"]);

// Handed over, copied, looped or indexed by a computed name: anything but a named member, a property defined by
// name, or a question about it.
function readWhole(page: Page, use: Ast): boolean {
  const parent = above(page, use);
  if (parent?.type === "MemberExpression" && parent.object === use)
    return globalAt(page, parent) === null;
  if (ASKS.has(String(parent?.operator)) || definedThrough(page, use)) return false;
  return readAt(page, use);
}

// The writes into one object, held once and linked from every name that holds it.
type HeapAt = (binding: Binding) => Heap;

function heapOf(names: Binding[], read: Set<Binding>, heaps: Map<Binding, Heap>): Heap {
  const heap: Heap = {
    binding: blank("", null, -1),
    names,
    read: names.some((one) => read.has(one)),
    writes: [],
    listed: false,
    opened: false,
    handed: new Set(),
  };
  for (const one of names) heaps.set(one, heap);
  return heap;
}

const GIVES: Record<string, (page: Page, node: Ast) => void> = {
  VariableDeclarator: declared,
  FunctionDeclaration: declaredFunction,
  FunctionExpression: (page, node) => named(page, node, "self"),
  ClassDeclaration: (page, node) => {
    named(page, node, "class");
    inherits(page, node);
  },
  ClassExpression: (page, node) => {
    named(page, node, "self class");
    inherits(page, node);
  },
  PropertyDefinition: field,
  MethodDefinition: field,
  CatchClause: (page, node) =>
    given(page, node.param, "catch", [(page.parents.get(node) as Ast | null)?.block ?? null]),
  AssignmentExpression: assigned,
  AssignmentPattern: (page, node) => linked(page, node.left, node.right),
  UpdateExpression: (page, node) => given(page, node.argument, `update ${node.operator}`, []),
  ForInStatement: looped,
  ForOfStatement: looped,
  CallExpression: called,
  NewExpression: sited,
  TaggedTemplateExpression: tagged,
  ObjectExpression: paramsSites,
  ThrowStatement: (page, node) => linked(page, caughtBy(page, node), node.argument),
  ReturnStatement: returned,
  YieldExpression: returned,
};

function keysRead(page: Page, node: Ast): void {
  for (const one of keyObjects(node, page.settings))
    for (const leaf of keyLeaves(one))
      if (!isFunctionLike(leaf))
        for (const binding of holdersAt(page, leaf)) page.keyed.add(binding);
}

function sourcesOf(page: Page, node: Ast): void {
  GIVES[node.type]?.(page, node);
  keysRead(page, node);
  if (!isFunctionLike(node)) return;
  parameters(page, node);
  if (node.expression === true) linkTo(page, resultOf(page, node), node.body);
}

// Words and numbers as one mark, so a label survives an edit to them.
const WORDS = "‹›";
const never: Kept = () => false;

function wordShape(text: string, kept: Kept): string {
  return kept(text) ? JSON.stringify(text) : WORDS;
}

function valueShape(node: Ast, kept: Kept): string {
  const regex = node.regex as { pattern: string; flags: string } | undefined;
  if (regex) return `/${regex.pattern}/${regex.flags}`;
  return typeof node.value === "string" ? wordShape(node.value, kept) : WORDS;
}

const LITERALS: Record<string, (node: Ast, kept: Kept) => string | null> = {
  Literal: valueShape,
  TemplateElement: (node, kept) =>
    wordShape(String((node.value as { cooked?: unknown }).cooked ?? ""), kept),
  TemplateLiteral: (node, kept) =>
    (node.expressions as unknown[]).length ? null : literalShape((node.quasis as Ast[])[0], kept),
  UnaryExpression: (node, kept) => (literalShape(node.argument, kept) === WORDS ? WORDS : null),
};

function literalShape(node: unknown, kept: Kept): string | null {
  return isAst(node) ? (LITERALS[node.type]?.(node, kept) ?? null) : null;
}

const plainProperty = (one: Ast) =>
  one.type === "Property" && !one.computed && !one.method && one.kind === "init";

function partsOf(node: Ast, kept: Kept): unknown[] | null {
  if (node.type === "ArrayExpression")
    return (node.elements as unknown[]).filter((one) => one !== null);
  if (node.type !== "ObjectExpression") return null;
  return (node.properties as Ast[]).flatMap((one) =>
    plainProperty(one) ? [wordShape(nameOf(one.key) ?? "", kept), one.value] : [null],
  );
}

/** The kept words in a list or object of words and numbers alone, or null when it holds anything else. */
const shapeWords = (shape: string): Set<string> | null =>
  shape === WORDS ? new Set() : shape.startsWith('"') ? new Set([shape]) : null;

function partsWords(parts: unknown[] | null, kept: Kept): Set<string> | null {
  if (!parts) return null;
  const out = new Set<string>();
  for (const part of parts) {
    const found = wordsIn(part, kept);
    if (!found) return null;
    for (const one of found) out.add(one);
  }
  return out;
}

function wordsIn(node: unknown, kept: Kept): Set<string> | null {
  if (typeof node === "string") return shapeWords(node);
  if (!isAst(node)) return null;
  const shape = literalShape(node, kept);
  return shape === null ? partsWords(partsOf(node, kept), kept) : shapeWords(shape);
}

// A list or object of words and numbers is one mark holding only the kept words in it: adding an entry like the
// others changes no label.
function containerShape(node: Ast, kept: Kept): string | null {
  if (node.type !== "ArrayExpression" && node.type !== "ObjectExpression") return null;
  const found = wordsIn(node, kept);
  if (!found) return null;
  return found.size ? `‹${[...found].sort().join(" ")}›` : WORDS;
}

const wordsOnly = (node: unknown, kept: Kept): boolean => wordsIn(node, kept)?.size === 0;

interface Skeleton {
  parts: string[];
  plain: string[];
  slots: Binding[];
  passed: boolean[];
  maybe: boolean;
  link?: Binding;
}

const SKIP_FIELDS = new Set(["type", "start", "end", "loc", "range", "raw"]);

const NONE = { type: "None" } as Ast;

// Each label is written twice: with the kept words spelled, for a name whose value is read as a key, and without.
class Writer {
  parts: string[] = [""];
  plain: string[] = [""];
  slots: Binding[] = [];
  passed: boolean[] = [];
  passing = 0;
  root: Ast = NONE;
  constructor(
    readonly page: Page,
    readonly source: Source,
  ) {}
  text(more: string, plain = more): void {
    this.parts.push(`${this.parts.pop() ?? ""}${more}`);
    this.plain.push(`${this.plain.pop() ?? ""}${plain}`);
  }
  slot(binding: Binding): void {
    this.slots.push(binding);
    this.passed.push(this.passing > 0);
    this.parts.push("");
    this.plain.push("");
  }
}

function inside(binding: Binding, root: Ast, page: Page): boolean {
  const scope = binding.scope;
  return (
    scope !== null &&
    page.trees.get(root) === binding.tree &&
    Number(scope.start) >= Number(root.start) &&
    Number(scope.end) <= Number(root.end)
  );
}

function nameInto(node: Ast, out: Writer): void {
  if (node === out.source.site) return out.text("@");
  if (out.source.sites?.has(node)) return out.text("_");
  const binding = out.page.refs.get(node);
  if (!binding) return out.text(String(node.name));
  if (inside(binding, out.root, out.page)) return out.text(`~${binding.name}`);
  out.slot(binding);
}

function fieldInto(key: string, value: unknown, out: Writer): void {
  if (SKIP_FIELDS.has(key)) return;
  if (Array.isArray(value)) {
    out.text(` ${key}[`);
    for (const one of value) shapeInto(one, out);
    return out.text("]");
  }
  if (isAst(value)) {
    out.text(` ${key}:`);
    return shapeInto(value, out);
  }
  if (value === null || typeof value !== "object") out.text(` ${key}=${String(value)}`);
}

const wordMark = (node: Ast, kept: Kept) => literalShape(node, kept) ?? containerShape(node, kept);

function markInto(node: Ast, out: Writer): boolean {
  const word = wordMark(node, out.page.kept);
  if (word !== null) out.text(word, wordMark(node, never) ?? word);
  const read = word === null ? globalAt(out.page, node) : null;
  if (read) out.slot(read);
  return word !== null || read !== null;
}

function shapeInto(node: unknown, out: Writer): void {
  if (!isAst(node)) return out.text(`${String(node ?? "∅")},`);
  if (node === out.source.mask) return out.text("ƒ");
  if (node.type === "Identifier") return nameInto(node, out);
  // A function's code is judged form by form wherever it runs, so a name holding one is labelled by where it is
  // written, not by its body.
  if (isFunctionLike(node)) return out.text(`(${node.type})`);
  if (markInto(node, out)) return;
  out.text(`(${node.type}`);
  fieldsInto(node, out);
  out.text(")");
}

function helperCall(node: Ast, page: Page): boolean {
  const binding = isCall(node) && isName(node.callee) ? page.refs.get(node.callee) : undefined;
  return binding !== undefined && (binding.scope !== null || binding.sources.length > 0);
}

// What a page's own helper is handed, called by name, doesn't make its result a key's source: the result is judged
// where it is used. A list's or a string's length carries none of its words either.
function unkeyed(node: Ast, page: Page): string {
  if (isLength(node)) return "object";
  return helperCall(node, page) ? "arguments" : "";
}

function fieldsInto(node: Ast, out: Writer): void {
  const hidden = unkeyed(node, out.page);
  for (const [key, value] of Object.entries(node)) {
    const passing = key === hidden ? 1 : 0;
    out.passing += passing;
    fieldInto(key, value, out);
    out.passing -= passing;
  }
}

function skeletonOf(page: Page, source: Source): Skeleton {
  const out = new Writer(page, source);
  out.text(`${source.how}:`);
  for (const node of source.nodes) {
    out.root = isAst(node) ? node : NONE;
    shapeInto(node, out);
  }
  if (source.link) out.slot(source.link);
  const { parts, plain, slots, passed } = out;
  return { parts, plain, slots, passed, maybe: source.maybe === true, link: source.link };
}

function filled(skeleton: Skeleton, label: (binding: Binding) => string): string {
  return skeleton.parts
    .map((part, k) => {
      const binding = skeleton.slots[k];
      return binding ? part + label(binding) : part;
    })
    .join("");
}

const digest = (text: string) => createHash("sha256").update(text).digest("base64url").slice(0, 16);

const slotsOf = (one: Skeleton, keys: boolean) =>
  keys ? one.slots.filter((_, k) => !one.passed[k]) : one.slots;

/** The names each label is built from; for `keys`, only those whose words can reach it as a key. */
function dependencies(skeletons: Map<Binding, Skeleton[]>, keys = false): Map<Binding, Binding[]> {
  return new Map(
    [...skeletons].map(([binding, list]) => [
      binding,
      [...new Set(list.flatMap((one) => slotsOf(one, keys)))],
    ]),
  );
}

class Components {
  private index = new Map<Binding, number>();
  private low = new Map<Binding, number>();
  private stack: Binding[] = [];
  private held = new Set<Binding>();
  readonly out: Binding[][] = [];

  constructor(private edges: Map<Binding, Binding[]>) {}

  private open(binding: Binding): void {
    const at = this.index.size;
    this.index.set(binding, at);
    this.low.set(binding, at);
    this.stack.push(binding);
    this.held.add(binding);
  }

  private lower(binding: Binding, to: number): void {
    this.low.set(binding, Math.min(this.low.get(binding) ?? to, to));
  }

  private close(binding: Binding): void {
    if (this.low.get(binding) !== this.index.get(binding)) return;
    const component: Binding[] = [];
    for (let one = this.stack.pop(); one; one = this.stack.pop()) {
      this.held.delete(one);
      component.push(one);
      if (one === binding) break;
    }
    this.out.push(component);
  }

  private finish(work: [Binding, number][], binding: Binding): void {
    work.pop();
    const parent = work[work.length - 1];
    if (parent) this.lower(parent[0], this.low.get(binding) ?? 0);
    this.close(binding);
  }

  private step(work: [Binding, number][]): void {
    const top = work[work.length - 1] as [Binding, number];
    const [binding, at] = top;
    const to = (this.edges.get(binding) ?? [])[at];
    top[1] = at + 1;
    if (!to) return this.finish(work, binding);
    if (!this.index.has(to)) {
      this.open(to);
      work.push([to, 0]);
    } else if (this.held.has(to)) this.lower(binding, this.index.get(to) ?? 0);
  }

  /** Strongly connected groups, each after every group it depends on. */
  run(all: Binding[]): Binding[][] {
    for (const root of all) {
      if (this.index.has(root)) continue;
      this.open(root);
      const work: [Binding, number][] = [[root, 0]];
      while (work.length) this.step(work);
    }
    return this.out;
  }
}

// A name that refers to its own group (a counter read in its own update) is marked by the group as a whole.
function labelGroup(group: Binding[], skeletons: Map<Binding, Skeleton[]>): void {
  const members = new Set(group);
  const label = (binding: Binding) => (members.has(binding) ? "↺" : binding.label);
  const own = group.map((binding) =>
    [...new Set((skeletons.get(binding) ?? []).map((one) => filled(one, label)))].sort().join("\n"),
  );
  const whole = digest([...own].sort().join("\n\n"));
  group.forEach((binding, k) => {
    const global = binding.scope ? "" : `$${binding.name}`;
    binding.label =
      global && !binding.sources.length ? global : digest(`${global}\n${whole}\n${own[k]}`);
  });
}

// A write of words alone counts only on a name whose value is read as a key, and a name shares an object only when
// a write into it counts.
function counted(built: Map<Binding, Skeleton[]>, keyed: Set<Binding>): Map<Binding, Skeleton[]> {
  const out = new Map<Binding, Skeleton[]>();
  for (const [binding, list] of built) {
    const spelled = keyed.has(binding);
    const kept = list.filter((one) => spelled || !one.maybe);
    out.set(binding, spelled ? kept : kept.map((one) => ({ ...one, parts: one.plain })));
  }
  for (const [binding, list] of out)
    out.set(
      binding,
      list.filter((one) => !one.link || Boolean(out.get(one.link)?.length)),
    );
  return out;
}

function labelAll(page: Page): void {
  const built = new Map<Binding, Skeleton[]>();
  for (let k = 0; k < page.all.length; k += 1) {
    const binding = page.all[k] as Binding;
    built.set(
      binding,
      binding.sources.map((one) => skeletonOf(page, one)),
    );
  }
  const skeletons = counted(built, reach(dependencies(built, true), page.keyed));
  for (const group of new Components(dependencies(skeletons)).run(page.all))
    labelGroup(group, skeletons);
}

export interface Bindings {
  /** The labels of the names `node` reads from outside itself, in the order they appear. */
  fingerprint(node: Ast): string;
}

function firstAt(spots: Spot[], start: number): number {
  let [low, high] = [0, spots.length];
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((spots[mid] as Spot).start < start) low = mid + 1;
    else high = mid;
  }
  return low;
}

function fingerprintOf(page: Page, node: Ast): string {
  const spots = page.spots[page.trees.get(node) ?? -1] ?? [];
  const labels: string[] = [];
  for (let k = firstAt(spots, Number(node.start)); k < spots.length; k += 1) {
    const spot = spots[k] as Spot;
    if (spot.start >= Number(node.end)) break;
    if (!inside(spot.binding, node, page)) labels.push(spot.binding.label);
  }
  return labels.length ? ` ⟦${labels.join(" ")}⟧` : "";
}

/** Labels for every name in a page's scripts, read together: a global one script writes is the one another reads. */
export function bindingsOf(trees: Ast[], kept: Kept, settings: Settings): Bindings {
  const page: Page = {
    refs: new WeakMap(),
    parents: new WeakMap(),
    trees: new WeakMap(),
    locals: new WeakMap(),
    globals: new Map(),
    all: [],
    nodes: [],
    spots: trees.map(() => []),
    kept,
    aliases: [],
    writes: [],
    keyed: new Set(),
    results: new Map(),
    settings,
    lifted: new WeakMap(),
    calls: [],
    instances: new WeakSet(),
  };
  trees.forEach((tree, k) => visit(page, tree, [], null, k, false));
  for (const spots of page.spots) spots.sort((a, b) => a.start - b.start);
  for (const node of page.nodes) sourcesOf(page, node);
  spreadWrites(page);
  labelAll(page);
  const seen = new WeakMap<Ast, string>();
  return {
    fingerprint(node) {
      const known = seen.get(node);
      if (known !== undefined) return known;
      const out = fingerprintOf(page, node);
      seen.set(node, out);
      return out;
    },
  };
}
