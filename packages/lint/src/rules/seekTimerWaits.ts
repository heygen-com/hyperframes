import type { AnyNode, CallExpression, Identifier } from "acorn";
import { full, fullAncestor } from "acorn-walk";
import type { HyperframeLintFinding, LintContext } from "../context";
import { keyOf, PAGE } from "../guardedReads";
import { blankInlinedLibraries, parseScript, truncateSnippet } from "../utils";

const TIMERS = new Set(["setTimeout", "setInterval"]);

type FunctionNode = Extract<
  AnyNode,
  { type: "FunctionDeclaration" | "FunctionExpression" | "ArrowFunctionExpression" }
>;

function isFunction(node: AnyNode | undefined): node is FunctionNode {
  return (
    node?.type === "FunctionDeclaration" ||
    node?.type === "FunctionExpression" ||
    node?.type === "ArrowFunctionExpression"
  );
}

/** One script's tree with each node's parent and each name's declaration, by scope. */
class Script {
  private readonly parents = new Map<AnyNode, AnyNode>();
  private readonly identifiers = new Map<string, Identifier[]>();
  private readonly reassigned = new Set<string>();

  constructor(program: AnyNode) {
    fullAncestor(program, (node, _state, ancestors) => {
      const parent = ancestors.at(-2);
      if (parent) this.parents.set(node, parent);
      if (node.type === "Identifier") {
        const same = this.identifiers.get(node.name);
        if (same) same.push(node);
        else this.identifiers.set(node.name, [node]);
      }
      if (node.type === "AssignmentExpression" && node.left.type === "Identifier") {
        this.reassigned.add(node.left.name);
      }
    });
  }

  parent(node: AnyNode): AnyNode | undefined {
    return this.parents.get(node);
  }

  /** The node that declares `name` where `from` stands: a parameter, a declarator or a function. */
  declaration(name: string, from: AnyNode): AnyNode | undefined {
    for (let scope = this.parent(from); scope; scope = this.parent(scope)) {
      const found = isFunction(scope) ? parameter(scope, name) : statementDeclaring(scope, name);
      if (found) return found;
    }
    return undefined;
  }

  /**
   * What a name that is set only once stands for: a function, or a value made in the same call. One
   * made earlier, as the page loads, started its timers on the wall clock, so they do fire.
   */
  value(id: Identifier): AnyNode | undefined {
    const declared = this.declaration(id.name, id);
    if (!declared || this.reassigned.has(id.name)) return undefined;
    const value = declared.type === "VariableDeclarator" ? (declared.init ?? undefined) : declared;
    if (isFunction(value)) return value;
    return this.functionAround(declared) === this.functionAround(id) ? value : undefined;
  }

  private functionAround(node: AnyNode): AnyNode | undefined {
    let up = this.parent(node);
    while (up && !isFunction(up)) up = this.parent(up);
    return up;
  }

  usesOf(declared: AnyNode, name: string): Identifier[] {
    const all = this.identifiers.get(name) ?? [];
    return all.filter((id) => !isNameOf(declared, id) && this.declaration(name, id) === declared);
  }
}

function isNameOf(declared: AnyNode, id: Identifier): boolean {
  return declared === id || ("id" in declared && declared.id === id);
}

function parameter(fn: FunctionNode, name: string): AnyNode | undefined {
  const own = fn.type === "FunctionExpression" && fn.id?.name === name ? fn : undefined;
  return fn.params.find((param) => bindsName(param, name)) ?? own;
}

function bindsName(pattern: AnyNode, name: string): boolean {
  let found = false;
  full(pattern, (node) => {
    if (node.type === "Identifier" && node.name === name) found = true;
  });
  return found;
}

function statementDeclaring(scope: AnyNode, name: string): AnyNode | undefined {
  if (scope.type !== "BlockStatement" && scope.type !== "Program") return undefined;
  for (const statement of scope.body) {
    const found = declaredBy(statement, name);
    if (found) return found;
  }
  return undefined;
}

