// A form is counted by its text, and the same text where its names stand for other values would pass as the page's
// own. Each name gets a label from how it is given values: its declaration, every write to it, and for a parameter
// every call that passes it one. Words and numbers are left out of a label, except words a lookup could use to reach
// what the check refuses, so an edit that changes only them keeps every label.
import { createHash } from "node:crypto";
import { type Ast, childrenOf, isAst, nameOf, patternLeaves, scopeOf } from "./editScope.js";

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
}

interface Write {
  binding: Binding;
  source: Source;
}

interface Spot {
  start: number;
  binding: Binding;
}

interface Page {
  refs: WeakMap<Ast, Binding>;
  parents: WeakMap<Ast, Ast | null>;
  trees: WeakMap<Ast, number>;
  locals: WeakMap<Ast, Map<string, Binding>>;
  globals: Map<string, Binding>;
  all: Binding[];
  nodes: Ast[];
  written: WeakSet<Ast>;
  calls: Ast[];
  reach: Reaching[] | null;
  onWindow: Set<string>;
  spots: Spot[][];
  kept: Kept;
  aliases: [Binding, Binding][];
  writes: Write[];
}

type Kept = (word: string) => boolean;
type Reaching = [Ast, string | null | undefined];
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

function bindingIn(page: Page, scope: Ast | null, name: string, tree: number): Binding {
  const names = scope ? (page.locals.get(scope) ?? new Map<string, Binding>()) : page.globals;
  if (scope) page.locals.set(scope, names);
  let found = names.get(name);
  if (!found) {
    found = { name, scope, tree: scope ? tree : -1, sources: [], uses: [], label: "" };
    names.set(name, found);
    page.all.push(found);
  }
  return found;
}

