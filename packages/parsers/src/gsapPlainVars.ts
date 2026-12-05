type Node = any;

const isProperty = (prop: Node): boolean =>
  prop?.type === "Property" || prop?.type === "ObjectProperty";

function isPlainValue(value: Node): boolean {
  if (value?.type === "ObjectExpression") return (value.properties ?? []).every(isPlainMember);
  if (value?.type === "ArrayExpression") {
    return (value.elements ?? []).every((e: Node) => e != null && isPlainValue(e));
  }
  return value != null && value.type !== "SpreadElement";
}

function isPlainMember(prop: Node): boolean {
  const init = prop.kind === undefined || prop.kind === "init";
  return isProperty(prop) && init && !prop.computed && !prop.method && isPlainValue(prop.value);
}

/** Editable only as one object literal of plain keys and values; anything else is left as written. */
export function isPlainVars(arg: Node): boolean {
  return arg?.type === "ObjectExpression" && isPlainValue(arg);
}

/** Whether a tween's vars, or a fromTo's from-vars, hold anything the writer can't read member by member. */
export function hasUneditableVars(call: { varsArg?: Node; fromArg?: Node }): boolean {
  return !isPlainVars(call.varsArg) || (call.fromArg != null && !isPlainVars(call.fromArg));
}