function declaredBy(statement: AnyNode, name: string): AnyNode | undefined {
  if (statement.type === "FunctionDeclaration")
    return statement.id?.name === name ? statement : undefined;
  if (statement.type !== "VariableDeclaration") return undefined;
  const declarator = statement.declarations.find(({ id }) => bindsName(id, name));
  // A name taken out of an object or array says nothing about its value.
  return declarator?.id.type === "Identifier" ? declarator : declarator?.id;
}

/**
 * Whether a promise can settle only through a timer. Anything the script leaves open (another event
 * that also settles it, a race with other work, a value it can't follow) counts as no.
 */
class TimerWaits {
  private readonly open = new Set<AnyNode>();

  constructor(private readonly script: Script) {}

  // A helper that calls itself is followed once.
  needsTimer(node: AnyNode | null | undefined): boolean {
    if (!node || this.open.has(node)) return false;
    this.open.add(node);
    const needs = this.check(node);
    this.open.delete(node);
    return needs;
  }

  private check(node: AnyNode): boolean {
    switch (node.type) {
      case "Identifier":
        return this.needsTimer(this.script.value(node));
      case "AwaitExpression":
        return this.needsTimer(node.argument);
      case "ConditionalExpression":
        return this.needsTimer(node.consequent) && this.needsTimer(node.alternate);
      case "NewExpression":
        return isGlobal(node.callee, "Promise", this.script)
          ? this.settledByTimer(this.functionOf(node.arguments[0]))
          : false;
      case "CallExpression":
        return this.callNeedsTimer(node);
      default:
        return false;
    }
  }

  private functionOf(node: AnyNode | undefined): FunctionNode | undefined {
    const value = node?.type === "Identifier" ? this.script.value(node) : node;
    return isFunction(value) ? value : undefined;
  }

  private callNeedsTimer({ callee, arguments: args }: CallExpression): boolean {
    if (callee.type !== "MemberExpression") {
      return this.resultNeedsTimer(this.functionOf(callee as AnyNode));
    }
    const method = keyOf(callee) ?? "";
    if (isGlobal(callee.object, "Promise", this.script)) return this.combined(method, args[0]);
    if (!["then", "catch", "finally"].includes(method)) return false;
    if (this.needsTimer(callee.object as AnyNode)) return true;
    return method !== "catch" && this.resultNeedsTimer(this.functionOf(args[0]));
  }

  private combined(method: string, given: AnyNode | undefined): boolean {
    if (method === "resolve") return this.needsTimer(given);
    if (given?.type !== "ArrayExpression" || given.elements.length === 0) return false;
    if (method === "all" || method === "allSettled")
      return given.elements.some((element) => this.needsTimer(element));
    if (method === "race" || method === "any")
      return given.elements.every((element) => this.needsTimer(element));
    return false;
  }

  /** The promise a function returns, or an await every call of an async one goes through. */
  private resultNeedsTimer(fn: FunctionNode | undefined): boolean {
    if (!fn) return false;
    if (fn.body.type !== "BlockStatement") return this.needsTimer(fn.body);
    for (const statement of fn.body.body) {
      if (fn.async && awaited(statement).some((node) => this.needsTimer(node))) return true;
      if (statement.type === "ReturnStatement") return this.needsTimer(statement.argument);
      // From here on a call may have returned already.
      if (mayReturn(statement)) return false;
    }
    return false;
  }

  private settledByTimer(executor: FunctionNode | undefined): boolean {
    if (!executor) return false;
    const uses = executor.params.flatMap((param) =>
      param.type === "Identifier" ? this.script.usesOf(param, param.name) : [],
    );
    return uses.length > 0 && uses.every((use) => this.runsInTimer(use, executor));
  }

  private runsInTimer(use: AnyNode, within: AnyNode): boolean {
    let node = use;
    for (let up = this.script.parent(node); up && node !== within; up = this.script.parent(up)) {
      if (up.type === "CallExpression" && this.isTimer(up) && up.arguments[0] === node) return true;
      if (isFunction(node) && this.isOnlyCalledByTimers(node, within)) return true;
      node = up;
    }
    return false;
  }

