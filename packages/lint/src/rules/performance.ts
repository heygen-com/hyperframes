import { parse, type CallExpression, type AnyNode as N } from "acorn";
import { fullAncestor } from "acorn-walk";
import type { LintContext } from "../context";
import type { LintRule, HyperframeLintFinding } from "../types";
import { blankInlinedLibraries, truncateSnippet } from "../utils";

const rules = {
  svg_sampling: [
    "An animation loop repeatedly samples SVG geometry while a frame is being drawn.",
    "Sample each path once and cache the points. Refresh them when the path or its transform changes. Keep only the moving tip live.",
  ],
  svg_stroke_setup: [
    "A large SVG sets up individual stroke offsets through GSAP’s CSS plugin. Seeking can force thousands of style reads.",
    "Set path.style.strokeDashoffset to the known initial number and tween path.style directly. Compare the first long seek and the ink at mid-stroke.",
  ],
  layout_loop: [
    "An animation loop reads layout after changing styles in the same iteration. Each read can force layout.",
    "Measure all elements first, then apply the changes together. Prefer transform for movement.",
  ],
  reparse_loop: [
    "Appending to innerHTML inside a frame loop reparses the existing subtree on every iteration.",
    "Reuse nodes or assemble a DocumentFragment and append it once per update.",
  ],
  canvas_readback: [
    "A frame loop reads the entire canvas back for each item.",
    "Read the pixels once outside the loop and reuse the buffer, or read only the rectangle needed.",
  ],
} as const;
type Kind = keyof typeof rules;
function name(n?: N | null): string {
  if (n?.type === "Identifier") return n.name;
  if (n?.type === "MemberExpression" && !n.computed) return name(n.property);
  return "";
}
function parseCode(code: string) {
  try {
    return parse(blankInlinedLibraries(code), {
      ecmaVersion: "latest",
      sourceType: "module",
      allowReturnOutsideFunction: true,
    });
  } catch {
    return null;
  }
}
const frameKeys = new Set(["onUpdate", "render"]);
const reads = new Set([
  "offsetWidth",
  "offsetHeight",
  "clientWidth",
  "clientHeight",
  "getBoundingClientRect",
]);
const loops = new Set([
  "ForStatement",
  "ForOfStatement",
  "ForInStatement",
  "WhileStatement",
  "DoWhileStatement",
]);
const functions = new Set(["ArrowFunctionExpression", "FunctionDeclaration", "FunctionExpression"]);

