import type * as acorn from "acorn";
import * as acornWalk from "acorn-walk";
import type { GsapAnimation } from "./gsapSerialize.js";
import { expansionBudget, inlineComputedTimelines } from "./gsapInline.js";
import {
  readTimelineAnimations,
  timelineReadInternals,
  type ReadContext,
  type ScopeBindings,
  type TimelineDefaults,
  type TimelineRef,
} from "./gsapParserAcorn.js";

// Read through the object, not destructured, so bundles that never call it can drop it.
const acornRead = timelineReadInternals;

const MAX_TIMELINES_READ = 64;
const MAX_NODES_WALKED_BY_ALL_READS = 2_000_000;

/** One `gsap.timeline()` in a script and the tweens authored on it. */
export interface GsapTimelineGroup {
  /** How the timeline is written in source: `tl`, or `window.__timelines["intro"]`. */
  name: string;
  /**
   * Seconds this timeline starts at on the timeline it is nested in: 0 for a root, the
   * `.add(child, position)` position for a nested one, null when that position is not a static number.
   */
  offset: number | null;
  /** The timeline this one is `.add()`ed into, when nested. */
  parent?: string;
  /** Its tweens; `resolvedStart` already includes `offset` when it is known. */
  animations: GsapAnimation[];
  unread?: true;
  partial?: true;
}

interface TimelineEntry {
  name: string;
  ref: TimelineRef;
  defaults?: TimelineDefaults;
}

/** Every distinct `gsap.timeline()` a script declares or assigns, in source order. */
function findAllTimelines(
  ast: acorn.Program,
  script: string,
  scope: ScopeBindings,
): TimelineEntry[] {
  const found: Array<TimelineEntry & { at: number }> = [];
  const names = new Set<string>();
  const add = (ref: TimelineRef, call: unknown, at: number) => {
    const name = acornRead.timelineRootSource(ref, script);
    if (names.has(name)) return;
    names.add(name);
    found.push({ name, ref, defaults: acornRead.extractTimelineDefaults(call, scope), at });
  };
  acornWalk.simple(ast, {
    VariableDeclarator(node: acorn.VariableDeclarator) {
      const initCall = acornRead.unwrapGsapTimelineCall(node.init);
      if (initCall && node.id.type === "Identifier")
        add({ kind: "identifier", name: node.id.name, initCall }, initCall, node.start);
    },
    AssignmentExpression(node: acorn.AssignmentExpression) {
      const initCall = acornRead.unwrapGsapTimelineCall(node.right);
      if (!initCall) return;
      const left = node.left;
      if (left.type === "Identifier")
        add({ kind: "identifier", name: left.name, initCall }, initCall, node.start);
      else if (acornRead.isStaticMemberRef(left))
        add({ kind: "member", node: left, initCall }, initCall, node.start);
    },
  });
  return found.sort((a, b) => a.at - b.at).map(({ at: _at, ...entry }) => entry);
}

function nodeCount(ast: acorn.Program): number {
  let count = 0;
  acornWalk.full(ast, () => count++);
  return count;
}

type MaybeNode = { type?: unknown; name?: unknown; object?: unknown } | null | undefined;

function refKey(value: unknown): string | null {
  const node = value as MaybeNode;
  if (node?.type === "Identifier" && typeof node.name === "string") return node.name;
  const key = acornRead.staticMemberKey(node);
  if (key === null) return null;
  const object = refKey(node?.object);
  return object === null ? null : `${object}[${JSON.stringify(key)}]`;
}

function addCallRoot(call: acorn.CallExpression): unknown {
  let root: acorn.Node | undefined =
    call.callee.type === "MemberExpression" ? call.callee.object : undefined;
  while (root?.type === "CallExpression") {
    const callee = (root as acorn.CallExpression).callee;
    root = callee.type === "MemberExpression" ? callee.object : undefined;
  }
  return root;
}

function isAddCall(node: acorn.CallExpression): boolean {
  const callee = node.callee;
  return (
    callee.type === "MemberExpression" &&
    callee.property.type === "Identifier" &&
    callee.property.name === "add"
  );
}

function staticPosition(node: acorn.CallExpression, scope: ScopeBindings): number | null {
  const positionArg = node.arguments[1];
  const position = positionArg === undefined ? null : acornRead.resolveNode(positionArg, scope);
  return typeof position === "number" && Number.isFinite(position) ? position : null;
}

/** `parent.add(child, position)` links between the script's timelines, keyed by child name. */
function findNestedTimelines(
  ast: acorn.Program,
  entries: readonly TimelineEntry[],
  scope: ScopeBindings,
): Map<string, { parent: string; position: number | null }> {
  const byKey = new Map<string, TimelineEntry>();
  for (const entry of entries) {
    const key = entry.ref.kind === "identifier" ? entry.ref.name : refKey(entry.ref.node);
    if (key !== null && !byKey.has(key)) byKey.set(key, entry);
  }
  const lookup = (node: unknown): TimelineEntry | undefined => {
    const key = refKey(node);
    return key === null ? undefined : byKey.get(key);
  };
  const nested = new Map<string, { parent: string; position: number | null }>();
  acornWalk.simple(ast, {
    CallExpression(node: acorn.CallExpression) {
      if (!isAddCall(node)) return;
      const child = lookup(node.arguments[0]);
      if (!child || nested.has(child.name)) return;
      const parent = lookup(addCallRoot(node));
      if (!parent || parent === child) return;
      nested.set(child.name, { parent: parent.name, position: staticPosition(node, scope) });
    },
  });
  return nested;
}