  /** A named local function that is only ever handed to timers. */
  private isOnlyCalledByTimers(fn: FunctionNode, within: AnyNode): boolean {
    const parent = this.script.parent(fn);
    const declared = parent?.type === "VariableDeclarator" ? parent : fn;
    const id = "id" in declared ? declared.id : null;
    if (id?.type !== "Identifier" || this.open.has(fn)) return false;
    this.open.add(fn);
    const uses = this.script.usesOf(declared, id.name);
    const only = uses.length > 0 && uses.every((use) => this.runsInTimer(use, within));
    this.open.delete(fn);
    return only;
  }

  private isTimer({ callee }: CallExpression): boolean {
    return [...TIMERS].some((name) => isGlobal(callee, name, this.script));
  }
}

function isGlobal(node: { type: string }, name: string, script: Script): boolean {
  const callee = node as AnyNode;
  if (callee.type === "MemberExpression") {
    const { object } = callee;
    return keyOf(callee) === name && object.type === "Identifier" && PAGE.has(object.name);
  }
  return (
    callee.type === "Identifier" &&
    callee.name === name &&
    script.declaration(name, callee) === undefined
  );
}

function awaited(statement: AnyNode): AnyNode[] {
  if (statement.type === "ExpressionStatement") {
    const { expression } = statement;
    if (expression.type === "AwaitExpression") return [expression];
    if (expression.type === "AssignmentExpression" && expression.right.type === "AwaitExpression")
      return [expression.right];
  }
  if (statement.type !== "VariableDeclaration") return [];
  return statement.declarations.flatMap(({ init }) =>
    init?.type === "AwaitExpression" ? [init] : [],
  );
}

const STRAIGHT_THROUGH = new Set([
  "ExpressionStatement",
  "VariableDeclaration",
  "FunctionDeclaration",
]);

function mayReturn(statement: AnyNode): boolean {
  if (STRAIGHT_THROUGH.has(statement.type)) return false;
  let found = false;
  full(statement, (node) => {
    if (node.type === "ReturnStatement") found = true;
  });
  return found;
}

function isWaitUntil({ callee }: CallExpression): boolean {
  if (callee.type === "Identifier") return callee.name === "waitUntil";
  return callee.type === "MemberExpression" && keyOf(callee) === "waitUntil";
}

/** The `waitUntil(...)` calls of a script's `hf-seek` handlers whose promise only a timer can settle. */
function findSeekTimerWaits(content: string): CallExpression[] {
  if (!content.includes("hf-seek") || !content.includes("waitUntil")) return [];
  if (![...TIMERS].some((name) => content.includes(name))) return [];
  const program = parseScript(blankInlinedLibraries(content));
  if (!program) return [];
  const waits = new TimerWaits(new Script(program));
  const found: CallExpression[] = [];
  full(program, (node) => {
    if (node.type !== "CallExpression" || !isWaitUntil(node)) return;
    if (waits.needsTimer(node.arguments[0])) found.push(node);
  });
  return found.sort((a, b) => a.start - b.start);
}

export const seekTimerWaitRules: Array<(ctx: LintContext) => HyperframeLintFinding[]> = [
  // seek_waits_on_timer
  ({ scripts, locate }) =>
    scripts.flatMap((script) =>
      findSeekTimerWaits(script.content).map((call) => ({
        ...locate(script, call.start),
        code: "seek_waits_on_timer",
        severity: "error" as const,
        message:
          "An `hf-seek` handler gives `waitUntil` a promise that only a `setTimeout`/`setInterval` can settle. In a render, timers run on film time and the next frame waits for this promise, so the timer never fires and the render stalls.",
        fixHint:
          "Draw the frame right away from `event.detail.time`, or wait on the work itself (image decode, GPU submit). If the preview has to wait for a video, draw again on its `seeked` event instead of holding the frame.",
        snippet: truncateSnippet(script.content.slice(call.start, call.end)),
      })),
    ),
];
