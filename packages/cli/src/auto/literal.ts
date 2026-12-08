// A literal from a library template, read as data: none of it runs. Anything but literals, lists,
// objects and arithmetic on numbers makes the whole literal unreadable.
import { type AnyNode, type ObjectExpression, parseExpressionAt } from "acorn";
import type { Json, JsonObject } from "./json.js";

class NotData extends Error {}

const ARITHMETIC = new Map<string, (a: number, b: number) => number>([
  ["+", (a, b) => a + b],
  ["-", (a, b) => a - b],
  ["*", (a, b) => a * b],
  ["/", (a, b) => a / b],
  ["%", (a, b) => a % b],
  ["**", (a, b) => a ** b],
]);

// fallow-ignore-next-line complexity
function numberOf(node: AnyNode): number {
  if (node.type === "Literal" && typeof node.value === "number") return node.value;
  if (node.type === "UnaryExpression" && (node.operator === "-" || node.operator === "+")) {
    const n = numberOf(node.argument);
    return node.operator === "-" ? -n : n;
  }
  if (node.type === "BinaryExpression") {
    const op = ARITHMETIC.get(node.operator);
    if (op) return op(numberOf(node.left), numberOf(node.right));
  }
  throw new NotData();
}

/** As JSON keeps a number: NaN and the infinities are null, -0 is 0. */
const jsonNumber = (n: number): number | null => (Number.isFinite(n) ? n + 0 : null);

function keyOf(key: AnyNode): string {
  if (key.type === "Identifier") return key.name;
  if (key.type === "Literal" && (typeof key.value === "string" || typeof key.value === "number"))
    return String(key.value);
  throw new NotData();
}

// fallow-ignore-next-line complexity
function objectOf(node: ObjectExpression): JsonObject {
  const out: JsonObject = {};
  for (const p of node.properties) {
    if (p.type !== "Property" || p.kind !== "init" || p.method || p.shorthand || p.computed)
      throw new NotData();
    const key = keyOf(p.key);
    if (key === "__proto__") throw new NotData();
    out[key] = valueOf(p.value);
  }
  return out;
}

// fallow-ignore-next-line complexity
function valueOf(node: AnyNode | null): Json {
  if (!node) throw new NotData();
  switch (node.type) {
    case "Literal":
      if (node.regex || node.bigint !== undefined) throw new NotData();
      if (typeof node.value === "number") return jsonNumber(node.value);
      if (typeof node.value === "string" || typeof node.value === "boolean" || node.value === null)
        return node.value;
      throw new NotData();
    case "TemplateLiteral": {
      const cooked = node.quasis[0]?.value.cooked;
      if (node.expressions.length || typeof cooked !== "string") throw new NotData();
      return cooked;
    }
    case "UnaryExpression":
    case "BinaryExpression":
      return jsonNumber(numberOf(node));
    case "ArrayExpression":
      return node.elements.map(valueOf);
    case "ObjectExpression":
      return objectOf(node);
    default:
      throw new NotData();
  }
}

/** The literal that starts at `from` in `text`, as data; undefined when it is not plain data or does not parse. */
export function literalAt(text: string, from: number): Json | undefined {
  try {
    return valueOf(parseExpressionAt(text, from, { ecmaVersion: "latest" }));
  } catch {
    return undefined;
  }
}
