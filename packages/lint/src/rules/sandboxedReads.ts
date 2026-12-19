import type { AnyNode, MemberExpression, Super } from "acorn";
import { fullAncestor } from "acorn-walk";
import type { HyperframeLintFinding, LintContext } from "../context";
import { blankInlinedLibraries, parseScript, readDecodedAttr, truncateSnippet } from "../utils";

const MENTIONS =
  /localStorage|sessionStorage|\bcookie\b|(?<![\w$.])(?:parent|top)\s*(?:\?\.|\.|\[)|\b(?:window|self|globalThis)\W{1,6}(?:parent|top)\b/;
const PAGE = new Set(["window", "self", "globalThis"]);
const STORAGE = new Set(["localStorage", "sessionStorage"]);
const OUTER = new Set(["parent", "top"]);
const DOCUMENT = new Set(["document"]);
const OUTER_LINKS = new Set([...OUTER, "window", "self", "opener"]);
const JAVASCRIPT = /^(?:module|(?:text|application)\/(?:x-)?(?:java|ecma)script)?$/i;
// What a frame may still touch on a page of another origin. Chrome throws a SecurityError on the rest.
const OPEN_ON_OUTER = new Set(
  "postMessage location closed length frames focus blur close window self parent top opener then".split(
    " ",
  ),
);

const VARIABLES = "window.__hyperframes.getVariables()";
const GUARD = "If the film can do without it, read it inside try/catch with a fallback.";
const STORED = `A film starts fresh each time it plays, so keep the value in a JavaScript variable. For a setting, declare it in data-composition-variables and read it with ${VARIABLES}. ${GUARD}`;
const OUTSIDE = `Pass the value into the film with data-composition-variables and read it with ${VARIABLES}. To tell the page around it something, use window.parent.postMessage(). ${GUARD}`;

type Place = { node: AnyNode; ancestors: AnyNode[] };
type Read = Place & { fixHint: string };

function keyOf({ property, computed }: MemberExpression): string | undefined {
  if (!computed && property.type === "Identifier") return property.name;
  if (property.type === "Literal" && typeof property.value === "string") return property.value;
}

/** `name` read off the page itself: bare, or through window, self or globalThis. */
function pageMember(node: AnyNode | Super, names: Set<string>, declared: Set<string>): boolean {
  if (node.type === "Identifier") return names.has(node.name) && !declared.has(node.name);
  if (node.type !== "MemberExpression" || !names.has(keyOf(node) ?? "")) return false;
  return pageMember(node.object, PAGE, declared);
}

function isOuterPage(node: AnyNode | Super, declared: Set<string>): boolean {
  if (pageMember(node, OUTER, declared)) return true;
  return (
    node.type === "MemberExpression" &&
    OUTER_LINKS.has(keyOf(node) ?? "") &&
    isOuterPage(node.object, declared)
  );
}

const isOuterAddress = (node: AnyNode | Super, declared: Set<string>): boolean =>
  node.type === "MemberExpression" &&
  keyOf(node) === "location" &&
  isOuterPage(node.object, declared);

/** A film may send the outer page to another address, not read the one it has. */
function sendsElsewhere(node: MemberExpression, parent: AnyNode | undefined): boolean {
  const key = keyOf(node);
  if (key === "replace") return true;
  return key === "href" && parent?.type === "AssignmentExpression" && parent.left === node;
}

function readsOutside(
  node: MemberExpression,
  parent: AnyNode | undefined,
  declared: Set<string>,
): boolean {
  const key = keyOf(node);
  if (key === undefined) return false;
  if (isOuterPage(node.object, declared)) return !OPEN_ON_OUTER.has(key);
  return isOuterAddress(node.object, declared) && !sendsElsewhere(node, parent);
}

function fixFor(
  node: AnyNode,
  parent: AnyNode | undefined,
  declared: Set<string>,
): string | undefined {
  if (pageMember(node, STORAGE, declared)) return STORED;
  if (node.type !== "MemberExpression") return;
  if (keyOf(node) === "cookie" && pageMember(node.object, DOCUMENT, declared)) return STORED;
  return readsOutside(node, parent, declared) ? OUTSIDE : undefined;
}

const nameOf = (node: AnyNode): string | undefined => {
  if (node.type === "Identifier") return node.name;
  return node.type === "MemberExpression" ? keyOf(node) : undefined;
};

const isFunction = (node: AnyNode): boolean =>
  node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression";

/** What names a function expression: the variable, member or key that holds it. */
function holderTarget(holder: AnyNode): AnyNode | undefined {
  if (holder.type === "VariableDeclarator") return holder.id;
  if (holder.type === "AssignmentExpression") return holder.left;
  if (holder.type === "Property" || holder.type === "MethodDefinition") return holder.key;
}

function heldName(holder: AnyNode | undefined): string | undefined {
  const target = holder && holderTarget(holder);
  return target && nameOf(target);
}

/** The innermost named function around a place, or undefined at the script's top level. */
function enclosingName({ ancestors }: Place): string | undefined {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const scope = ancestors[i]!;
    if (scope.type === "FunctionDeclaration") return scope.id?.name;
    const name = isFunction(scope) ? heldName(ancestors[i - 1]) : undefined;
    if (name) return name;
  }
}

