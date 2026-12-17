import {
  parse,
  type AnyNode,
  type ArrayExpression,
  type CallExpression,
  type MemberExpression,
  type Program,
  type Super,
} from "acorn";
import { simple } from "acorn-walk";
import { blankInlinedLibraries } from "../utils";

/** A tween call whose settings argument is an array literal instead of an object. */
export type ArrayTweenVars = {
  /** Offset of the call in the script, for the finding's location. */
  callStart: number;
  callSource: string;
  /** `gsap.set`, `tl.fromTo`, ... as written up to the method name. */
  method: string;
  /** The tween method itself: `set`, `to`, `from` or `fromTo`. */
  methodName: string;
  /** Zero-based argument position of the array (2 or 3 counted from one). */
  argIndex: number;
  array: ArrayExpression;
  /** Source of the lone `{...}` element when the array holds exactly one object, else null. */
  singleObjectSource: string | null;
};

// Argument positions that hold tween settings, per method.
const TWEEN_VARS_ARGS = new Map<string, readonly number[]>([
  ["set", [1]],
  ["to", [1]],
  ["from", [1]],
  ["fromTo", [1, 2]],
]);

// Timeline methods that return the timeline, so a chained call still runs on it.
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

/** `gsap` or `window.gsap` / `globalThis.gsap`. */
function isGsapGlobal(node: ScriptNode): boolean {
  if (node.type === "Identifier") return node.name === "gsap";
  if (node.type !== "MemberExpression" || propertyName(node) !== "gsap") return false;
  const { object } = node;
  return object.type === "Identifier" && (object.name === "window" || object.name === "globalThis");
}

/** An expression that evaluates to a GSAP timeline: `gsap.timeline()`, a known timeline name, or a chain on either. */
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
      // Try the module grammar (top-level import/await) before giving up.
    }
  }
  return null;
}

// Names bound to a timeline anywhere in the script. Scope-blind on purpose: a script that
// reuses one name for a timeline and a Map is rare, and a finding still needs a tween method
// with an array literal in the settings position.
function resolveTimelineNames(bindings: ReadonlyArray<[string, AnyNode]>): Set<string> {
  const names = new Set<string>();
  // Repeat until stable so `const a = gsap.timeline(); const b = a.to(...)` resolves both.
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, init] of bindings) {
      if (!names.has(name) && isTimelineExpression(init, names)) {
        names.add(name);
        grew = true;
      }
    }
  }
  return names;
}

function isNonEmptyArray(node: AnyNode | undefined): boolean {
  return node?.type === "ArrayExpression" && node.elements.length > 0;
}

function singleObjectSource(array: ArrayExpression, source: string): string | null {
  if (array.elements.length !== 1) return null;
  const only = array.elements[0];
  return only?.type === "ObjectExpression" ? source.slice(only.start, only.end) : null;
}

/**
 * Tween calls on `gsap`, `window.gsap` or a GSAP timeline whose settings argument is a
 * non-empty array literal. Array targets (`gsap.set([a, b], {...})`) and arrays inside the
 * settings object (`keyframes: [...]`) are never reported. A script that does not parse
 * returns nothing.
 */
export function findArrayTweenVars(scriptContent: string): ArrayTweenVars[] {
  if (!/\.\s*(?:set|to|from|fromTo)\s*\(/.test(scriptContent) || !/,\s*\[/.test(scriptContent)) {
    return [];
  }
  const source = blankInlinedLibraries(scriptContent);
  const program = parseScript(source);
  if (!program) return [];
  const bindings: Array<[string, AnyNode]> = [];
  const candidates: Array<{
    call: CallExpression;
    callee: MemberExpression;
    methodName: string;
    varsArgs: readonly number[];
  }> = [];
  simple(program, {
    VariableDeclarator(node) {
      if (node.id.type === "Identifier" && node.init) bindings.push([node.id.name, node.init]);
    },
    AssignmentExpression(node) {
      if (node.operator === "=" && node.left.type === "Identifier") {
        bindings.push([node.left.name, node.right]);
      }
    },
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
