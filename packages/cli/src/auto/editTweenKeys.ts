// gsap sets a key that is not a style as the target's own property, and calls it with the value when it is a method.
import { lexer } from "css-tree";
import { words } from "./editPieces.js";
import { type Ast, isAst, nameOf } from "./editScope.js";
import { gsapKey, nestedKey, quietCss } from "./editSinks.js";
import { NODES_INTO, TEXT_INTO } from "./editTextInto.js";

const VENDOR = /^(webkit|moz|ms|o)-/;

function cssProperty(name: string): boolean {
  if (name.startsWith("--") || quietCss(name)) return true;
  const kebab = name.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
  return lexer.getProperty(VENDOR.test(kebab) ? `-${kebab}` : kebab) !== null;
}

const writesNodes = (name: string) => TEXT_INTO.has(name) || NODES_INTO.has(name);

const PLAIN = words("className scrollTop scrollLeft drawSVG morphSVG");

const inert = (name: string, value: unknown, isNumber: (node: unknown) => boolean) =>
  name === "attr" ||
  gsapKey(name) ||
  PLAIN.has(name) ||
  cssProperty(name) ||
  (isNumber(value) && !writesNodes(name));

function nestedInto(value: unknown, isNumber: (node: unknown) => boolean, out: Ast[]): void {
  if (!isAst(value)) return;
  if (value.type === "ObjectExpression") strayInto(value, isNumber, out);
  else if (value.type === "ArrayExpression")
    for (const one of value.elements as unknown[]) nestedInto(one, isNumber, out);
}

function strayInto(vars: Ast, isNumber: (node: unknown) => boolean, out: Ast[]): void {
  for (const one of vars.properties as Ast[]) {
    if (one.type !== "Property" || one.computed) continue;
    const name = nameOf(one.key) ?? "";
    if (nestedKey(name)) nestedInto(one.value, isNumber, out);
    else if (!inert(name, one.value, isNumber)) out.push(one);
  }
}

export function strayKeys(vars: Ast, isNumber: (node: unknown) => boolean): Ast[] {
  const out: Ast[] = [];
  strayInto(vars, isNumber, out);
  return out;
}
