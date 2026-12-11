// How a script's names resolve: a declaration covers only the uses inside its own function or block.
export interface Ast {
  type: string;
  [key: string]: unknown;
}

export const isAst = (value: unknown): value is Ast =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { type?: unknown }).type === "string";

export const childrenOf = (node: Ast, except: string[] = []): Ast[] =>
  Object.entries(node)
    .filter(([key]) => !except.includes(key))
    .flatMap(([, value]) => (Array.isArray(value) ? value : [value]))
    .filter(isAst);

const PATTERN_PARTS: Record<string, (node: Ast) => unknown[]> = {
  ObjectPattern: (node) =>
    (node.properties as Ast[]).map((one) => (one.type === "Property" ? one.value : one)),
  ArrayPattern: (node) => node.elements as unknown[],
  RestElement: (node) => [node.argument],
  AssignmentPattern: (node) => [node.left],
};

export function patternLeaves(node: unknown): Ast[] {
  if (!isAst(node)) return [];
  const parts = PATTERN_PARTS[node.type];
  return parts ? parts(node).flatMap(patternLeaves) : [node];
}

export const boundBy = (node: unknown): string[] =>
  patternLeaves(node).flatMap((one) => (one.type === "Identifier" ? [String(one.name)] : []));

export const isFunctionNode = (node: Ast) =>
  node.type === "FunctionDeclaration" || node.type.endsWith("FunctionExpression");

const varDeclared = (node: Ast): string[] =>
  node.type === "VariableDeclaration" && node.kind === "var"
    ? (node.declarations as Ast[]).flatMap((one) => boundBy(one.id))
    : [];

const opensVars = (node: Ast) => isFunctionNode(node) || node.type === "StaticBlock";

const plainFunction = (node: Ast) =>
  node.type === "FunctionDeclaration" && !node.async && !node.generator;

interface Declared {
  vars: Set<string>;
  functions: Set<string>;
  lexical: Set<string>;
}

// A var may not share a name a catch pattern binds, so a block function of that name stays in its block.
const lexicalOf = (child: Ast): string[] =>
  child.type === "CatchClause" && isAst(child.param) && child.param.type !== "Identifier"
    ? boundBy(child.param)
    : lexicalIn([child]);

function declaredBelow(node: Ast, found: Declared): void {
  for (const child of childrenOf(node)) {
    for (const name of varDeclared(child)) found.vars.add(name);
    if (plainFunction(child)) for (const name of boundBy(child.id)) found.functions.add(name);
    else for (const name of lexicalOf(child)) found.lexical.add(name);
    if (!opensVars(child)) declaredBelow(child, found);
  }
}

export function varsIn(node: Ast, into: Set<string>, hoistBlockFunctions = false): Set<string> {
  const found: Declared = { vars: into, functions: new Set(), lexical: new Set() };
  declaredBelow(node, found);
  if (hoistBlockFunctions)
    for (const name of found.functions) if (!found.lexical.has(name)) into.add(name);
  return into;
}

export const lexicalIn = (statements: unknown[]): string[] =>
  statements.filter(isAst).flatMap((one) => {
    if (one.type === "VariableDeclaration" && one.kind !== "var")
      return (one.declarations as Ast[]).flatMap((d) => boundBy(d.id));
    return one.type === "ClassDeclaration" || one.type === "FunctionDeclaration"
      ? boundBy(one.id)
      : [];
  });

const BODY_VARS = new WeakMap<Ast, string[]>();

const strictPrologue = (statements: unknown) =>
  Array.isArray(statements) &&
  statements.some((one) => isAst(one) && one.directive === "use strict");

const blockBody = (node: Ast): Ast | null =>
  isFunctionNode(node) && isAst(node.body) && node.body.type === "BlockStatement"
    ? node.body
    : null;

