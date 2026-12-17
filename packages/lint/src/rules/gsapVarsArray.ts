import {
  parse,
  type AnyNode,
  type ArrayExpression,
  type CallExpression,
  type Identifier,
  type MemberExpression,
  type ObjectExpression,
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

type Timelines = {
  names: Set<string>;
  /** `name` → keys where every object literal bound to `name` holds a timeline. */
  props: Map<string, Set<string>>;
};

function isTimelineProperty(node: MemberExpression, timelines: Timelines): boolean {
  const key = propertyName(node);
  const { object } = node;
  return (
    key !== null && object.type === "Identifier" && !!timelines.props.get(object.name)?.has(key)
  );
}

function isTimelineExpression(node: ScriptNode, timelines: Timelines): boolean {
  if (node.type === "Identifier") return timelines.names.has(node.name);
  if (node.type === "MemberExpression") return isTimelineProperty(node, timelines);
  if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression") return false;
  const method = propertyName(node.callee);
  if (!method) return false;
  if (method === "timeline") return isGsapGlobal(node.callee.object);
  return TIMELINE_CHAIN_METHODS.has(method) && isTimelineExpression(node.callee.object, timelines);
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
  /** Names written through (`name.x = …`, `delete name.x`), aliased, or passed to a call. */
  escaped: Set<string>;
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

function staticKey(prop: ObjectExpression["properties"][number]): string | null {
  if (prop.type !== "Property" || prop.kind !== "init" || prop.method) return null;
  if (prop.value.type === "FunctionExpression") return null;
  const { key } = prop;
  if (!prop.computed && key.type === "Identifier") return key.name;
  return key.type === "Literal" && typeof key.value === "string" ? key.value : null;
}

// Spreads, accessors, methods (which could write `this.key`) and dynamic keys make the whole
// literal untrusted.
function timelineKeys(init: AnyNode, timelines: Timelines): Set<string> {
  const verdicts = new Map<string, boolean>();
  if (init.type !== "ObjectExpression") return new Set();
  for (const prop of init.properties) {
    const key = staticKey(prop);
    if (key === null || prop.type !== "Property") return new Set();
    verdicts.set(key, (verdicts.get(key) ?? true) && isTimelineExpression(prop.value, timelines));
  }
  return new Set([...verdicts].filter(([, ok]) => ok).map(([key]) => key));
}

function growTimelineProps(name: string, inits: AnyNode[], timelines: Timelines): boolean {
  const [first, ...rest] = inits.map((init) => timelineKeys(init, timelines));
  const keys = [...(first ?? [])].filter((key) => rest.every((other) => other.has(key)));
  if (keys.length <= (timelines.props.get(name)?.size ?? 0)) return false;
  timelines.props.set(name, new Set(keys));
  return true;
}

function resolveTimelines(bindings: Bindings): Timelines {
  const valuesByName = valuesOfPlainBindings(bindings);
  const timelines: Timelines = { names: new Set(), props: new Map() };
  // Repeat until stable so `const a = gsap.timeline(); const b = a.to(...)` resolves both.
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, inits] of valuesByName) {
      if (timelines.names.has(name)) continue;
      if (inits.every((init) => isTimelineExpression(init, timelines))) {
        timelines.names.add(name);
        grew = true;
      } else if (!bindings.escaped.has(name) && growTimelineProps(name, inits, timelines)) {
        grew = true;
      }
    }
  }
  return timelines;
}

function addMemberWrite(target: ScriptNode, escaped: Set<string>): void {
  if (target.type === "MemberExpression" && target.object.type === "Identifier") {
    escaped.add(target.object.name);
  }
}

function addPassedNames(args: CallExpression["arguments"], escaped: Set<string>): void {
  for (const arg of args) {
    const value = arg.type === "SpreadElement" ? arg.argument : arg;
    if (value.type === "Identifier") escaped.add(value.name);
  }
}

function addLoopTargets(left: AnyNode, { rebound, escaped }: Bindings): void {
  addMemberWrite(left, escaped);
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
  const bindings: Bindings = {
    targets: [],
    values: new Map(),
    rebound: new Set(),
    escaped: new Set(),
  };
  const candidates: Array<{
    call: CallExpression;
    callee: MemberExpression;
    methodName: string;
    varsArgs: readonly number[];
  }> = [];
  simple(program, {
    Pattern(node) {
      if (node.type === "Identifier") bindings.targets.push(node);
      addMemberWrite(node, bindings.escaped);
    },
    VariableDeclarator(node) {
      if (node.id.type === "Identifier") bindings.values.set(node.id, node.init ?? null);
      if (node.init?.type === "Identifier") bindings.escaped.add(node.init.name);
    },
    AssignmentExpression(node) {
      if (node.operator === "=" && node.left.type === "Identifier") {
        bindings.values.set(node.left, node.right);
      }
      if (node.right.type === "Identifier") bindings.escaped.add(node.right.name);
    },
    UpdateExpression(node) {
      if (node.argument.type === "Identifier") bindings.rebound.add(node.argument.name);
      addMemberWrite(node.argument, bindings.escaped);
    },
    UnaryExpression(node) {
      if (node.operator === "delete") addMemberWrite(node.argument, bindings.escaped);
    },
    NewExpression: (node) => addPassedNames(node.arguments, bindings.escaped),
    ForInStatement: (node) => addLoopTargets(node.left, bindings),
    ForOfStatement: (node) => addLoopTargets(node.left, bindings),
    ImportSpecifier: (node) => bindings.rebound.add(node.local.name),
    ImportDefaultSpecifier: (node) => bindings.rebound.add(node.local.name),
    ImportNamespaceSpecifier: (node) => bindings.rebound.add(node.local.name),
    CallExpression(call) {
      addPassedNames(call.arguments, bindings.escaped);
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
  const timelines = resolveTimelines(bindings);
  const found: ArrayTweenVars[] = [];
  for (const { call, callee, methodName, varsArgs } of candidates) {
    const receiver = callee.object;
    if (!isGsapGlobal(receiver) && !isTimelineExpression(receiver, timelines)) continue;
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
