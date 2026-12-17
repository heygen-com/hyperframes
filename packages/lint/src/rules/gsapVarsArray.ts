import {
  parse,
  type AnyNode,
  type ArrayExpression,
  type CallExpression,
  type Identifier,
  type MemberExpression,
  type Program,
  type Super,
} from "acorn";
import { simple } from "acorn-walk";
import { blankInlinedLibraries } from "../utils";

export type ArrayTweenVars = {
  callStart: number;
  callSource: string;
  /** The callee as written, e.g. `tl.fromTo`. */
  method: string;
  methodName: string;
  /** Zero-based. */
  argIndex: number;
  array: ArrayExpression;
  /** Source of the array's only element when it is an object literal. */
  singleObjectSource: string | null;
};

const TWEEN_VARS_ARGS = new Map<string, readonly number[]>([
  ["set", [1]],
  ["to", [1]],
  ["from", [1]],
  ["fromTo", [1, 2]],
]);

// Timeline methods that return the timeline, so a chain stays on it.
const TIMELINE_CHAIN_METHODS = new Set([
  "to",
  "from",
  "fromTo",
  "set",
  "add",
  "addLabel",
  "addPause",
  "call",
  "eventCallback",
  "pause",
  "paused",
  "progress",
  "remove",
  "removeLabel",
  "repeat",
  "repeatDelay",
  "reverse",
  "seek",
  "time",
  "timeScale",
  "totalProgress",
  "totalTime",
  "yoyo",
]);

type ScriptNode = AnyNode | Super;

function propertyName(node: ScriptNode): string | null {
  if (node.type !== "MemberExpression") return null;
  const { property } = node;
  if (!node.computed && property.type === "Identifier") return property.name;
  if (node.computed && property.type === "Literal" && typeof property.value === "string") {
    return property.value;
  }
  return null;
}

function isGsapGlobal(node: ScriptNode): boolean {
  if (node.type === "Identifier") return node.name === "gsap";
  if (node.type !== "MemberExpression" || propertyName(node) !== "gsap") return false;
  const { object } = node;
  return object.type === "Identifier" && (object.name === "window" || object.name === "globalThis");
}

function isTimelineExpression(node: ScriptNode, timelineNames: ReadonlySet<string>): boolean {
  if (node.type === "Identifier") return timelineNames.has(node.name);
  if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression") return false;
  const method = propertyName(node.callee);
  if (!method) return false;
  if (method === "timeline") return isGsapGlobal(node.callee.object);
  return (
    TIMELINE_CHAIN_METHODS.has(method) && isTimelineExpression(node.callee.object, timelineNames)
  );
}

function parseScript(source: string): Program | null {
  for (const sourceType of ["script", "module"] as const) {
    try {
      return parse(source, {
        ecmaVersion: "latest",
        sourceType,
        allowReturnOutsideFunction: sourceType === "script",
      });
    } catch {
      // Module scripts may use top-level import/await.
    }
  }
  return null;
}

type Bindings = {
  /** Every identifier in a binding position: declarations, params, names, assignment targets. */
  targets: Identifier[];
  /** Targets of a declarator or a plain `=`, with the value; null for a declarator without one. */
  values: Map<Identifier, AnyNode | null>;
  /** Names rebound by `++`/`--`, a for-in/of head or an import. */
  rebound: Set<string>;
};

// A name is a timeline only if every binding of it in the script is one, so a shadowing Map,
// param or loop variable of the same name rules it out instead of being mistaken for it.
function valuesOfPlainBindings({ targets, values, rebound }: Bindings): Map<string, AnyNode[]> {
  const excluded = new Set(rebound);
  const valuesByName = new Map<string, AnyNode[]>();
  for (const target of targets) {
    const value = values.get(target);
    if (value === undefined) excluded.add(target.name);
    else if (value)
      valuesByName.set(target.name, [...(valuesByName.get(target.name) ?? []), value]);
  }
  for (const name of excluded) valuesByName.delete(name);
  return valuesByName;
}

