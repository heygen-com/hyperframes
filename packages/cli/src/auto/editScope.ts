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
  lifted: Ast[];
}

interface Around {
  own: ReadonlySet<string>;
  inner: ReadonlySet<string>;
}

const withNames = (names: ReadonlySet<string>, more: string[]) =>
  more.length ? new Set([...names, ...more]) : names;

const blockStatements = (node: Ast): unknown[] | null => {
  if (node.type === "BlockStatement") return node.body as unknown[];
  return node.type === "SwitchStatement"
    ? (node.cases as Ast[]).flatMap((one) => one.consequent as unknown[])
    : null;
};

const HEADS: Record<string, (node: Ast) => unknown> = {
  ForStatement: (node) => node.init,
  ForInStatement: (node) => node.left,
  ForOfStatement: (node) => node.left,
};

function headNames(node: Ast): string[] {
  if (node.type === "CatchClause")
    return isAst(node.param) && node.param.type !== "Identifier" ? boundBy(node.param) : [];
  const head = HEADS[node.type]?.(node);
  return head === undefined ? [] : lexicalIn([head]);
}

const nonPlain = (statements: unknown[]) =>
  lexicalIn(statements.filter((one) => isAst(one) && !plainFunction(one)));

// A block function is copied to its function's name unless a var of that name would clash with a let, a class, a
// catch pattern or another block's function around it: `own` is what a function directly inside `node` clashes with.
function aroundOf(node: Ast, around: Around): Around {
  const statements = blockStatements(node);
  if (statements)
    return {
      own: withNames(around.inner, nonPlain(statements)),
      inner: withNames(around.inner, lexicalIn(statements)),
    };
  if (node.type === "SwitchCase") return around;
  const inner = withNames(around.inner, headNames(node));
  return { own: inner, inner };
}

function lift(fn: Ast, clashes: ReadonlySet<string>, found: Declared): void {
  const name = nameOf(fn.id);
  if (name === null || clashes.has(name)) return;
  found.functions.add(name);
  found.lifted.push(fn);
}

function declaredBelow(node: Ast, found: Declared, around: Around): void {
  const at = aroundOf(node, around);
  for (const child of childrenOf(node)) {
    for (const name of varDeclared(child)) found.vars.add(name);
    if (plainFunction(child)) lift(child, at.own, found);
    if (!opensVars(child)) declaredBelow(child, found, at);
  }
}

function bodyOf(node: Ast): unknown[] {
  const body = isFunctionNode(node) && isAst(node.body) ? node.body.body : node.body;
  return Array.isArray(body) ? body : [];
}

const HOISTED = new WeakSet<Ast>();

export const liftedOut = (fn: Ast) => HOISTED.has(fn);

function bodyDeclared(node: Ast, found: Declared): void {
  const statements = bodyOf(node).filter(isAst);
  const params = isFunctionNode(node) ? (node.params as unknown[]).flatMap(boundBy) : [];
  const top = new Set([...params, ...lexicalIn(statements.filter((one) => !isFunctionNode(one)))]);
  for (const child of statements) {
    for (const name of varDeclared(child)) found.vars.add(name);
    if (plainFunction(child)) found.functions.add(nameOf(child.id) ?? "");
    else if (!opensVars(child)) declaredBelow(child, found, { own: top, inner: top });
  }
}

export function varsIn(node: Ast, into: Set<string>, hoistBlockFunctions = false): Set<string> {
  const found: Declared = { vars: into, functions: new Set(), lifted: [] };
  bodyDeclared(node, found);
  if (!hoistBlockFunctions) return into;
  for (const name of found.functions) into.add(name);
  for (const fn of found.lifted) HOISTED.add(fn);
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

export const sloppyScript = (tree: Ast) =>
  tree.sourceType !== "module" && !strictPrologue(tree.body);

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
  if (!READ.has(node)) {
    bodiesIn(node, module || strictPrologue(node.body));
    if (!module) varsIn(node, new Set(), !strictPrologue(node.body));
  }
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

const isSpread = (node: unknown) => isAst(node) && node.type === "SpreadElement";

export const forwards = (callee: Ast): boolean =>
  callee.type === "MemberExpression" &&
  FORWARDS.has(calledName(callee)) &&
  (callee.object as Ast).type !== "Super";

function ran(target: Ast, self: unknown, args: unknown[] | null): Call {
  if (!forwards(target)) return callOf(target, args);
  const given = args?.[0];
  if (!isAst(self) || isSpread(self) || isSpread(given)) return callOf(target, null);
  return ran(self, given, args && forwardedArgs(calledName(target), args));
}

export function effectiveCall(node: Ast): Call {
  const callee = node.callee as Ast;
  const call = ran(callee, callee.object, node.arguments as unknown[]);
  const spread = call.args.some((one) => isAst(one) && one.type === "SpreadElement");
  return spread ? { ...call, unknown: true } : call;
}

const DURATION_FIRST = new Set(["to", "from", "fromTo"]);

const numberLiteral = (node: unknown) => isAst(node) && typeof node.value === "number";

/** Where a call holds a tween's settings. gsap reads `to(el, 1, vars)` as a duration followed by the settings, so when
 * the second argument may be a number the settings may sit one place on. */
export function settingsAt(name: string, args: unknown[], at: number[]): number[] {
  if (!DURATION_FIRST.has(name) || (isAst(args[1]) && args[1].type === "ObjectExpression"))
    return at;
  const after = at.map((k) => k + 1);
  return numberLiteral(args[1]) ? after : [...new Set([...at, ...after])];
}
