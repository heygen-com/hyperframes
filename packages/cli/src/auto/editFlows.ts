// Where a value goes: what an expression can hand over, where it is read as a key, and where its members are read.
import { type Ast, isAst, isFunctionNode, nameOf } from "./editScope.js";

export const ITERATES = new Set(
  "forEach map filter some every find findIndex findLast findLastIndex flatMap reduce reduceRight".split(
    " ",
  ),
);
const ELEMENTS = new Set(
  "find findLast at pop shift slice filter concat flat reverse sort".split(" "),
);

const NAME_ARGS = new Map(
  Object.entries({
    setAttribute: 0,
    getAttribute: 0,
    removeAttribute: 0,
    toggleAttribute: 0,
    hasAttribute: 0,
    setAttributeNS: 1,
    getAttributeNS: 1,
    removeAttributeNS: 1,
    setProperty: 0,
    removeProperty: 0,
    addEventListener: 0,
    removeEventListener: 0,
  }),
);
// The arguments after the target that hold settings or members to copy; a tween's position is not one.
const OBJECT_ARGS = new Map(
  Object.entries({ assign: Infinity, defineProperties: 1, set: 1, to: 1, from: 1, fromTo: 2 }),
);
const objectArgs = (call: Ast): unknown[] =>
  (call.arguments as unknown[]).slice(1, (OBJECT_ARGS.get(calleeName(call)) ?? 0) + 1);

export function calleeName(call: Ast): string {
  const callee = call.callee as Ast;
  return callee.type === "MemberExpression" && !callee.computed
    ? (nameOf(callee.property) ?? "")
    : "";
}

const elementOf = (call: Ast): unknown[] | null =>
  ELEMENTS.has(calleeName(call)) ? [(call.callee as Ast).object] : null;

type Flows = Record<string, (node: Ast) => unknown[] | null>;

const FLOWS: Flows = {
  ConditionalExpression: (node) => [node.consequent, node.alternate],
  LogicalExpression: (node) => [node.left, node.right],
  SequenceExpression: (node) => (node.expressions as unknown[]).slice(-1),
  ArrayExpression: (node) => node.elements as unknown[],
  ObjectExpression: (node) =>
    (node.properties as Ast[]).map((one) => (one.type === "Property" ? one.value : one)),
  SpreadElement: (node) => [node.argument],
  AssignmentExpression: (node) => [node.right],
  AwaitExpression: (node) => [node.argument],
  ChainExpression: (node) => [node.expression],
  ParenthesizedExpression: (node) => [node.expression],
  MemberExpression: (node) => (node.computed ? [node.object] : []),
  CallExpression: elementOf,
};

const isLeaf = (node: Ast) => node.type === "Identifier" || isFunctionNode(node);

function leavesBy(node: unknown, flows: Flows): Ast[] {
  const out: Ast[] = [];
  const work: unknown[] = [node];
  while (work.length) {
    const one = work.pop();
    if (!isAst(one)) continue;
    const next = flows[one.type]?.(one);
    if (next) work.push(...next);
    else if (next === null || isLeaf(one)) out.push(one);
  }
  return out;
}

/** The names, functions and calls whose value `node` can be or hold. */
export const valueLeaves = (node: unknown): Ast[] => leavesBy(node, FLOWS);

const NESTED = new Set(["attr", "css", "startAt", "keyframes"]);
const settingsOf = (node: Ast): unknown[] =>
  (node.properties as Ast[]).flatMap((one) => {
    if (one.type === "SpreadElement") return [one];
    return !one.computed && NESTED.has(nameOf(one.key) ?? "") ? [one.value] : [];
  });

/** The names whose own keys `node` hands over: a value itself, or a settings object's spreads and nested settings. */
export const keyLeaves = (node: unknown): Ast[] =>
  leavesBy(node, { ...FLOWS, ObjectExpression: settingsOf });

const computedKey = (node: Ast, child: Ast) => node.computed === true && child === node.key;

function nameArgument(node: Ast, child: Ast): boolean {
  const at = NAME_ARGS.get(calleeName(node));
  return at !== undefined && (node.arguments as unknown[])[at] === child;
}

const KEY_ROOTS: Record<string, (node: Ast, child: Ast) => boolean> = {
  MemberExpression: (node, child) => node.computed === true && child === node.property,
  Property: computedKey,
  PropertyDefinition: computedKey,
  MethodDefinition: computedKey,
  CallExpression: nameArgument,
};

/** Whether `child` of `node` is read as a member's or an attribute's name. */
export const readAsKey = (node: Ast, child: Ast): boolean =>
  KEY_ROOTS[node.type]?.(node, child) === true;

/** The values whose own keys become another object's: spread into it, or handed over as its settings. */
export function keyObjects(node: Ast): unknown[] {
  if (node.type === "ObjectExpression")
    return (node.properties as Ast[]).filter((one) => one.type === "SpreadElement");
  return node.type === "CallExpression" ? objectArgs(node) : [];
}

const READERS = new Set(["Object", "JSON", "Reflect"]);
const PATTERNS = new Set(["ObjectPattern", "ArrayPattern"]);
const isPattern = (node: unknown) => isAst(node) && PATTERNS.has(node.type);

function argumentsRead(call: Ast): unknown[] {
  const callee = call.callee as Ast;
  if (callee.type !== "MemberExpression") return [];
  const name = calleeName(call);
  if (ITERATES.has(name) || ELEMENTS.has(name)) return [callee.object];
  const object = callee.object as Ast;
  if (object.type === "Identifier" && READERS.has(String(object.name)))
    return call.arguments as unknown[];
  return objectArgs(call);
}

const READS: Record<string, (node: Ast) => unknown[]> = {
  ForInStatement: (node) => [node.right],
  ForOfStatement: (node) => [node.right],
  SpreadElement: (node) => [node.argument],
  VariableDeclarator: (node) => (isPattern(node.id) ? [node.init] : []),
  AssignmentExpression: (node) => (isPattern(node.left) ? [node.right] : []),
  CallExpression: argumentsRead,
};

/** The values `node` reads every member of: looped over, spread, destructured or handed to a reader of them all. */
export const readWhole = (node: Ast): unknown[] => READS[node.type]?.(node) ?? [];

const WRITTEN: Record<string, (parent: Ast, member: Ast, above: Ast | null) => boolean> = {
  AssignmentExpression: (parent, member) => parent.left === member && parent.operator === "=",
  ArrayPattern: () => true,
  RestElement: () => true,
  AssignmentPattern: (parent, member) => parent.left === member,
  ForInStatement: (parent, member) => parent.left === member,
  ForOfStatement: (parent, member) => parent.left === member,
  Property: (_parent, _member, above) => above?.type === "ObjectPattern",
};

/** Whether a member, held by `parent` inside `above`, is only written there. */
export const onlyWritten = (member: Ast, parent: Ast | null, above: Ast | null): boolean =>
  parent !== null && WRITTEN[parent.type]?.(parent, member, above) === true;