function resolveTimelineNames(bindings: Bindings): Set<string> {
  const valuesByName = valuesOfPlainBindings(bindings);
  const names = new Set<string>();
  // Repeat until stable so `const a = gsap.timeline(); const b = a.to(...)` resolves both.
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, inits] of valuesByName) {
      if (!names.has(name) && inits.every((init) => isTimelineExpression(init, names))) {
        names.add(name);
        grew = true;
      }
    }
  }
  return names;
}

function addLoopTargets(left: AnyNode, rebound: Set<string>): void {
  if (left.type === "Identifier") rebound.add(left.name);
  if (left.type !== "VariableDeclaration") return;
  for (const { id } of left.declarations) if (id.type === "Identifier") rebound.add(id.name);
}

function isNonEmptyArray(node: AnyNode | undefined): boolean {
  return node?.type === "ArrayExpression" && node.elements.length > 0;
}

function singleObjectSource(array: ArrayExpression, source: string): string | null {
  if (array.elements.length !== 1) return null;
  const only = array.elements[0];
  return only?.type === "ObjectExpression" ? source.slice(only.start, only.end) : null;
}

/** Never reports array targets or arrays inside settings; an unparseable script yields []. */
export function findArrayTweenVars(scriptContent: string): ArrayTweenVars[] {
  if (!scriptContent.includes("[") || !scriptContent.includes("gsap")) return [];
  const source = blankInlinedLibraries(scriptContent);
  const program = parseScript(source);
  if (!program) return [];
  const bindings: Bindings = { targets: [], values: new Map(), rebound: new Set() };
  const candidates: Array<{
    call: CallExpression;
    callee: MemberExpression;
    methodName: string;
    varsArgs: readonly number[];
  }> = [];
  simple(program, {
    Pattern(node) {
      if (node.type === "Identifier") bindings.targets.push(node);
    },
    VariableDeclarator(node) {
      if (node.id.type === "Identifier") bindings.values.set(node.id, node.init ?? null);
    },
    AssignmentExpression(node) {
      if (node.operator === "=" && node.left.type === "Identifier") {
        bindings.values.set(node.left, node.right);
      }
    },
    UpdateExpression(node) {
      if (node.argument.type === "Identifier") bindings.rebound.add(node.argument.name);
    },
    ForInStatement: (node) => addLoopTargets(node.left, bindings.rebound),
    ForOfStatement: (node) => addLoopTargets(node.left, bindings.rebound),
    ImportSpecifier: (node) => bindings.rebound.add(node.local.name),
    ImportDefaultSpecifier: (node) => bindings.rebound.add(node.local.name),
    ImportNamespaceSpecifier: (node) => bindings.rebound.add(node.local.name),
    CallExpression(call) {
      const { callee } = call;
      if (callee.type !== "MemberExpression") return;
      const methodName = propertyName(callee) ?? "";
      const varsArgs = TWEEN_VARS_ARGS.get(methodName);
      if (varsArgs?.some((index) => isNonEmptyArray(call.arguments[index]))) {
        candidates.push({ call, callee, methodName, varsArgs });
      }
    },
  });
  if (candidates.length === 0) return [];
  const timelineNames = resolveTimelineNames(bindings);
  const found: ArrayTweenVars[] = [];
  for (const { call, callee, methodName, varsArgs } of candidates) {
    const receiver = callee.object;
    if (!isGsapGlobal(receiver) && !isTimelineExpression(receiver, timelineNames)) continue;
    for (const index of varsArgs) {
      const arg = call.arguments[index];
      if (arg?.type !== "ArrayExpression" || arg.elements.length === 0) continue;
      found.push({
        callStart: call.start,
        callSource: source.slice(call.start, call.end),
        method: source.slice(callee.start, callee.end),
        methodName,
        argIndex: index,
        array: arg,
        singleObjectSource: singleObjectSource(arg, source),
      });
    }
  }
  return found.sort((a, b) => a.callStart - b.callStart || a.array.start - b.array.start);
}
