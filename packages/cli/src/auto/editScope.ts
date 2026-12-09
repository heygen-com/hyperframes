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

function boundBy(node: unknown): string[] {
  if (!isAst(node)) return [];
  if (node.type === "Identifier") return [String(node.name)];
  if (node.type === "ObjectPattern")
    return (node.properties as Ast[]).flatMap((one) =>
      boundBy(one.type === "Property" ? one.value : one),
    );
  if (node.type === "ArrayPattern") return (node.elements as unknown[]).flatMap(boundBy);
  if (node.type === "RestElement") return boundBy(node.argument);
  if (node.type === "AssignmentPattern") return boundBy(node.left);
  return [];
}

export const isFunctionNode = (node: Ast) =>
  node.type === "FunctionDeclaration" || node.type.endsWith("FunctionExpression");

const varNames = (node: Ast): string[] =>
  node.type === "VariableDeclaration" && node.kind === "var"
    ? (node.declarations as Ast[]).flatMap((one) => boundBy(one.id))
    : node.type === "FunctionDeclaration"
      ? boundBy(node.id)
      : [];

export function varsIn(node: Ast, into: Set<string>): Set<string> {
  for (const child of childrenOf(node)) {
    for (const name of varNames(child)) into.add(name);
    if (!isFunctionNode(child)) varsIn(child, into);
  }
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

const SCOPES: Record<string, (node: Ast) => string[]> = {
  Program: (node) => [
    ...(node.sourceType === "module" ? varsIn(node, new Set()) : []),
    ...lexicalIn(node.body as unknown[]),
  ],
  BlockStatement: (node) => lexicalIn(node.body as unknown[]),
  StaticBlock: (node) => lexicalIn(node.body as unknown[]),
  SwitchStatement: (node) => lexicalIn((node.cases as Ast[]).flatMap((one) => one.consequent)),
  ForStatement: (node) => lexicalIn([node.init]),
  ForInStatement: (node) => lexicalIn([node.left]),
  ForOfStatement: (node) => lexicalIn([node.left]),
  CatchClause: (node) => boundBy(node.param),
  ClassExpression: (node) => boundBy(node.id),
};

/** The names `node` declares for the code inside it, or null when it opens no scope. */
export function scopeOf(node: Ast): Set<string> | null {
  if (isFunctionNode(node))
    return new Set([
      ...(node.type === "FunctionDeclaration" ? [] : boundBy(node.id)),
      ...(node.params as unknown[]).flatMap(boundBy),
      ...varsIn(node, new Set()),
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

/** A call as it runs: `f.call(t, a)` and `f.apply(t, [a])` call `f` with `a`; `unknown` when the arguments are not
 * written out. */
export interface Call {
  callee: Ast;
  name: string;
  args: unknown[];
  unknown: boolean;
}

function forwarded(node: Ast): Call | null {
  const callee = node.callee as Ast;
  const how = callee.type === "MemberExpression" && !callee.computed ? nameOf(callee.property) : "";
  const target = callee.object;
  if ((how !== "call" && how !== "apply") || !isAst(target) || target.type === "Super") return null;
  const args = node.arguments as unknown[];
  const list = args[1];
  const written = how === "call" || (isAst(list) && list.type === "ArrayExpression");
  const passed =
    how === "call" ? args.slice(1) : written ? ((list as Ast).elements as unknown[]) : [];
  return { callee: target, name: calledName(target) ?? "", args: passed, unknown: !written };
}

export function effectiveCall(node: Ast): Call {
  const callee = node.callee as Ast;
  const args = node.arguments as unknown[];
  const plain = { callee, name: calledName(callee) ?? "", args, unknown: false };
  const call = forwarded(node) ?? plain;
  const spread = call.args.some((one) => isAst(one) && one.type === "SpreadElement");
  return spread ? { ...call, unknown: true } : call;
}
