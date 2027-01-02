// fallow-ignore-file code-duplication
/**
 * Browser-safe GSAP read path — acorn + acorn-walk.
 *
 * T6b oracle: produces identical ParsedGsap output to gsapParser.ts (recast).
 * Replaces recast as the shared implementation once T6d passes.
 *
 * Write path (T6c) will add magic-string splice once read parity is confirmed.
 * No Node globals, no fs, no require — safe to bundle for browser use.
 */
import * as acorn from "acorn";
import * as acornWalk from "acorn-walk";
import type {
  ArcPathConfig,
  GsapAnimation,
  GsapKeyframesData,
  GsapMethod,
  GsapPercentageKeyframe,
  ParsedGsap,
} from "./gsapSerialize.js";
import {
  BUILTIN_VAR_KEYS,
  classifyTweenPropertyGroup,
  DROPPED_VAR_KEYS,
  EXTRAS_KEYS,
  GSAP_DEFAULT_DURATION,
} from "./gsapConstants.js";
import {
  buildArcPath,
  distributeArrayKeyframes,
  isPlainWaypointNode,
  UNREADABLE_MOTION_PATH,
} from "./gsapSerialize.js";
import { inlineComputedTimelines, readProvenance } from "./gsapInline.js";
import { getObjectArrayKeyframeTiming } from "./gsapObjectArrayTiming.js";

// Browser-safe re-exports so studio code can build arc config without importing
// the recast parser (this acorn module is the browser-safe gsap subpath).
export { buildArcPath, editabilityForProvenance } from "./gsapSerialize.js";
export { scriptShape } from "./scriptShape.js";
export type {
  ArcPathConfig,
  ArcPathSegment,
  MotionPathShape,
  GsapProvenance,
  GsapProvenanceKind,
  KeyframeEditability,
} from "./gsapSerialize.js";

