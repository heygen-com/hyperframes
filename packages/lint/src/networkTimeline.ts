import {
  parse,
  type AnyNode,
  type AssignmentExpression,
  type BlockStatement,
  type CallExpression,
  type Identifier,
  type MemberExpression,
  type Program,
} from "acorn";
import { ancestor, fullAncestor } from "acorn-walk";
import { readDecodedAttr, type ExtractedBlock } from "./utils";

const PROMISE_CONTINUATIONS = new Set(["then", "catch", "finally"]);
const D3_LOADERS = new Set([
  "json",
  "text",
  "csv",
  "tsv",
  "dsv",
  "xml",
  "html",
  "svg",
  "blob",
  "buffer",
  "image",
]);
const IMMEDIATE_CONTAINERS = new Set(["Program", "BlockStatement", "ExpressionStatement"]);

type Registration = { offset: number; keys: Array<string | undefined> };
type LocalHelper = { id: Identifier; scope: AnyNode };
type HelperRegistrations = LocalHelper & {
  registrations: Registration[];
  calledAfterRequest: boolean;
  hasOtherUse: boolean;
};
type Timing = "network" | "immediate" | LocalHelper | undefined;

function propertyKey(node: AnyNode, computed: boolean): string | undefined {
  if (!computed && node.type === "Identifier") return node.name;
  if (node.type === "Literal" && (typeof node.value === "string" || typeof node.value === "number"))
    return String(node.value);
}

function memberKey(node: MemberExpression): string | undefined {
  return propertyKey(node.property, node.computed);
}

function isWindow(node: AnyNode): boolean {
  return node.type === "Identifier" && (node.name === "window" || node.name === "globalThis");
}

function isTimelineRegistry(node: AnyNode): node is MemberExpression {
  return (
    node.type === "MemberExpression" && isWindow(node.object) && memberKey(node) === "__timelines"
  );
}

// A computed key without a literal value is compared by its source text, so
// `[compositionId]` up front matches `[compositionId]` after the request.
function registrationKey(node: AnyNode, computed: boolean, source: string): string | undefined {
  const key = propertyKey(node, computed);
  return key ?? (computed ? `[${source.slice(node.start, node.end)}]` : undefined);
}

function registrationKeys(
  { left, right, operator }: AssignmentExpression,
  source: string,
): Array<string | undefined> {
  if (operator !== "=" || left.type !== "MemberExpression") return [];
  if (isTimelineRegistry(left.object))
    return [registrationKey(left.property, left.computed, source)];
  if (!isTimelineRegistry(left) || right.type !== "ObjectExpression") return [];
  return right.properties
    .filter((property) => property.type === "Property")
    .map((property) => registrationKey(property.key, property.computed, source));
}

function promiseReceiver({ callee }: CallExpression): AnyNode | undefined {
  if (callee.type !== "MemberExpression") return;
  if (PROMISE_CONTINUATIONS.has(memberKey(callee) ?? "")) return callee.object;
}

function isRequestCallee(callee: AnyNode): boolean {
  if (callee.type === "Identifier") return callee.name === "fetch";
  if (callee.type !== "MemberExpression") return false;
  const { object } = callee;
  const method = memberKey(callee);
  if (isWindow(object)) return method === "fetch";
  return object.type === "Identifier" && object.name === "d3" && D3_LOADERS.has(method ?? "");
}

function isNetworkRequest(node: AnyNode): boolean {
  while (node.type === "CallExpression") {
    const receiver = promiseReceiver(node);
    if (!receiver) return isRequestCallee(node.callee);
    node = receiver;
  }
  return false;
}

function isNetworkContinuation(call: CallExpression): boolean {
  const receiver = promiseReceiver(call);
  return receiver !== undefined && isNetworkRequest(receiver);
}

function isFunction(node: AnyNode): boolean {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  );
}

function isStatementList(node: AnyNode | undefined): node is Program | BlockStatement {
  return node?.type === "Program" || node?.type === "BlockStatement";
}

function awaitedStatement(ancestors: AnyNode[]): { block: AnyNode; end: number } | undefined {
  const parent = ancestors.at(-2);
  let statement = parent;
  let block = ancestors.at(-3);
  if (parent?.type === "VariableDeclarator") {
    statement = block;
    block = ancestors.at(-4);
  } else if (parent?.type !== "ExpressionStatement") {
    return;
  }
  // Keep the wait in its own statement list. A request in another branch or
  // an unrelated function does not delay later statements in this block.
  if (!statement || !isStatementList(block)) return;
  return { block, end: statement.end };
}

function functionTiming(fn: AnyNode, parent: AnyNode | undefined): Timing {
  if (parent?.type === "CallExpression") {
    if (parent.callee === fn) return "immediate";
    if (isNetworkContinuation(parent)) return "network";
  }
  if (fn.type === "FunctionDeclaration" && fn.id && isStatementList(parent))
    return { id: fn.id, scope: parent };
}

