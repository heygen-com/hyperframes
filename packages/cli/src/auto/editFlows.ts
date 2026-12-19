// Where a value goes: what an expression can hand over, where it is read as a key, and where its members are read.
import { type Ast, isAst, isFunctionNode, nameOf, settingsAt } from "./editScope.js";

export const ITERATES = new Set(
  "forEach map filter some every find findIndex findLast findLastIndex flatMap reduce reduceRight".split(
    " ",
  ),
);
const ELEMENTS = new Set("find findLast at pop shift slice filter flat reverse sort".split(" "));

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
export type Settings = Map<string, number[]>;

// The arguments that hold settings or members to copy; a tween's position is not one.
function objectArgs(call: Ast, settings: Settings): unknown[] {
  const [name, args] = [calleeName(call), call.arguments as unknown[]];
  if (name === "assign") return args.slice(1);
  const at = settingsAt(name, args, settings.get(name) ?? []);
  return [...at, ...(name === "defineProperties" ? [1] : [])].map((k) => args[k]);
}

export function calleeName(call: Ast): string {
  const callee = call.callee as Ast;
  return callee.type === "MemberExpression" && !callee.computed
    ? (nameOf(callee.property) ?? "")
    : "";
}

export const spreadOf = (list: unknown): Ast => ({ type: "SpreadElement", argument: list });

/** Past this many functions one call may run, a scan stops following the call into each of them. */
export const FANOUT = 64;

const PARAMS_AT = new Map<string, [number, number]>([
  ["call", [0, 1]],
  ["delayedCall", [1, 2]],
  ["eventCallback", [1, 2]],
]);
const PARAMS_KEY = /^(on[A-Z]\w*)Params$/;

/** A callback gsap runs with a list's elements; `quiet` where the call itself already hands the list over. */
export interface Params {
  at: Ast;
  fn: unknown;
  list: unknown;
  quiet: boolean;
}

function tweenParams(node: Ast): Params[] {
  const keyed = new Map(
    (node.properties as Ast[])
      .filter((one) => one.type === "Property" && !one.computed)
      .map((one) => [nameOf(one.key), one] as const),
  );
  return [...keyed].flatMap(([key, one]) => {
    const name = key ? PARAMS_KEY.exec(key)?.[1] : undefined;
    const callback = name ? keyed.get(name) : undefined;
    return callback ? [{ at: callback, fn: callback.value, list: one.value, quiet: false }] : [];
  });
}

export function paramsOf(node: Ast): Params[] {
  if (node.type === "ObjectExpression") return tweenParams(node);
  const name = calleeName(node);
  const at = PARAMS_AT.get(name);
  const args = node.arguments as unknown[];
  return at ? [{ at: node, fn: args[at[0]], list: args[at[1]], quiet: name === "call" }] : [];
}

const returnOf = (fn: unknown): Ast => ({ type: "ReturnOf", fn });

const carried = (node: unknown): Ast => ({ type: "Carried", node });

const handedOver = (one: unknown): Ast => {
  if (isAst(one) && isFunctionNode(one)) return returnOf(one);
  return carried(isAst(one) && one.type === "SpreadElement" ? one.argument : one);
};

// A call no rule covers may give back its object, anything it is handed, or what a function it is handed returns.
function callFlows(call: Ast, callee: Ast, args: unknown[]): unknown[] {
  const name = calleeName(call);
  if (name === "concat") return [callee.object, ...args];
  if (ELEMENTS.has(name)) return [callee.object];
  const own =
    callee.type === "MemberExpression" ? carried(callee.object) : { type: "Result", callee };
  return [own, ...args.map(handedOver)];
}

const called = (node: Ast) => callFlows(node, node.callee as Ast, node.arguments as unknown[]);

const objectFlows = (node: Ast) =>
  (node.properties as Ast[]).map((one) => {
    if (one.type !== "Property") return one;
    return one.kind === "get" ? returnOf(one.value) : one.value;
  });

type Flows = Record<string, (node: Ast) => unknown[] | null>;

const FLOWS: Flows = {
  ConditionalExpression: (node) => [node.consequent, node.alternate],
  LogicalExpression: (node) => [node.left, node.right],
  SequenceExpression: (node) => (node.expressions as unknown[]).slice(-1),
  ArrayExpression: (node) => node.elements as unknown[],
  ObjectExpression: objectFlows,
  SpreadElement: (node) => [node.argument],
  AssignmentExpression: (node) => [node.right],
  AwaitExpression: (node) => [node.argument],
  ChainExpression: (node) => [node.expression],
  ParenthesizedExpression: (node) => [node.expression],
  CallExpression: called,
  NewExpression: called,
  TaggedTemplateExpression: (node) => [
    { type: "Result", callee: node.tag },
    ...((node.quasi as Ast).expressions as unknown[]).map(handedOver),
  ],
};

const LEAVES = new Set(["Identifier", "MemberExpression", "ReturnOf", "Carried", "Result"]);
const isLeaf = (node: Ast) => LEAVES.has(node.type) || isFunctionNode(node);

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

/** The names, members, functions and calls whose value `node` can be or hold. */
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
export function keyObjects(node: Ast, settings: Settings): unknown[] {
  if (node.type === "ObjectExpression")
    return (node.properties as Ast[]).filter((one) => one.type === "SpreadElement");
  return node.type === "CallExpression" ? objectArgs(node, settings) : [];
}

const isParam = (parent: Ast, node: Ast) => (parent.params as unknown[]).includes(node);
const declares = (parent: Ast, node: Ast) => parent.id === node;

const WRITTEN: Record<string, (parent: Ast, node: Ast, above: Ast | null) => boolean> = {
  AssignmentExpression: (parent, node) => parent.left === node && parent.operator === "=",
  ArrayPattern: () => true,
  RestElement: () => true,
  UpdateExpression: () => true,
  AssignmentPattern: (parent, node) => parent.left === node,
  ForInStatement: (parent, node) => parent.left === node,
  ForOfStatement: (parent, node) => parent.left === node,
  Property: (_parent, _node, above) => above?.type === "ObjectPattern",
  VariableDeclarator: declares,
  CatchClause: (parent, node) => parent.param === node,
  ClassDeclaration: declares,
  ClassExpression: declares,
  FunctionDeclaration: (parent, node) => declares(parent, node) || isParam(parent, node),
  FunctionExpression: (parent, node) => declares(parent, node) || isParam(parent, node),
  ArrowFunctionExpression: isParam,
};

/** Whether `node`, held by `parent` inside `above`, is only written or declared there. */
export const writtenAt = (node: Ast, parent: Ast | null, above: Ast | null): boolean =>
  parent !== null && WRITTEN[parent.type]?.(parent, node, above) === true;
