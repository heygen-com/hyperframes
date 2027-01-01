/**
 * Unroll computed GSAP timelines (helpers / bounded loops) into explicit literal
 * tweens — the source-rewrite behind the Studio "Unroll to edit" action.
 *
 * Strategy: the read parser already resolves each computed tween (positions,
 * motionPath arcs, keyframes, provenance). We serialize those resolved
 * animations back to literal `tl.*` statements and surgically replace the
 * top-level helper-call / loop statements that produced them (and drop the now
 * dead helper declarations) via magic-string, leaving the rest of the source —
 * literal tweens, comments, formatting — untouched. The result is a visual
 * no-op: re-parsing it yields the same animations, now all literal.
 *
 * Scope: top-level helper calls and loops (the common authoring shape). Tweens
 * whose origin can't be mapped to a top-level statement (e.g. helpers nested
 * inside other helpers) are left as-is rather than guessed at.
 */
import * as acorn from "acorn";
import * as acornWalk from "acorn-walk";
import MagicString from "magic-string";
import type { GsapAnimation } from "./gsapSerialize.js";
import {
  serializeValue as valueToCode,
  safeJsKey as safeKey,
  plainPercentKey,
} from "./gsapSerialize.js";
import { parseGsapScriptAcorn } from "./gsapParserAcorn.js";
import { isFunctionNode, isTimelineRooted } from "./gsapInline.js";

// acorn nodes are structurally untyped here.
type Node = any;

function propEntries(props: Record<string, number | string>): string[] {
  return Object.entries(props).map(([k, v]) => `${safeKey(k)}: ${valueToCode(v)}`);
}

function motionPathEntry(anim: GsapAnimation): string {
  const waypoints = (anim.keyframes?.keyframes ?? [])
    .filter((k) => typeof k.properties.x === "number" && typeof k.properties.y === "number")
    .map((k) => `{ x: ${valueToCode(k.properties.x!)}, y: ${valueToCode(k.properties.y!)} }`);
  const curviness = anim.arcPath?.segments[0]?.curviness ?? 1;
  const autoRotate = anim.arcPath?.autoRotate;
  const extra = autoRotate ? `, autoRotate: ${valueToCode(autoRotate as number | string)}` : "";
  return `motionPath: { path: [${waypoints.join(", ")}], curviness: ${curviness}${extra} }`;
}

function keyframesEntry(anim: GsapAnimation): string {
  const kfs = (anim.keyframes?.keyframes ?? []).map((k) => {
    const body = propEntries(k.properties);
    if (k.ease) body.push(`ease: ${valueToCode(k.ease)}`);
    return `${JSON.stringify(plainPercentKey(k.percentage))}: { ${body.join(", ")} }`;
  });
  if (anim.keyframes?.easeEach) kfs.push(`easeEach: ${valueToCode(anim.keyframes.easeEach)}`);
  return `keyframes: { ${kfs.join(", ")} }`;
}

/** The vars-object entries for a tween: motionPath/keyframes block, props, duration, ease, extras. */
function buildVarsParts(anim: GsapAnimation): string[] {
  const parts: string[] = [];
  if (anim.arcPath?.enabled) parts.push(motionPathEntry(anim));
  else if (anim.keyframes) parts.push(keyframesEntry(anim));
  parts.push(...propEntries(anim.properties));
  if (anim.method !== "set" && anim.duration !== undefined) {
    parts.push(`duration: ${valueToCode(anim.duration)}`);
  }
  const delay = anim.inspectionTiming?.delay;
  if (delay) parts.push(`delay: ${valueToCode(delay)}`);
  if (anim.ease) parts.push(`ease: ${valueToCode(anim.ease)}`);
  for (const [k, v] of Object.entries(anim.extras ?? {})) {
    parts.push(`${safeKey(k)}: ${valueToCode(v as number | string)}`);
  }
  return parts;
}

/** Serialize one resolved animation to a literal `tl.*` statement (arc/keyframe-aware). */
function serializeTweenStatement(timelineVar: string, anim: GsapAnimation): string {
  const obj = `{ ${buildVarsParts(anim).join(", ")} }`;
  const pos = valueToCode(
    anim.resolvedStart ?? (typeof anim.position === "number" ? anim.position : 0),
  );
  const sel = valueToCode(anim.targetSelector);
  if (anim.method === "fromTo") {
    const from = `{ ${propEntries(anim.fromProperties ?? {}).join(", ")} }`;
    return `${timelineVar}.fromTo(${sel}, ${from}, ${obj}, ${pos});`;
  }
  return `${timelineVar}.${anim.method}(${sel}, ${obj}, ${pos});`;
}

