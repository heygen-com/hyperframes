import { parse, type CallExpression, type AnyNode as N } from "acorn";
import { full, fullAncestor } from "acorn-walk";
import type { LintContext } from "../context";
import type { LintRule, HyperframeLintFinding } from "../types";
import { blankInlinedLibraries, truncateSnippet } from "../utils";

const rules = {
  svg_sampling: [
    "An animation loop samples many points along the same SVG path while a frame is being drawn.",
    "Sample each path once and keep the points: if (!points) points = sample(path). Empty points when the path or its transform changes. Keep only the moving tip live.",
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

/** Walking a subtree again for every node inside it is quadratic, so each answer is kept per node. */
function perNode<T>(compute: (n: N) => T) {
  const known = new Map<N, T>();
  return (n: N): T => {
    if (!known.has(n)) known.set(n, compute(n));
    return known.get(n)!;
  };
}
function append<K, V>(lists: Map<K, V[]>, key: K, value: V) {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
}
function identifiers(n: N): Set<string> {
  const found = new Set<string>();
  full(n, (x) => {
    if (x.type === "Identifier") found.add(x.name);
  });
  return found;
}
/** Names a loop, or a forEach callback, declares or changes: what differs from one pass to the next. */
function namesChangedIn(loop: N): Set<string> {
  const found = new Set<string>();
  const add = (n: N) => identifiers(n).forEach((id) => found.add(id));
  if ("params" in loop) loop.params.forEach(add);
  if ("left" in loop) add(loop.left);
  full(loop, (n) => {
    if (n.type === "VariableDeclarator") add(n.id);
    if (n.type === "UpdateExpression") add(n.argument);
    if (n.type === "AssignmentExpression" && n.left.type === "Identifier") add(n.left);
  });
  return found;
}
const isEmpty = (n: N) => name(n) === "undefined" || (n.type === "Literal" && !n.value);
const withoutLength = (n: N) =>
  n.type === "MemberExpression" && name(n) === "length" ? n.object : n;
/** The value a test finds empty: `!x`, `!x.length`, `x === null`. */
function emptyValue(test: N): N | undefined {
  if (test.type === "UnaryExpression" && test.operator === "!") return withoutLength(test.argument);
  if (test.type !== "BinaryExpression" || !/^===?$/.test(test.operator)) return undefined;
  return isEmpty(test.right) ? withoutLength(test.left) : undefined;
}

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
    scheduled = new Set<N | string>(),
    nested = new Map<N, N[]>();
  const edges = new Map<N, { to: N | string; loop: boolean }[]>();
  const samples: { node: N; path: N; up: N[] }[] = [];
  const calls = new Map<string, { node: CallExpression; up: N[] }[]>();
  const candidates: { owner: N; loop: boolean; kind: Kind; node: N }[] = [];
  // A helper with a lookup and matching store can be a cache miss
  // path. Avoid claiming its sampling runs on every frame.
  const lookups = new Map<N, Set<string>>();
  const cached = new Set<N>();
  const writes = new Set<N>();
  const pathLists = new Set<string>();
  function link(from: N, to: N | string, loop: boolean) {
    append(edges, from, { to, loop });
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
      default:
        return false;
    }
  }
  function noteFrame(n: N, parent: N | undefined, a: N[]) {
    if (!functions.has(n.type)) return;
    const own = "id" in n ? name(n.id as N | null) : "";
    const variable = parent?.type === "VariableDeclarator" ? name(parent.id) : "";
    for (const id of new Set([own, variable])) if (id) names.set(id, names.has(id) ? null : n);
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
  const changedIn = perNode(namesChangedIn);
  const text = (n: N) => code.slice(n.start, n.end);
  const resolve = (to: N | string) => (typeof to === "string" ? names.get(to) : to);
  function entryKey(receiver: N, key: N) {
    return JSON.stringify([text(receiver), text(key)]);
  }
  function mapEntry(n: N, method: string) {
    if (
      n.type !== "CallExpression" ||
      n.callee.type !== "MemberExpression" ||
      name(n.callee) !== method
    )
      return;
    const key = n.arguments[0];
    if (key) return { receiver: n.callee.object, key: entryKey(n.callee.object, key) };
  }
  /** What running `root` assigns, pushes to, switches off, and calls by name. */
  const effects = perNode((root: N) => {
    const indexed = new Set<string>(),
      stored = new Set<string>(),
      filled = new Set<string>(),
      cleared = new Set<string>(),
      called = new Set<string>();
    function assignmentEffect(n: N) {
      if (n.type === "AssignmentExpression") {
        if (n.left.type === "MemberExpression" && n.left.computed)
          indexed.add(entryKey(n.left.object, n.left.property));
        filled.add(text(n.left));
        if (isEmpty(n.right)) cleared.add(text(n.left));
      }
    }
    full(root, (n) => {
      assignmentEffect(n);
      if (n.type !== "CallExpression") return;
      const entry = mapEntry(n, "set");
      if (entry) stored.add(entry.key);
      if (n.callee.type === "Identifier") called.add(n.callee.name);
      else if (n.callee.type === "MemberExpression" && name(n.callee) === "push")
        filled.add(text(n.callee.object));
    });
    return { filled, cleared, called, stored, indexed };
  });
  /** Whether running `root` fills `value`, directly or through a function it calls by name. */
  function fills(root: N, value: string): boolean {
    const { filled, called } = effects(root);
    return (
      filled.has(value) ||
      [...called].some((id) => {
        const helper = names.get(id);
        return !!helper && effects(helper).filled.has(value);
      })
    );
  }
  /** A variable the function declares itself is empty again on every call. */
  function outlives(value: N, fn: N) {
    if (value.type === "MemberExpression") return true;
    return value.type === "Identifier" && !declaredIn(fn).has(value.name);
  }
  const declaredIn = perNode((fn: N) => {
    const found = new Set<string>();
    if ("params" in fn) fn.params.forEach((p) => identifiers(p).forEach((id) => found.add(id)));
    full(fn, (n) => {
      if (n.type === "VariableDeclarator") identifiers(n.id).forEach((id) => found.add(id));
    });
    return found;
  });
  /** Where `if (x) return x` ends in a function that fills x: what follows runs once. */
  const earlyReturn = perNode((fn: N) => {
    const body = "body" in fn ? (fn.body as N) : fn;
    if (body.type !== "BlockStatement") return Infinity;
    const guard = body.body.find(
      (n) =>
        n.type === "IfStatement" &&
        exits(n.consequent) &&
        outlives(n.test, fn) &&
        fills(fn, text(n.test)),
    );
    return guard?.end ?? Infinity;
  });
  function cacheReceiver(value: N, child: N) {
    const entry = mapEntry(value, "has");
    if (entry && effects(child).stored.has(entry.key)) return entry.receiver;
    if (
      value.type === "BinaryExpression" &&
      value.operator === "in" &&
      effects(child).indexed.has(entryKey(value.right, value.left))
    )
      return value.right;
    return undefined;
  }
  /** `if (!x) x = work`, `if (stale) { work; stale = false }` */
  function guarded(up: N, child: N) {
    if (up.type !== "IfStatement" || child !== up.consequent) return undefined;
    if (effects(child).cleared.has(text(up.test))) return up.test;
    const value = emptyValue(up.test);
    if (!value) return undefined;
    return fills(child, text(value)) ? value : cacheReceiver(value, child);
  }
  /** `x ||= work`, `x ??= work`, `x = x || work` */
  function fallback(up: N, at: N) {
    if (up.type !== "AssignmentExpression") return undefined;
    const { left, right, operator } = up;
    if (operator !== "=") return operator === "||=" || operator === "??=" ? left : undefined;
    if (right.type !== "LogicalExpression" || right.operator === "&&") return undefined;
    return text(right.left) === text(left) && at.start >= right.right.start ? left : undefined;
  }
  /** Work that runs only while the value it fills is empty happens once, not on every frame. */
  function once(a: N[]) {
    const at = a.at(-1)!;
    const memo: N[] = [];
    for (let i = a.length - 2; i >= 0; i--) {
      const up = a[i]!;
      if (functions.has(up.type) && !isIteration(a[i - 1]))
        return memo.some((value) => outlives(value, up)) || at.start >= earlyReturn(up);
      const value = guarded(up, a[i + 1]!) ?? fallback(up, at);
      if (value) memo.push(value);
    }
    return false;
  }

  const declarations = perNode((fn: N) => {
    const found: { ids: Set<string>; from: Set<string> }[] = [];
    full(fn, (n) => {
      if (n.type === "VariableDeclarator" && n.init && !functions.has(n.init.type))
        found.push({ ids: identifiers(n.id), from: identifiers(n.init) });
    });
    return found;
  });
  /** Follows local declarations: in `const p = paths[i]`, p also depends on paths and i. */
  function dependencies(start: Set<string>, fn: N) {
    const found = new Set(start);
    for (let size = -1; size !== found.size; ) {
      size = found.size;
      for (const { ids, from } of declarations(fn))
        if ([...ids].some((id) => found.has(id))) from.forEach((id) => found.add(id));
    }
    return found;
  }
  /** Climbs to the function that runs this code, and whether a loop on the way repeats it on one path. */
  function climb(a: N[], path: Set<string>) {
    let left = false,
      repeats = false;
    const same = (loop: N) => !left && ![...changedIn(loop)].some((id) => path.has(id));
    for (let i = a.length - 2; i >= 0; i--) {
      const up = a[i]!;
      if (functions.has(up.type)) {
        left = false;
        if (!isIteration(a[i - 1])) return { fn: up, repeats };
        repeats ||= same(up);
      } else if (exits(up)) left = true;
      else if (loops.has(up.type)) repeats ||= same(up);
    }
    return { fn: a[0]!, repeats };
  }
  /** The names at a call that decide which path the function it calls will sample. */
  function passed(fn: N, call: CallExpression, ids: Set<string>) {
    const params = "params" in fn ? fn.params.map(identifiers) : [];
    const found = new Set<string>();
    for (const id of ids) {
      const at = params.findIndex((p) => p.has(id));
      const arg = call.arguments[at];
      if (at < 0) found.add(id);
      else if (arg) identifiers(arg).forEach((x) => found.add(x));
    }
    return found;
  }
  const callsTo = perNode((fn: N) =>
    [...names].flatMap(([id, known]) => (known === fn ? (calls.get(id) ?? []) : [])),
  );
  /** Many samples along one path in a frame. One tip sample for each of many paths is the cheap pattern. */
  function sampling(perFrame: Set<N>) {
    const queue = samples.map(({ node, path, up }) => ({ node, up, ids: identifiers(path) }));
    const seen = new Set<string>();
    for (const { node, up, ids: start } of queue) {
      const { fn } = climb(up, new Set());
      if (cached.has(fn)) continue;
      const ids = dependencies(start, fn);
      if (climb(up, ids).repeats) {
        if (perFrame.has(fn)) emit("svg_sampling", node);
        continue;
      }
      const key = `${fn.start}:${[...ids].sort()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      for (const call of callsTo(fn))
        queue.push({ node, up: call.up, ids: passed(fn, call.node, ids) });
    }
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
        /^(width|height|top|left|right|bottom|display|fontSize|margin|padding|position)$/.test(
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
        const target = resolve(edge.to);
        const destination = edge.loop ? repeated : set;
        if (target) destination.add(target);
      }
    }
  }
  /** requestAnimationFrame draws frames only when its callback leads back to itself. */
  function restarts(fn: N) {
    const reached = new Set<N>([fn]);
    for (const from of reached)
      for (const to of [
        ...(edges.get(from) ?? []).map((e) => resolve(e.to)),
        ...(nested.get(from) ?? []),
      ]) {
        if (to === fn) return true;
        if (to) reached.add(to);
      }
    return false;
  }
  function report() {
    for (const to of scheduled) {
      const fn = resolve(to);
      if (fn && restarts(fn)) frames.add(fn);
    }
    // Reach a helper at most twice, once on a single call and once through a loop.
    follow(frames);
    follow(repeated);
    for (const c of candidates)
      if (!cached.has(c.owner) && (repeated.has(c.owner) || (c.loop && frames.has(c.owner))))
        emit(c.kind, c.node);
    sampling(new Set([...frames, ...repeated]));
  }

  function isIteration(parent?: N) {
    return parent?.type === "CallExpression" && ["forEach", "map"].includes(name(parent.callee));
  }
  function schedule(n: N, owner: N) {
    if (functions.has(n.type)) append(nested, owner, n);
    if (n.type !== "CallExpression" || name(n.callee) !== "requestAnimationFrame") return;
    const [callback] = n.arguments;
    if (!callback) return;
    const to = callback.type === "Identifier" ? callback.name : callback;
    scheduled.add(to);
    link(owner, to, false);
  }
  function record(n: N, a: N[], owner: N, loop?: N) {
    if (functions.has(n.type) && isIteration(a.at(-2))) link(owner, n, true);
    if (n.type !== "CallExpression" || n.callee.type !== "Identifier") return;
    link(owner, n.callee.name, !!loop);
    append(calls, n.callee.name, { node: n, up: a.slice() });
  }
  // Names first: whether a guarded call fills its cache depends on functions declared later.
  fullAncestor(tree, (n, _, a) => {
    if (n.type === "VariableDeclarator" && n.init && paths(n.init)) pathLists.add(name(n.id));
    noteFrame(n, a.at(-2), a);
  });
  fullAncestor(tree, (n, _, a) => {
    if (
      !functions.has(n.type) &&
      !["CallExpression", "MemberExpression", "AssignmentExpression"].includes(n.type)
    )
      return;
    const { owner, loop } = container(a);
    schedule(n, owner);
    if (once(a)) return;
    record(n, a, owner, loop);
    function hit(kind: Kind) {
      candidates.push({ kind, node: n, owner, loop: !!loop });
    }

    dom(n, loop, hit);
    if (n.type !== "CallExpression" || n.callee.type !== "MemberExpression") return;
    const method = name(n.callee);
    noteCache(n.callee.object, method, owner);
    if (method === "getPointAtLength")
      samples.push({ node: n, path: n.callee.object, up: a.slice() });
    canvas(n, method, hit);
    stroke(n, owner, a, method);
  });
  report();
}
/** Valid code can nest deeper than the walk's call stack. That script gets no findings, the rest still do. */
function inspectScript(...args: Parameters<typeof inspect>) {
  try {
    inspect(...args);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
}
export const performanceRules: LintRule<LintContext>[] = [
  ({ scripts, tags, locate }) => {
    const findings: HyperframeLintFinding[] = [];
    const large = tags.filter((t) => t.name === "path").length >= 1000;
    for (const script of scripts) {
      const seen = new Set<Kind>();
      inspectScript(script.content, large, (key, node) => {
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