function registrationTiming(
  offset: number,
  ancestors: AnyNode[],
  waits: WeakMap<AnyNode, number>,
): Timing {
  let direct = true;
  for (let i = ancestors.length - 2; i >= 0; i--) {
    const scope = ancestors[i]!;
    if (offset >= (waits.get(scope) ?? Infinity)) return "network";
    if (!isFunction(scope)) {
      direct &&= IMMEDIATE_CONTAINERS.has(scope.type);
      continue;
    }
    const timing = functionTiming(scope, ancestors[i - 1]);
    if (timing !== "immediate") return timing;
    i--;
  }
  return direct ? "immediate" : undefined;
}

function trackHelper(
  helpers: Map<string, HelperRegistrations>,
  helper: LocalHelper,
  registration: Registration,
): void {
  const { name } = helper.id;
  const existing = helpers.get(name);
  if (!existing) {
    helpers.set(name, {
      ...helper,
      registrations: [registration],
      calledAfterRequest: false,
      hasOtherUse: false,
    });
  } else if (existing.id === helper.id) {
    existing.registrations.push(registration);
  } else {
    existing.hasOtherUse = true;
  }
}

function isDeferredHelperUse(
  identifier: Identifier,
  ancestors: AnyNode[],
  waits: WeakMap<AnyNode, number>,
  scope: AnyNode,
): boolean {
  const call = ancestors.at(-2);
  if (call?.type !== "CallExpression" || !ancestors.includes(scope)) return false;
  if (call.callee !== identifier)
    return call.arguments.includes(identifier) && isNetworkContinuation(call);
  return registrationTiming(call.start, ancestors.slice(0, -1), waits) === "network";
}

function networkHelperRegistrations(
  ast: Program,
  helpers: Map<string, HelperRegistrations>,
  waits: WeakMap<AnyNode, number>,
): Registration[] {
  if (!helpers.size) return [];
  // A local helper can be traced when every use is a network-dependent call.
  // Aliases, shadowed names, and other call sites make that conclusion unsafe.
  fullAncestor(ast, (node, _state, ancestors) => {
    if (node.type !== "Identifier") return;
    const helper = helpers.get(node.name);
    if (!helper || helper.hasOtherUse || helper.id === node) return;
    if (isDeferredHelperUse(node, ancestors, waits, helper.scope)) helper.calledAfterRequest = true;
    else helper.hasOtherUse = true;
  });
  return [...helpers.values()]
    .filter((helper) => helper.calledAfterRequest && !helper.hasOtherUse)
    .flatMap((helper) => helper.registrations);
}

type ScriptRegistrations = { deferred: Registration[]; immediateKeys: Set<string> };

function scriptRegistrations(script: ExtractedBlock): ScriptRegistrations | undefined {
  let ast: ReturnType<typeof parse>;
  try {
    const type = readDecodedAttr(`<script ${script.attrs}>`, "type")?.toLowerCase();
    ast = parse(script.content, {
      ecmaVersion: "latest",
      sourceType: type === "module" ? "module" : "script",
    });
  } catch {
    return; // Syntax errors are handled by the syntax rules.
  }

  const waits = new WeakMap<AnyNode, number>();
  const immediateKeys = new Set<string>();
  const deferred: Registration[] = [];
  const helpers = new Map<string, HelperRegistrations>();
  ancestor(ast, {
    AwaitExpression(node, _state, ancestors) {
      if (!isNetworkRequest(node.argument)) return;
      const wait = awaitedStatement(ancestors);
      if (wait && !waits.has(wait.block)) waits.set(wait.block, wait.end);
    },
    AssignmentExpression(node, _state, ancestors) {
      const keys = registrationKeys(node, script.content);
      if (!keys.length) return;
      const timing = registrationTiming(node.start, ancestors, waits);
      if (timing === "network") deferred.push({ offset: node.start, keys });
      if (timing === "immediate") {
        for (const key of keys) if (key !== undefined) immediateKeys.add(key);
      }
      if (typeof timing === "object") trackHelper(helpers, timing, { offset: node.start, keys });
    },
  });
  return {
    deferred: [...deferred, ...networkHelperRegistrations(ast, helpers, waits)],
    immediateKeys,
  };
}

export function networkTimelineRegistrations(
  scripts: ExtractedBlock[],
): Array<{ script: ExtractedBlock; offset: number }> {
  const registering = scripts.filter((script) => script.content.includes("__timelines"));
  if (!registering.some((script) => /\b(?:fetch|d3)\b/.test(script.content))) return [];
  const results = registering.map((script) => ({ script, found: scriptRegistrations(script) }));
  // The scripts share one window, so a key registered synchronously in any of
  // them covers a re-registration after a request in another.
  const immediateKeys = new Set(results.flatMap(({ found }) => [...(found?.immediateKeys ?? [])]));
  return results.flatMap(({ script, found }) =>
    (found?.deferred ?? [])
      .filter(({ keys }) => keys.some((key) => key === undefined || !immediateKeys.has(key)))
      .map(({ offset }) => offset)
      .sort((a, b) => a - b)
      .map((offset) => ({ script, offset })),
  );
}