/** A computed animation is one expanded from a helper or loop (not literal/dynamic). */
function isComputed(anim: GsapAnimation): boolean {
  return anim.provenance?.kind === "helper" || anim.provenance?.kind === "loop";
}

function parseProgram(script: string): Node {
  return acorn.parse(script, { ecmaVersion: "latest", sourceType: "script" });
}

function patternNames(pattern: Node): string[] {
  switch (pattern?.type) {
    case "Identifier":
      return [pattern.name];
    case "ObjectPattern":
      return pattern.properties.flatMap((p: Node) =>
        patternNames(p.type === "RestElement" ? p.argument : p.value),
      );
    case "ArrayPattern":
      return pattern.elements.flatMap(patternNames);
    case "AssignmentPattern":
      return patternNames(pattern.left);
    case "RestElement":
      return patternNames(pattern.argument);
    default:
      return [];
  }
}

function bindingPatterns(n: Node): Node[] {
  if (n.type === "VariableDeclaration") return n.declarations.map((d: Node) => d.id);
  if (n.type === "CatchClause") return n.param ? [n.param] : [];
  const params = isFunctionNode(n) ? n.params : [];
  return n.id && (isFunctionNode(n) || n.type.startsWith("Class")) ? [...params, n.id] : params;
}

/** Names bound inside `root`, except what the `topLevel` statements themselves declare. */
function nestedBindings(root: Node, topLevel: Set<Node> = new Set()): Set<string> {
  const names = new Set<string>();
  acornWalk.full(root, (n: Node) => {
    const patterns = topLevel.has(n) ? (isFunctionNode(n) ? n.params : []) : bindingPatterns(n);
    patterns.forEach((p: Node) => patternNames(p).forEach((name) => names.add(name)));
  });
  return names;
}

/** Names `src` reads from around it; null when it is not one expression. */
function freeNames(src: string): string[] | null {
  let expr: Node;
  try {
    expr = acorn.parseExpressionAt(src, 0, { ecmaVersion: "latest" });
  } catch {
    return null;
  }
  if (expr.end !== src.trimEnd().length) return null;
  const ownThis = (path: Node[]) =>
    path.some((f) => isFunctionNode(f) && f.type !== "ArrowFunctionExpression");
  const names: string[] = [];
  acornWalk.ancestor(expr, {
    Identifier(n: Node, _st: unknown, path: Node[]) {
      const bound =
        n.name === "arguments"
          ? ownThis(path)
          : path.some((f) => isFunctionNode(f) && nestedBindings(f).has(n.name));
      if (!bound) names.push(n.name);
    },
    ThisExpression(_n: Node, _st: unknown, path: Node[]) {
      if (!ownThis(path)) names.push("this");
    },
  });
  return names;
}

/** Source text the parser kept as written (`__raw:`) because it could not resolve the value. */
function rawSources(value: unknown): string[] {
  if (typeof value === "string") return value.startsWith("__raw:") ? [value.slice(6)] : [];
  if (value && typeof value === "object") return Object.values(value).flatMap(rawSources);
  return [];
}

/** A value kept as source that names a helper's or loop's own variable, which is gone once the call is a literal. */
function readsNestedBinding(anim: GsapAnimation, nested: Set<string>): boolean {
  const kept = [anim.properties, anim.fromProperties, anim.extras, anim.keyframes, anim.ease];
  return rawSources(kept).some((src) => {
    const free = freeNames(src);
    if (free === null) return [...nested].some((name) => mentionsIdentifier(src, name));
    return free.some((name) => nested.has(name));
  });
}

/** What `stmt` binds below the top level, with the helpers it reaches; `this` and `arguments` change too. */
function namesHiddenFrom(stmt: Node, ctx: UnrollScope): Set<string> {
  const reached = [stmt];
  for (let i = 0; i < reached.length; i++) {
    const text = ctx.script.slice(reached[i].start, reached[i].end);
    for (const [name, decl] of ctx.helperDecls) {
      if (!reached.includes(decl) && mentionsIdentifier(text, name)) reached.push(decl);
    }
  }
  const names = new Set(["this", "arguments"]);
  for (const n of reached) nestedBindings(n, ctx.topLevel).forEach((name) => names.add(name));
  return names;
}

