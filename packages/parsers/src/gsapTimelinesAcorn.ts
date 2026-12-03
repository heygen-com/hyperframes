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
      if (acornRead.isGsapTimelineCall(node.init) && node.id.type === "Identifier")
        add({ kind: "identifier", name: node.id.name }, node.init, node.start);
    },
    AssignmentExpression(node: acorn.AssignmentExpression) {
      if (!acornRead.isGsapTimelineCall(node.right)) return;
      const left = node.left;
      if (left.type === "Identifier")
        add({ kind: "identifier", name: left.name }, node.right, node.start);
      else if (acornRead.isStaticMemberRef(left))
        add({ kind: "member", node: left }, node.right, node.start);
    },
  });
  return found.sort((a, b) => a.at - b.at).map(({ at: _at, ...entry }) => entry);
}

function nodeCount(ast: acorn.Program): number {
  let count = 0;
  acornWalk.full(ast, () => count++);
  return count;
}

function refersTo(node: unknown, ref: TimelineRef): boolean {
  if (ref.kind === "identifier")
    return (
      typeof node === "object" &&
      node !== null &&
      "type" in node &&
      node.type === "Identifier" &&
      "name" in node &&
      node.name === ref.name
    );
  return acornRead.sameMemberAccess(node, ref.node);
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
  const nested = new Map<string, { parent: string; position: number | null }>();
  acornWalk.simple(ast, {
    CallExpression(node: acorn.CallExpression) {
      if (!isAddCall(node)) return;
      const parent = entries.find((entry) => acornRead.isTimelineRootedCall(node, entry.ref));
      const child = entries.find((entry) => refersTo(node.arguments[0], entry.ref));
      if (!parent || !child || parent === child || nested.has(child.name)) return;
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
  try {
    const ast = acornRead.parseProgram(script);
    const scope = acornRead.collectScopeBindings(ast);
    const entries = findAllTimelines(ast, script, scope);
    if (entries.length === 0) entries.push({ name: "tl", ref: { kind: "identifier", name: "tl" } });
    let read = entries.slice(0, MAX_TIMELINES_READ);
    const scriptBudget = expansionBudget();
    for (const entry of read) {
      if (entry.ref.kind !== "identifier") continue;
      if (scriptBudget.left <= 0) break;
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
    }
    read = read.slice(0, Math.max(1, Math.floor(MAX_NODES_WALKED_BY_ALL_READS / nodeCount(ast))));
    const identifierBindings = acornRead.collectIdentifierBindingIndex(ast);
    const context: ReadContext = {
      ast,
      script,
      scope,
      identifierBindings,
      targetBindings: acornRead.collectTargetBindings(ast, scope, identifierBindings),
    };
    const nested = findNestedTimelines(ast, read, scope);
    const offsetOf = (name: string, seen: Set<string> = new Set()): number | null => {
      const link = nested.get(name);
      if (!link) return 0;
      if (seen.has(name) || link.position === null) return null;
      seen.add(name);
      const parentOffset = offsetOf(link.parent, seen);
      return parentOffset === null ? null : parentOffset + link.position;
    };
    const raw = read.map((entry, i) => {
      const animations = readTimelineAnimations(context, entry.ref, entry.defaults, i === 0);
      const offset = offsetOf(entry.name);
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