function inspect(code: string, large: boolean, emit: (k: Kind, n: N) => void) {
  if (
    !/getPointAtLength|strokeDashoffset|innerHTML|getImageData|offsetWidth|offsetHeight|clientWidth|clientHeight|getBoundingClientRect/.test(
      code,
    )
  )
    return;
  const tree = parseCode(code);
  if (!tree) return;
  const names = new Map<string, N | null>(),
    frames = new Set<N>(),
    callbacks = new Set<string>();
  const edges = new Map<N, { to: N | string; loop: boolean }[]>();
  const candidates: { owner: N; loop: boolean; kind: Kind; node: N }[] = [];
  // A helper with a lookup and matching store can be a cache miss
  // path. Avoid claiming its sampling runs on every frame.
  const lookups = new Map<N, Set<string>>();
  const cached = new Set<N>();
  const writes = new Set<N>();
  const pathLists = new Set<string>();
  function link(from: N, to: N | string, loop: boolean) {
    const list = edges.get(from) ?? [];
    list.push({ to, loop });
    edges.set(from, list);
  }
  function paths(n: N) {
    return (
      n.type === "CallExpression" &&
      name(n.callee) === "querySelectorAll" &&
      n.arguments[0]?.type === "Literal" &&
      /^path(?:[.#[]|$)/.test(String(n.arguments[0].value))
    );
  }

  function isFrame(parent: N | undefined, a: N[]) {
    switch (parent?.type) {
      case "Property":
        return (
          frameKeys.has(name(parent.key)) &&
          a.some(
            (x) =>
              x.type === "CallExpression" &&
              ["to", "from", "fromTo", "registerPlugin", "timeline"].includes(name(x.callee)),
          )
        );
      case "AssignmentExpression":
        return name(parent.left) === "render";
      case "CallExpression":
        return name(parent.callee) === "requestAnimationFrame";
      default:
        return false;
    }
  }
  function noteFrame(n: N, parent: N | undefined, a: N[]) {
    if (!functions.has(n.type)) return;
    const id =
      n.type === "FunctionDeclaration"
        ? name(n.id)
        : parent?.type === "VariableDeclarator"
          ? name(parent.id)
          : "";
    if (id) names.set(id, names.has(id) ? null : n);
    if (isFrame(parent, a)) frames.add(n);
  }
  function exits(n: N) {
    return (
      n.type === "ReturnStatement" ||
      (n.type === "BlockStatement" && n.body.at(-1)?.type === "ReturnStatement")
    );
  }
  function container(a: N[]) {
    let owner: N = a[0]!,
      loop: N | undefined;
    for (let i = a.length - 2; i >= 0; i--) {
      const up = a[i]!;
      // A loop that searches for the active stroke can sample it and return
      // immediately. That sample happens only once per call.
      if (exits(up)) {
        owner =
          a
            .slice(0, i)
            .reverse()
            .find((x) => functions.has(x.type)) ?? a[0]!;
        break;
      }
      if (loops.has(up.type)) loop ??= up;
      if (functions.has(up.type)) {
        owner = up;
        break;
      }
    }

    return { owner, loop };
  }
  function dom(n: N, loop: N | undefined, hit: (k: Kind) => void) {
    if (n.type === "MemberExpression") {
      if (loop && writes.has(loop) && reads.has(name(n))) hit("layout_loop");
      return;
    }
    assignment(n, loop, hit);
  }
  function assignment(n: N, loop: N | undefined, hit: (k: Kind) => void) {
    if (n.type === "AssignmentExpression" && n.left.type === "MemberExpression") {
      if (
        loop &&
        name(n.left.object) === "style" &&
        /^(width|height|top|left|right|bottom|display|fontSize|margin|padding|position|transform)$/.test(
          name(n.left),
        )
      )
        writes.add(loop);
      if (n.operator === "+=" && name(n.left) === "innerHTML") hit("reparse_loop");
    }
  }
  function noteCache(receiver: N, method: string, owner: N) {
    if (receiver.type === "Identifier" && (method === "get" || method === "set")) {
      const seen = lookups.get(owner) ?? new Set<string>();
      if (method === "get") seen.add(receiver.name);
      if (method === "set" && seen.has(receiver.name)) cached.add(owner);
      lookups.set(owner, seen);
    }
  }

  function zero(n?: N) {
    return n?.type === "Literal" && n.value === 0;
  }
  function wholeBuffer(w?: N, h?: N) {
    if (w?.type !== "MemberExpression" || h?.type !== "MemberExpression") return false;
    return name(w.object) === name(h.object) && name(w) === "width" && name(h) === "height";
  }
  function canvas(n: CallExpression, method: string, hit: (k: Kind) => void) {
    const [x, y, w, h] = n.arguments;
    if (method !== "getImageData" || !zero(x) || !zero(y)) return;
    if (wholeBuffer(w, h)) hit("canvas_readback");
  }
  function offset(n?: N) {
    return (
      n?.type === "ObjectExpression" &&
      n.properties.some((p) => p.type === "Property" && name(p.key) === "strokeDashoffset")
    );
  }
  function pathLoop(call?: N) {
    if (
      call?.type !== "CallExpression" ||
      call.callee.type !== "MemberExpression" ||
      name(call.callee) !== "forEach"
    )
      return false;
    const target = call.callee.object;
    return paths(target) || pathLists.has(name(target));
  }
  function targetsPath(owner: N, target?: N) {
    if (owner.type !== "ArrowFunctionExpression" && owner.type !== "FunctionExpression")
      return false;
    return target?.type === "Identifier" && name(owner.params[0]) === target.name;
  }
  function stroke(n: CallExpression, owner: N, a: N[], method: string) {
    const [target, start, end] = n.arguments;
    if (!large || method !== "fromTo" || !offset(start) || !offset(end)) return;
    if (!targetsPath(owner, target)) return;
    if (pathLoop(a[a.lastIndexOf(owner) - 1])) emit("svg_stroke_setup", n);
  }
  const repeated = new Set<N>();
  function follow(set: Set<N>) {
    for (const fn of set) {
      if (cached.has(fn)) continue;
      for (const edge of edges.get(fn) ?? []) {
        const target = typeof edge.to === "string" ? names.get(edge.to) : edge.to;
        const destination = edge.loop ? repeated : set;
        if (target) destination.add(target);
      }
    }
  }
  function report() {
    for (const id of callbacks) {
      const f = names.get(id);
      if (f) frames.add(f);
    }
    // Reach a helper at most twice, once on a single call and once through a loop.
    follow(frames);
    follow(repeated);
    for (const c of candidates)
      if (!cached.has(c.owner) && (repeated.has(c.owner) || (c.loop && frames.has(c.owner))))
        emit(c.kind, c.node);
  }

  function isIteration(parent?: N) {
    return parent?.type === "CallExpression" && ["forEach", "map"].includes(name(parent.callee));
  }
  function record(n: N, parent: N | undefined, owner: N, loop?: N) {
    if (functions.has(n.type) && isIteration(parent)) link(owner, n, true);
    if (n.type !== "CallExpression") return;
    if (n.callee.type === "Identifier") link(owner, n.callee.name, !!loop);
    if (name(n.callee) === "requestAnimationFrame" && n.arguments[0]?.type === "Identifier")
      callbacks.add(n.arguments[0].name);
  }
  fullAncestor(tree, (n, _, a) => {
    const parent = a.at(-2);
    if (n.type === "VariableDeclarator" && n.init && paths(n.init)) pathLists.add(name(n.id));
    noteFrame(n, parent, a);
    if (
      !functions.has(n.type) &&
      !["CallExpression", "MemberExpression", "AssignmentExpression"].includes(n.type)
    )
      return;
    const { owner, loop } = container(a);
    record(n, parent, owner, loop);
    function hit(kind: Kind) {
      candidates.push({ kind, node: n, owner, loop: !!loop });
    }

    dom(n, loop, hit);
    if (n.type !== "CallExpression" || n.callee.type !== "MemberExpression") return;
    const method = name(n.callee);
    noteCache(n.callee.object, method, owner);
    if (method === "getPointAtLength") hit("svg_sampling");
    canvas(n, method, hit);
    stroke(n, owner, a, method);
  });
  report();
}
export const performanceRules: LintRule<LintContext>[] = [
  ({ scripts, tags, locate }) => {
    const findings: HyperframeLintFinding[] = [];
    const large = tags.filter((t) => t.name === "path").length >= 1000;
    for (const script of scripts) {
      const seen = new Set<Kind>();
      inspect(script.content, large, (key, node) => {
        if (seen.has(key)) return;
        seen.add(key);
        const [message, fixHint] = rules[key];
        findings.push({
          ...locate(script, node.start),
          code: "perf_" + key,
          severity: "error",
          message,
          fixHint,
          snippet: truncateSnippet(script.content.slice(node.start, node.end)),
        });
      });
    }
    return findings;
  },
];