function resolve(page: Page, name: string, frames: Frame[], tree: number): Binding {
  for (let k = frames.length - 1; k >= 0; k -= 1) {
    const frame = frames[k] as Frame;
    if (frame.names.has(name)) return bindingIn(page, frame.node, name, tree);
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

const WRITTEN: Record<string, (node: Ast) => unknown[]> = {
  AssignmentExpression: (node) => identifiers(node.left),
  UpdateExpression: (node) => identifiers(node.argument),
  ForInStatement: (node) => identifiers(node.left),
  ForOfStatement: (node) => identifiers(node.left),
  VariableDeclarator: (node) => identifiers(node.id),
  CatchClause: (node) => identifiers(node.param),
  ClassDeclaration: (node) => [node.id],
  ClassExpression: (node) => [node.id],
};

function writtenNames(node: Ast): unknown[] {
  if (isFunctionLike(node)) return [node.id, ...(node.params as unknown[]).flatMap(identifiers)];
  return WRITTEN[node.type]?.(node) ?? [];
}

function noted(page: Page, node: Ast): void {
  page.nodes.push(node);
  for (const one of writtenNames(node)) if (isAst(one)) page.written.add(one);
  if (isCall(node)) page.calls.push(node);
  const left = node.type === "AssignmentExpression" ? (node.left as Ast) : null;
  if (left && isName(left.object) && WINDOWS.has(String(left.object.name)))
    page.onWindow.add(memberName(left));
}

function visit(page: Page, node: Ast, frames: Frame[], parent: Ast | null, tree: number): void {
  page.parents.set(node, parent);
  page.trees.set(node, tree);
  if (node.type === "Identifier") {
    const binding = resolve(page, String(node.name), frames, tree);
    page.refs.set(node, binding);
    binding.uses.push(node);
    page.spots[tree]?.push({ start: Number(node.start), binding });
    return;
  }
  const own = scopeOf(node);
  // A classic script's top-level let and const are shared with every other script on the page.
  const shared = node.type === "Program" && node.sourceType !== "module";
  const inner = own && !shared ? [...frames, { node, names: own }] : frames;
  // A switch's cases declare names for the cases only: its discriminant is read in the scope around it.
  for (const child of childrenOf(node, NOT_NAMES[node.type]?.(node) ?? []))
    visit(page, child, child === node.discriminant ? frames : inner, node, tree);
  noted(page, node);
}

interface Context {
  how: string;
  nodes: unknown[];
  mask?: Ast;
  args?: unknown[];
}

function argumentsAt(context: Context, at: number): unknown[] {
  if (!context.args) return context.nodes;
  const spread = context.args.some((one) => isAst(one) && one.type === "SpreadElement");
  return spread ? context.args : [context.args[at] ?? null];
}

const memberName = (node: unknown) =>
  isAst(node) && node.type === "MemberExpression" && !node.computed
    ? (nameOf(node.property) ?? "")
    : "";

const SPREADS = new Set(["call", "apply"]);

function rootOf(node: Ast): Ast {
  let at = node;
  while (at.type === "MemberExpression" || at.type === "CallExpression")
    at = (at.type === "MemberExpression" ? at.object : at.callee) as Ast;
  return at;
}

// A method read off a global the scripts never write (gsap.set, document.querySelector) is the browser's or a
// library's, never one of the page's functions.
function browsers(page: Page, member: Ast): boolean {
  const root = rootOf(member);
  const binding = isName(root) ? page.refs.get(root) : undefined;
  if (!binding || binding.scope || WINDOWS.has(binding.name) || page.onWindow.has(binding.name))
    return false;
  return !binding.uses.some((use) => page.written.has(use));
}

// The name a call finds its function by, past `.call` and `.apply`: null when it could be any function (a computed
// or built callee, or a parameter's value), undefined when it runs none of the page's held functions (the callee is
// the function itself, or a method of the browser's).
function reachName(page: Page, call: Ast): string | null | undefined {
  const callee = call.callee as Ast;
  const via = SPREADS.has(memberName(callee)) ? (callee.object as Ast) : callee;
  if (isFunctionLike(via)) return undefined;
  if (via.type === "MemberExpression" && !via.computed)
    return browsers(page, via) ? undefined : memberName(via);
  if (via.type !== "Identifier") return null;
  const scope = page.refs.get(via)?.scope;
  return scope && (isFunctionLike(scope) || scope.type === "CatchClause") ? null : String(via.name);
}

function reachedBy(call: Ast): Context {
  const args = call.arguments as unknown[];
  const through = memberName(call.callee);
  if (through === "call") return { how: "reached by call", nodes: [], args: args.slice(1) };
  if (through === "apply") return { how: "reached by apply", nodes: args.slice(1) };
  return { how: "reached", nodes: [], args };
}

/** The calls that could run a function the page holds by one of `names`. */
function reached(page: Page, names: Set<string>): Context[] {
  page.reach ??= page.calls.map((call): Reaching => [call, reachName(page, call)]);
  return page.reach
    .filter(([, name]) => name === null || (name !== undefined && names.has(name)))
    .map(([call]) => reachedBy(call));
}

function heldName(around: Ast | null, use: Ast): string {
  if (!around) return "";
  if (MEMBER_HOLDERS.has(around.type) && around.value === use && !around.computed)
    return nameOf(around.key) ?? "";
  if (around.type === "VariableDeclarator" && around.init === use) return nameOf(around.id) ?? "";
  if (around.type !== "AssignmentExpression" || around.right !== use) return "";
  return nameOf(around.left) ?? memberName(around.left);
}

function useContext(page: Page, use: Ast, names: Set<string>): Context {
  const around = page.parents.get(use) ?? null;
  if (isCall(around) && around.callee === use)
    return { how: "called", nodes: [], args: around.arguments as unknown[] };
  if (isCall(around)) return { how: "handed", nodes: [around], mask: use };
  names.add(heldName(around, use));
  return { how: "held", nodes: [around], mask: use };
}

function usesOf(page: Page, binding: Binding): Context[] {
  const names = new Set<string>();
  const out = binding.uses
    .filter((use) => !page.written.has(use))
    .map((use) => useContext(page, use, names));
  if (names.size) out.push(...reached(page, names));
  return out.length ? out : [{ how: "never used", nodes: [] }];
}

function functionBinding(page: Page, fn: Ast, holder: Ast | null): Binding | undefined {
  if (fn.type === "FunctionDeclaration") return isName(fn.id) ? page.refs.get(fn.id) : undefined;
  if (holder?.type === "VariableDeclarator" && holder.init === fn && isName(holder.id))
    return page.refs.get(holder.id);
  if (holder?.type === "AssignmentExpression" && holder.right === fn && isName(holder.left))
    return page.refs.get(holder.left);
  return undefined;
}

const MEMBER_HOLDERS = new Set(["Property", "MethodDefinition", "PropertyDefinition"]);

// A method of an object written into a call's arguments is run by what was called, so the call is its context.
function handedObject(page: Page, holder: Ast | null): Ast | null {
  const object = holder?.type === "Property" ? page.parents.get(holder) : null;
  const call = object ? page.parents.get(object) : null;
  return isCall(call) && call.callee !== object ? call : null;
}

function contextsOf(page: Page, fn: Ast): Context[] {
  const holder = page.parents.get(fn) ?? null;
  if (isCall(holder) && holder.callee === fn)
    return [{ how: "run", nodes: [], args: holder.arguments as unknown[] }];
  if (isCall(holder)) return [{ how: "handed", nodes: [holder], mask: fn }];
  const binding = functionBinding(page, fn, holder);
  if (binding) return usesOf(page, binding);
  const call = handedObject(page, holder);
  const named = reached(page, new Set([heldName(holder, fn)]));
  return [
    call ? { how: "handed", nodes: [call], mask: fn } : { how: "held", nodes: [holder], mask: fn },
    ...named,
  ];
}

function given(page: Page, pattern: unknown, how: string, nodes: unknown[], mask?: Ast): void {
  const leaves = identifiers(pattern);
  const sites = new Set(leaves);
  for (const site of leaves)
    page.refs.get(site)?.sources.push({ how, nodes: [pattern, ...nodes], site, sites, mask });
}

function parameters(page: Page, fn: Ast): void {
  const params = fn.params as unknown[];
  if (!params.length) return;
  const contexts = contextsOf(page, fn);
  params.forEach((param, at) => {
    for (const context of contexts)
      given(
        page,
        param,
        `parameter ${at} ${context.how}`,
        argumentsAt(context, at),
        context.mask ?? fn,
      );
  });
}

function named(page: Page, node: Ast, how: string): void {
  if (isName(node.id)) page.refs.get(node.id)?.sources.push({ how, nodes: [node], site: node.id });
}

function aliased(page: Page, target: unknown, value: unknown): void {
  const [one, other] = [target, value].map((node) =>
    isName(node) ? page.refs.get(node) : undefined,
  );
  if (one && other) page.aliases.push([one, other]);
}

function declared(page: Page, node: Ast): void {
  const declaration = page.parents.get(node) as Ast;
  const loop = page.parents.get(declaration);
  const kind = String(declaration.kind);
  if (loop && loop.left === declaration)
    return given(page, node.id, `${loop.type} ${kind}`, [loop.right]);
  given(page, node.id, kind, [node.init ?? null]);
  aliased(page, node.id, node.init);
}

function memberGiven(page: Page, member: Ast, value: unknown): void {
  const binding = isName(member.object) ? page.refs.get(member.object) : undefined;
  const key = member.computed
    ? member.property
    : wordShape(nameOf(member.property) ?? "", page.kept);
  if (!binding || [key, value].every((one) => wordsOnly(one, page.kept))) return;
  if (binding.scope || !WINDOWS.has(binding.name))
    page.writes.push({ binding, source: { how: "member", nodes: [key, value] } });
  else if (!member.computed)
    bindingIn(page, null, nameOf(member.property) ?? "", -1).sources.push({
      how: "window",
      nodes: [value],
    });
}

function written(page: Page, target: unknown, how: string, value: unknown): void {
  given(page, target, how, [value]);
  for (const leaf of patternLeaves(target))
    if (leaf.type === "MemberExpression") memberGiven(page, leaf, value);
}

function looped(page: Page, loop: Ast): void {
  if ((loop.left as Ast).type !== "VariableDeclaration")
    written(page, loop.left, loop.type, loop.right);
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
  const binding = isName(target) ? page.refs.get(target) : undefined;
  if (binding && !args.every((one) => wordsOnly(one, page.kept)))
    page.writes.push({ binding, source: { how, nodes: args } });
}

function sharing(page: Page): Map<Binding, Binding[]> {
  const edges = new Map<Binding, Binding[]>();
  const link = (one: Binding, other: Binding) => edges.set(one, [...(edges.get(one) ?? []), other]);
  for (const [one, other] of page.aliases) {
    link(one, other);
    link(other, one);
  }
  return edges;
}

function sameObject(edges: Map<Binding, Binding[]>, start: Binding): Binding[] {
  const seen = new Set([start]);
  for (const one of seen) for (const next of edges.get(one) ?? []) seen.add(next);
  return [...seen];
}

// A write through one name changes the object every name it was copied to or from still holds. A global the scripts
// never declare (document, gsap) is the browser's, and a write to one of its members labels none of the page's names.
function spreadWrites(page: Page): void {
  const edges = sharing(page);
  const own = new Set(page.all.filter((one) => one.scope || one.sources.length));
  for (const { binding, source } of page.writes)
    for (const one of sameObject(edges, binding)) if (own.has(one)) one.sources.push(source);
}

const GIVES: Record<string, (page: Page, node: Ast) => void> = {
  VariableDeclarator: declared,
  FunctionDeclaration: (page, node) => named(page, node, "function"),
  FunctionExpression: (page, node) => named(page, node, "self"),
  ClassDeclaration: (page, node) => named(page, node, "class"),
  ClassExpression: (page, node) => named(page, node, "self class"),
  CatchClause: (page, node) =>
    given(page, node.param, "catch", [(page.parents.get(node) as Ast | null)?.block ?? null]),
  AssignmentExpression: (page, node) => {
    written(page, node.left, `assign ${node.operator}`, node.right);
    if (node.operator === "=") aliased(page, node.left, node.right);
  },
  UpdateExpression: (page, node) => given(page, node.argument, `update ${node.operator}`, []),
  ForInStatement: looped,
  ForOfStatement: looped,
  CallExpression: mutated,
};

function sourcesOf(page: Page, node: Ast): void {
  GIVES[node.type]?.(page, node);
  if (isFunctionLike(node)) parameters(page, node);
}

// Words and numbers as one mark, so a label survives an edit to them.
const WORDS = "‹›";

function wordShape(text: string, kept: Kept): string {
  return kept(text) ? JSON.stringify(text) : WORDS;
}

function literalShape(node: unknown, kept: Kept): string | null {
  if (!isAst(node)) return null;
  if (node.type === "Literal") {
    const regex = node.regex as { pattern: string; flags: string } | undefined;
    if (regex) return `/${regex.pattern}/${regex.flags}`;
    return typeof node.value === "string" ? wordShape(node.value, kept) : WORDS;
  }
  if (node.type === "TemplateElement")
    return wordShape(String((node.value as { cooked?: unknown }).cooked ?? ""), kept);
  if (node.type === "TemplateLiteral" && !(node.expressions as unknown[]).length)
    return literalShape((node.quasis as Ast[])[0], kept);
  if (node.type === "UnaryExpression")
    return literalShape(node.argument, kept) === WORDS ? WORDS : null;
  return null;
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
function wordsIn(node: unknown, kept: Kept): Set<string> | null {
  if (typeof node === "string") return new Set(node === WORDS ? [] : [node]);
  if (!isAst(node)) return null;
  const shape = literalShape(node, kept);
  if (shape !== null)
    return shape === WORDS ? new Set() : shape.startsWith('"') ? new Set([shape]) : null;
  const out = new Set<string>();
  for (const part of partsOf(node, kept) ?? [null]) {
    const found = wordsIn(part, kept);
    if (!found) return null;
    for (const one of found) out.add(one);
  }
  return out;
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
  slots: Binding[];
}

const SKIP_FIELDS = new Set(["type", "start", "end", "loc", "range", "raw"]);

class Writer {
  parts: string[] = [""];
  slots: Binding[] = [];
  constructor(
    readonly page: Page,
    readonly source: Source,
    readonly root: Ast,
  ) {}
  text(more: string): void {
    this.parts[this.parts.length - 1] += more;
  }
  slot(binding: Binding): void {
    this.slots.push(binding);
    this.parts.push("");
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

// `window.x` reads the same value as a bare `x` the scripts never declare.
function windowRead(node: Ast, page: Page): Binding | null {
  if (node.type !== "MemberExpression" || node.computed || !isName(node.object)) return null;
  const object = page.refs.get(node.object);
  if (!object || object.scope || !WINDOWS.has(object.name)) return null;
  return bindingIn(page, null, nameOf(node.property) ?? "", -1);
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

function shapeInto(node: unknown, out: Writer): void {
  if (!isAst(node))
    return out.text(node === null || node === undefined ? "∅," : `${String(node)},`);
  if (node === out.source.mask) return out.text("ƒ");
  if (node.type === "Identifier") return nameInto(node, out);
  const word = literalShape(node, out.page.kept) ?? containerShape(node, out.page.kept);
  if (word !== null) return out.text(word);
  const read = windowRead(node, out.page);
  if (read) return out.slot(read);
  out.text(`(${node.type}`);
  for (const [key, value] of Object.entries(node)) fieldInto(key, value, out);
  out.text(")");
}

function skeletonOf(page: Page, source: Source): Skeleton {
  const parts: string[] = [`${source.how}:`];
  const slots: Binding[] = [];
  for (const node of source.nodes) {
    const out = new Writer(page, source, isAst(node) ? node : ({ type: "None" } as Ast));
    shapeInto(node, out);
    parts[parts.length - 1] += out.parts[0];
    parts.push(...out.parts.slice(1));
    slots.push(...out.slots);
  }
  return { parts, slots };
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

function dependencies(skeletons: Map<Binding, Skeleton[]>): Map<Binding, Binding[]> {
  return new Map(
    [...skeletons].map(([binding, list]) => [
      binding,
      [...new Set(list.flatMap((one) => one.slots))],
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

  private step(work: [Binding, number][]): void {
    const top = work[work.length - 1] as [Binding, number];
    const [binding, at] = top;
    const edges = this.edges.get(binding) ?? [];
    const to = edges[at];
    top[1] = at + 1;
    if (to && !this.index.has(to)) {
      this.open(to);
      work.push([to, 0]);
    } else if (to && this.held.has(to)) this.lower(binding, this.index.get(to) ?? 0);
    else if (!to) {
      work.pop();
      const parent = work[work.length - 1];
      if (parent) this.lower(parent[0], this.low.get(binding) ?? 0);
      this.close(binding);
    }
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

function labelAll(page: Page): void {
  const skeletons = new Map<Binding, Skeleton[]>();
  for (let k = 0; k < page.all.length; k += 1) {
    const binding = page.all[k] as Binding;
    skeletons.set(
      binding,
      binding.sources.map((one) => skeletonOf(page, one)),
    );
  }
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
export function bindingsOf(trees: Ast[], kept: Kept): Bindings {
  const page: Page = {
    refs: new WeakMap(),
    parents: new WeakMap(),
    trees: new WeakMap(),
    locals: new WeakMap(),
    globals: new Map(),
    all: [],
    nodes: [],
    written: new WeakSet(),
    calls: [],
    reach: null,
    onWindow: new Set(),
    spots: trees.map(() => []),
    kept,
    aliases: [],
    writes: [],
  };
  trees.forEach((tree, k) => visit(page, tree, [], null, k));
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
