import { childNodes } from "./gsapInline.js";
import { findPropertyNode } from "./gsapParserAcorn.js";

// acorn ESTree nodes are structurally untyped; mirror gsapParserAcorn.ts.
type Node = any;

/** Array methods that leave the array as it was. */
const READS_ONLY = new Set(
  "at every filter find findIndex forEach includes indexOf join map reduce slice some".split(" "),
);

/** Array methods that show each entry to their callback and return none of them. */
const LOOPS = new Set("every findIndex forEach map some".split(" "));

/** The variables a declaration, parameter or assignment target writes to; `clock.t` writes to `clock`. */
function writtenNames(target: Node): string[] {
  if (target.type === "Identifier") return [target.name];
  if (target.type === "MemberExpression") return writtenNames(target.object);
  if (target.type === "AssignmentPattern") return writtenNames(target.left);
  if (target.type === "Property") return writtenNames(target.value);
  return childNodes(target).flatMap(writtenNames);
}

const isPropertyName = (node: Node, parent: Node) =>
  !parent.computed && (parent.property === node || (parent.key === node && parent.value !== node));

/** What `clock.times[0]` reads: `clock`, then "times" and "0"; null stands for a key only the running script knows. */
interface Path {
  name: string;
  keys: Array<string | null>;
}

function pathOf(node: Node): Path | undefined {
  if (node.type === "Identifier") return { name: node.name, keys: [] };
  const holder = node.type === "MemberExpression" ? pathOf(node.object) : undefined;
  if (!holder) return undefined;
  const { computed, property } = node;
  const written = property.type === "Literal" ? String(property.value) : null;
  return { name: holder.name, keys: [...holder.keys, computed ? written : property.name] };
}

const isInside = (inner: Path, outer: Path) =>
  inner.name === outer.name &&
  inner.keys.length > outer.keys.length &&
  outer.keys.every((key, i) => key === null || inner.keys[i] === null || key === inner.keys[i]);

/** What a loop's callback calls each entry; nothing when it also takes the list, which it could then change. */
function callbackEntry([callback]: Node[], method: string): Node | undefined {
  const params: Node[] = callback?.params ?? [];
  const isPlain = params.length <= 2 && params.every((param) => param.type === "Identifier");
  return LOOPS.has(method) && isPlain ? params[0] : undefined;
}

/** The variable that holds each entry of the list at `node` while a loop runs over it. */
function entryName(node: Node, parent: Node, method: string): string | undefined {
  const ofCallback = parent.callee === node && callbackEntry(parent.arguments, method);
  const entry = parent.type === "ForOfStatement" ? parent.left.declarations?.[0].id : ofCallback;
  return entry?.type === "Identifier" ? entry.name : undefined;
}

/** Whether a call like `list.forEach(...)` may change the list itself, its callback's third argument included. */
const mayChangeList = (call: Node, method: string) =>
  !READS_ONLY.has(method) || (call.arguments ?? []).some((arg: Node) => arg.params?.length > 2);

interface ScriptNames {
  /** What each declaration of a name starts it at; null for a loop's variable or no value. */
  inits: Map<string, Array<Node | null>>;
  /** The functions that take a name as a parameter: inside one, the name is whatever its caller passed. */
  parameterOf: Map<string, Node[]>;
  changed: Set<string>;
  /** Paths other code is given, so an object there may change where this cannot see it. */
  handedOut: Map<string, Path>;
  /** The variables that hold a list's entries in turn, with the path those entries sit at. */
  entries: Array<{ entry: string; path: Path }>;
}

function declare(names: ScriptNames, target: Node, init: Node | null) {
  for (const name of target ? writtenNames(target) : [])
    names.inits.set(name, [...(names.inits.get(name) ?? []), init]);
}

function change(names: ScriptNames, target: Node) {
  for (const name of writtenNames(target)) names.changed.add(name);
}

const noteFunction: NoteNames = (node, names) => {
  if (node.id) declare(names, node.id, null);
  for (const name of node.params.flatMap(writtenNames))
    names.parameterOf.set(name, [...(names.parameterOf.get(name) ?? []), node]);
};

const noteLoopTarget: NoteNames = (node, names) => {
  if (node.left.type !== "VariableDeclaration") change(names, node.left);
};

type NoteNames = (node: Node, names: ScriptNames, parent: Node) => void;

/** Eight keys are enough: a shorter path holds back more, and a loop that reuses its list's name comes to an end. */
function handOut(names: ScriptNames, { name, keys }: Path) {
  const path = { name, keys: keys.slice(0, 8) };
  names.handedOut.set(JSON.stringify(path), path);
}

/** What the code around a path gets: the thing itself or, from a list that is only read, its entries. */
function givenPath(path: Path, node: Node, parent: Node, method: string): Path {
  const isCalled = parent.callee === node && path.keys.length > 0;
  const keys = isCalled ? path.keys.slice(0, -1) : path.keys;
  const isListRead = isCalled
    ? !mayChangeList(parent, method)
    : /^(Spread|ForOf)/.test(parent.type);
  return { name: path.name, keys: isListRead ? [...keys, null] : keys };
}

