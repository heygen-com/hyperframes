import { childNodes } from "./gsapInline.js";
import { findPropertyNode } from "./gsapParserAcorn.js";

// acorn ESTree nodes are structurally untyped; mirror gsapParserAcorn.ts.
type Node = any;

/** Array methods that leave the array as it was. */
const READS_ONLY = new Set(
  "at every filter find findIndex forEach includes indexOf join map reduce slice some".split(" "),
);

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

const isStraightPath = (node: Node): boolean =>
  node.type === "Identifier" || (node.type === "MemberExpression" && isStraightPath(node.object));

const hasWrittenKeys = (node: Node): boolean =>
  node.type !== "MemberExpression" ||
  ((!node.computed || node.property.type === "Literal") && hasWrittenKeys(node.object));

/** A value that is only compared or measured hands no object to the code around it. */
const isOnlyWeighed = (node: Node, parent: Node) =>
  parent.type === "BinaryExpression" ||
  parent.type === "UnaryExpression" ||
  (parent.callee !== node && !node.computed && node.property?.name === "length");

/** Whether a call like `list.forEach(...)` may change the list itself, its callback's third argument included. */
const mayChangeList = (call: Node, method: string) =>
  !READS_ONLY.has(method) || (call.arguments ?? []).some((arg: Node) => arg.params?.length > 2);

interface ScriptNames {
  resolve: (node: Node) => unknown;
  /** What each declaration of a name starts it at; null for a loop's variable or no value. */
  inits: Map<string, Array<Node | null>>;
  /** The functions that take a name as a parameter: inside one, the name is whatever its caller passed. */
  parameterOf: Map<string, Node[]>;
  changed: Set<string>;
  /** Names used whole, so an object they hold may change where this cannot see it. */
  passedOn: Set<string>;
  /** Names that hand out an object held inside theirs, so only what that inner object holds may change. */
  partsPassedOn: Set<string>;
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

/** Whether reading this path gives other code an object it could change, not a plain value. */
function handsOutObject(node: Node, names: ScriptNames, parent: Node): boolean {
  if (parent.object === node || !isStraightPath(node) || isOnlyWeighed(node, parent)) return false;
  const value = parent.callee === node ? node.object : node;
  return !hasWrittenKeys(value) || names.resolve(value) === undefined;
}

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
  MemberExpression: (node, names, parent) => {
    if (!handsOutObject(node, names, parent)) return;
    const mayChangeAll = parent.callee === node && mayChangeList(parent, node.property.name);
    for (const name of writtenNames(node))
      (mayChangeAll ? names.passedOn : names.partsPassedOn).add(name);
  },
  UnaryExpression: (node, names) => {
    if (node.operator === "delete") change(names, node.argument);
  },
  Identifier: (node, names, parent) => {
    if (parent.id === node || parent.object === node || isPropertyName(node, parent)) return;
    if (isOnlyWeighed(node, parent)) return;
    const isListRead = parent.type === "SpreadElement" || parent.type === "ForOfStatement";
    (isListRead ? names.partsPassedOn : names.passedOn).add(node.name);
  },
};

function readNames(program: Node, resolve: ScriptNames["resolve"]): ScriptNames {
  const names: ScriptNames = {
    resolve,
    inits: new Map(),
    parameterOf: new Map(),
    changed: new Set(),
    passedOn: new Set(),
    partsPassedOn: new Set(),
  };
  const visit = (node: Node, parent: Node): void => {
    NOTES[node.type]?.(node, names, parent);
    for (const child of childNodes(node)) visit(child, node);
  };
  visit(program, {});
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
  const { inits, parameterOf, changed, passedOn, partsPassedOn } = readNames(program, resolve);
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
    if (starts.length !== 1 || changed.has(name) || passedOn.has(name)) return undefined;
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
    const isInnerPart = node.object.type === "MemberExpression";
    if (isInnerPart && writtenNames(node).some((name) => partsPassedOn.has(name))) return false;
    const literal = literalAt(node);
    return literal ? isFixed(literal) : false;
  };
  return isFixed;
}
