import type { AnyNode, CallExpression, MemberExpression } from "acorn";
import { fullAncestor } from "acorn-walk";

export type Place = { node: AnyNode; ancestors: AnyNode[] };
type Helper = { names: string[]; async: boolean };
/** A read, or a place the helper around it is used. */
type Step = Place & { helper?: Helper };
export type Calls = { uses: Map<string, Place[]>; guardedParameters: Set<string> };

export const PAGE = new Set(["window", "self", "globalThis"]);

export function keyOf({ property, computed }: MemberExpression): string | undefined {
  if (!computed && property.type === "Identifier") return property.name;
  if (property.type === "Literal" && typeof property.value === "string") return property.value;
}

const onAnyOwner = (key: string) => `*.${key}`;

/** How a script names what it calls: `load`, `prefs.load`, `this.load`, or `*.load` on an owner it can't tell. */
function referenceTo(node: AnyNode): string | undefined {
  if (node.type === "Identifier") return node.name;
  const key = node.type === "MemberExpression" ? keyOf(node) : undefined;
  if (key === undefined || node.type !== "MemberExpression") return;
  const { object } = node;
  if (object.type === "ThisExpression") return `this.${key}`;
  if (object.type !== "Identifier") return onAnyOwner(key);
  return PAGE.has(object.name) ? key : `${object.name}.${key}`;
}

function assignedName(holder: AnyNode | undefined): string | undefined {
  if (holder?.type === "VariableDeclarator") return referenceTo(holder.id);
  // Which object `this` is can't be told here, so a method put on it answers to any owner.
  if (holder?.type === "AssignmentExpression")
    return referenceTo(holder.left)?.replace(/^this\./, "*.");
}

function methodNames(key: AnyNode, owner: string | undefined): string[] {
  if (key.type !== "Identifier") return [];
  return owner ? [`${owner}.${key.name}`, `this.${key.name}`] : [onAnyOwner(key.name)];
}

/** The names the function at `ancestors[index]` can be called by. */
function namesOf(ancestors: AnyNode[], index: number): string[] {
  const scope = ancestors[index];
  if (scope?.type === "FunctionDeclaration") return scope.id ? [scope.id.name] : [];
  const holder = ancestors[index - 1];
  if (holder?.type === "MethodDefinition") return methodNames(holder.key, undefined);
  if (holder?.type === "Property")
    return methodNames(holder.key, assignedName(ancestors[index - 3]));
  const name = assignedName(holder);
  return name ? [name] : [];
}

const isCallback = (node: AnyNode): boolean =>
  node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression";

/** The innermost function around a place that has a name, or undefined when the script runs the place itself. */
function enclosingHelper({ ancestors }: Place): Helper | undefined {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const scope = ancestors[i]!;
    if (scope.type !== "FunctionDeclaration" && !isCallback(scope)) continue;
    const names = namesOf(ancestors, i);
    if (names.length > 0) return { names, async: "async" in scope && scope.async === true };
  }
}

const isInTry = (ancestors: AnyNode[]): boolean =>
  ancestors.some(
    (scope) => scope.type === "TryStatement" && scope.handler && ancestors.includes(scope.block),
  );

/** `.catch()` gets an error thrown in a callback or an async helper, not one thrown while the chain is being built. */
function isInCaughtPromise(call: CallExpression, { ancestors, helper }: Step): boolean {
  const { callee } = call;
  if (callee.type !== "MemberExpression" || keyOf(callee) !== "catch") return false;
  const at = ancestors.indexOf(callee);
  return at >= 0 && (helper?.async === true || ancestors.slice(at).some(isCallback));
}

/** Handed as a function to a helper that calls it inside a try. */
function isHandedToGuard(
  { callee, arguments: args }: CallExpression,
  { node, ancestors, helper }: Step,
  { guardedParameters }: Calls,
): boolean {
  const index = args.findIndex((arg) => ancestors.includes(arg));
  const handed = args[index];
  if (!handed || !(isCallback(handed) || (helper && handed === node))) return false;
  const name = callee.type === "Super" ? undefined : referenceTo(callee);
  return guardedParameters.has(`${name}:${index}`);
}

function isCaught(step: Step, calls: Calls): boolean {
  if (isInTry(step.ancestors)) return true;
  return step.ancestors.some(
    (scope) =>
      scope.type === "CallExpression" &&
      (isInCaughtPromise(scope, step) || isHandedToGuard(scope, step, calls)),
  );
}

/** Follows a read out through the helpers it sits in: guarded when every way in passes a catch. */
export function isGuarded(read: Place, calls: Calls): boolean {
  const seen = new Set<string>();
  const steps: Step[] = [read];
  let caught = false;
  for (let step = steps.pop(); step; step = steps.pop()) {
    if (isCaught(step, calls)) {
      caught = true;
      continue;
    }
    const helper = enclosingHelper(step);
    const uses = helper?.names.flatMap((name) => calls.uses.get(name) ?? []) ?? [];
    if (!helper || uses.length === 0) return false;
    const id = helper.names.join();
    if (!seen.has(id)) for (const use of uses) steps.push({ ...use, helper });
    seen.add(id);
  }
  return caught;
}

/** `safe:0` for `function safe(fn) { try { fn() } catch {} }`: the parameter a helper calls inside a try. */
function guardedParametersAt({ node, ancestors }: Place): string[] {
  if (node.type !== "CallExpression" || node.callee.type !== "Identifier") return [];
  const { name } = node.callee;
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const scope = ancestors[i]!;
    if (!("params" in scope)) continue;
    const index = scope.params.findIndex((p) => p.type === "Identifier" && p.name === name);
    if (index < 0) continue;
    if (!isInTry(ancestors.slice(i))) return [];
    return namesOf(ancestors, i).map((helper) => `${helper}:${index}`);
  }
  return [];
}

function usedNames(node: AnyNode, parent: AnyNode | undefined): string[] {
  if (parent?.type === "AssignmentExpression" && parent.left === node) return [];
  const name = referenceTo(node);
  if (name === undefined) return [];
  const key = node.type === "MemberExpression" ? keyOf(node) : undefined;
  return key === undefined ? [name] : [...new Set([name, onAnyOwner(key)])];
}

export function callsIn(program: AnyNode): Calls {
  const calls: Calls = { uses: new Map(), guardedParameters: new Set() };
  fullAncestor(program, (node, _state, ancestors, type) => {
    if (type === "VariablePattern") return;
    const place = { node, ancestors: [...ancestors] };
    for (const name of guardedParametersAt(place)) calls.guardedParameters.add(name);
    for (const name of usedNames(node, ancestors.at(-2))) {
      const places = calls.uses.get(name);
      if (places) places.push(place);
      else calls.uses.set(name, [place]);
    }
  });
  return calls;
}
