import * as acornWalk from "acorn-walk";

// acorn ESTree nodes are structurally untyped; mirror gsapParserAcorn.ts.
type Node = any;

/** Timeline methods the parser reads, or that add no child. call() and add() end certainty where they run. */
const READ_METHODS = new Set([
  "set",
  "to",
  "from",
  "fromTo",
  "call",
  "add",
  "addLabel",
  "eventCallback",
  "pause",
  "progress",
  "seek",
]);
const READ_DEFAULTS = new Set(["ease", "duration", "overwrite", "immediateRender"]);

export function readsAny(node: Node, names: ReadonlySet<string>): boolean {
  if (!node) return false;
  let found = false;
  acornWalk.simple(node, {
    Identifier(id) {
      if (names.has(id.name)) found = true;
    },
  });
  return found;
}

/** Names with no single value: reassigned variables, parameters, and variables computed from those. */
export function collectChangingNames(ast: Node): Set<string> {
  const names = new Set<string>();
  const add = (target: Node): void => {
    if (target?.type === "Identifier") names.add(target.name);
  };
  acornWalk.simple(ast, {
    AssignmentExpression: (node) => add(node.left),
    UpdateExpression: (node) => add(node.argument),
    Function: (node) => node.params.forEach(add),
  });
  acornWalk.simple(ast, {
    VariableDeclarator(node) {
      if (readsAny(node.init, names)) add(node.id);
    },
  });
  return names;
}

const keyName = (prop: Node): string | undefined => prop.key?.name ?? prop.key?.value;

function hasReadableOptions(options: Node): boolean {
  if (!options) return true;
  if (options.type !== "ObjectExpression") return false;
  const defaults = options.properties.find((prop: Node) => keyName(prop) === "defaults")?.value;
  const readable = (object: Node, allows: (key: string) => boolean): boolean =>
    object.type === "ObjectExpression" &&
    object.properties.every((prop: Node) => allows(keyName(prop) ?? ""));
  return (
    readable(options, (key) => key !== "") &&
    (!defaults || readable(defaults, (key) => READ_DEFAULTS.has(key)))
  );
}

function isReadableCall(call: Node, direct: boolean): boolean {
  const { callee, arguments: args } = call;
  if (callee.computed || !READ_METHODS.has(callee.property.name)) return false;
  if (args.some((arg: Node) => arg.type === "SpreadElement")) return false;
  if (callee.property.name !== "addLabel") return true;
  return (
    direct && typeof args[0]?.value === "string" && (!args[1] || typeof args[1].value === "number")
  );
}

/** True when a bare mention of the timeline only stores or returns it, e.g. `window.__timelines.main = tl`. */
function isHandOff(parent: Node, node: Node): boolean {
  if (parent.type === "AssignmentExpression")
    return parent.right === node && parent.left.type === "MemberExpression";
  return (
    parent.type === "ReturnStatement" ||
    (parent.type === "Property" && keyName(parent) !== "parent")
  );
}

/**
 * True when every call on the timeline is an in-order tween or label beside its declaration, so the
 * parser's running end and labels match GSAP's; unreadable helpers, loops, branches or children break it.
 */
export function isPlainTimeline(
  ast: Node,
  name: string,
  declaration: { start: number; end: number },
): boolean {
  let plain = true;
  const runsInOrder = (node: Node): boolean =>
    node.type === "BlockStatement" ||
    (node.start <= declaration.start && node.end >= declaration.end);
  const isReadableUse = (ancestors: Node[]): boolean => {
    const last = ancestors.length - 1;
    let i = last;
    while (
      ancestors[i - 1].type === "MemberExpression" &&
      ancestors[i - 2].type === "CallExpression" &&
      ancestors[i - 2].callee === ancestors[i - 1]
    ) {
      if (!isReadableCall(ancestors[i - 2], i === last)) return false;
      i -= 2;
    }
    if (i === last) return isHandOff(ancestors[i - 1], ancestors[i]);
    return (
      ancestors[i - 1].type === "ExpressionStatement" &&
      ancestors.slice(0, i - 1).every(runsInOrder)
    );
  };
  acornWalk.ancestor(ast, {
    Identifier(node: Node, _: unknown, ancestors: Node[]) {
      if (node.name === name && !isReadableUse(ancestors)) plain = false;
      if (node.name === "gsap" && ancestors.at(-2)?.property?.name === "defaults") plain = false;
    },
    VariableDeclarator(node: Node) {
      if (node.start === declaration.start && !hasReadableOptions(node.init?.arguments?.[0]))
        plain = false;
    },
    AssignmentExpression(node: Node) {
      if (node.left.name !== name) return;
      if (node.start !== declaration.start || !hasReadableOptions(node.right.arguments?.[0]))
        plain = false;
    },
  });
  return plain;
}