const isCompared = (parent: Node) =>
  parent.type === "BinaryExpression" || parent.type === "UnaryExpression";

const noteRead: NoteNames = (node, names, parent) => {
  const path = pathOf(node);
  if (!path || parent.object === node || isCompared(parent)) return;
  const method = path.keys.at(-1) ?? "";
  const given = givenPath(path, node, parent, method);
  const entry = entryName(node, parent, method);
  if (entry) names.entries.push({ entry, path: given });
  else handOut(names, given);
};

const NOTES: Record<string, NoteNames | undefined> = {
  VariableDeclarator: (node, names) => declare(names, node.id, node.init ?? null),
  FunctionDeclaration: noteFunction,
  FunctionExpression: noteFunction,
  ArrowFunctionExpression: noteFunction,
  CatchClause: (node, names) => declare(names, node.param, null),
  AssignmentExpression: (node, names) => change(names, node.left),
  UpdateExpression: (node, names) => change(names, node.argument),
  ForInStatement: noteLoopTarget,
  ForOfStatement: noteLoopTarget,
  MemberExpression: noteRead,
  UnaryExpression: (node, names) => {
    if (node.operator === "delete") change(names, node.argument);
  },
  Identifier: (node, names, parent) => {
    const isDeclared = parent.id === node || parent.params?.includes(node);
    if (!isDeclared && !isPropertyName(node, parent)) noteRead(node, names, parent);
  },
};

function readNames(program: Node): ScriptNames {
  const names: ScriptNames = {
    inits: new Map(),
    parameterOf: new Map(),
    changed: new Set(),
    handedOut: new Map(),
    entries: [],
  };
  const visit = (node: Node, parent: Node): void => {
    NOTES[node.type]?.(node, names, parent);
    for (const child of childNodes(node)) visit(child, node);
  };
  visit(program, {});
  // What happens to an entry happens in its list; a map grows while it is walked, so nested loops are followed too.
  for (const { entry, path } of names.entries) if (names.changed.has(entry)) handOut(names, path);
  for (const { name, keys } of names.handedOut.values())
    for (const { entry, path } of names.entries)
      if (entry === name) handOut(names, { ...path, keys: [...path.keys, ...keys] });
  return names;
}

/** The part of a literal object or list at `key`; none when a spread or a computed key may hold or hide it. */
function partAt(holder: Node | undefined, key: unknown): Node | undefined {
  const parts: Node[] = holder?.elements ?? holder?.properties ?? [];
  if (parts.some((part) => part?.type === "SpreadElement" || part?.computed)) return undefined;
  return holder?.type === "ArrayExpression"
    ? parts[key as number]
    : findPropertyNode(holder, String(key));
}

/**
 * Says whether an expression is worth the same number wherever the script runs it. `resolve` reads a name as its
 * first value, which is wrong for a running time (`t += 4`), one built from a loop's index, or two names spelled alike.
 */
export function fixedValueTest(program: Node, resolve: (node: Node) => unknown) {
  const { inits, parameterOf, changed, handedOut } = readNames(program);
  const given = [...handedOut.values()];
  const known = new Map<string, boolean>();

  const isFixedName = (name: string): boolean => {
    const cached = known.get(name);
    if (cached !== undefined) return cached;
    known.set(name, false); // A name that reads itself has no fixed value.
    const starts = inits.get(name) ?? [];
    const value = starts[0] && resolve(starts[0]);
    const fixed =
      value !== undefined &&
      value !== null &&
      !changed.has(name) &&
      starts.every((init) => init && resolve(init) === value && isFixed(init));
    known.set(name, fixed);
    return fixed;
  };

  const isParameter = ({ name, start }: Node) =>
    (parameterOf.get(name) ?? []).some((fn) => start >= fn.start && start < fn.end);

  /** The literal a name holds, while nothing can have changed it. */
  const literalOf = (name: string): Node | undefined => {
    const starts = inits.get(name) ?? [];
    if (starts.length !== 1 || changed.has(name)) return undefined;
    return starts[0] ?? undefined;
  };

  /** The literal a path like `TIMES.intro` or `CUTS[1]` reads. */
  const literalAt = (node: Node): Node | undefined => {
    if (node.type === "Identifier") return isParameter(node) ? undefined : literalOf(node.name);
    if (node.type !== "MemberExpression") return node;
    if (!node.computed) return partAt(literalAt(node.object), node.property.name);
    return isFixed(node.property)
      ? partAt(literalAt(node.object), resolve(node.property))
      : undefined;
  };

  const isFixed = (node: Node): boolean => {
    if (node.type === "Identifier") return !isParameter(node) && isFixedName(node.name);
    if (node.type !== "MemberExpression") return childNodes(node).every(isFixed);
    if (node.object.name === "Math") return true;
    const path = pathOf(node);
    if (!path || given.some((outer) => isInside(path, outer))) return false;
    const literal = literalAt(node);
    return literal ? isFixed(literal) : false;
  };
  return isFixed;
}