type Calls = { uses: Map<string, Place[]>; catchers: Set<string> };

function catchesFor(scope: AnyNode, ancestors: AnyNode[], catchers: Set<string>): boolean {
  if (scope.type === "TryStatement") return !!scope.handler && ancestors.includes(scope.block);
  if (scope.type !== "CallExpression") return false;
  const { callee } = scope;
  if (callee.type === "MemberExpression" && keyOf(callee) === "catch")
    return ancestors.includes(callee);
  if (callee.type !== "Identifier" || !catchers.has(callee.name)) return false;
  return scope.arguments.some((arg) => isFunction(arg) && ancestors.includes(arg));
}

const isCaught = ({ ancestors }: Place, { catchers }: Calls): boolean =>
  ancestors.some((scope) => catchesFor(scope, ancestors, catchers));

/** Follows a read out through the helpers it sits in: guarded when every way in passes a catch. */
function isGuarded(read: Place, calls: Calls): boolean {
  const seen = new Set<string>();
  const places = [read];
  let caught = false;
  for (let place = places.pop(); place; place = places.pop()) {
    if (isCaught(place, calls)) {
      caught = true;
      continue;
    }
    const name = enclosingName(place);
    const uses = name === undefined ? undefined : calls.uses.get(name);
    if (name === undefined || !uses) return false;
    if (!seen.has(name)) places.push(...uses);
    seen.add(name);
  }
  return caught;
}

function declaredNames(program: AnyNode): string[] {
  const names: string[] = [];
  fullAncestor(program, (node, _state, _ancestors, type) => {
    if (type === "VariablePattern" && node.type === "Identifier") names.push(node.name);
    if (
      node.type === "ImportSpecifier" ||
      node.type === "ImportDefaultSpecifier" ||
      node.type === "ImportNamespaceSpecifier"
    )
      names.push(node.local.name);
  });
  return names;
}

function pushTo(uses: Map<string, Place[]>, name: string, place: Place): void {
  const places = uses.get(name);
  if (places) places.push(place);
  else uses.set(name, [place]);
}

function callsIn(program: AnyNode): Calls {
  const calls: Calls = { uses: new Map(), catchers: new Set() };
  fullAncestor(program, (node, _state, ancestors, type) => {
    const place = { node, ancestors: [...ancestors] };
    if (node.type === "TryStatement" && node.handler)
      calls.catchers.add(enclosingName(place) ?? "");
    const parent = ancestors.at(-2);
    const named = parent?.type === "AssignmentExpression" && parent.left === node;
    const name = named || type === "VariablePattern" ? undefined : nameOf(node);
    if (name !== undefined) pushTo(calls.uses, name, place);
  });
  return calls;
}

/** `const { localStorage } = window` reads the same thing `window.localStorage` does. */
function destructuredReads(node: AnyNode): MemberExpression[] {
  if (node.type !== "VariableDeclarator" || node.id.type !== "ObjectPattern" || !node.init)
    return [];
  const object = node.init;
  return node.id.properties.flatMap((property) => {
    if (property.type !== "Property") return [];
    const { key, computed } = property;
    const { start, end } = key;
    return [
      { type: "MemberExpression", object, property: key, computed, optional: false, start, end },
    ];
  });
}

function unguardedReads(program: AnyNode, declared: Set<string>): Read[] {
  const reads: Read[] = [];
  fullAncestor(program, (node, _state, ancestors, type) => {
    if (type === "VariablePattern") return;
    for (const read of [node, ...destructuredReads(node)]) {
      const fixHint = fixFor(read, ancestors.at(-2), declared);
      if (fixHint) reads.push({ node: read, ancestors: [...ancestors], fixHint });
    }
  });
  if (reads.length === 0) return [];
  const calls = callsIn(program);
  return reads.filter((read) => !isGuarded(read, calls));
}

/** A read Studio's preview forbids: it seals the film off from the app, so the read throws and stops the script. */
function sandboxedReads({ scripts, locate }: LintContext): HyperframeLintFinding[] {
  if (!scripts.some(({ content }) => MENTIONS.test(content))) return [];
  const parsed = scripts.flatMap((script) => {
    if (!JAVASCRIPT.test(readDecodedAttr(`<script ${script.attrs}>`, "type")?.trim() ?? ""))
      return [];
    const source = blankInlinedLibraries(script.content);
    const program = parseScript(source);
    return program ? [{ script, source, program }] : [];
  });
  // Scripts share one page, so a name one of them declares is the film's own in all of them.
  const declared = new Set(parsed.flatMap(({ program }) => declaredNames(program)));
  return parsed.flatMap(({ script, source, program }) =>
    unguardedReads(program, declared).map(({ node, fixHint }) => {
      const read = source.slice(node.start, node.end).replace(/\s+/g, "");
      return {
        ...locate(script, node.start),
        code: "sandboxed_preview_read",
        severity: "warning" as const,
        message: `\`${read}\` throws an error in Studio's preview, which keeps the film apart from the page around it. The error stops the script, so the preview can stay blank or lose its animation even though render works.`,
        fixHint,
        snippet: truncateSnippet(source.slice(node.start).split("\n", 1)[0] ?? read),
      };
    }),
  );
}

export const sandboxedReadRules = [sandboxedReads];