function bodiesIn(node: Ast, strict: boolean): void {
  for (const child of childrenOf(node)) {
    const body = blockBody(child);
    const inner = strict || child.type.startsWith("Class") || strictPrologue(body?.body);
    if (body) {
      const params = new Set((child.params as unknown[]).flatMap(boundBy));
      BODY_VARS.set(
        body,
        [...varsIn(child, new Set(), !inner)].filter((one) => !params.has(one)),
      );
    }
    bodiesIn(child, inner);
  }
}

export const isFunctionBody = (node: Ast) => BODY_VARS.has(node);

const READ = new WeakSet<Ast>();

function programNames(node: Ast): string[] {
  const module = node.sourceType === "module";
  if (!READ.has(node)) bodiesIn(node, module || strictPrologue(node.body));
  READ.add(node);
  return [...(module ? varsIn(node, new Set()) : []), ...lexicalIn(node.body as unknown[])];
}

const SCOPES: Record<string, (node: Ast) => string[]> = {
  Program: programNames,
  BlockStatement: (node) => [...lexicalIn(node.body as unknown[]), ...(BODY_VARS.get(node) ?? [])],
  StaticBlock: (node) => [...lexicalIn(node.body as unknown[]), ...varsIn(node, new Set())],
  SwitchStatement: (node) => lexicalIn((node.cases as Ast[]).flatMap((one) => one.consequent)),
  ForStatement: (node) => lexicalIn([node.init]),
  ForInStatement: (node) => lexicalIn([node.left]),
  ForOfStatement: (node) => lexicalIn([node.left]),
  CatchClause: (node) => boundBy(node.param),
  ClassExpression: (node) => boundBy(node.id),
};

export const scopeFor = <T>(node: Ast, child: Ast, around: T, opened: T): T =>
  node.type === "SwitchStatement" && child === node.discriminant ? around : opened;

/** The names `node` declares for the code inside it, or null when it opens no scope. */
export function scopeOf(node: Ast): Set<string> | null {
  if (isFunctionNode(node))
    return new Set([
      ...(node.type === "FunctionDeclaration" ? [] : boundBy(node.id)),
      ...(node.params as unknown[]).flatMap(boundBy),
    ]);
  const names = SCOPES[node.type];
  return names ? new Set(names(node)) : null;
}

export const nameOf = (node: unknown): string | null =>
  !isAst(node)
    ? null
    : node.type === "Identifier" || node.type === "PrivateIdentifier"
      ? String(node.name)
      : node.type === "Literal"
        ? String(node.value)
        : null;

export const isFunction = (node: unknown) =>
  isAst(node) && node.type.endsWith("FunctionExpression");

export function calledName(callee: unknown): string | null {
  if (!isAst(callee)) return null;
  if (callee.type === "Identifier") return String(callee.name);
  return callee.type === "MemberExpression" && !callee.computed ? nameOf(callee.property) : null;
}

/** A call as it runs: `f.call(t, a)` and `f.apply(t, [a])` call `f` with `a`; `unknown` when not written out. */
export interface Call {
  callee: Ast;
  name: string;
  args: unknown[];
  unknown: boolean;
}

const FORWARDS = new Set<string | null>(["call", "apply"]);

const callOf = (callee: Ast, args: unknown[] | null): Call => ({
  callee,
  name: calledName(callee) ?? "",
  args: args ?? [],
  unknown: args === null,
});

function forwardedArgs(how: string | null, args: unknown[]): unknown[] | null {
  if (how === "call") return args.slice(1);
  const list = args[1];
  return isAst(list) && list.type === "ArrayExpression" ? (list.elements as unknown[]) : null;
}

function forwarded(node: Ast): Call | null {
  const callee = node.callee as Ast;
  const how = calledName(callee);
  const target = callee.object;
  if (!FORWARDS.has(how) || !isAst(target) || target.type === "Super") return null;
  return callOf(target, forwardedArgs(how, node.arguments as unknown[]));
}

export function effectiveCall(node: Ast): Call {
  const call = forwarded(node) ?? callOf(node.callee as Ast, node.arguments as unknown[]);
  const spread = call.args.some((one) => isAst(one) && one.type === "SpreadElement");
  return spread ? { ...call, unknown: true } : call;
}