/** The top-level statement whose source span contains [start, end], or null. */
function enclosingTopLevel(statements: Node[], start: number, end: number): Node | null {
  for (const stmt of statements) {
    if (stmt.start <= start && stmt.end >= end) return stmt;
  }
  return null;
}

/** A statement that only declares a function: its tweens run when something calls it, not here. */
function declaresFunction(stmt: Node): boolean {
  if (stmt.type === "FunctionDeclaration") return true;
  return (
    stmt.type === "VariableDeclaration" &&
    (stmt.declarations ?? []).some((d: Node) => isFunctionNode(d.init))
  );
}

/** Names a top-level function or variable statement declares. */
function declaredNames(stmt: Node): string[] {
  if (stmt.type === "FunctionDeclaration") return stmt.id?.name ? [stmt.id.name] : [];
  if (stmt.type !== "VariableDeclaration") return [];
  return (stmt.declarations ?? []).flatMap((d: Node) => (d.id?.name ? [d.id.name] : []));
}

/** Whole-identifier match; `\b` cannot anchor on `$` or non-ASCII letters, so the boundary is explicit. */
function mentionsIdentifier(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{ID_Continue}$])${escaped}(?![\\p{ID_Continue}$])`, "u").test(text);
}

/**
 * Helper declarations that nothing left in the script still references. Liveness is read from the
 * remaining source, not inferred from what the parser expanded, so a call it did not expand keeps its helper.
 */
function unreferencedHelperDecls(
  statements: Node[],
  script: string,
  unrolled: Set<Node>,
  helperNames: Set<string>,
) {
  let live = statements.filter((stmt) => !unrolled.has(stmt));
  const dead: Node[] = [];
  for (let changed = true; changed; ) {
    changed = false;
    for (const decl of live) {
      const names = declaredNames(decl);
      if (names.length === 0 || !names.every((n) => helperNames.has(n))) continue;
      const others = live.filter((s) => s !== decl).map((s) => script.slice(s.start, s.end));
      if (names.some((n) => others.some((text) => mentionsIdentifier(text, n)))) continue;
      dead.push(decl);
      live = live.filter((s) => s !== decl);
      changed = true;
    }
  }
  return dead;
}

const EFFECT_NODES = new Set([
  "CallExpression",
  "NewExpression",
  "UpdateExpression",
  "AssignmentExpression",
]);

function containsEffect(node: Node): boolean {
  let hit = false;
  acornWalk.full(node, (n: Node) => {
    if (EFFECT_NODES.has(n.type)) hit = true;
  });
  return hit;
}

/** True for a chain like `tl.to(...).from(...)` where every link is a tween method with effect-free arguments. */
function isPureTweenChain(expr: Node, timelineVar: string): boolean {
  let node = expr;
  while (node?.type === "CallExpression") {
    if (!isTimelineRooted(node, timelineVar) || node.arguments.some(containsEffect)) return false;
    node = node.callee?.object;
  }
  return node?.type === "Identifier";
}

const blockStatements = (block: Node): Node[] =>
  block?.type === "BlockStatement" ? block.body : block ? [block] : [];

/** Statements a `forEach` callback runs, or null when the call is not a `forEach` with a function. */
function forEachBody(call: Node): Node[] | null {
  const callback = call.callee?.property?.name === "forEach" ? call.arguments[0] : null;
  return callback?.body ? blockStatements(callback.body) : null;
}

/** Statements a helper call or a `forEach` callback runs, or null when the call is neither. */
function calledBody(call: Node, helpers: Map<string, Node[]>): Node[] | null {
  if (call?.type !== "CallExpression") return null;
  if (call.callee?.type !== "Identifier") return forEachBody(call);
  return helpers.get(call.callee.name) ?? null;
}

/** Statements of the helper a call statement invokes, or of the loop it is, else null. */
function bodyOf(stmt: Node, helpers: Map<string, Node[]>): Node[] | null {
  if (stmt.type === "ExpressionStatement") return calledBody(stmt.expression, helpers);
  return stmt.body ? blockStatements(stmt.body) : null;
}

interface UnrollScope {
  timelineVar: string;
  helpers: Map<string, Node[]>;
  script: string;
  topLevel: Set<Node>;
  helperDecls: Map<string, Node>;
}

/** True when running `stmts` only adds tweens to the timeline, so replacing them with literals drops nothing. */
function onlyAddsTweens(stmts: Node[], ctx: UnrollScope, seen: Set<Node[]> = new Set()): boolean {
  if (seen.has(stmts)) return false;
  seen.add(stmts);
  return stmts.every((stmt) => {
    if (stmt.type === "VariableDeclaration") return !containsEffect(stmt);
    if (stmt.type === "ExpressionStatement" && isPureTweenChain(stmt.expression, ctx.timelineVar)) {
      return true;
    }
    const nested = bodyOf(stmt, ctx.helpers);
    return nested !== null && onlyAddsTweens(nested, ctx, seen);
  });
}

/** `[name, body]` for each function a top-level statement declares. */
function declaredFunctions(stmt: Node): Array<[string, Node[]]> {
  if (stmt.type === "FunctionDeclaration") {
    return stmt.id?.name ? [[stmt.id.name, blockStatements(stmt.body)]] : [];
  }
  if (stmt.type !== "VariableDeclaration") return [];
  return stmt.declarations
    .filter((d: Node) => d.id?.name && isFunctionNode(d.init))
    .map((d: Node): [string, Node[]] => [d.id.name, blockStatements(d.init.body)]);
}

/** Function declarations and function-valued consts by name, with their body statements. */
const collectHelperBodies = (statements: Node[]): Map<string, Node[]> =>
  new Map(statements.flatMap(declaredFunctions));

/**
 * Left as authored when literal tweens can't encode the timing, keyframes or a value that reads a helper's own
 * variable, or it does more than add tweens.
 */
function dropStatementsUnsafeToUnroll(
  byStatement: Map<Node, GsapAnimation[]>,
  ctx: UnrollScope,
): void {
  for (const [stmt, anims] of byStatement) {
    const hidden = namesHiddenFrom(stmt, ctx);
    const unknownTiming = anims.some(
      (a) =>
        a.durationUnresolved ||
        a.inspectionTiming?.delay === null ||
        a.resolvedStart === undefined ||
        a.hasUnresolvedSelector ||
        a.hasUnresolvedKeyframes ||
        readsNestedBinding(a, hidden),
    );
    const bodyStmts = unknownTiming ? null : bodyOf(stmt, ctx.helpers);
    if (bodyStmts === null || !onlyAddsTweens(bodyStmts, ctx)) byStatement.delete(stmt);
  }
}

/**
 * Group computed animations by their top-level statement. Null when a tween originates inside a
 * function declaration: a call site could then mix expandable and unexpandable tweens.
 */
function groupByTopLevelStatement(computed: GsapAnimation[], statements: Node[]) {
  const byStatement = new Map<Node, GsapAnimation[]>();
  const helperNames = new Set<string>();
  for (const anim of computed) {
    const [s, e] = anim.provenance!.sourceRange!;
    const stmt = enclosingTopLevel(statements, s, e);
    if (stmt && declaresFunction(stmt)) return null;
    if (!stmt) continue; // nested origin — leave it; can't map to a top-level edit
    if (anim.provenance?.fn) helperNames.add(anim.provenance.fn);
    const list = byStatement.get(stmt) ?? [];
    list.push(anim);
    byStatement.set(stmt, list);
  }
  return { byStatement, helperNames };
}

/** Rewrite top-level helper calls and loops into literal tweens; unchanged when nothing can be unrolled. */
export function unrollComputedTimeline(script: string): string {
  const parsed = parseGsapScriptAcorn(script);
  const computed = parsed.animations.filter((a) => isComputed(a) && a.provenance?.sourceRange);
  if (computed.length === 0) return script;

  const program = parseProgram(script);
  const statements: Node[] = program.body;
  const grouped = groupByTopLevelStatement(computed, statements);
  if (!grouped) return script;
  const { byStatement, helperNames } = grouped;
  dropStatementsUnsafeToUnroll(byStatement, {
    timelineVar: parsed.timelineVar,
    helpers: collectHelperBodies(statements),
    script,
    topLevel: new Set(statements),
    helperDecls: new Map(statements.flatMap((s) => declaredFunctions(s).map(([n]) => [n, s]))),
  });
  if (byStatement.size === 0) return script;

  const ms = new MagicString(script);
  for (const [stmt, anims] of byStatement) {
    const literals = anims.map((a) => serializeTweenStatement(parsed.timelineVar, a)).join("\n");
    ms.overwrite(stmt.start, stmt.end, literals);
  }
  for (const decl of unreferencedHelperDecls(
    statements,
    script,
    new Set(byStatement.keys()),
    helperNames,
  )) {
    ms.remove(decl.start, decl.end);
  }
  return ms.toString();
}