/**
 * Read-only: the tweens of EVERY timeline in a script, not just the first one
 * `parseGsapScriptAcorn` edits. A timeline `.add()`ed into another is shifted to
 * where it plays in its parent. For inspection (keyframes, motion probes); the
 * write path still edits only the primary timeline.
 */
export function parseGsapTimelinesAcorn(script: string): GsapTimelineGroup[] {
  const cached = parseTimelinesMemo.get(script);
  const parsed = cached ?? parseGsapTimelinesAcornUncached(script);
  if (cached !== undefined) parseTimelinesMemo.delete(script);
  parseTimelinesMemo.set(script, parsed);
  if (parseTimelinesMemo.size > PARSE_TIMELINES_MEMO_ENTRIES) {
    parseTimelinesMemo.delete(parseTimelinesMemo.keys().next().value!);
  }
  return structuredClone(parsed);
}

const PARSE_TIMELINES_MEMO_ENTRIES = 64;
const parseTimelinesMemo = new Map<string, GsapTimelineGroup[]>();

function inlineTimelineEntries(
  ast: acorn.Program,
  read: readonly TimelineEntry[],
  scope: ScopeBindings,
): Set<string> {
  const scriptBudget = expansionBudget();
  const inlinedInPart = new Set<string>();
  for (const entry of read) {
    if (entry.ref.kind !== "identifier") continue;
    if (scriptBudget.left <= 0) {
      inlinedInPart.add(entry.name);
      continue;
    }
    try {
      inlineComputedTimelines(
        ast,
        entry.name,
        (node) => acornRead.resolveNode(node, scope),
        scriptBudget,
      );
    } catch {
      /* keep the un-inlined AST for this timeline */
    }
    if (scriptBudget.left < 0) inlinedInPart.add(entry.name);
  }
  return inlinedInPart;
}

function resolveNestingOffset(
  name: string,
  nested: ReadonlyMap<string, { parent: string; position: number | null }>,
): number | null {
  let offset = 0;
  const seen = new Set<string>();
  for (let current = name, link = nested.get(current); link; link = nested.get(current)) {
    if (seen.has(current) || link.position === null) return null;
    seen.add(current);
    offset += link.position;
    current = link.parent;
  }
  return offset;
}

function parseGsapTimelinesAcornUncached(script: string): GsapTimelineGroup[] {
  try {
    const ast = acornRead.parseProgram(script);
    const scope = acornRead.collectScopeBindings(ast);
    const entries = findAllTimelines(ast, script, scope);
    if (entries.length === 0) entries.push({ name: "tl", ref: { kind: "identifier", name: "tl" } });
    let read = entries.slice(0, MAX_TIMELINES_READ);
    const inlinedInPart = inlineTimelineEntries(ast, read, scope);
    if (read.length > 1) {
      read = read.slice(0, Math.max(1, Math.floor(MAX_NODES_WALKED_BY_ALL_READS / nodeCount(ast))));
    }
    const identifierBindings = acornRead.collectIdentifierBindingIndex(ast);
    const context: ReadContext = {
      ast,
      script,
      scope,
      identifierBindings,
      targetBindings: acornRead.collectTargetBindings(ast, scope, identifierBindings),
    };
    const nested =
      entries.length > 1
        ? findNestedTimelines(ast, entries, scope)
        : new Map<string, { parent: string; position: number | null }>();
    const raw = read.map((entry, i) => {
      const animations = readTimelineAnimations(context, entry.ref, entry.defaults, i === 0);
      const offset = resolveNestingOffset(entry.name, nested);
      if (offset)
        for (const anim of animations)
          if (!anim.global && typeof anim.resolvedStart === "number") anim.resolvedStart += offset;
      return { entry, offset, animations };
    });
    // Ids are assigned across every timeline so two timelines' tweens never share one.
    const ids = acornRead.assignStableIds(raw.flatMap((group) => group.animations));
    let next = 0;
    const groups: GsapTimelineGroup[] = raw.map(({ entry, offset, animations }) => {
      const parent = nested.get(entry.name)?.parent;
      return {
        name: entry.name,
        offset,
        ...(parent ? { parent } : {}),
        ...(inlinedInPart.has(entry.name) ? { partial: true as const } : {}),
        animations: animations.map(() => ids[next++]!),
      };
    });
    for (const entry of entries.slice(read.length))
      groups.push({ name: entry.name, offset: null, animations: [], unread: true });
    return groups;
  } catch {
    return [];
  }
}