const GSAP_METHODS = new Set<string>(["set", "to", "from", "fromTo"]);
const QUERY_METHODS = new Set(["querySelector", "querySelectorAll"]);
const ITERATION_METHODS = new Set(["forEach", "map"]);
const SCOPE_NODE_TYPES = new Set([
  "Program",
  "BlockStatement",
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

function parseProgram(script: string): any {
  try {
    return acorn.parse(script, {
      ecmaVersion: "latest",
      sourceType: "script",
      locations: true,
    });
  } catch {
    return acorn.parse(script, {
      ecmaVersion: "latest",
      sourceType: "module",
      locations: true,
    });
  }
}

// ── Types ────────────────────────────────────────────────────────────────────

type ScopeBindings = ReadonlyMap<string, number | string | boolean>;
/** Per-scope element bindings: scopeNode → (variable name → selector). */
type TargetBindings = {
  byScope: Map<unknown, Map<string, string>>;
  identifiers: IdentifierBindingIndex;
};

type IdentifierDeclaration = {
  node: any;
  scopeNode: any;
  expandedScopeNode?: any;
  name: string;
  kind: "const" | "let" | "var" | "param";
};

type IdentifierBindingIndex = {
  declarationsByName: Map<string, IdentifierDeclaration[]>;
  reassignedDeclarations: Set<any>;
};

/**
 * Side-table of top-level const/let ARRAY and OBJECT literals (of literals),
 * captured by `collectScopeBindings` and stashed on the scope Map so that
 * `resolveNode` can fold member access (`H.bar0`) and computed array index
 * (`SPARK[0][1]`) without changing the resolveNode signature at its ~15 call
 * sites. ponytail: hidden prop on the Map beats threading a new param everywhere.
 */
const CONST_NODES = Symbol("hf.constNodes");
type ConstNodes = Map<string, any>;

function constNodesOf(
  scope: ReadonlyMap<string, number | string | boolean>,
): ConstNodes | undefined {
  return (scope as any)[CONST_NODES];
}

/** Whitelisted Math members we fold over constant args (deterministic, no I/O). */
const MATH_FNS = new Set(["min", "max", "round", "floor", "ceil", "abs", "sqrt", "sign", "trunc"]);
const MATH_CONSTS: Record<string, number> = { PI: Math.PI, E: Math.E, SQRT2: Math.SQRT2 };

/**
 * Fold a MemberExpression (`obj.prop`, `arr[i]`, `Math.PI`, `Math.round(x)`)
 * against the const-node side-table. Returns undefined when not statically
 * resolvable (genuinely runtime-dynamic) so the caller falls back to __raw.
 */
// fallow-ignore-next-line complexity
function resolveMemberNode(
  node: any,
  scope: ReadonlyMap<string, number | string | boolean>,
): number | string | boolean | undefined {
  // Math.PI / Math.E
  if (node.object?.type === "Identifier" && node.object.name === "Math") {
    const key = node.property?.name;
    return typeof key === "string" ? MATH_CONSTS[key] : undefined;
  }
  // Resolve the object to a const AST node (array/object literal), descending
  // through chained member/index access (SPARK[0][1], H.bar0).
  const objNode = resolveConstNode(node.object, scope);
  if (!objNode) return undefined;
  let valueNode: any;
  if (node.computed) {
    const idx = resolveNode(node.property, scope);
    if (objNode.type === "ArrayExpression" && typeof idx === "number") {
      valueNode = objNode.elements?.[idx];
    } else if (
      objNode.type === "ObjectExpression" &&
      (typeof idx === "string" || typeof idx === "number")
    ) {
      valueNode = findPropertyNode(objNode, String(idx));
    }
  } else if (objNode.type === "ObjectExpression") {
    valueNode = findPropertyNode(objNode, node.property?.name ?? node.property?.value);
  }
  return valueNode ? resolveNode(valueNode, scope) : undefined;
}

/**
 * Descend one MemberExpression step into an already-resolved const ARRAY/OBJECT
 * node (`objNode[idx]` / `objNode.prop`). Split out of resolveConstNode so the
 * recursive walk stays flat/low-branch.
 */
function resolveConstMember(
  objNode: any,
  node: any,
  scope: ReadonlyMap<string, number | string | boolean>,
): any {
  if (!node.computed) {
    return objNode.type === "ObjectExpression"
      ? findPropertyNode(objNode, node.property?.name ?? node.property?.value)
      : undefined;
  }
  const idx = resolveNode(node.property, scope);
  if (objNode.type === "ArrayExpression" && typeof idx === "number") return objNode.elements?.[idx];
  if (objNode.type === "ObjectExpression") return findPropertyNode(objNode, String(idx));
  return undefined;
}

/** Resolve an expression to a const ARRAY/OBJECT AST node (for nested access). */
function resolveConstNode(node: any, scope: ReadonlyMap<string, number | string | boolean>): any {
  if (!node) return undefined;
  if (node.type === "ArrayExpression" || node.type === "ObjectExpression") return node;
  if (node.type === "Identifier") return constNodesOf(scope)?.get(node.name);
  if (node.type !== "MemberExpression") return undefined;
  const objNode = resolveConstNode(node.object, scope);
  return objNode ? resolveConstMember(objNode, node, scope) : undefined;
}

// ── Value resolution ─────────────────────────────────────────────────────────

// fallow-ignore-next-line complexity
function resolveNode(
  node: any,
  scope: ReadonlyMap<string, number | string | boolean>,
): number | string | boolean | undefined {
  if (!node) return undefined;
  if (node.type === "NumericLiteral" || (node.type === "Literal" && typeof node.value === "number"))
    return node.value;
  if (node.type === "StringLiteral" || (node.type === "Literal" && typeof node.value === "string"))
    return node.value;
  if (
    node.type === "BooleanLiteral" ||
    (node.type === "Literal" && typeof node.value === "boolean")
  )
    return node.value;
  if (node.type === "UnaryExpression" && node.operator === "-" && node.argument) {
    const val = resolveNode(node.argument, scope);
    return typeof val === "number" ? -val : undefined;
  }
  if (node.type === "BinaryExpression") {
    const left = resolveNode(node.left, scope);
    const right = resolveNode(node.right, scope);
    if (typeof left === "number" && typeof right === "number") {
      switch (node.operator) {
        case "+":
          return left + right;
        case "-":
          return left - right;
        case "*":
          return left * right;
        case "/":
          return right !== 0 ? left / right : undefined;
      }
    }
    if (typeof left === "string" && node.operator === "+") return left + String(right ?? "");
    if (typeof right === "string" && node.operator === "+") return String(left ?? "") + right;
  }
  if (node.type === "Identifier" && scope.has(node.name)) {
    return scope.get(node.name);
  }
  if (node.type === "TemplateLiteral" && node.expressions?.length === 0) {
    return node.quasis?.[0]?.value?.cooked ?? undefined;
  }
  if (node.type === "MemberExpression") {
    return resolveMemberNode(node, scope);
  }
  // Whitelisted Math.fn(...) over constant args (Math.round/min/max/...).
  if (
    node.type === "CallExpression" &&
    node.callee?.type === "MemberExpression" &&
    node.callee.object?.type === "Identifier" &&
    node.callee.object.name === "Math" &&
    MATH_FNS.has(node.callee.property?.name)
  ) {
    const args = (node.arguments ?? []).map((a: any) => resolveNode(a, scope));
    if (args.every((a: unknown) => typeof a === "number")) {
      return (Math as any)[node.callee.property.name](...(args as number[]));
    }
  }
  return undefined;
}

function extractLiteralValue(node: any, scope: ScopeBindings): unknown {
  return resolveNode(node, scope);
}

// ── DOM selector resolution ───────────────────────────────────────────────────

// fallow-ignore-next-line complexity
function selectorFromQueryCall(node: any, scope: ScopeBindings): string | null {
  if (node?.type !== "CallExpression") return null;
  const callee = node.callee;
  if (callee?.type !== "MemberExpression" || callee.property?.type !== "Identifier") return null;
  const method = callee.property.name;
  const argValue = resolveNode(node.arguments?.[0], scope);
  if (typeof argValue !== "string" || argValue.length === 0) return null;
  if (QUERY_METHODS.has(method) || method === "toArray") return argValue;
  if (method === "getElementById") return `#${argValue}`;
  return null;
}

// ── Ancestor-based scope helpers (replaces NodePath walking) ──────────────────

/**
 * Return the nearest ancestor node whose type is in SCOPE_NODE_TYPES.
 * `ancestors` is the acorn-walk ancestor array (root→current, current is last).
 */
function enclosingScopeNodeFromAncestors(ancestors: any[], includeBlocks = true): any {
  for (let i = ancestors.length - 2; i >= 0; i--) {
    const node = ancestors[i];
    if (
      node &&
      SCOPE_NODE_TYPES.has(node.type) &&
      (includeBlocks || node.type !== "BlockStatement")
    ) {
      return node;
    }
  }
  return null;
}

/** Scope chain innermost-first, derived from the acorn-walk ancestors array. */
function scopeChainFromAncestors(ancestors: any[]): any[] {
  const chain: any[] = [];
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const node = ancestors[i];
    if (node && SCOPE_NODE_TYPES.has(node.type)) chain.push(node);
  }
  return chain;
}

function nearestExpandedScopeFromAncestors(ancestors: any[]): any | undefined {
  for (let index = ancestors.length - 2; index >= 0; index--) {
    const candidate = ancestors[index];
    if (candidate?.type === "BlockStatement" && readProvenance(candidate)) return candidate;
  }
  return undefined;
}

function findVisibleIdentifierDeclaration(
  name: string,
  ancestors: any[],
  index: IdentifierBindingIndex,
  usageStart = Number.POSITIVE_INFINITY,
): IdentifierDeclaration | undefined {
  const declarations = index.declarationsByName.get(name) ?? [];
  const expandedScopeNode = nearestExpandedScopeFromAncestors(ancestors);
  for (const scopeNode of scopeChainFromAncestors(ancestors)) {
    const candidates = declarations
      .filter(
        (declaration) =>
          declaration.scopeNode === scopeNode &&
          (!declaration.expandedScopeNode || declaration.expandedScopeNode === expandedScopeNode) &&
          (declaration.kind === "var" ||
            declaration.kind === "param" ||
            declaration.node.start < usageStart),
      )
      .sort((left, right) => right.node.start - left.node.start);
    if (candidates[0]) return candidates[0];
  }
  return undefined;
}

function collectIdentifierBindingIndex(ast: any): IdentifierBindingIndex {
  const declarationsByName = new Map<string, IdentifierDeclaration[]>();
  const reassignedDeclarations = new Set<any>();

  acornWalk.ancestor(ast, {
    VariableDeclarator(node: any, _: unknown, ancestors: any[]) {
      const name = node.id?.name;
      if (!name) return;
      const declaration = ancestors.at(-2);
      const kind = declaration?.kind as "const" | "let" | "var" | undefined;
      if (!kind) return;
      const includeBlocks = declaration?.type !== "VariableDeclaration" || kind !== "var";
      const scopeNode = enclosingScopeNodeFromAncestors(ancestors, includeBlocks);
      const expandedScopeNode = nearestExpandedScopeFromAncestors(ancestors);
      const entries = declarationsByName.get(name) ?? [];
      entries.push({ node, scopeNode, expandedScopeNode, name, kind });
      declarationsByName.set(name, entries);
    },
    FunctionDeclaration: indexFunctionParameters,
    FunctionExpression: indexFunctionParameters,
    ArrowFunctionExpression: indexFunctionParameters,
  } as any);

  const index = { declarationsByName, reassignedDeclarations };
  acornWalk.ancestor(ast, {
    AssignmentExpression(node: any, _: unknown, ancestors: any[]) {
      const name = node.left?.type === "Identifier" ? node.left.name : undefined;
      if (!name) return;
      const declaration = findVisibleIdentifierDeclaration(name, ancestors, index, node.start);
      if (declaration) reassignedDeclarations.add(declaration.node);
    },
  } as any);
  return index;

  function indexFunctionParameters(node: any): void {
    for (const parameter of node.params ?? []) {
      if (parameter?.type !== "Identifier") continue;
      const entries = declarationsByName.get(parameter.name) ?? [];
      entries.push({ node: parameter, scopeNode: node, name: parameter.name, kind: "param" });
      declarationsByName.set(parameter.name, entries);
    }
  }
}

// ── Target bindings ───────────────────────────────────────────────────────────

function addBinding(
  bindings: TargetBindings,
  scopeNode: any,
  name: string,
  selector: string,
): void {
  let scoped = bindings.byScope.get(scopeNode);
  if (!scoped) {
    scoped = new Map();
    bindings.byScope.set(scopeNode, scoped);
  }
  if (!scoped.has(name)) scoped.set(name, selector);
}

function lookupBindingFromAncestors(
  name: string,
  ancestors: any[],
  bindings: TargetBindings,
): string | null {
  for (const scopeNode of scopeChainFromAncestors(ancestors)) {
    const selector = bindings.byScope.get(scopeNode)?.get(name);
    if (selector !== undefined) return selector;
  }
  // Program-scope bindings are stored under null (enclosingScopeNodeFromAncestors
  // returns null when no function wrapper exists — the common case in HF scripts).
  return bindings.byScope.get(null)?.get(name) ?? null;
}

function isFunctionNode(node: any): boolean {
  return (
    node?.type === "ArrowFunctionExpression" ||
    node?.type === "FunctionExpression" ||
    node?.type === "FunctionDeclaration"
  );
}

function resolveCollectionSelector(
  node: any,
  ancestors: any[],
  scope: ScopeBindings,
  bindings: TargetBindings,
): string | null {
  if (node?.type === "Identifier")
    return lookupBindingFromAncestors(node.name, ancestors, bindings);
  if (node?.type === "CallExpression") return selectorFromQueryCall(node, scope);
  return null;
}

function collectScopeBindings(ast: any): ScopeBindings {
  const bindings = new Map<string, number | string | boolean>();
  // This compact resolver is intentionally conservative: it does not carry a
  // full lexical environment. If the same identifier has different constant
  // values in separate function/IIFE scopes, treating either value as global
  // corrupts every tween in the other scope. Mark that name ambiguous so its
  // expressions stay __raw and timing-sensitive lint rules skip them.
  const ambiguousBindings = new Set<string>();
  // Const ARRAY/OBJECT literals are kept as AST nodes for member/index folding
  // (resolveMemberNode), exposed to resolveNode via the CONST_NODES side-table.
  const constNodes: ConstNodes = new Map();
  Object.defineProperty(bindings, CONST_NODES, { value: constNodes, enumerable: false });
  acornWalk.simple(ast, {
    VariableDeclarator(node: any) {
      const name = node.id?.name;
      const init = node.init;
      if (!name || !init) return;
      if (init.type === "ArrayExpression" || init.type === "ObjectExpression") {
        constNodes.set(name, init);
        return;
      }
      const val = resolveNode(init, bindings);
      if (val === undefined || ambiguousBindings.has(name)) return;
      const existing = bindings.get(name);
      if (existing !== undefined && existing !== val) {
        bindings.delete(name);
        ambiguousBindings.add(name);
      } else if (existing === undefined) {
        bindings.set(name, val);
      }
    },
  });
  return bindings;
}

/**
 * Build a lexically-scoped index of element variables → selector.
 * Pass 1: direct DOM-lookup assignments.
 * Pass 2: forEach/map callback params whose collection's selector is known.
 */
function collectTargetBindings(
  ast: any,
  scope: ScopeBindings,
  identifierBindings: IdentifierBindingIndex,
): TargetBindings {
  const bindings: TargetBindings = { byScope: new Map(), identifiers: identifierBindings };

  acornWalk.ancestor(ast, {
    VariableDeclarator(node: any, _: unknown, ancestors: any[]) {
      const name = node.id?.name;
      const selector = selectorFromQueryCall(node.init, scope);
      if (name && selector !== null) {
        const declaration = ancestors.at(-2);
        const includeBlocks =
          declaration?.type !== "VariableDeclaration" || declaration.kind !== "var";
        addBinding(
          bindings,
          enclosingScopeNodeFromAncestors(ancestors, includeBlocks),
          name,
          selector,
        );
      }
    },
    AssignmentExpression(node: any, _: unknown, ancestors: any[]) {
      const left = node.left;
      const selector = selectorFromQueryCall(node.right, scope);
      if (left?.type === "Identifier" && selector !== null) {
        const declaration = findVisibleIdentifierDeclaration(
          left.name,
          ancestors,
          identifierBindings,
          node.start,
        );
        addBinding(
          bindings,
          declaration?.scopeNode ??
            nearestExpandedScopeFromAncestors(ancestors) ??
            enclosingScopeNodeFromAncestors(ancestors),
          left.name,
          selector,
        );
      }
    },
  } as any);

  // Pass 2: forEach/map callback params take the collection's selector.
  acornWalk.ancestor(ast, {
    // fallow-ignore-next-line complexity
    CallExpression(node: any, _: unknown, ancestors: any[]) {
      const callee = node.callee;
      if (
        callee?.type === "MemberExpression" &&
        callee.property?.type === "Identifier" &&
        ITERATION_METHODS.has(callee.property.name)
      ) {
        const collectionSelector = resolveCollectionSelector(
          callee.object,
          ancestors,
          scope,
          bindings,
        );
        const fn = node.arguments?.[0];
        const param = fn?.params?.[0];
        if (collectionSelector && param?.type === "Identifier" && isFunctionNode(fn)) {
          addBinding(bindings, fn, param.name, collectionSelector);
        }
      }
    },
  } as any);

  // Pass 3: collection ALIASES inherit their source collection's selector.
  // `const lead = glyphs[0]`, `const rest = glyphs.slice(1)`,
  // `const some = glyphs.filter(...)` all still target the same selector
  // (`.glyph`). Per-element identity isn't statically recoverable (DOM-sized
  // collection), but the selector + stagger should not read as __unresolved__.
  const COLLECTION_ALIAS_METHODS = new Set(["slice", "filter", "concat", "reverse"]);
  acornWalk.ancestor(ast, {
    // fallow-ignore-next-line complexity
    VariableDeclarator(node: any, _: unknown, ancestors: any[]) {
      const name = node.id?.name;
      const init = node.init;
      if (!name || !init) return;
      let sourceVar: string | undefined;
      // x = coll[i]
      if (init.type === "MemberExpression" && init.object?.type === "Identifier") {
        sourceVar = init.object.name;
      }
      // x = coll.slice(...) / coll.filter(...)
      else if (
        init.type === "CallExpression" &&
        init.callee?.type === "MemberExpression" &&
        init.callee.object?.type === "Identifier" &&
        init.callee.property?.type === "Identifier" &&
        COLLECTION_ALIAS_METHODS.has(init.callee.property.name)
      ) {
        sourceVar = init.callee.object.name;
      }
      if (!sourceVar) return;
      const selector = lookupBindingFromAncestors(sourceVar, ancestors, bindings);
      if (selector)
        addBinding(bindings, enclosingScopeNodeFromAncestors(ancestors), name, selector);
    },
  } as any);

  return bindings;
}

// fallow-ignore-next-line complexity
function resolveTargetSelector(
  node: any,
  ancestors: any[],
  scope: ScopeBindings,
  bindings: TargetBindings,
): string | null {
  if (!node) return null;
  if (node.type === "StringLiteral" || node.type === "Literal") {
    return typeof node.value === "string" ? node.value : null;
  }
  if (node.type === "Identifier") {
    const bound = lookupBindingFromAncestors(node.name, ancestors, bindings);
    if (bound) return bound;
    const declaration = findVisibleIdentifierDeclaration(
      node.name,
      ancestors,
      bindings.identifiers,
      node.start,
    );
    if (
      declaration?.kind !== "const" ||
      bindings.identifiers.reassignedDeclarations.has(declaration.node)
    )
      return null;
    const literal = resolveNode(declaration.node.init, scope);
    return typeof literal === "string" ? literal : null;
  }
  if (node.type === "CallExpression") {
    return selectorFromQueryCall(node, scope);
  }
  if (node.type === "ArrayExpression") {
    const parts = node.elements
      .map((el: any) => resolveTargetSelector(el, ancestors, scope, bindings))
      .filter((s: string | null): s is string => typeof s === "string" && s.length > 0);
    return parts.length > 0 ? parts.join(", ") : null;
  }
  if (node.type === "MemberExpression" && node.object?.type === "Identifier") {
    return lookupBindingFromAncestors(node.object.name, ancestors, bindings);
  }
  return null;
}

function hasUnresolvedArrayPart(
  node: any,
  ancestors: any[],
  scope: ScopeBindings,
  bindings: TargetBindings,
): boolean {
  return (
    node?.type === "ArrayExpression" &&
    node.elements.some(
      (el: any) =>
        !resolveTargetSelector(el, ancestors, scope, bindings) ||
        hasUnresolvedArrayPart(el, ancestors, scope, bindings),
    )
  );
}

/**
 * Classify an otherwise-unresolved tween target that is a plain object literal
 * (`tl.to({}, …)`) or a proxy object (`tl.to(s, {onUpdate})`). Returns a
 * descriptive pseudo-selector or null when the target isn't an object proxy.
 *
 * - Empty object literal → "dwell/hold" (a timing-only spacer tween, #11).
 * - Proxy with onUpdate that writes a DOM attribute/style → "proxy → <attr>"
 *   (best-effort #5; the channel name is parsed from the onUpdate body).
 */
function describeProxyTarget(targetNode: any, varsNode: any, scope: ScopeBindings): string | null {
  // Resolve an Identifier proxy (const s = {u:0}) to its object literal.
  const objNode =
    targetNode?.type === "ObjectExpression"
      ? targetNode
      : targetNode?.type === "Identifier"
        ? resolveConstNode(targetNode, scope)
        : undefined;
  if (objNode?.type !== "ObjectExpression") return null;

  const onUpdate = findPropertyNode(varsNode, "onUpdate");
  const driven = onUpdate ? drivenDomChannel(onUpdate) : undefined;
  if (driven) return `proxy → ${driven}`;
  return objNode.properties.length === 0 && !onUpdate
    ? "dwell/hold"
    : "proxy (unresolved DOM association)";
}

/** True for `el.style.foo = …` (nested-member style write). */
function isStyleAssignmentTarget(left: any): boolean {
  return (
    left?.type === "MemberExpression" &&
    left.object?.type === "MemberExpression" &&
    left.object.property?.name === "style" &&
    !!left.property?.name
  );
}

/** Best-effort: find the DOM attribute/style channel an onUpdate body writes. */
// fallow-ignore-next-line complexity
function drivenDomChannel(fnNode: any): string | undefined {
  let found: string | undefined;
  acornWalk.simple(fnNode, {
    CallExpression(node: any) {
      // setAttribute("d" | "points" | "stroke-dashoffset", …)
      if (
        node.callee?.type === "MemberExpression" &&
        node.callee.property?.name === "setAttribute" &&
        typeof node.arguments?.[0]?.value === "string"
      ) {
        found ??= node.arguments[0].value;
      }
    },
    AssignmentExpression(node: any) {
      // el.style.foo = … / el.setAttribute-less style writes
      const left = node.left;
      if (isStyleAssignmentTarget(left)) found ??= `style.${left.property.name}`;
    },
  });
  return found;
}

// ── ObjectExpression utilities ────────────────────────────────────────────────

function isObjectProperty(prop: any): boolean {
  return prop?.type === "ObjectProperty" || prop?.type === "Property";
}

function propKeyName(prop: any): string | undefined {
  return prop?.key?.name ?? prop?.key?.value;
}

export function findPropertyNode(varsArgNode: any, key: string): any | undefined {
  if (varsArgNode?.type !== "ObjectExpression") return undefined;
  const properties = varsArgNode.properties ?? [];
  for (let index = properties.length - 1; index >= 0; index--) {
    const prop = properties[index];
    if (!isObjectProperty(prop)) continue;
    if (propKeyName(prop) === key) return prop.value;
  }
  return undefined;
}

/**
 * Extract raw source text for a property value — the offset-splice primitive.
 * Equivalent to `recast.print(node).code` for unmodified nodes.
 */
function extractRawPropertySource(
  varsArgNode: any,
  key: string,
  source: string,
): string | undefined {
  const node = findPropertyNode(varsArgNode, key);
  return node ? source.slice(node.start, node.end) : undefined;
}

// fallow-ignore-next-line complexity
function objectExpressionToRecord(
  node: any,
  scope: ScopeBindings,
  source: string,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (node?.type !== "ObjectExpression") return result;
  for (const prop of node.properties ?? []) {
    if (!isObjectProperty(prop)) continue;
    const key = prop.key?.name ?? prop.key?.value;
    if (!key) continue;
    const resolved = resolveNode(prop.value, scope);
    if (resolved !== undefined) {
      result[key] = resolved;
    } else {
      result[key] = `__raw:${source.slice(prop.value.start, prop.value.end)}`;
    }
  }
  return result;
}

// ── Timeline detection ────────────────────────────────────────────────────────

function isGsapTimelineCall(node: any): boolean {
  return (
    node?.type === "CallExpression" &&
    node.callee?.type === "MemberExpression" &&
    node.callee.object?.name === "gsap" &&
    node.callee.property?.name === "timeline"
  );
}

/** Unwrap a fluent chain (`gsap.timeline(...).addLabel(...).to(...)`) to its root `gsap.timeline(...)` call. */
function unwrapGsapTimelineCall(node: any): any | null {
  let cur = node;
  while (cur?.type === "CallExpression") {
    if (isGsapTimelineCall(cur)) return cur;
    if (cur.callee?.type !== "MemberExpression") return null;
    cur = cur.callee.object;
  }
  return null;
}

interface TimelineDefaults {
  ease?: string;
  duration?: number;
  durationUnresolved?: boolean;
}

function varsMayHideKeys(varsNode: any): boolean {
  if (!varsNode) return false;
  if (varsNode.type !== "ObjectExpression") return true;
  return (varsNode.properties ?? []).some((p: any) => p.type === "SpreadElement");
}

/** True when the vars argument may carry a duration that static evaluation could not read. */
function hasUnknownDuration(varsNode: any, scope: ScopeBindings): boolean {
  if (!varsNode) return false;
  if (varsMayHideKeys(varsNode)) return true;
  const duration = findPropertyNode(varsNode, "duration");
  return duration !== undefined && typeof resolveNode(duration, scope) !== "number";
}

// How the timeline is referred to in source. `identifier` is the canonical
// `const tl = ...` form; `member` is the inline
// `window.__timelines["scene"] = ...` form, where the timeline is the member
// expression itself.
type TimelineRef =
  | { kind: "identifier"; name: string; initCall?: any }
  | { kind: "member"; node: any; initCall?: any };

interface TimelineDetection {
  /** Identifier name for the canonical form, else null for member/none. */
  timelineVar: string | null;
  /** Structural reference: identifier or member expression. Null when none found. */
  ref: TimelineRef | null;
  timelineCount: number;
  defaults?: TimelineDefaults;
  declaration?: Pick<acorn.Node, "start" | "end">;
}

/** The static string key of a member access (`window.__timelines["scene"]` -> "scene"), else null. */
function staticMemberKey(node: any): string | null {
  if (!node || node.type !== "MemberExpression") return null;
  if (node.computed) {
    const p = node.property;
    if (p?.type === "Literal" && typeof p.value === "string") return p.value;
    return null;
  }
  return node.property?.type === "Identifier" ? node.property.name : null;
}

/** True when a member expression refers to a statically-resolvable timeline slot. */
function isStaticMemberRef(node: any): boolean {
  return node?.type === "MemberExpression" && staticMemberKey(node) !== null;
}

/** Structural equality of two member-access nodes (object chain + static key), quote-insensitive. */
function sameMemberAccess(a: any, b: any): boolean {
  if (a?.type !== "MemberExpression" || b?.type !== "MemberExpression") return false;
  if (staticMemberKey(a) !== staticMemberKey(b) || staticMemberKey(a) === null) return false;
  const ao = a.object;
  const bo = b.object;
  if (ao?.type === "Identifier" && bo?.type === "Identifier") return ao.name === bo.name;
  if (ao?.type === "MemberExpression" && bo?.type === "MemberExpression")
    return sameMemberAccess(ao, bo);
  return false;
}

/** The source string a tween call is rooted at: identifier name, or the member source as written. */
function timelineRootSource(ref: TimelineRef, script: string): string {
  return ref.kind === "identifier" ? ref.name : script.slice(ref.node.start, ref.node.end);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// fallow-ignore-next-line complexity
function extractTimelineDefaults(
  callNode: any,
  scope: ScopeBindings,
): TimelineDefaults | undefined {
  const arg = callNode.arguments?.[0];
  if (!arg || arg.type !== "ObjectExpression") return undefined;
  const defaultsProp = arg.properties?.find(
    (p: any) => isObjectProperty(p) && propKeyName(p) === "defaults",
  );
  if (!defaultsProp?.value || defaultsProp.value.type !== "ObjectExpression") return undefined;
  const result: TimelineDefaults = {};
  for (const prop of defaultsProp.value.properties ?? []) {
    if (!isObjectProperty(prop)) continue;
    const key = propKeyName(prop);
    const val = resolveNode(prop.value, scope);
    if (key === "ease" && typeof val === "string") result.ease = val;
    if (key === "duration") {
      if (typeof val === "number") result.duration = val;
      else result.durationUnresolved = true;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function findTimelineVar(ast: any, scope?: ScopeBindings): TimelineDetection {
  let timelineVar: string | null = null;
  let ref: TimelineRef | null = null;
  let timelineCount = 0;
  let defaults: TimelineDefaults | undefined;
  let declaration: TimelineDetection["declaration"];
  const emptyScope: ScopeBindings = scope ?? new Map();

  acornWalk.simple(ast, {
    VariableDeclarator(node: any) {
      const initCall = unwrapGsapTimelineCall(node.init);
      if (initCall) {
        timelineCount += 1;
        if (!ref && node.id?.type === "Identifier") {
          timelineVar = node.id.name;
          ref = { kind: "identifier", name: node.id.name, initCall };
          defaults = extractTimelineDefaults(initCall, emptyScope);
          declaration = { start: node.start, end: node.end };
        }
      }
    },
    AssignmentExpression(node: any) {
      const initCall = unwrapGsapTimelineCall(node.right);
      if (initCall) {
        timelineCount += 1;
        if (!ref) {
          const left = node.left;
          if (left?.type === "Identifier") {
            timelineVar = left.name;
            ref = { kind: "identifier", name: left.name, initCall };
            defaults = extractTimelineDefaults(initCall, emptyScope);
          } else if (isStaticMemberRef(left)) {
            // Inline form: `window.__timelines["scene"] = gsap.timeline(...)`.
            ref = { kind: "member", node: left, initCall };
            defaults = extractTimelineDefaults(initCall, emptyScope);
          }
          if (ref) declaration = { start: node.start, end: node.end };
        }
      }
    },
  });

  return { timelineVar, ref, timelineCount, defaults, declaration };
}

// ── Tween call collection ─────────────────────────────────────────────────────

export interface TweenCallInfo {
  node: any;
  /** acorn-walk ancestor array at the call site (root→call, call is last). */
  ancestors: any[];
  method: GsapMethod;
  selector: string;
  selectorPartial?: boolean;
  varsArg: any;
  fromArg?: any;
  positionArg?: any;
  /** True for a base `gsap.set(...)` (off-timeline) rather than `tl.set(...)`. */
  global?: boolean;
}

/** True when the callee chain is rooted at the timeline reference (identifier or member). */
function isTimelineRootedCall(callNode: any, ref: TimelineRef): boolean {
  let obj = callNode.callee?.object;
  while (obj?.type === "CallExpression") {
    if (ref.initCall && obj === ref.initCall) return true;
    obj = obj.callee?.object;
  }
  if (ref.kind === "identifier") return obj?.type === "Identifier" && obj.name === ref.name;
  return sameMemberAccess(obj, ref.node);
}

/**
 * Pre-order recursive walk for tween collection.
 *
 * acorn-walk is POST-order (visitor fires after children), which reverses
 * chained calls vs recast.types.visit (PRE-order). We need pre-order to
 * match the golden ordering where the outermost chained call appears first.
 */
function findAllTweenCalls(
  ast: any,
  ref: TimelineRef,
  scope: ScopeBindings,
  targetBindings: TargetBindings,
): TweenCallInfo[] {
  const results: TweenCallInfo[] = [];
  const ancestors: any[] = [];

  // fallow-ignore-next-line complexity
  function visit(node: any): void {
    if (!node || typeof node !== "object") return;
    ancestors.push(node);

    // Fire BEFORE children (pre-order) so chained outer calls come first.
    if (node.type === "CallExpression") {
      const callee = node.callee;
      // A base `gsap.set("#sel", props)` is an off-timeline static hold. Parse
      // it as an editable global `set` so static values round-trip and re-edit
      // in place. Variable-target holds stay surrounding source.
      const gsapSetArg = node.arguments?.[0];
      const isGlobalSet =
        callee?.type === "MemberExpression" &&
        callee.object?.type === "Identifier" &&
        callee.object.name === "gsap" &&
        callee.property?.type === "Identifier" &&
        callee.property.name === "set" &&
        (gsapSetArg?.type === "StringLiteral" ||
          (gsapSetArg?.type === "Literal" && typeof gsapSetArg.value === "string"));
      if (
        callee?.type === "MemberExpression" &&
        callee.property?.type === "Identifier" &&
        (isTimelineRootedCall(node, ref) || isGlobalSet) &&
        GSAP_METHODS.has(callee.property.name)
      ) {
        const method = callee.property.name;
        const args = node.arguments;
        const nodeAncestors = ancestors.slice();
        const selectorValue =
          args.length >= 1
            ? (resolveTargetSelector(args[0], nodeAncestors, scope, targetBindings) ??
              "__unresolved__")
            : "__unresolved__";
        const partial = hasUnresolvedArrayPart(args[0], nodeAncestors, scope, targetBindings)
          ? { selectorPartial: true }
          : {};

        if (method === "fromTo" && args.length >= 3) {
          results.push({
            node,
            ancestors: nodeAncestors,
            method: "fromTo",
            selector: selectorValue,
            ...partial,
            fromArg: args[1],
            varsArg: args[2],
            positionArg: args[3],
          });
        } else if (method !== "fromTo" && args.length >= 2) {
          results.push({
            node,
            ancestors: nodeAncestors,
            method: method as GsapMethod,
            selector: selectorValue,
            ...partial,
            varsArg: args[1],
            positionArg: args[2],
            ...(isGlobalSet ? { global: true } : {}),
          });
        }
      }
    }

    // Traverse children. Property iteration order preserves insertion order, so
    // callee comes before arguments in acorn's CallExpression nodes.
    for (const key in node) {
      if (key === "type" || key === "start" || key === "end" || key === "loc") continue;
      if (key === "erased") continue;
      const child = (node as any)[key];
      if (Array.isArray(child)) {
        for (let i = 0; i < child.length; i++) {
          const item = child[i];
          if (item && typeof item === "object" && item.type) visit(item);
        }
      } else if (child && typeof child === "object" && (child as any).type) {
        visit(child);
      }
    }
    ancestors.pop();
  }

  visit(ast);
  return results;
}

// ── Keyframes parsing ─────────────────────────────────────────────────────────

const PERCENTAGE_KEY_RE = /^(\d+(?:\.\d+)?)%$/;

function tryResolveStringProp(
  propValue: any,
  scope: ScopeBindings,
  source?: string,
): string | undefined {
  const val = resolveNode(propValue, scope);
  if (typeof val === "string") return val;
  return source === undefined ? undefined : `__raw:${source.slice(propValue.start, propValue.end)}`;
}

// fallow-ignore-next-line complexity
function parsePercentageKeyframes(
  node: any,
  scope: ScopeBindings,
  source: string,
): GsapKeyframesData | undefined {
  const keyframes: GsapPercentageKeyframe[] = [];
  let ease: string | undefined;
  let easeEach: string | undefined;

  for (const prop of node.properties ?? []) {
    if (prop.type !== "ObjectProperty" && prop.type !== "Property") continue;
    const key = prop.key?.value ?? prop.key?.name;
    if (typeof key !== "string") continue;

    const pctMatch = PERCENTAGE_KEY_RE.exec(key);
    if (pctMatch) {
      if (!isPlainStep(prop.value)) return undefined;
      const percentage = Number.parseFloat(pctMatch[1] ?? "0");
      const record = objectExpressionToRecord(prop.value, scope, source);
      const properties: Record<string, number | string> = {};
      let kfEase: string | undefined;
      for (const [k, v] of Object.entries(record)) {
        if (k === "ease" && typeof v === "string") {
          kfEase = v;
        } else if (k === "duration") {
          // `duration` is array-keyframe SEGMENT TIMING, not an animatable
          // property. In a %-keyed object keyframe the % key owns timing, so a
          // per-step `duration` is neither timing nor a property here. Skip it
          // (parseObjectArrayKeyframes already does) — otherwise it surfaces as
          // a bogus "duration" keyframe lane and gets round-tripped as a
          // property, corrupting the tween on the next manual edit.
          continue;
        } else if (typeof v === "number" || typeof v === "string") {
          properties[k] = v;
        }
      }
      keyframes.push({ percentage, properties, ...(kfEase ? { ease: kfEase } : {}) });
    } else if (key === "ease") {
      ease = tryResolveStringProp(prop.value, scope, source) ?? ease;
    } else if (key === "easeEach") {
      easeEach = tryResolveStringProp(prop.value, scope, source) ?? easeEach;
    } else {
      return undefined;
    }
  }

  keyframes.sort((a, b) => a.percentage - b.percentage);

  return {
    format: "percentage",
    keyframes,
    ...(ease ? { ease } : {}),
    ...(easeEach ? { easeEach } : {}),
  };
}

// fallow-ignore-next-line complexity
function computeKeyframesTotalDuration(
  varsNode: any,
  scope: ScopeBindings,
  source: string,
): number | undefined {
  const kfNode = (varsNode.properties ?? []).find(
    (p: any) => (p.key?.name ?? p.key?.value) === "keyframes",
  )?.value;
  if (!kfNode || kfNode.type !== "ArrayExpression") return undefined;
  const durations: unknown[] = [];
  for (const el of kfNode.elements ?? []) {
    if (!el || el.type !== "ObjectExpression") continue;
    const r = objectExpressionToRecord(el, scope, source);
    durations.push(r.duration);
  }
  return getObjectArrayKeyframeTiming(durations)?.totalDuration;
}

function staticKeyName(prop: any): string | undefined {
  if (prop.type !== "ObjectProperty" && prop.type !== "Property") return undefined;
  if (prop.method || (prop.kind && prop.kind !== "init")) return undefined;
  const key = prop.computed
    ? prop.key?.type === "Literal" && prop.key.value
    : (prop.key?.name ?? prop.key?.value);
  return typeof key === "string" ? key : undefined;
}

const isPlainObject = (node: any) =>
  node?.type === "ObjectExpression" &&
  (node.properties ?? []).every((p: any) => staticKeyName(p) !== undefined);

const isPlainStep = (node: any) => node?.type === "Literal" || isPlainObject(node);

// fallow-ignore-next-line complexity
function parseObjectArrayKeyframes(
  node: any,
  scope: ScopeBindings,
  source: string,
): GsapKeyframesData | undefined {
  const elements = node.elements ?? [];
  const raw: Array<{
    properties: Record<string, number | string>;
    duration?: unknown;
    ease?: string;
  }> = [];

  for (const el of elements) {
    if (!isPlainObject(el)) return undefined;
    const record = objectExpressionToRecord(el, scope, source);
    const properties: Record<string, number | string> = {};
    let duration: unknown;
    let ease: string | undefined;
    for (const [k, v] of Object.entries(record)) {
      if (k === "duration") {
        duration = v;
      } else if (k === "ease" && typeof v === "string") {
        ease = v;
      } else if (typeof v === "number" || typeof v === "string") {
        properties[k] = v;
      } else {
        // A step flag (runBackwards: true) is no channel and a rewrite would drop it.
        return undefined;
      }
    }
    raw.push({ properties, duration, ease });
  }

  const timing = getObjectArrayKeyframeTiming(raw.map((entry) => entry.duration));
  if (!timing) return undefined;
  const keyframes: GsapPercentageKeyframe[] = raw.map((entry, index) => ({
    percentage: timing.percentages[index]!,
    properties: entry.properties,
    ...(entry.ease ? { ease: entry.ease } : {}),
  }));

  return { format: "object-array", keyframes };
}

// fallow-ignore-next-line complexity
function parseSimpleArrayKeyframes(node: any, scope: ScopeBindings): GsapKeyframesData | undefined {
  const arrayProps: Map<string, (number | string)[]> = new Map();
  let ease: string | undefined;
  let easeEach: string | undefined;

  for (const prop of node.properties ?? []) {
    if (prop.type !== "ObjectProperty" && prop.type !== "Property") continue;
    const key = prop.key?.name ?? prop.key?.value;
    if (typeof key !== "string") continue;

    if (prop.value?.type === "ArrayExpression") {
      const values: (number | string)[] = [];
      for (const el of prop.value.elements ?? []) {
        const val = resolveNode(el, scope);
        if (typeof val !== "number" && typeof val !== "string") return undefined;
        values.push(val);
      }
      if (values.length > 0) arrayProps.set(key, values);
    } else if (key === "ease") {
      ease = tryResolveStringProp(prop.value, scope) ?? ease;
    } else if (key === "easeEach") {
      easeEach = tryResolveStringProp(prop.value, scope) ?? easeEach;
    }
  }

  return {
    format: "simple-array",
    keyframes: distributeArrayKeyframes(arrayProps),
    ...(ease ? { ease } : {}),
    ...(easeEach ? { easeEach } : {}),
  };
}

// fallow-ignore-next-line complexity
function parseKeyframesNode(
  node: any,
  scope: ScopeBindings,
  source: string,
): GsapKeyframesData | undefined {
  if (!node) return undefined;

  if (node.type === "ArrayExpression") {
    return parseObjectArrayKeyframes(node, scope, source);
  }

  if (node.type !== "ObjectExpression") return undefined;

  const props = node.properties ?? [];
  if (!props.every((p: any) => staticKeyName(p) !== undefined)) return undefined;
  let hasPercentageKey = false;
  let hasArrayValue = false;

  for (const prop of props) {
    if (prop.type !== "ObjectProperty" && prop.type !== "Property") continue;
    const key = prop.key?.value ?? prop.key?.name;
    if (typeof key === "string" && PERCENTAGE_KEY_RE.test(key)) {
      hasPercentageKey = true;
      break;
    }
    if (prop.value?.type === "ArrayExpression") {
      hasArrayValue = true;
    }
  }

  if (hasPercentageKey) return parsePercentageKeyframes(node, scope, source);
  if (hasArrayValue) return parseSimpleArrayKeyframes(node, scope);

  return undefined;
}

// ── MotionPath parsing ────────────────────────────────────────────────────────

interface MotionPathParseResult {
  arcPath: ArcPathConfig;
  waypoints: Array<{ x: number; y: number }>;
}

// fallow-ignore-next-line complexity
function parseMotionPathNode(
  node: any,
  scope: ScopeBindings,
  source: string,
): MotionPathParseResult | typeof UNREADABLE_MOTION_PATH | undefined {
  if (!node) return undefined;

  let pathNode: any;
  let autoRotate: boolean | number = false;
  let curviness = 1;
  let isCubic = false;

  if (node.type === "ObjectExpression") {
    for (const prop of node.properties ?? []) {
      if (!isObjectProperty(prop)) continue;
      const key = propKeyName(prop);
      if (key === "path") pathNode = prop.value;
      else if (key === "autoRotate") {
        const val = resolveNode(prop.value, scope);
        autoRotate = typeof val === "number" ? val : val === true;
      } else if (key === "curviness") {
        const val = resolveNode(prop.value, scope);
        if (typeof val === "number") curviness = val;
      } else if (key === "type") {
        const val = resolveNode(prop.value, scope);
        if (val === "cubic") isCubic = true;
      }
    }
  } else if (node.type === "ArrayExpression") {
    pathNode = node;
  }

  if (!pathNode || pathNode.type !== "ArrayExpression") return undefined;

  const elements = pathNode.elements ?? [];
  const coords: Array<{ x: number; y: number }> = [];
  for (const elem of elements) {
    if (!isPlainWaypointNode(elem)) return UNREADABLE_MOTION_PATH;
    const rec = objectExpressionToRecord(elem, scope, source);
    if (typeof rec.x !== "number" || typeof rec.y !== "number") return UNREADABLE_MOTION_PATH;
    coords.push({ x: rec.x, y: rec.y });
  }

  return buildArcPath(coords, curviness, autoRotate, isCubic);
}

// ── Animation assembly ────────────────────────────────────────────────────────

// fallow-ignore-next-line complexity
function tweenCallToAnimation(
  call: TweenCallInfo,
  scope: ScopeBindings,
  source: string,
  identifierBindings: IdentifierBindingIndex,
): Omit<GsapAnimation, "id"> {
  const provenance = readProvenance(call.node);
  const vars = objectExpressionToRecord(call.varsArg, scope, source);
  const properties: Record<string, number | string> = {};
  const extras: Record<string, unknown> = {};
  let keyframesData: GsapKeyframesData | undefined;
  let hasUnresolvedKeyframes = false;
  let motionPathResult: MotionPathParseResult | undefined;

  for (const [key, val] of Object.entries(vars)) {
    if (BUILTIN_VAR_KEYS.has(key)) continue;
    if (DROPPED_VAR_KEYS.has(key)) continue;

    if (key === "keyframes") {
      const kfNode = findPropertyNode(call.varsArg, "keyframes");
      keyframesData = parseKeyframesNode(kfNode, scope, source);
      if (!keyframesData && kfNode) hasUnresolvedKeyframes = true;
      continue;
    }

    if (key === "motionPath") {
      const mpNode = findPropertyNode(call.varsArg, "motionPath");
      const parsedPath = parseMotionPathNode(mpNode, scope, source);
      if (parsedPath === UNREADABLE_MOTION_PATH) hasUnresolvedKeyframes = true;
      else motionPathResult = parsedPath;
      continue;
    }

    if (key === "easeEach") continue;

    if (EXTRAS_KEYS.has(key)) {
      const rawSource = extractRawPropertySource(call.varsArg, key, source);
      if (provenance && (typeof val === "string" || typeof val === "number")) {
        extras[key] = val;
      } else if (rawSource !== undefined) {
        extras[key] = `__raw:${rawSource}`;
      } else if (val !== undefined) {
        extras[key] = val;
      }
      continue;
    }

    if (typeof val === "number" || typeof val === "string") {
      properties[key] = val;
    }
  }

  if (motionPathResult) {
    const { waypoints } = motionPathResult;
    if (!keyframesData) {
      const kf: GsapPercentageKeyframe[] = waypoints.map((wp, i) => ({
        percentage: waypoints.length > 1 ? Math.round((i / (waypoints.length - 1)) * 100) : 0,
        properties: { x: wp.x, y: wp.y },
      }));
      keyframesData = { format: "percentage", keyframes: kf, fromMotionPath: true };
    } else {
      const kfs = keyframesData.keyframes;
      if (kfs.length === waypoints.length) {
        for (let i = 0; i < kfs.length; i++) {
          const kf = kfs[i];
          const wp = waypoints[i];
          if (kf && wp) {
            kf.properties.x = wp.x;
            kf.properties.y = wp.y;
          }
        }
      }
    }
  }

  let fromProperties: Record<string, number | string> | undefined;
  if (call.method === "fromTo" && call.fromArg) {
    fromProperties = {};
    const fromVars = objectExpressionToRecord(call.fromArg, scope, source);
    for (const [key, val] of Object.entries(fromVars)) {
      if (typeof val === "number" || typeof val === "string") {
        fromProperties[key] = val;
      }
    }
  }

  const hasPositionArg = !!call.positionArg;
  const posVal = hasPositionArg ? extractLiteralValue(call.positionArg, scope) : 0;
  const position: number | string =
    typeof posVal === "number"
      ? posVal
      : typeof posVal === "string"
        ? posVal
        : hasPositionArg
          ? `__raw:${source.slice(call.positionArg.start, call.positionArg.end)}`
          : 0;
  let duration = typeof vars.duration === "number" ? vars.duration : undefined;
  const ease = typeof vars.ease === "string" ? vars.ease : undefined;

  const durationUnresolved =
    call.method !== "set" && duration === undefined && hasUnknownDuration(call.varsArg, scope);
  if (duration === undefined && keyframesData && !durationUnresolved) {
    duration = computeKeyframesTotalDuration(call.varsArg, scope, source);
  }

  // Relabel object-proxy / empty-target tweens so they don't read as bare
  // __unresolved__: a dwell/hold spacer or an onUpdate-driven DOM channel (#5/#11).
  let selector = call.selector;
  let targetIdentity: string | undefined;
  if (selector === "__unresolved__") {
    const targetNode = call.node.arguments?.[0];
    const proxyLabel = describeProxyTarget(targetNode, call.varsArg, scope);
    if (proxyLabel) {
      selector = proxyLabel;
      if (targetNode?.type === "Identifier") {
        const declaration = findVisibleIdentifierDeclaration(
          targetNode.name,
          call.ancestors,
          identifierBindings,
          call.node.start,
        );
        if (
          declaration?.node.init?.type === "ObjectExpression" &&
          !identifierBindings.reassignedDeclarations.has(declaration.node)
        ) {
          const declarationProvenance =
            readProvenance(declaration.scopeNode) ?? readProvenance(declaration.expandedScopeNode);
          const instanceIdentity =
            declarationProvenance &&
            (declarationProvenance.kind === "helper" || declarationProvenance.kind === "loop")
              ? `:${declarationProvenance.kind}:${declarationProvenance.callSite ?? ""}:${declarationProvenance.iteration ?? ""}`
              : "";
          targetIdentity = `proxy:${targetNode.name}@${declaration.node.start}${instanceIdentity}`;
        }
      }
    }
  }

  const anim: Omit<GsapAnimation, "id"> = {
    targetSelector: selector,
    method: call.method,
    position,
    properties,
    fromProperties,
    duration,
    ease,
  };
  if (
    ["stagger", "repeat", "repeatDelay", "delay"].some((key) => findPropertyNode(call.varsArg, key))
  )
    anim.inspectionTiming = inspectionTiming(call.varsArg, scope);
  if (targetIdentity) anim.targetIdentity = targetIdentity;
  if (!hasPositionArg) anim.implicitPosition = true;
  let group = classifyTweenPropertyGroup(properties);
  if (!group && keyframesData) {
    const kfProps: Record<string, unknown> = {};
    for (const kf of keyframesData.keyframes) {
      for (const k of Object.keys(kf.properties)) kfProps[k] = true;
    }
    group = classifyTweenPropertyGroup(kfProps);
  }
  if (group) anim.propertyGroup = group;
  if (call.global) anim.global = true;
  if (Object.keys(extras).length > 0) anim.extras = extras;
  if (keyframesData) anim.keyframes = keyframesData;
  if (motionPathResult) anim.arcPath = motionPathResult.arcPath;
  if (hasUnresolvedKeyframes) anim.hasUnresolvedKeyframes = true;
  if (varsMayHideKeys(call.varsArg)) anim.hasUnresolvedVars = true;
  if (durationUnresolved) anim.durationUnresolved = true;
  if (selector === "__unresolved__") anim.hasUnresolvedSelector = true;
  if (call.selectorPartial) anim.hasPartialSelector = true;
  if (provenance) anim.provenance = provenance;
  return anim;
}

// ── Stagger annotation (read path) ────────────────────────────────────────────

function inspectionTiming(
  varsNode: any,
  scope: ScopeBindings,
): NonNullable<GsapAnimation["inspectionTiming"]> {
  const numeric = (key: string): number | null => {
    const node = findPropertyNode(varsNode, key);
    if (!node) return 0;
    const value = resolveNode(node, scope);
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  };
  const node = findPropertyNode(varsNode, "stagger");
  let stagger: NonNullable<GsapAnimation["inspectionTiming"]>["stagger"] = { each: 0 };
  if (node) {
    const value = resolveNode(node, scope);
    stagger = typeof value === "number" ? { each: value } : null;
    if (
      node.type === "ObjectExpression" &&
      !(node.properties ?? []).some(
        (p: any) =>
          !["each", "amount", "from", "ease", "axis", "grid"].includes(propKeyName(p) ?? ""),
      )
    ) {
      const each = resolveNode(findPropertyNode(node, "each"), scope);
      const amount = resolveNode(findPropertyNode(node, "amount"), scope);
      // Grid and axis distributions need runtime geometry.
      if (!findPropertyNode(node, "grid") && !findPropertyNode(node, "axis")) {
        if (typeof amount === "number") stagger = { amount };
        else if (typeof each === "number") stagger = { each };
      }
    }
  }
  return {
    repeat: numeric("repeat"),
    repeatDelay: numeric("repeatDelay"),
    delay: numeric("delay"),
    stagger,
  };
}

function staggerAmount(raw: unknown): number | undefined {
  if (typeof raw === "number") return raw;
  if (typeof raw !== "string") return undefined;
  const src = raw.startsWith("__raw:") ? raw.slice(6) : raw;
  try {
    const node = acorn.parseExpressionAt(src, 0, { ecmaVersion: "latest" });
    if (src.slice(node.end).trim()) return undefined;
    const value = resolveNode(
      node.type === "ObjectExpression" ? findPropertyNode(node, "each") : node,
      new Map(),
    );
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function restValue(prop: string): number {
  return prop === "opacity" || prop.startsWith("scale") ? 1 : 0;
}

/** Studio reads these stops, including the rest pose. The CLI reports that pose as unresolved. */
function staggeredKeyframes(
  anim: Omit<GsapAnimation, "id">,
  each: number,
): GsapPercentageKeyframe[] {
  const vars = { ...anim.properties };
  let from: Record<string, number | string>;
  let to: Record<string, number | string>;
  if (anim.method === "fromTo") {
    from = { ...(anim.fromProperties ?? {}) };
    to = vars;
  } else if (anim.method === "from") {
    from = vars;
    to = {};
    for (const k of Object.keys(vars)) to[k] = restValue(k);
  } else {
    from = { ...(anim.fromProperties ?? {}) };
    for (const k of Object.keys(vars)) if (from[k] === undefined) from[k] = restValue(k);
    to = vars;
  }
  return [
    { percentage: 0, properties: { ...from, stagger: each } },
    { percentage: 100, properties: { ...to, stagger: each } },
  ];
}

/**
 * Read-path honesty pass: a tween with a `stagger` targets a per-element
 * collection that animates one element at a time. A flat staggered tween that
 * lands on (or starts from) the rest pose otherwise renders as a misleading
 * X->X no-op. Surface real from/to keyframes plus the per-element `stagger`
 * amount so the reader can tell the collection DOES animate and roughly how.
 *
 * Read path only — the write/serialize path ignores `keyframes` and keeps the
 * literal `extras.stagger` source, so round-trips are untouched. Keyframed /
 * motionPath tweens already surface their motion, so they're left alone.
 */
function annotateStaggeredCollections(anims: Omit<GsapAnimation, "id">[]): void {
  for (const anim of anims) {
    if (anim.keyframes || anim.arcPath) continue;
    const each = staggerAmount(anim.extras?.stagger);
    if (each === undefined) continue;
    anim.keyframes = { format: "percentage", keyframes: staggeredKeyframes(anim, each) };
  }
}

// ── Timeline position resolution ─────────────────────────────────────────────

const STRICT_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseStrictNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!STRICT_NUMBER_RE.test(trimmed)) return null;
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) ? n : null;
}

function parseAnchorOffset(rest: string, anchor: number): number | null {
  if (rest === "") return anchor;
  if (rest.startsWith("+=")) {
    const n = parseStrictNumber(rest.slice(2));
    return n !== null ? anchor + n : null;
  }
  if (rest.startsWith("-=")) {
    const n = parseStrictNumber(rest.slice(2));
    return n !== null ? anchor - n : null;
  }
  const n = parseStrictNumber(rest);
  return n !== null ? anchor + n : null;
}

function resolvePositionString(
  pos: string,
  cursor: number,
  prevStart: number,
  prevEnd: number,
): number | null {
  const trimmed = pos.trim();
  if (trimmed === "") return cursor;
  if (trimmed.startsWith("+=")) {
    const n = parseStrictNumber(trimmed.slice(2));
    return n !== null ? cursor + n : null;
  }
  if (trimmed.startsWith("-=")) {
    const n = parseStrictNumber(trimmed.slice(2));
    return n !== null ? cursor - n : null;
  }
  if (trimmed.startsWith("<")) return parseAnchorOffset(trimmed.slice(1).trim(), prevStart);
  if (trimmed.startsWith(">")) return parseAnchorOffset(trimmed.slice(1).trim(), prevEnd);
  return parseStrictNumber(trimmed);
}

// ── set() pre-state seeding (#3 in eval) ──────────────────────────────────────

/**
 * Collect `gsap.set(target, {prop: v})` calls into selector → {prop: value}.
 * These run before the (paused) timeline builds, establishing the initial DOM
 * state. tl.set(...) calls are already in the animation list, so they're folded
 * in during the seeding walk instead.
 */
function collectGsapSetStates(
  ast: any,
  scope: ScopeBindings,
  bindings: TargetBindings,
  source: string,
): Map<string, Record<string, number | string>> {
  const states = new Map<string, Record<string, number | string>>();
  acornWalk.ancestor(ast, {
    // fallow-ignore-next-line complexity
    CallExpression(node: any, _: unknown, ancestors: any[]) {
      const callee = node.callee;
      if (
        callee?.type !== "MemberExpression" ||
        callee.object?.name !== "gsap" ||
        callee.property?.name !== "set"
      )
        return;
      const selector = resolveTargetSelector(node.arguments?.[0], ancestors, scope, bindings);
      if (!selector) return;
      const rec = objectExpressionToRecord(node.arguments?.[1], scope, source);
      const props: Record<string, number | string> = states.get(selector) ?? {};
      for (const [k, v] of Object.entries(rec)) {
        if (typeof v === "number" || typeof v === "string") props[k] = v;
      }
      states.set(selector, props);
    },
  } as any);
  return states;
}

/**
 * Seed each tween's start keyframe from the most recent set() value on the same
 * target. Without this, `set(scaleY:0)` then `.to(scaleY:1)` reports the CSS
 * default as the start, so a grow/fold/fade-from reads as a flat no-op.
 *
 * Walks animations in timeline order, tracking per-target current state from
 * gsap.set() (pre-seeded) and tl.set() tweens. For a later to/from tween that
 * lacks an explicit from-value for an animated prop, the tracked set() value
 * becomes its from-keyframe.
 */
/** Overwrite `target` in place with `props`, returning it (for Map.set chaining). */
function mergeProps(
  target: Record<string, number | string>,
  props: Record<string, number | string>,
): Record<string, number | string> {
  for (const [k, v] of Object.entries(props)) target[k] = v;
  return target;
}

/**
 * Fill in `anim.fromProperties` for a `.to()` tween's props that lack an
 * explicit start, from the tracked pre-tween state. Mutates `anim` only when
 * at least one prop is actually seeded.
 */
function seedFromPreState(
  anim: Omit<GsapAnimation, "id">,
  cur: Record<string, number | string>,
): void {
  const from = { ...(anim.fromProperties ?? {}) };
  let seeded = false;
  for (const prop of Object.keys(anim.properties)) {
    if (from[prop] === undefined && cur[prop] !== undefined) {
      from[prop] = cur[prop];
      seeded = true;
    }
  }
  if (seeded) anim.fromProperties = from;
}

function seedSetStates(
  anims: Omit<GsapAnimation, "id">[],
  initial: Map<string, Record<string, number | string>>,
): void {
  const state = new Map<string, Record<string, number | string>>();
  for (const [sel, props] of initial) state.set(sel, { ...props });

  for (const anim of anims) {
    const sel = anim.targetSelector;
    if (anim.method === "set") {
      state.set(sel, mergeProps(state.get(sel) ?? {}, anim.properties));
      continue;
    }
    // fromTo authors its own start explicitly — don't override it.
    const cur = state.get(sel);
    if (anim.method === "to" && cur) seedFromPreState(anim, cur);
    // After a to/from tween, the target's state is the tween's END values.
    state.set(sel, mergeProps(state.get(sel) ?? {}, anim.properties));
  }
}

function applyTimelineDefaults(
  anims: Omit<GsapAnimation, "id">[],
  defaults?: TimelineDefaults,
): void {
  if (!defaults) return;
  for (const anim of anims) {
    if (anim.method === "set") continue;
    if (anim.duration === undefined && !anim.durationUnresolved) {
      if (defaults.duration !== undefined) anim.duration = defaults.duration;
      else if (defaults.durationUnresolved) anim.durationUnresolved = true;
    }
    if (
      anim.ease === undefined &&
      defaults.ease !== undefined &&
      (!anim.keyframes || anim.keyframes.fromMotionPath)
    ) {
      anim.ease = defaults.ease;
    }
  }
}

/** A source-ordered addLabel(name, position) definition. */
interface AddLabelDef {
  name: string;
  /** Raw position string/number, or undefined ⇒ label sits at current end. */
  position: string | number | undefined;
  /** True when a position argument was authored but could not be statically resolved. */
  positionUnresolved?: boolean;
  /** Source-order key (parallel to anims), for interleaving. */
  order: number;
}

/**
 * Resolve a label-relative position string against a live label table.
 * Handles "label", "label+=n", "label-=n" (including kebab-case and digit-prefixed
 * labels). Unknown labels auto-create at the current playhead (cursor) — GSAP's
 * behavior when a tween references a label that hasn't been added yet. Labels with
 * an unresolved addLabel position are stored as null and stay unresolved.
 * Returns null when not a label form.
 */
function resolveLabelPosition(
  pos: string,
  labels: Map<string, number | null>,
  cursor: number,
): number | null {
  const trimmed = pos.trim();
  if (
    trimmed === "" ||
    trimmed.startsWith("__raw:") ||
    trimmed.startsWith("<") ||
    trimmed.startsWith(">") ||
    trimmed.startsWith("+=") ||
    trimmed.startsWith("-=") ||
    STRICT_NUMBER_RE.test(trimmed)
  ) {
    return null;
  }
  const offsetMatch = /^(.*?)([+-])=(.+)$/.exec(trimmed);
  const name = offsetMatch ? offsetMatch[1]!.trim() : trimmed;
  if (!name) return null;
  let delta = 0;
  if (offsetMatch) {
    const parsedDelta = parseStrictNumber(offsetMatch[3]!);
    if (parsedDelta === null) return null;
    delta = offsetMatch[2] === "+" ? parsedDelta : -parsedDelta;
  }
  if (!labels.has(name)) {
    const numericBase = parseStrictNumber(name);
    if (numericBase !== null) return numericBase + delta;
    labels.set(name, cursor); // auto-create label at the current end-of-timeline
    return cursor + delta;
  }
  const base = labels.get(name);
  return base === null || base === undefined ? null : base + delta;
}

function resolvePositionExpr(
  pos: string,
  cursor: number,
  prevStart: number,
  prevEnd: number,
  labels: Map<string, number | null>,
): number | null {
  const trimmed = pos.trim();
  if (labels.has(trimmed)) return labels.get(trimmed) ?? null;
  return (
    resolvePositionString(trimmed, cursor, prevStart, prevEnd) ??
    resolveLabelPosition(trimmed, labels, cursor)
  );
}

/** Resolve a single tween's unresolved start time against the live cursor/labels. */
function resolveAnimStart(
  anim: Omit<GsapAnimation, "id">,
  cursor: number,
  prevStart: number,
  prevEnd: number,
  labels: Map<string, number | null>,
): number | null {
  if (anim.implicitPosition) return cursor;
  if (typeof anim.position === "number") return anim.position;
  if (typeof anim.position === "string") {
    return resolvePositionExpr(anim.position, cursor, prevStart, prevEnd, labels);
  }
  return cursor;
}

function tweenDelay(anim: Omit<GsapAnimation, "id">): number {
  const delay = anim.inspectionTiming?.delay;
  return typeof delay === "number" ? delay : 0;
}

function tweenTotalDuration(anim: Omit<GsapAnimation, "id">, duration: number): number {
  if (anim.method === "set") return 0;
  const repeat =
    typeof anim.inspectionTiming?.repeat === "number" ? anim.inspectionTiming.repeat : 0;
  if (repeat <= 0) return duration;
  const repeatDelay =
    typeof anim.inspectionTiming?.repeatDelay === "number" ? anim.inspectionTiming.repeatDelay : 0;
  return duration * (repeat + 1) + repeatDelay * repeat;
}

function resolveTimelinePositions(
  anims: Omit<GsapAnimation, "id">[],
  labelDefs: AddLabelDef[] = [],
): void {
  let cursor = 0;
  let prevStart = 0;
  let prevEnd = 0;
  let prevEndNoRepeat = 0;
  let hasInfiniteRepeat = false;
  const effectiveCursor = () => (hasInfiniteRepeat ? prevEndNoRepeat : cursor);
  // Once a tween's start or duration is unknown, the timeline end is unknown:
  // every later position that reads the cursor, the previous start or a label is unresolved.
  let cursorKnown = true;
  const labels = new Map<string, number | null>();
  // Interleave addLabel definitions with tweens by source order so labels are
  // available exactly when later tweens reference them.
  let labelIdx = 0;
  const sortedLabels = [...labelDefs].sort((a, b) => a.order - b.order);

  const defineLabel = (def: AddLabelDef): void => {
    if (typeof def.position === "number") {
      labels.set(def.name, Math.max(0, def.position));
      return;
    }
    if (def.positionUnresolved || !cursorKnown) {
      labels.set(def.name, null);
      return;
    }
    const baseCursor = effectiveCursor();
    const value =
      typeof def.position === "string"
        ? resolvePositionExpr(def.position, baseCursor, prevStart, prevEnd, labels)
        : baseCursor; // no position ⇒ end of timeline
    labels.set(def.name, value === null ? null : Math.max(0, value));
  };

  anims.forEach((anim, i) => {
    // Apply any addLabel calls authored before this tween.
    while (labelIdx < sortedLabels.length && sortedLabels[labelIdx]!.order <= i) {
      defineLabel(sortedLabels[labelIdx]!);
      labelIdx++;
    }

    // A global `gsap.set(...)` is off-timeline: applied once at load, not
    // sequenced on the master timeline. It has no position arg, so pin it to 0
    // and do not advance the cursor.
    if (anim.method === "set" && anim.global) {
      anim.resolvedStart = 0;
      return;
    }

    const duration = anim.method === "set" ? 0 : (anim.duration ?? GSAP_DEFAULT_DURATION);
    const totalDuration = tweenTotalDuration(anim, duration);
    const readsCursor = anim.implicitPosition || typeof anim.position !== "number";
    const start =
      cursorKnown || !readsCursor
        ? resolveAnimStart(anim, effectiveCursor(), prevStart, prevEnd, labels)
        : null;

    if (start == null || anim.durationUnresolved) cursorKnown = false;
    if (start != null) {
      anim.resolvedStart = Math.max(0, start);
      prevStart = Math.max(0, anim.resolvedStart + tweenDelay(anim));
      prevEndNoRepeat = prevStart + duration;
      prevEnd = prevStart + totalDuration;
      if (typeof anim.inspectionTiming?.repeat === "number" && anim.inspectionTiming.repeat < 0) {
        hasInfiniteRepeat = true;
      }
      cursor = Math.max(cursor, prevEnd);
    }
  });

  // Any trailing addLabel calls (define for completeness; no tweens follow).
  while (labelIdx < sortedLabels.length) defineLabel(sortedLabels[labelIdx++]!);
}

/**
 * Collect `tl.addLabel(name, position)` calls and compute each one's `order` —
 * the count of tween calls that precede it in source order — so positions can
 * be interleaved against the sorted animation list in resolveTimelinePositions.
 */
function collectAddLabelDefs(
  ast: any,
  ref: TimelineRef,
  scope: ScopeBindings,
  sortedCalls: TweenCallInfo[],
): AddLabelDef[] {
  // Clones from the same expansion share __hfSiteStart (see tagTimelineCalls), so a
  // label and a sibling tween can tie on site; __hfOrder is the tie-break, matching
  // the source order tagTimelineCalls stamped them in.
  const callKeys = sortedCalls.map((c) => ({
    site: callSiteStart(c),
    order: c.node.__hfOrder as number | undefined,
  }));
  const comesAfter = (
    site: number | undefined,
    order: number | undefined,
    labelSite: number,
    labelOrder: number | undefined,
  ): boolean => {
    if (site === undefined) return false;
    if (site !== labelSite) return site > labelSite;
    return (order ?? -Infinity) > (labelOrder ?? -Infinity);
  };
  const defs: AddLabelDef[] = [];
  acornWalk.simple(ast, {
    // fallow-ignore-next-line complexity
    CallExpression(node: any) {
      const callee = node.callee;
      if (
        callee?.type !== "MemberExpression" ||
        callee.property?.name !== "addLabel" ||
        !isTimelineRootedCall(node, ref)
      )
        return;
      const nameNode = node.arguments?.[0];
      const name = typeof nameNode?.value === "string" ? nameNode.value : undefined;
      if (!name) return;
      // position may be numeric, a label/relative string, or omitted.
      const posArg = node.arguments?.[1];
      const posVal = resolveNode(posArg, scope);
      const isExplicitUndefined =
        posArg?.type === "Identifier" && posArg.name === "undefined" && !scope.has("undefined");
      const position =
        typeof posVal === "number" || typeof posVal === "string" ? posVal : undefined;
      const positionUnresolved =
        posArg !== undefined && !isExplicitUndefined && position === undefined;
      // Same coordinate space as callSiteStart: a label cloned into an inlined
      // helper keeps the declaration's own offset unless tagTimelineCalls stamped it.
      const labelStart: number | undefined = node.__hfSiteStart ?? callee.property?.start;
      const labelOrder: number | undefined = node.__hfOrder;
      let order = sortedCalls.length;
      if (labelStart !== undefined) {
        order = callKeys.findIndex((k) => comesAfter(k.site, k.order, labelStart, labelOrder));
        if (order === -1) order = sortedCalls.length;
      }
      defs.push({
        name,
        position,
        ...(positionUnresolved ? { positionUnresolved: true } : {}),
        order,
      });
    },
  });
  return defs;
}

function compareByLoc(a: TweenCallInfo, b: TweenCallInfo): number {
  const aLoc = a.node.callee?.property?.loc?.start;
  const bLoc = b.node.callee?.property?.loc?.start;
  if (!aLoc || !bLoc) return 0;
  return aLoc.line - bLoc.line || aLoc.column - bLoc.column;
}

// Clones of an inlined helper share source loc, so an inlined tween sorts at the top-level
// statement that expanded it (__hfSiteStart), then by expansion order (__hfOrder).
function callSiteStart(call: TweenCallInfo): number | undefined {
  return call.node.__hfSiteStart ?? call.node.callee?.property?.start;
}

function compareCallOrder(a: TweenCallInfo, b: TweenCallInfo): number {
  const aSite = callSiteStart(a);
  const bSite = callSiteStart(b);
  if (aSite !== undefined && bSite !== undefined && aSite !== bSite) return aSite - bSite;
  const ao = a.node.__hfOrder;
  const bo = b.node.__hfOrder;
  if (ao !== undefined && bo !== undefined) return ao - bo;
  return compareByLoc(a, b);
}

function sortBySourcePosition(calls: TweenCallInfo[]): void {
  calls.sort(compareCallOrder);
}

// ── Stable ID generation ──────────────────────────────────────────────────────

function assignStableIds(anims: Omit<GsapAnimation, "id">[]): GsapAnimation[] {
  const counts = new Map<string, number>();
  return anims.map((anim) => {
    const posKey =
      typeof anim.position === "number"
        ? String(Math.round(anim.position * 1000))
        : String(anim.position);
    const groupSuffix = anim.propertyGroup ? `-${anim.propertyGroup}` : "";
    const base = `${anim.targetSelector}-${anim.method}-${posKey}${groupSuffix}`;
    const count = (counts.get(base) ?? 0) + 1;
    counts.set(base, count);
    const id = count === 1 ? base : `${base}-${count}`;
    return { ...anim, id };
  });
}

// ── Write-path internal parse ─────────────────────────────────────────────────

export interface ParsedGsapAcornForWrite {
  ast: any;
  resolve: (node: any) => number | string | boolean | undefined;
  timelineVar: string;
  hasTimeline: boolean;
  timelineDeclaration?: TimelineDetection["declaration"];
  located: Array<{
    id: string;
    call: TweenCallInfo;
    animation: GsapAnimation;
    /** Read ids of the tweens this call makes when it runs more than once; list these, never `id`, which is private. */
    sharedIds?: string[];
  }>;
}

/**
 * Parse a GSAP script and return internal AST + call nodes for the write path.
 * Consumed by gsapWriterAcorn.ts (magic-string offset-splice).
 */
export function parseGsapScriptAcornForWrite(script: string): ParsedGsapAcornForWrite | null {
  try {
    const ast = parseProgram(script);
    const scope = collectScopeBindings(ast);
    const identifierBindings = collectIdentifierBindingIndex(ast);
    const targetBindings = collectTargetBindings(ast, scope, identifierBindings);
    const detection = findTimelineVar(ast, scope);
    const ref: TimelineRef = detection.ref ?? { kind: "identifier", name: "tl" };
    const timelineVar = timelineRootSource(ref, script);
    const calls = findAllTweenCalls(ast, ref, scope, targetBindings);
    sortBySourcePosition(calls);
    const rawAnims = calls.map((call) =>
      tweenCallToAnimation(call, scope, script, identifierBindings),
    );
    applyTimelineDefaults(rawAnims, detection.defaults);
    resolveTimelinePositions(rawAnims, collectAddLabelDefs(ast, ref, scope, calls));
    const animations = assignStableIds(rawAnims);
    const readIds = calls.length ? readIdsBySourceCall(script, ast) : new Map();
    const listed = new Set([...readIds.values()].flat());
    const located = calls.map((call, i) =>
      locateWithReadIds(
        call,
        animations[i]!,
        readIds.get(call.node.callee?.property?.start) ?? [],
        listed,
      ),
    );
    return {
      ast,
      resolve: (node) => resolveNode(node, scope),
      timelineVar,
      hasTimeline: detection.ref !== null,
      timelineDeclaration: detection.declaration,
      located,
    };
  } catch {
    return null;
  }
}

/** The located tween an edit by `animationId` targets; a call shared by several tweens is never one. */
export function locateTween(
  parsed: ParsedGsapAcornForWrite | null | undefined,
  animationId: string,
): ParsedGsapAcornForWrite["located"][number] | undefined {
  return parsed?.located.find((l) => l.id === animationId && !l.sharedIds);
}

/** The ids the read parse gives the tweens each source call makes. */
const readIdsMemo = new Map<string, ReadonlyMap<number | undefined, readonly string[]>>();

function readIdsBySourceCall(
  script: string,
  ast: any,
): ReadonlyMap<number | undefined, readonly string[]> {
  return rememberReadIds(script, readIdsMemo.get(script) ?? computeReadIds(script, ast));
}

function rememberReadIds(
  script: string,
  byCall: ReadonlyMap<number | undefined, readonly string[]>,
): ReadonlyMap<number | undefined, readonly string[]> {
  readIdsMemo.delete(script);
  readIdsMemo.set(script, byCall);
  if (readIdsMemo.size > PARSE_MEMO_ENTRIES) readIdsMemo.delete(readIdsMemo.keys().next().value!);
  return byCall;
}

function computeReadIds(script: string, ast: any): Map<number | undefined, string[]> {
  try {
    return idsBySourceCall(readModel(script, structuredClone(ast)));
  } catch {
    // A script the read parse rejects lists no tweens, so no read id can reach the write parse's.
    return new Map();
  }
}

function idsBySourceCall({
  animations,
  sourceCalls,
}: ReadModel): Map<number | undefined, string[]> {
  const byCall = new Map<number | undefined, string[]>();
  animations.forEach((animation, i) => {
    byCall.set(sourceCalls[i], [...(byCall.get(sourceCalls[i]) ?? []), animation.id]);
  });
  return byCall;
}

function locateWithReadIds(
  call: TweenCallInfo,
  animation: GsapAnimation,
  readIds: readonly string[],
  listed: ReadonlySet<string>,
): ParsedGsapAcornForWrite["located"][number] {
  if (readIds.length === 1)
    return { id: readIds[0]!, call, animation: { ...animation, id: readIds[0]! } };
  // NUL starts no selector, so a listed id never reaches a call the editor doesn't list as one tween.
  const id = listed.has(animation.id) ? `\u0000${animation.id}` : animation.id;
  return readIds.length > 1
    ? { id, call, animation, sharedIds: [...readIds] }
    : { id, call, animation };
}

// ── Public API ────────────────────────────────────────────────────────────────

// Pure in `script`; a hit returns a copy, so one caller's edits never reach another's result.
const PARSE_MEMO_ENTRIES = 4;
const parseMemo = new Map<string, ParsedGsap>();

/**
 * Browser-safe equivalent of `parseGsapScript` (gsapParser.ts).
 * Uses acorn + acorn-walk instead of recast + @babel/parser.
 */
/** The script that holds a file's timeline: the first to declare one, else the first with tween calls. */
export function findTimelineScript<T extends { textContent: string | null }>(
  scripts: readonly T[],
): T | null {
  const text = (script: T) => script.textContent ?? "";
  return (
    scripts.find((script) => text(script).includes("gsap.timeline")) ??
    scripts.find((script) => /\.(set|to)\(/.test(text(script))) ??
    null
  );
}

const isTimelineRegistry = (node: any): boolean =>
  node?.type === "MemberExpression"
    ? !node.computed && node.property.name === "__timelines"
    : node?.type === "Identifier" && node.name === "__timelines";

/** `registry = registry || {}`, `registry ??= {}` or `!registry`: uses that name no timeline. */
function isRegistrySetup(parent: any, outer: any): boolean {
  const isEmpty = (node: any) => node.type === "ObjectExpression" && node.properties.length === 0;
  if (parent.type === "UnaryExpression") return true;
  if (parent.type === "LogicalExpression")
    return isEmpty(parent.right) && isTimelineRegistry(outer.left);
  if (parent.type !== "AssignmentExpression" || outer.type !== "ExpressionStatement") return false;
  const { right } = parent;
  return isEmpty(right) || (right.type === "LogicalExpression" && isTimelineRegistry(right.left));
}

/** The registry reached or filled in a way that hides which timeline is registered. */
function hidesRegistry(node: any): boolean {
  if (node.type === "Literal") return node.value === "__timelines";
  return (
    node.type === "ObjectPattern" &&
    node.properties.some((property: any) => property.key?.name === "__timelines")
  );
}

/** Names bound exactly once in a script, to plain text no other script can change, with the scope they are seen in. */
function collectFixedTexts(ast: any): Map<string, { text: string; scope: any }> {
  const bound = new Map<string, number>();
  const texts = new Map<string, { text: string; scope: any }>();
  const bind = (name: string) => bound.set(name, (bound.get(name) ?? 0) + 1);
  acornWalk.fullAncestor(ast, (node: any, _: unknown, path: any[], type: string) => {
    if (type === "VariablePattern") bind(node.name);
    if (/^For(In|Of)Statement$/.test(node.type) && node.left.type === "Identifier")
      bind(node.left.name);
    if (node.type !== "VariableDeclarator" || typeof node.init?.value !== "string") return;
    const { kind } = path.at(-2);
    const scope = enclosingScopeNodeFromAncestors(path, kind !== "var");
    if (kind === "const" || scope.type !== "Program")
      texts.set(node.id.name, { text: node.init.value, scope });
  });
  for (const name of texts.keys()) if (bound.get(name) !== 1) texts.delete(name);
  return texts;
}

function readSoleTimelineId(ast: any): string | null {
  const texts = collectFixedTexts(ast);
  const ids = new Set<unknown>();
  const idOf = ({ computed, property }: any, path: any[]) => {
    if (!computed) return property.name;
    if (property.type !== "Identifier") return property.value;
    const fixed = texts.get(property.name);
    return fixed && path.includes(fixed.scope) ? fixed.text : undefined;
  };
  acornWalk.fullAncestor(ast, (node: any, _: unknown, path: any[]) => {
    if (hidesRegistry(node)) ids.add(undefined);
    if (!isTimelineRegistry(node)) return;
    const [outer, parent] = path.filter((entry, i) => entry !== path[i + 1]).slice(-3, -1);
    const isKey = parent.type === "MemberExpression";
    if (isKey && outer.type === "AssignmentExpression" && outer.left === parent)
      ids.add(idOf(parent, path));
    else if (isKey ? /Pattern|Property/.test(outer.type) : !isRegistrySetup(parent, outer))
      ids.add(undefined);
  });
  const [id] = ids;
  return ids.size === 1 && typeof id === "string" ? id : null;
}

/** The one id a script registers its timeline for, or null when any use of the registry leaves that in doubt. */
export function soleTimelineId(script: string): string | null {
  if (!script.includes("__timelines")) return null;
  try {
    return readSoleTimelineId(parseProgram(script));
  } catch {
    return null; // Not a script, or nested too deep to walk.
  }
}

export function parseGsapScriptAcorn(script: string): ParsedGsap {
  const parsed = parseMemo.get(script) ?? parseGsapScriptAcornUncached(script);
  parseMemo.delete(script);
  parseMemo.set(script, parsed);
  if (parseMemo.size > PARSE_MEMO_ENTRIES) parseMemo.delete(parseMemo.keys().next().value!);
  return structuredClone(parsed);
}

interface ReadModel {
  /** The parsed script, helpers and bounded loops expanded. */
  program: any;
  animations: GsapAnimation[];
  /** Source offset of the call each animation came from; an inlined helper's copies keep their call's offset. */
  sourceCalls: Array<number | undefined>;
  calls: TweenCallInfo[];
  scope: ScopeBindings;
  detection: TimelineDetection;
  ref: TimelineRef;
  timelineVar: string;
}

function readModel(script: string, ast: any = parseProgram(script)): ReadModel {
  const scope = collectScopeBindings(ast);
  const detection = findTimelineVar(ast, scope);
  const ref: TimelineRef = detection.ref ?? { kind: "identifier", name: "tl" };
  const timelineVar = timelineRootSource(ref, script);
  // Helpers and bounded loops expand so their tweens read at true positions; member timelines have none.
  if (ref.kind === "identifier") {
    try {
      inlineComputedTimelines(ast, timelineVar, (node) => resolveNode(node, scope));
    } catch {
      /* fall back to current behavior */
    }
  }
  const identifierBindings = collectIdentifierBindingIndex(ast);
  const targetBindings = collectTargetBindings(ast, scope, identifierBindings);
  const { anims, calls } = readTimelineTweens(
    { ast, script, scope, identifierBindings, targetBindings },
    ref,
    detection.defaults,
    true,
  );
  const sourceCalls = calls.map((call) => call.node.callee?.property?.start);
  const animations = assignStableIds(anims);
  return { program: ast, animations, sourceCalls, calls, scope, detection, ref, timelineVar };
}

export interface ExpandedRead {
  program: any;
  tweens: Array<{ animation: GsapAnimation; call: TweenCallInfo }>;
  resolve: (node: any) => number | string | boolean | undefined;
}

/** The read path's tweens with their calls; a node put in for a parameter keeps its own source offsets. */
export function readExpandedTweens(script: string): ExpandedRead | null {
  try {
    const { program, animations, calls, scope } = readModel(script);
    return {
      program,
      tweens: animations.map((animation, i) => ({ animation, call: calls[i]! })),
      resolve: (node) => resolveNode(node, scope),
    };
  } catch {
    return null;
  }
}

interface TimelineDeclaration {
  initializer: acorn.Node;
  timelineCall: acorn.Node;
  /** The chained calls, last one first. */
  chain: acorn.Node[];
  statement: acorn.Node;
  siblings: acorn.Statement[];
}

/** The first statement that declares or assigns `timelineVar` outside any larger expression. */
function findTimelineDeclaration(
  script: string,
  timelineVar: string,
): TimelineDeclaration | undefined {
  const found: TimelineDeclaration[] = [];
  const check = (target: acorn.Node, initializer: any, ancestors: acorn.Node[]) => {
    const timelineCall: acorn.Node | null = unwrapGsapTimelineCall(initializer);
    if (!timelineCall || script.slice(target.start, target.end) !== timelineVar) return;
    const [block, statement] = ancestors.slice(-3);
    if (!statement || !block || !("body" in block) || !Array.isArray(block.body)) return;
    if (!block.body.includes(statement)) return;
    const chain: acorn.Node[] = [];
    for (let call = initializer; call !== timelineCall; call = call.callee.object) chain.push(call);
    found.push({ initializer, timelineCall, chain, statement, siblings: block.body });
  };
  acornWalk.ancestor(parseProgram(script), {
    VariableDeclarator: (node, _state, ancestors) => check(node.id, node.init, ancestors),
    AssignmentExpression: (node, _state, ancestors) => check(node.left, node.right, ancestors),
  });
  return found[0];
}

/**
 * The source around a timeline that no `tl.` call follows, so its `window.__timelines[id] = tl` line stays.
 * Null when a call among the `readCount` the caller read cannot be told apart from the code around it:
 * keeping that code would write the call twice. `declared` is the source up to the timeline call.
 */
export function readIdleTimeline(
  script: string,
  timelineVar: string,
  declared: string | undefined,
  readCount: number,
): Pick<ParsedGsap, "preamble" | "postamble"> | null {
  if (declared === undefined) return null;
  try {
    const declaration = findTimelineDeclaration(script, timelineVar);
    if (!declaration) return null;
    const { initializer, timelineCall, chain, statement, siblings } = declaration;
    if (script.lastIndexOf(`${timelineVar}.`) >= statement.end) return null;

    const calls: acorn.Node[] = readModel(script).calls.map((call) => call.node);
    const isSameCall = (a: acorn.Node, b: acorn.Node) => a.start === b.start && a.end === b.end;
    const unchained = calls.filter((call) => !chain.some((link) => isSameCall(link, call)));
    const chainIsRead = calls.length === readCount;
    if (!chainIsRead && unchained.length !== readCount) return null;
    const moved = chainIsRead ? calls.length - unchained.length : 0;
    // Read calls move below the statement, so nothing left in it may come after them.
    if (!chain.slice(0, moved).every((link) => calls.some((call) => isSameCall(link, call))))
      return null;
    if (moved > 0 && /[^\s;]/.test(script.slice(initializer.end, statement.end))) return null;

    const readStatements = new Set<acorn.Statement>();
    for (const call of unchained) {
      const holder = siblings.find(
        (s) =>
          s.type === "ExpressionStatement" &&
          s.expression.type === "CallExpression" &&
          s.start === call.start &&
          call.end <= s.end,
      );
      if (!holder) return null;
      if (holder.start > statement.start) readStatements.add(holder);
      else if (holder.start >= declared.length) return null;
    }

    const kept = [...chain, timelineCall][moved] ?? timelineCall;
    const preamble = script.slice(0, kept.end) + script.slice(initializer.end, statement.end);
    let postamble = "";
    let from = statement.end;
    siblings.forEach((sibling, i) => {
      if (!readStatements.has(sibling)) return;
      postamble += script.slice(from, sibling.start);
      from = sibling.end;
      // Without its own semicolon, the statement before would run on into the one after.
      const before = siblings[i - 1];
      if (!before || before === statement || readStatements.has(before)) return;
      if (script[before.end - 1] !== ";") postamble += ";";
    });
    return { preamble, postamble: (postamble + script.slice(from)).trim() };
  } catch {
    return null; // too deep to walk: the caller's own split stands
  }
}

function parseGsapScriptAcornUncached(script: string): ParsedGsap {
  try {
    const model = readModel(script);
    rememberReadIds(script, idsBySourceCall(model));
    const { animations, detection, ref, timelineVar } = model;
    const declPattern =
      ref.kind === "identifier"
        ? `(?:const|let|var)\\s+${timelineVar}\\s*=\\s*gsap\\.timeline\\s*\\([^)]*\\)\\s*;?`
        : `${escapeRegExp(timelineVar)}\\s*=\\s*gsap\\.timeline\\s*\\([^)]*\\)\\s*;?`;
    const timelineMatch = script.match(new RegExp(`^[\\s\\S]*?${declPattern}`));
    const fallbackPreamble =
      ref.kind === "identifier"
        ? `const ${timelineVar} = gsap.timeline({ paused: true });`
        : `${timelineVar} = gsap.timeline({ paused: true });`;
    const preamble = timelineMatch?.[0] ?? fallbackPreamble;

    const lastCallIdx = script.lastIndexOf(`${timelineVar}.`);
    let postamble = "";
    if (lastCallIdx !== -1) {
      const afterLast = script.slice(lastCallIdx);
      const endOfCall = afterLast.indexOf(";");
      if (endOfCall !== -1) {
        postamble = script.slice(lastCallIdx + endOfCall + 1).trim();
      }
    }

    const idle = readIdleTimeline(script, timelineVar, timelineMatch?.[0], animations.length);
    const result: ParsedGsap = {
      animations,
      timelineVar,
      preamble: idle?.preamble ?? preamble,
      postamble: idle?.postamble ?? postamble,
    };
    if (detection.timelineCount > 1) result.multipleTimelines = true;
    if (detection.timelineCount > 0 && detection.ref === null)
      result.unsupportedTimelinePattern = true;
    return result;
  } catch {
    return { animations: [], timelineVar: "tl", preamble: "", postamble: "" };
  }
}

export interface ReadContext {
  ast: acorn.Program;
  script: string;
  scope: ScopeBindings;
  identifierBindings: IdentifierBindingIndex;
  targetBindings: TargetBindings;
}

/** The read-path tweens of one timeline, positioned on that timeline; base `gsap.set` holds only when asked. */
export function readTimelineAnimations(
  context: ReadContext,
  ref: TimelineRef,
  defaults: TimelineDefaults | undefined,
  withGlobalSets: boolean,
): Omit<GsapAnimation, "id">[] {
  return readTimelineTweens(context, ref, defaults, withGlobalSets).anims;
}

function readTimelineTweens(
  context: ReadContext,
  ref: TimelineRef,
  defaults: TimelineDefaults | undefined,
  withGlobalSets: boolean,
): { anims: Omit<GsapAnimation, "id">[]; calls: TweenCallInfo[] } {
  const { ast, script, scope, identifierBindings, targetBindings } = context;
  const calls = findAllTweenCalls(ast, ref, scope, targetBindings).filter(
    (call) => withGlobalSets || !call.global,
  );
  sortBySourcePosition(calls);
  const rawAnims = calls.map((call) =>
    tweenCallToAnimation(call, scope, script, identifierBindings),
  );
  applyTimelineDefaults(rawAnims, defaults);
  // Seed tween start-keyframes from gsap.set()/tl.set() pre-states (read-only
  // enrichment; the write path keeps source untouched for round-trip parity).
  seedSetStates(
    rawAnims,
    script.includes("set") ? collectGsapSetStates(ast, scope, targetBindings, script) : new Map(),
  );
  resolveTimelinePositions(
    rawAnims,
    script.includes("addLabel") ? collectAddLabelDefs(ast, ref, scope, calls) : [],
  );
  // Honesty pass (read path only): make staggered collection tweens read as
  // real per-element motion instead of a flat no-op. Done after positions so
  // duration is settled; before ids so the annotation is part of the id.
  annotateStaggeredCollections(rawAnims);
  return { anims: rawAnims, calls };
}

/** Source offset of the first timeline or standalone GSAP MotionPathPlugin tween. */
export function gsapScriptMotionPathFirstUseIndex(script: string): number | null {
  if (!script.includes("motionPath") && !script.includes("\\u") && !script.includes("\\x")) {
    return null;
  }
  try {
    const ast = parseProgram(script);
    const scope = collectScopeBindings(ast);
    const identifierBindings = collectIdentifierBindingIndex(ast);
    const timelineRef = findTimelineVar(ast, scope).ref;
    const timelineDeclarations = new Set<any>();
    let firstUseIndex: number | null = null;

    acornWalk.ancestor(ast, {
      VariableDeclarator(node: any) {
        if (node.id?.type === "Identifier" && isGsapTimelineCall(node.init)) {
          timelineDeclarations.add(node);
        }
      },
      AssignmentExpression(node: any, _: unknown, ancestors: any[]) {
        if (node.left?.type === "Identifier" && isGsapTimelineCall(node.right)) {
          const declaration = findVisibleIdentifierDeclaration(
            node.left.name,
            ancestors,
            identifierBindings,
            node.start,
          );
          if (declaration) timelineDeclarations.add(declaration.node);
        }
      },
    } as any);

    acornWalk.ancestor(ast, {
      CallExpression(node: any, _: unknown, ancestors: any[]) {
        const callee = node.callee;
        const method = callee?.property?.name;
        if (callee?.type !== "MemberExpression" || !GSAP_METHODS.has(method)) return;
        let rootObject = callee.object;
        while (rootObject?.type === "CallExpression") rootObject = rootObject.callee?.object;
        const isGsapRooted = rootObject?.type === "Identifier" && rootObject.name === "gsap";
        const visibleTimelineDeclaration =
          rootObject?.type === "Identifier"
            ? findVisibleIdentifierDeclaration(
                rootObject.name,
                ancestors,
                identifierBindings,
                node.start,
              )
            : undefined;
        const isTimelineTween =
          (timelineRef?.kind === "member" ? isTimelineRootedCall(node, timelineRef) : false) ||
          (!!visibleTimelineDeclaration &&
            timelineDeclarations.has(visibleTimelineDeclaration.node));
        if (!isGsapRooted && !isTimelineTween) return;
        const varsArgs =
          method === "fromTo" ? [node.arguments?.[1], node.arguments?.[2]] : [node.arguments?.[1]];
        if (
          varsArgs.some((varsArg) => {
            if (findPropertyNode(varsArg, "motionPath")) return true;
            if (varsArg?.type !== "Identifier") return false;
            const declaration = findVisibleIdentifierDeclaration(
              varsArg.name,
              ancestors,
              identifierBindings,
              node.start,
            );
            return !!findPropertyNode(declaration?.node.init, "motionPath");
          })
        )
          firstUseIndex = firstUseIndex === null ? node.start : Math.min(firstUseIndex, node.start);
      },
    } as any);

    return firstUseIndex;
  } catch {
    return null;
  }
}

/** True when a timeline or standalone GSAP tween authors a MotionPathPlugin property. */
export function gsapScriptUsesMotionPath(script: string): boolean {
  return gsapScriptMotionPathFirstUseIndex(script) !== null;
}

// ── Label extraction (WS-C) ──────────────────────────────────────────────────

export interface GsapLabelEntry {
  name: string;
  position: number;
}

/**
 * Extract all `tl.addLabel("name", position)` calls from a GSAP script.
 *
 * Returns labels in source order. Position must be a numeric literal; labels
 * with non-numeric positions (e.g. label-relative offsets) are skipped.
 *
 * Pure — no side effects, no DOM, no Date.now.
 */
export function extractGsapLabels(script: string): GsapLabelEntry[] {
  if (!script.includes("addLabel")) return [];
  try {
    const ast = parseProgram(script);
    const scope = collectScopeBindings(ast);
    const detection = findTimelineVar(ast, scope);
    const ref: TimelineRef = detection.ref ?? { kind: "identifier", name: "tl" };

    const labels: GsapLabelEntry[] = [];

    acornWalk.simple(ast, {
      // fallow-ignore-next-line complexity
      CallExpression(expr: any) {
        const callee = expr.callee;
        if (
          callee?.type !== "MemberExpression" ||
          callee.property?.name !== "addLabel" ||
          !isTimelineRootedCall(expr, ref)
        )
          return;
        const args = expr.arguments ?? [];
        const nameNode = args[0];
        const posNode = args[1];
        if (nameNode?.type !== "Literal" || typeof nameNode.value !== "string") return;
        if (!posNode) return;
        const pos = resolveNode(posNode, scope);
        if (typeof pos !== "number" || !Number.isFinite(pos)) return;
        labels.push({ name: nameNode.value, position: pos });
      },
    });

    return labels;
  } catch {
    // Labels are best-effort/supplementary, not load-bearing — a malformed or
    // unparseable script yields no labels rather than failing the caller.
    return [];
  }
}

/** @internal For gsapTimelinesAcorn.ts, kept in its own module so the edit path's bundles skip it. */
export const timelineReadInternals = {
  parseProgram,
  collectScopeBindings,
  collectIdentifierBindingIndex,
  collectTargetBindings,
  assignStableIds,
  timelineRootSource,
  staticMemberKey,
  extractTimelineDefaults,
  isGsapTimelineCall,
  unwrapGsapTimelineCall,
  isStaticMemberRef,
  sameMemberAccess,
  isTimelineRootedCall,
  resolveNode,
};
export type { ScopeBindings, TimelineDefaults, TimelineRef };
