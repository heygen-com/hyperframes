// Script names resolve by scope: a declaration covers its own function or block, and each script is a function of
// its own at run time. Globals such as Object or console count as new names unless the page already uses them.
import { parse, type Token } from "acorn";
import {
  ADDRESS_ATTRS,
  bump,
  charRefsRead,
  emptyReach,
  LIST_ATTRS,
  LOADERS,
  offsiteInto,
  type Reach,
  SETS_MARKUP_OR_ADDRESS,
  textAddresses,
} from "./editAddress.js";
import { type Bindings, bindingsOf } from "./editBindings.js";
import { constantTag, CREATES, type Makers, makersOf, NUMBER_OPS, tagTexts } from "./editMakers.js";
import {
  eventAttribute,
  NOT_HANDLERS,
  scriptPiece,
  strayBracket,
  textPiece,
  words,
} from "./editPieces.js";
import {
  type Ast,
  boundBy,
  type Call,
  calledName,
  childrenOf,
  effectiveCall,
  isAst,
  isFunction,
  lexicalIn,
  nameOf,
  patternLeaves,
  scopeFor,
  scopeOf,
  settingsAt,
  sloppyScript,
  varsIn,
} from "./editScope.js";
import {
  cssWord,
  framesWithin,
  holdsTweenVars,
  MEMBER_WORDS,
  quietCss,
  styleSink,
  tweenObjects,
} from "./editSinks.js";
import {
  callLandsInOther,
  destructured,
  fixedValue,
  landsInOther,
  LOOKUPS,
  lookupsDefined,
  NODES_INTO,
  plainReceiver,
  TEXT_INTO,
  textIntoScript,
} from "./editTextInto.js";
import { strayKeys } from "./editTweenKeys.js";
import { readsAsCode, readsTwoWays } from "./editTokens.js";
import { WINDOW_HELD } from "./windowNames.js";

const CHANNELS =
  "RTCPeerConnection webkitRTCPeerConnection RTCDataChannel WebTransport WebSocketStream";
const DANGER = words(
  "fetch eval Function importScripts XMLHttpRequest WebSocket EventSource navigator location open postMessage " +
    "setTimeout setInterval Reflect Proxy globalThis self Worker SharedWorker " +
    CHANNELS,
);
const SAFE_GLOBALS = words(
  "Math Number String Boolean Array JSON Date parseFloat parseInt isNaN isFinite undefined NaN Infinity " +
    "gsap document requestAnimationFrame cancelAnimationFrame arguments",
);
const MEMBER_DENY = words(
  "setAttribute setAttributeNS setAttributeNode write writeln open " +
    "fetch sendBeacon importScripts eval Function constructor prototype __proto__ defaultView location cookie " +
    "domain navigator XMLHttpRequest WebSocket EventSource Worker SharedWorker serviceWorker postMessage " +
    "DOMParser parseFromString Reflect Proxy getOwnPropertyDescriptor " +
    "defineProperty opener setProperty attributeStyleMap insertRule attributes getNamedItem " +
    "adoptedStyleSheets submit requestSubmit click setTimeout setInterval " +
    CHANNELS,
);
for (const name of [...SETS_MARKUP_OR_ADDRESS, ...ADDRESS_ATTRS, ...LIST_ATTRS])
  if (name !== "data") MEMBER_DENY.add(name);
const ATTR_DENY = new Set([...MEMBER_DENY].map((name) => name.toLowerCase()));
const NAME_TEXT = words(
  "constructor prototype __proto__ eval Function fetch importScripts XMLHttpRequest WebSocket EventSource " +
    "Worker SharedWorker defaultView contentWindow opener sendBeacon postMessage setTimeout setInterval Reflect " +
    "Proxy globalThis setAttribute setAttributeNS insertRule " +
    CHANNELS,
);
const SET_TEXT = new Set(SETS_MARKUP_OR_ADDRESS.map((name) => name.toLowerCase()));
const SAFE_OBJECT = words("keys freeze isFrozen is");
const TEXT_CALLS = new Set([...NODES_INTO, "createTextNode"]);
const KEYED = words("getProperty quickSetter quickTo");
const TWEEN_CALLS = words("to from fromTo set timeline defaults");
const HELD_CALLS = new Set([
  ...TEXT_CALLS,
  ...KEYED,
  ...TWEEN_CALLS,
  "createElement",
  "createElementNS",
  "interpolate",
]);
const QUICK_PROPS = words(
  "x y z xPercent yPercent rotation rotate rotationX rotationY rotationZ rotateX rotateY rotateZ scale scaleX " +
    "scaleY scaleZ skewX skewY opacity autoAlpha width height left top right bottom zIndex fontSize " +
    "letterSpacing lineHeight borderRadius borderWidth color backgroundColor borderColor transformOrigin " +
    "strokeDashoffset",
);
// Members whose value is a list of names chosen by the page's markup or by a pattern's groups, not by the script.
const KEY_SOURCES = words("dataset attributes getAttributeNames groups");
const NESTED_VARS = words("attr css startAt keyframes defaults");
const MADE_NODES = words("createElement createElementNS createTextNode cloneNode");
const NUMBER_CALLS = words("Number parseInt parseFloat");
const NUMBER_HELPERS = words("Math Number parseInt parseFloat");
const NUMBER_METHODS = words("toFixed toPrecision");
const ATTR_SETTERS = words("setAttribute setAttributeNS setProperty");
const handlerName = (name: string) => /^on[a-z]/.test(name);
const pinnedName = (name: string) =>
  MEMBER_DENY.has(name) || (handlerName(name) && !NOT_HANDLERS.has(name.toLowerCase()));
const URL_ATTRS = words(
  "style fill stroke mask clip-path filter marker-start marker-mid marker-end cursor",
);
const ATTR_WORDS = words(
  "x y x1 y1 x2 y2 cx cy r rx ry d points width height viewbox fill stroke stroke-width stroke-dasharray " +
    "stroke-dashoffset stroke-linecap stroke-linejoin opacity fill-opacity stroke-opacity transform offset " +
    "stop-color stop-opacity class id font-size text-anchor dx dy rotate textlength startoffset pathlength",
);
const WINDOWS = words("window self globalThis top parent frames opener");
const WINDOW_MEMBERS = words(
  "window self globalThis parent frames opener defaultView contentWindow",
);
// Names another script reads as the window's: a script that declares or assigns one changes what they mean there.
const GUARDED = new Set([...SAFE_GLOBALS, ...DANGER, ...WINDOWS, "Object"]);
const windowName = (name: string) => GUARDED.has(name) || WINDOW_HELD.has(name);
const HELD_GLOBALS = words("Object Math");
const STYLE_ADDRESS =
  /^(?!.*color$).*(image|mask|background|cursor|shape|liststyle|reflect|filter|clippath|offsetpath|marker)|^(content|style)$/;
const TIMERS = new Set(["setTimeout", "setInterval"]);
const LOADS_CODE = [
  "ImportExpression",
  "ImportDeclaration",
  "ExportAllDeclaration",
  "ExportNamedDeclaration",
  "WithStatement",
];

const declaredIn = (name: string, scopes: Set<string>[]) => scopes.some((one) => one.has(name));

const isGlobal = (node: unknown, name: string, scopes: Set<string>[]) =>
  isAst(node) && node.type === "Identifier" && node.name === name && !declaredIn(name, scopes);

const loadsOrStyles = (tag: string) => {
  const local = tag.toLowerCase().split(":").pop() ?? "";
  return LOADERS.has(local) || local === "style";
};

function madeForm(call: Call): string | null {
  const at = CREATES.get(call.name);
  if (at === undefined) return null;
  const tag = call.unknown ? null : call.args[at];
  if (!isAst(tag) || typeof tag.value !== "string") return MADE_COMPUTED;
  return loadsOrStyles(tag.value) ? MADE : null;
}

type Test = (node: Ast, scopes: Set<string>[]) => boolean;

const numericCall: Test = (node, scopes) => {
  const callee = node.callee as Ast;
  if (callee.type === "Identifier")
    return NUMBER_CALLS.has(String(callee.name)) && isGlobal(callee, String(callee.name), scopes);
  if (callee.type !== "MemberExpression" || callee.computed) return false;
  return (
    isGlobal(callee.object, "Math", scopes) ||
    (NUMBER_METHODS.has(nameOf(callee.property) ?? "") && numeric(callee.object, scopes))
  );
};

const NUMERIC = new Map<string, Test>([
  ["Literal", (node) => typeof node.value === "number"],
  ["UpdateExpression", () => true],
  ["UnaryExpression", (node) => ["-", "+", "~"].includes(String(node.operator))],
  [
    "ConditionalExpression",
    (node, scopes) => numeric(node.consequent, scopes) && numeric(node.alternate, scopes),
  ],
  [
    "BinaryExpression",
    (node, scopes) =>
      NUMBER_OPS.has(String(node.operator)) ||
      (node.operator === "+" && numeric(node.left, scopes) && numeric(node.right, scopes)),
  ],
  ["CallExpression", numericCall],
]);

function numeric(node: unknown, scopes: Set<string>[]): boolean {
  return isAst(node) && (NUMERIC.get(node.type)?.(node, scopes) ?? false);
}

function foldSum(node: Ast, scopes: Set<string>[]): string | null {
  const [left, right] = [foldText(node.left, scopes), foldText(node.right, scopes)];
  return left === null || right === null ? null : left + right;
}

function foldTemplate(node: Ast, scopes: Set<string>[]): string | null {
  const parts = (node.expressions as unknown[]).map((one) => foldText(one, scopes));
  if (parts.some((one) => one === null)) return null;
  return (node.quasis as Ast[])
    .map((one, k) => String((one.value as { cooked?: unknown }).cooked ?? "") + (parts[k] ?? ""))
    .join("");
}

/** The text an expression builds from literals and numbers alone ("0" for a number), or null. */
function foldText(node: unknown, scopes: Set<string>[]): string | null {
  if (!isAst(node)) return null;
  if (numeric(node, scopes)) return "0";
  if (node.type === "Literal") return String(node.value);
  if (node.type === "BinaryExpression" && node.operator === "+") return foldSum(node, scopes);
  return node.type === "TemplateLiteral" ? foldTemplate(node, scopes) : null;
}

const madeNode = (node: unknown) =>
  isAst(node) && node.type === "CallExpression" && MADE_NODES.has(calledName(node.callee) ?? "");

/** Counts what `node` adds, and names the fields not to walk into, or null to walk none of them. */
type Handler = (node: Ast, into: Reach, scopes: Set<string>[]) => string[] | null;

const STYLE_BUILT = "a style value built in code";
const COMPUTED = "a computed lookup ([...])";
const WINDOW_VALUE = "the window held as a value";
const REFLECT = "a reflection helper";
const TEXT_BUILT = "text or children set from a value built in code";
const DENIED_USE = "a restricted member";
const ATTR_BUILT = "an attribute set from a name or value built in code";
const ATTR_LIST = "attributes not written out as a list of their own";
const MADE = "an element made from a loading or style tag";
const MADE_COMPUTED = "an element made from a tag computed in code";
const GLOBAL_USE = "a name the window holds";
const MAKER = "a function that makes an element from the tag it is given";
const OPAQUE = "a script whose tags or markup cannot be followed to where they are written";
const TANGLED = "a script whose objects are written through more names than can be followed";
const MARKUP_BUILT = "markup built in code handed to a function that writes it as markup";
const HELD_CALL = "a call held as a value";
const HELPER_SET = "a number helper or a global replaced";
const VARIANT = "a key an attribute reads in lower case";
const PIECE = "part of a tag written as text";
const MARKUP_REACHED = "a value built in code that a markup write reads";
const VALUE_REACHED =
  "a value built in code that reaches an address, a style, text or a library call";
const KEYED_USE =
  "a property named by a value, or on the document or window, for a helper that reads or sets it";
const KEYS_HELD = "names the script does not write, held as a value";
const SPREAD = "keys spread in from another value";
const VARS_BUILT = "tween settings not written out where they are used";
const TEXT_LANDS = "text or nodes put into an element that may be a script or a style";
const LOOKUP_SET = "a lookup the check follows, replaced";
const LOOKUP_DEFINED = "a lookup the check follows, defined by a derived class";
const TWEEN_KEY = "a tween key that is not a style, a number or one of gsap's own";
const SETTINGS_HELD = "a tween's settings read back";
const TWEEN_MEMBER_SET = "a member written onto a tween function";
const REGISTERED = "a function given to gsap to run on later tweens' targets";
const TWO_WAYS = "a pattern where a browser reads division";
const PATTERN_CODE = "a pattern that also reads as script";

// Nodes read through a dot (window.x): every other use of the window or of Object hands the object itself on.
const HELD = new WeakSet<object>();
const CALLED = new WeakSet<object>();
const CALLBACKS = new WeakSet<object>();
const STYLED = new WeakSet<object>();
const READ_INTO = new WeakSet<object>();
const SPENT = new WeakSet<object>();
let source = "";
let pageMakers: Makers = makersOf([]);
let pageBindings: Bindings = { fingerprint: () => "" };
let values = false;

let statement: Ast | null = null;
const CALL_OF = new WeakMap<object, Ast>();

const pin = (into: Reach, label: string, node: Ast) =>
  bump(
    into.forms,
    `${label} (${source.slice(Number(node.start), Number(node.end))})${pageBindings.fingerprint(node)}`,
  );

const pinUse = (into: Reach, label: string, node: Ast) =>
  pin(into, label, CALL_OF.get(node) ?? statement ?? node);

const handlerText = (text: string) =>
  /^on[a-z]+$/i.test(text) && !/^On[a-z]+$/.test(text) && !NOT_HANDLERS.has(text.toLowerCase());

function namedText(text: string, into: Reach): void {
  if (NAME_TEXT.has(text) || SET_TEXT.has(text.toLowerCase()) || handlerText(text))
    bump(into.forms, `the name "${text}" written as text`);
}

const codeName = (name: string) => DANGER.has(name) || NAME_TEXT.has(name) || WINDOWS.has(name);

const LOOKUP_WORDS = words("call apply bind caller callee arguments ownerDocument getRootNode");
const keptWord = (text: string) =>
  MEMBER_DENY.has(text) ||
  codeName(text) ||
  WINDOW_MEMBERS.has(text) ||
  SET_TEXT.has(text.toLowerCase()) ||
  handlerText(text) ||
  LOOKUP_WORDS.has(text);

export const pageBindingsOf = (trees: Ast[]): Bindings => bindingsOf(trees, keptWord, VARS_AT);

const pieceInto = (text: string, into: Reach) =>
  bump(into.forms, `${PIECE} (${JSON.stringify(text)})`);

function textInto(text: string, into: Reach): void {
  for (const one of textAddresses(text)) offsiteInto(one, into);
  if (/<[a-z!?/]/i.test(text)) into.markup.push(text);
  namedText(text, into);
  if ((values ? textPiece : scriptPiece)(text)) pieceInto(text, into);
  const read = text.includes("&") ? charRefsRead(text) : text;
  if (read !== text) textInto(read, into);
}

// What text joined in code reaches is counted apart: the page writes none of its addresses.
function builtText(text: string, into: Reach): void {
  const found = emptyReach();
  textInto(text, found);
  for (const one of found.offsite) into.built.add(one);
  for (const [form] of found.forms) bump(into.forms, form);
  into.builtMarkup.push(...found.markup);
}

function commentInto(text: string, into: Reach): void {
  if (textPiece(text)) pieceInto(text, into);
  if (/<[a-z!?/]/i.test(text)) into.builtMarkup.push(text);
}

const styleName = (name: string, styled: boolean) =>
  styled ? styleSink(name) : name.startsWith("--") || STYLE_ADDRESS.test(cssWord(name));

function styleBuilt(
  name: string,
  node: Ast,
  value: unknown,
  into: Reach,
  scopes: Set<string>[],
  styled = false,
): void {
  if (styleName(name, styled) && foldText(value, scopes) === null) pin(into, STYLE_BUILT, node);
}

const styleMember = (left: Ast) =>
  isAst(left.object) &&
  left.object.type === "MemberExpression" &&
  nameOf(left.object.property) === "style";

const onIdentifier: Handler = (node, into, scopes) => {
  const name = String(node.name);
  if (declaredIn(name, scopes)) return null;
  bump(into.names, name);
  if (DANGER.has(name)) pinUse(into, GLOBAL_USE, node);
  if (!HELD.has(node) && (WINDOWS.has(name) || HELD_GLOBALS.has(name)))
    pinUse(into, HELD_GLOBALS.has(name) ? `${name} held as a value` : WINDOW_VALUE, node);
  return null;
};

const onThis: Handler = (node, into) => {
  if (!HELD.has(node)) pinUse(into, WINDOW_VALUE, node);
  return null;
};

function groupKeys(pattern: string, node: Ast, into: Reach): void {
  for (const [, name = ""] of pattern.matchAll(/\(\?<([^>=!]+)>/g)) {
    bump(into.keys, name);
    if (pinnedName(name) || variantKey(name)) pin(into, DENIED_USE, node);
  }
}

const onLiteral: Handler = (node, into) => {
  if (typeof node.value === "string") textInto(node.value, into);
  const pattern = (node.regex as { pattern?: string } | undefined)?.pattern;
  if (pattern) builtText(pattern, into);
  if (pattern) groupKeys(pattern, node, into);
  if (pattern && readsAsCode(pattern, codeName)) pin(into, PATTERN_CODE, node);
  return null;
};

const onTemplate: Handler = (node, into) => {
  textInto(String((node.value as { cooked?: unknown }).cooked ?? ""), into);
  return null;
};

const onFolded: Handler = (node, into, scopes) => {
  if (node.type === "BinaryExpression") SPENT.add(node.left as Ast).add(node.right as Ast);
  const text =
    node.type === "TemplateLiteral" || node.operator === "+" ? foldText(node, scopes) : null;
  if (text !== null) builtText(text, into);
  return [];
};

const isWindow = (node: unknown, scopes: Set<string>[]): boolean => {
  if (!isAst(node)) return false;
  if (node.type === "ThisExpression") return true;
  if (node.type === "Identifier")
    return WINDOWS.has(String(node.name)) && !declaredIn(String(node.name), scopes);
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    WINDOW_MEMBERS.has(nameOf(node.property) ?? "")
  );
};

type Named = (node: Ast, names: Set<string>, scopes: Set<string>[]) => boolean;

const NAMED_AS: Record<string, Named> = {
  Identifier: (node, names, scopes) =>
    names.has(String(node.name)) && !declaredIn(String(node.name), scopes),
  MemberExpression: (node, names, scopes) =>
    !node.computed && isWindow(node.object, scopes) && names.has(nameOf(node.property) ?? ""),
};

const globalNamed = (node: unknown, names: Set<string>, scopes: Set<string>[]) =>
  isAst(node) && (NAMED_AS[node.type]?.(node, names, scopes) ?? false);

function builtValue(name: string, node: Ast, into: Reach, texts: Set<string>): void {
  if (pinnedName(name)) pin(into, DENIED_USE, node);
  else if (texts.has(name)) pin(into, TEXT_BUILT, node);
}

function attrInto(one: Ast, node: Ast, into: Reach): void {
  if (one.type !== "Property") pin(into, ATTR_LIST, node);
  else if (!one.computed) bump(into.attrs, (nameOf(one.key) ?? "").toLowerCase());
}

const objectLiteral = (value: unknown): value is Ast =>
  isAst(value) && value.type === "ObjectExpression";

const writtenFrame = (one: Ast) =>
  one.type === "Property" &&
  (one.computed ||
    !holdsTweenVars(nameOf(one.key) ?? "", one.value, true) ||
    objectLiteral(one.value));

const writtenFrames = (value: unknown) =>
  isAst(value) &&
  (value.type === "ArrayExpression"
    ? (value.elements as unknown[]).every(objectLiteral)
    : value.type === "ObjectExpression" && (value.properties as Ast[]).every(writtenFrame));

const writtenVars = (name: string, value: unknown) =>
  name === "keyframes" ? writtenFrames(value) : objectLiteral(value);

function attrValue(name: string, value: unknown, node: Ast, into: Reach): void {
  if (!NESTED_VARS.has(name)) return;
  if (!writtenVars(name, value))
    return void pin(into, name === "attr" ? ATTR_LIST : VARS_BUILT, node);
  if (name === "attr")
    for (const one of (value as Ast).properties as Ast[]) attrInto(one, node, into);
}

const helperWrite = (left: Ast, name: string, scopes: Set<string>[]) =>
  globalNamed(left.object, NUMBER_HELPERS, scopes) ||
  (isWindow(left.object, scopes) && GUARDED.has(name));

const UNCALLABLE = words(
  "Literal TemplateLiteral BinaryExpression UnaryExpression UpdateExpression",
);

function callable(value: unknown): boolean {
  if (!isAst(value)) return true;
  if (value.type === "ConditionalExpression")
    return callable(value.consequent) || callable(value.alternate);
  return !UNCALLABLE.has(value.type);
}

const FORWARD_READS = words("call apply bind");
const REGISTERS = words("registerPlugin registerEffect");

const tweenFunction = (node: unknown) =>
  isAst(node) &&
  node.type === "MemberExpression" &&
  !node.computed &&
  TWEEN_CALLS.has(nameOf(node.property) ?? "") &&
  !plainReceiver(node.object);

function memberWrite(
  left: Ast,
  value: unknown,
  whole: Ast,
  into: Reach,
  scopes: Set<string>[],
): void {
  const name = nameOf(left.property) ?? "";
  if (helperWrite(left, name, scopes)) pin(into, HELPER_SET, whole);
  if (tweenFunction(left.object)) pin(into, TWEEN_MEMBER_SET, whole);
  styleBuilt(name, whole, value, into, scopes, styleMember(left));
  attrValue(name, value, whole, into);
  intoWrites(name, left, value, whole, into, scopes);
  if (foldText(value, scopes) === null) builtValue(name, whole, into, TEXT_INTO);
}

function intoWrites(
  name: string,
  left: Ast,
  value: unknown,
  whole: Ast,
  into: Reach,
  scopes: Set<string>[],
): void {
  if (TEXT_INTO.has(name) && !numeric(value, scopes) && !landsInOther(name, left.object))
    pinLands(into, whole, left.object, [value]);
  if (LOOKUPS.has(name) && !styleMember(left) && !plainReceiver(left.object) && callable(value))
    pin(into, LOOKUP_SET, whole);
}

const textOf = (node: Ast) => source.slice(Number(node.start), Number(node.end));
const labelsOf = (node: unknown) => (isAst(node) ? pageBindings.fingerprint(node) : "");

function pinLands(into: Reach, whole: Ast, receiver: unknown, values: unknown[]): void {
  const fixed = fixedValue(receiver);
  const held = fixed ? ` ⟨${textOf(fixed)}⟩${labelsOf(fixed)}` : labelsOf(receiver);
  bump(into.forms, `${TEXT_LANDS} (${textOf(whole)})${held}${values.map(labelsOf).join("")}`);
}

type Write = (target: Ast, value: unknown, whole: Ast, into: Reach, scopes: Set<string>[]) => void;

const WRITES: Record<string, Write> = {
  Identifier: (target, _value, whole, into, scopes) => {
    const name = String(target.name);
    if (GUARDED.has(name) && !declaredIn(name, scopes))
      pin(into, `the global "${name}" assigned`, whole);
  },
  MemberExpression: (target, value, whole, into, scopes) =>
    target.computed ? pin(into, COMPUTED, whole) : memberWrite(target, value, whole, into, scopes),
};

function writeTarget(
  target: unknown,
  value: unknown,
  whole: Ast,
  into: Reach,
  scopes: Set<string>[],
): void {
  for (const one of patternLeaves(target))
    WRITES[one.type]?.(one, one === target ? value : null, whole, into, scopes);
}

const LOGICAL_SET = words("&&= ||= ??=");

const onAssignment: Handler = (node, into, scopes) => {
  if (!LOGICAL_SET.has(String(node.operator))) SPENT.add(node.left as Ast);
  writeTarget(node.left, node.right, node, into, scopes);
  return [];
};

const onLoop: Handler = (node, into, scopes) => {
  if ((node.left as Ast).type !== "VariableDeclaration")
    writeTarget(node.left, null, node, into, scopes);
  return [];
};

const reflective = (object: unknown, name: string, scopes: Set<string>[]) =>
  (isGlobal(object, "Object", scopes) && !SAFE_OBJECT.has(name)) ||
  (isGlobal(object, "JSON", scopes) && name === "parse");

const onIndex: Handler = (node, into, scopes) => {
  const key = node.property as Ast;
  const index = key.type === "Literal" && typeof key.value === "number";
  if (!index || isWindow(node.object, scopes)) pin(into, COMPUTED, node);
  return [];
};

const heldCall = (name: string, node: Ast, from: unknown) =>
  HELD_CALLS.has(name) &&
  !CALLED.has(node) &&
  !(TWEEN_CALLS.has(name) && (SPENT.has(node) || plainReceiver(from)));

function readMember(name: string, node: Ast, into: Reach, from: unknown): void {
  bump(into.members, name);
  if (heldCall(name, node, from)) pin(into, HELD_CALL, node);
  if (KEY_SOURCES.has(name) && !READ_INTO.has(node)) pin(into, KEYS_HELD, node);
  if (name === "vars") pin(into, SETTINGS_HELD, node);
  if (REGISTERS.has(name)) pinUse(into, REGISTERED, node);
}

function memberForms(node: Ast, name: string, into: Reach, scopes: Set<string>[]): void {
  if (isWindow(node.object, scopes)) bump(into.globals, name);
  if (WINDOW_MEMBERS.has(name) && !HELD.has(node)) pinUse(into, WINDOW_VALUE, node);
  if (MEMBER_DENY.has(name) || reflective(node.object, name, scopes)) pin(into, DENIED_USE, node);
}

const onMember: Handler = (node, into, scopes) => {
  READ_INTO.add(node.object as Ast);
  if (node.computed) SPENT.add(node.property as Ast);
  if (node.computed || !FORWARD_READS.has(nameOf(node.property) ?? ""))
    SPENT.add(node.object as Ast);
  if (node.computed) return onIndex(node, into, scopes);
  const property = node.property as Ast;
  if (property.type === "PrivateIdentifier") return ["property"];
  const name = nameOf(property) ?? "";
  HELD.add(node.object as Ast);
  readMember(name, node, into, node.object);
  memberForms(node, name, into, scopes);
  return ["property"];
};

// setAttribute lower-cases an HTML attribute's name: "ONLOAD" sets onload.
const variantKey = (name: string) => {
  const lower = name.toLowerCase();
  return (
    (ATTR_DENY.has(lower) || eventAttribute(lower)) && !MEMBER_DENY.has(name) && !handlerName(name)
  );
};

const callbackKey = (node: Ast) =>
  CALLBACKS.has(node) && node.kind === "init" && !node.method && isFunction(node.value);

function valueForms(name: string, node: Ast, into: Reach, scopes: Set<string>[]): void {
  styleBuilt(name, node, node.value, into, scopes, STYLED.has(node));
  attrValue(name, node.value, node, into);
  if (foldText(node.value, scopes) === null) builtValue(name, node, into, TEXT_INTO);
}

const onKey: Handler = (node, into, scopes) => {
  if (node.computed) {
    pin(into, COMPUTED, node);
    return [];
  }
  const key = node.key as Ast;
  const name = nameOf(key) ?? "";
  if (key.type === "Literal" && typeof key.value === "string") textInto(key.value, into);
  bump(into.keys, name);
  if (variantKey(name) && !callbackKey(node)) pin(into, VARIANT, node);
  if (node.type === "Property") valueForms(name, node, into, scopes);
  return ["key"];
};

function patternKey(one: Ast, into: Reach, scopes: Set<string>[]): void {
  if (!one.computed) return readMember(nameOf(one.key) ?? "", one, into, destructured(one));
  pin(into, COMPUTED, one);
  scriptWalk(one.key as Ast, scopes, into);
}

const onPattern: Handler = (node, into, scopes) => {
  for (const one of node.properties as Ast[]) {
    if (one.type === "Property") patternKey(one, into, scopes);
    scriptWalk((one.type === "Property" ? one.value : one) as Ast, scopes, into);
  }
  return null;
};

function literalName(arg: unknown): string | null {
  const value = isAst(arg) && arg.type === "Literal" ? arg.value : null;
  return typeof value === "string" ? value.toLowerCase() : null;
}

const riskyAttr = (called: string, name: string) =>
  called === "setProperty"
    ? !quietCss(name)
    : ATTR_DENY.has(name) || name.startsWith("on") || URL_ATTRS.has(name);

function attrSet(node: Ast, call: Call, into: Reach, scopes: Set<string>[]): void {
  const at = call.name === "setAttributeNS" ? 1 : 0;
  const name = call.unknown ? null : literalName(call.args[at]);
  if (name !== null && call.name !== "setProperty") bump(into.attrs, name);
  if (name === null || (riskyAttr(call.name, name) && foldText(call.args[at + 1], scopes) === null))
    pin(into, ATTR_BUILT, node);
}

const textBuilt = (call: Call, scopes: Set<string>[]) =>
  TEXT_CALLS.has(call.name) &&
  (call.unknown || call.args.some((one) => !madeNode(one) && foldText(one, scopes) === null));

const literalText = (arg: unknown) =>
  isAst(arg) && arg.type === "Literal" && typeof arg.value === "string" ? arg.value : null;

const keyedDenied = (called: string, name: string) =>
  pinnedName(name) ||
  WINDOW_MEMBERS.has(name) ||
  (called !== "getProperty" && !QUICK_PROPS.has(name));

const pageWide = (node: unknown, scopes: Set<string>[]) =>
  isWindow(node, scopes) || isGlobal(node, "document", scopes);

function keyedForms(node: Ast, call: Call, into: Reach, scopes: Set<string>[]): void {
  if (!KEYED.has(call.name)) return;
  const name = call.unknown ? null : literalText(call.args[1]);
  if (name === null || pageWide(call.args[0], scopes) || keyedDenied(call.name, name))
    pin(into, KEYED_USE, node);
  else if (!QUICK_PROPS.has(name)) bump(into.members, name);
  if (name !== null && KEY_SOURCES.has(name)) pin(into, KEYS_HELD, node);
}

const forwardedCall = (node: Ast, call: Call) => call.callee !== node.callee;

function textLands(node: Ast, call: Call, into: Reach): void {
  const callee = call.callee;
  if (callee.type !== "MemberExpression" || !NODES_INTO.has(call.name)) return;
  const other = !forwardedCall(node, call) && !call.unknown;
  if (!other || !callLandsInOther(call.name, callee.object, call.args))
    pinLands(into, node, callee.object, call.args);
}

function callForms(node: Ast, call: Call, into: Reach, scopes: Set<string>[]): void {
  const callee = call.callee;
  const member = callee.type === "MemberExpression";
  if (member && reflective(callee.object, call.name, scopes)) pin(into, REFLECT, node);
  if (member && callee.computed) pin(into, COMPUTED, node);
  textLands(node, call, into);
  if (ATTR_SETTERS.has(call.name)) attrSet(node, call, into, scopes);
  else if (textBuilt(call, scopes)) pin(into, TEXT_BUILT, node);
  else if (member && MEMBER_DENY.has(call.name)) pin(into, DENIED_USE, node);
}

function makerForms(node: Ast, call: Call, into: Reach): void {
  for (const at of pageMakers.tags.callees.get(call.callee) ?? []) {
    const tag = call.args[at];
    if (constantTag(tag) && tagTexts(tag).some(loadsOrStyles)) pin(into, MADE, node);
  }
}

const joined = (parts: (string[] | null)[]): string[] | null =>
  parts.every((one): one is string[] => one !== null) ? parts.flat() : null;

const entryPieces = (one: Ast, scopes: Set<string>[]): string[] | null =>
  one.type === "Property" && !one.computed
    ? joined([[nameOf(one.key) ?? ""], piecesOf(one.value, scopes)])
    : null;

type Parts = (node: Ast, scopes: Set<string>[]) => (string[] | null)[];

const PIECES: Record<string, Parts> = {
  ArrayExpression: (node, scopes) =>
    (node.elements as unknown[]).map((one) => piecesOf(one, scopes)),
  ObjectExpression: (node, scopes) =>
    (node.properties as Ast[]).map((one) => entryPieces(one, scopes)),
  ConditionalExpression: (node, scopes) => [
    piecesOf(node.consequent, scopes),
    piecesOf(node.alternate, scopes),
  ],
};
const NO_PIECES: Parts = () => [null];

function piecesOf(node: unknown, scopes: Set<string>[]): string[] | null {
  if (!isAst(node)) return null;
  const text = foldText(node, scopes);
  return text === null ? joined((PIECES[node.type] ?? NO_PIECES)(node, scopes)) : [text];
}

function markupArg(arg: unknown, into: Reach, scopes: Set<string>[]): void {
  if (!isAst(arg)) return;
  const pieces = piecesOf(pageMakers.consts.get(arg) ?? arg, scopes);
  if (!pieces) pin(into, MARKUP_BUILT, arg);
  else for (const one of pieces.filter(strayBracket)) pieceInto(one, into);
}

function markupForms(node: Ast, call: Call, into: Reach, scopes: Set<string>[]): void {
  for (const at of pageMakers.markup.callees.get(call.callee) ?? [])
    markupArg(call.unknown ? node : call.args[at], into, scopes);
}

const entryName = (one: Ast) =>
  one.type === "Property" && !one.computed ? (nameOf(one.key) ?? "") : "";

function styledVars(vars: Ast, frames = false): void {
  for (const one of vars.properties as Ast[]) {
    const name = entryName(one);
    if (holdsTweenVars(name, one.value, frames)) nestedVars(one.value, framesWithin(name, frames));
    else STYLED.add(one);
  }
}

function nestedVars(value: unknown, frames: boolean): void {
  if (!isAst(value)) return;
  if (value.type === "ObjectExpression") styledVars(value, frames);
  else if (value.type === "ArrayExpression")
    for (const one of value.elements as unknown[]) nestedVars(one, false);
}

const VARS_AT = new Map<string, number[]>([
  ["to", [1]],
  ["from", [1]],
  ["set", [1]],
  ["fromTo", [1, 2]],
  ["timeline", [0]],
  ["quickTo", [2]],
  ["defaults", [0]],
]);

function varsForms(node: Ast, call: Call, into: Reach, scopes: Set<string>[]): void {
  const at = VARS_AT.get(call.name) ?? [];
  if (at.length && call.unknown) return void pin(into, VARS_BUILT, node);
  for (const vars of settingsAt(call.name, call.args, at).map((k) => call.args[k]))
    varsForm(vars, into, scopes);
}

function varsForm(vars: unknown, into: Reach, scopes: Set<string>[]): void {
  if (objectLiteral(vars))
    for (const one of strayKeys(vars, (value) => numeric(value, scopes))) pin(into, TWEEN_KEY, one);
  else if (isAst(vars) && !isFunction(vars) && foldText(vars, scopes) === null)
    pin(into, VARS_BUILT, vars);
}

function listValues(list: Ast, into: Reach, scopes: Set<string>[]): void {
  for (const one of list.properties as Ast[]) {
    const name = one.type === "Property" && !one.computed ? (nameOf(one.key) ?? "") : "";
    if (riskyAttr("setAttribute", name.toLowerCase()) && foldText(one.value, scopes) === null)
      pin(into, ATTR_BUILT, one);
  }
}

function listForms(node: Ast, call: Call, into: Reach, scopes: Set<string>[]): void {
  const marked = pageMakers.lists.callees.get(call.callee) ?? [];
  if (marked.length && call.unknown) return void pin(into, ATTR_LIST, node);
  for (const arg of marked.map((at) => call.args[at])) {
    if (objectLiteral(arg)) listValues(arg, into, scopes);
    else if (isAst(arg) && !numeric(arg, scopes) && foldText(arg, scopes) === null)
      pin(into, ATTR_LIST, arg);
  }
}

// gsap reads a function among a tween's own keys as a callback, never as an attribute.
function tweenVars(call: Call): void {
  for (const vars of tweenObjects(call)) {
    for (const one of vars.properties as Ast[]) CALLBACKS.add(one);
    styledVars(vars);
  }
}

const onCall: Handler = (node, into, scopes) => {
  const call = effectiveCall(node);
  CALLED.add(node.callee as Ast).add(call.callee);
  CALL_OF.set(call.callee, node);
  const made = madeForm(call);
  if (made) pin(into, made, node);
  makerForms(node, call, into);
  markupForms(node, call, into, scopes);
  listForms(node, call, into, scopes);
  varsForms(node, call, into, scopes);
  keyedForms(node, call, into, scopes);
  tweenVars(call);
  callForms(node, call, into, scopes);
  if (!TIMERS.has(call.name) || !isFunction(call.args[0])) return [];
  const callee = node.callee as Ast;
  if (callee.type !== "Identifier") scriptWalk(callee.object as Ast, scopes, into);
  return ["callee"];
};

function declaredInto(names: string[], how: string, into: Reach): void {
  for (const name of names)
    if (GUARDED.has(name)) bump(into.forms, `the name "${name}" declared ${how}`);
}

const onFunction: Handler = (node, into) => {
  if (pageMakers.tags.fns.has(node)) pin(into, MAKER, node);
  declaredInto(boundBy(node.id), "as a function", into);
  declaredInto((node.params as unknown[]).flatMap(boundBy), "as a parameter", into);
  return [];
};

const onDeclaration: Handler = (node, into) => {
  for (const one of node.declarations as Ast[])
    declaredInto(boundBy(one.id), `by ${node.kind}`, into);
  return [];
};

const declares =
  (how: string, field: string): Handler =>
  (node, into) => {
    declaredInto(boundBy(node[field]), how, into);
    return [];
  };

const onClass: Handler = (node, into, scopes) => {
  for (const one of lookupsDefined(node)) pin(into, LOOKUP_DEFINED, one);
  return declares("as a class", "id")(node, into, scopes);
};

const onLoadsCode: Handler = (node, into) => {
  pin(into, `an ${node.type}`, node);
  return [];
};

const onNew: Handler = (node) => {
  CALL_OF.set(node.callee as Ast, node);
  return [];
};

const onObject: Handler = (node, into) => {
  for (const one of node.properties as Ast[])
    if (one.type === "SpreadElement") pin(into, SPREAD, one);
  return [];
};

const walkAll: Handler = () => [];

const HANDLERS: Record<string, Handler> = {
  Identifier: onIdentifier,
  ThisExpression: onThis,
  Literal: onLiteral,
  TemplateElement: onTemplate,
  BinaryExpression: onFolded,
  TemplateLiteral: onFolded,
  MetaProperty: () => null,
  ConditionalExpression: (node) => {
    SPENT.add(node.test as Ast);
    return [];
  },
  LabeledStatement: () => ["label"],
  BreakStatement: () => ["label"],
  ContinueStatement: () => ["label"],
  AssignmentExpression: onAssignment,
  ForOfStatement: onLoop,
  ForInStatement: onLoop,
  MemberExpression: onMember,
  ObjectPattern: onPattern,
  ObjectExpression: onObject,
  Property: onKey,
  PropertyDefinition: onKey,
  MethodDefinition: onKey,
  CallExpression: onCall,
  NewExpression: onNew,
  VariableDeclaration: onDeclaration,
  CatchClause: declares("in a catch clause", "param"),
  ClassDeclaration: onClass,
  ClassExpression: onClass,
  FunctionDeclaration: onFunction,
  FunctionExpression: onFunction,
  ArrowFunctionExpression: onFunction,
  ...Object.fromEntries(LOADS_CODE.map((type) => [type, onLoadsCode])),
};

const strayMarkup = (text: string, markup: boolean) => markup && !values && strayBracket(text);

function judgeReached(node: Ast, markup: boolean, into: Reach, scopes: Set<string>[]): void {
  const text = foldText(node, scopes);
  if (text === null) pin(into, markup ? MARKUP_REACHED : VALUE_REACHED, node);
  else if (strayMarkup(text, markup)) pieceInto(text, into);
}

function reachedForms(node: Ast, into: Reach, scopes: Set<string>[]): void {
  const markup = pageMakers.markup.reached.has(node);
  if (markup || pageMakers.values.reached.has(node)) judgeReached(node, markup, into, scopes);
}

const isStatement = (node: Ast) =>
  /(Statement|Declaration)$/.test(node.type) && node.type !== "BlockStatement";

function scriptWalk(node: Ast, scopes: Set<string>[], into: Reach): void {
  const own = scopeOf(node);
  const inner = own ? [...scopes, own] : scopes;
  const outer = statement;
  if (isStatement(node)) statement = node;
  reachedForms(node, into, inner);
  const except = (HANDLERS[node.type] ?? walkAll)(node, into, inner);
  if (except)
    for (const child of childrenOf(node, except))
      scriptWalk(child, scopeFor(node, child, scopes, inner), into);
  statement = outer;
}

/** The script's tree in the goal a browser runs it in, with its comments, or null when it does not parse there. */
export function scriptTree(code: string, goal: "script" | "module"): Ast | null {
  const comments: string[] = [];
  const tokens: Token[] = [];
  try {
    const tree = parse(code, {
      ecmaVersion: "latest",
      allowReturnOutsideFunction: true,
      allowHashBang: true,
      sourceType: goal,
      onComment: (_block, text) => void comments.push(text),
      onToken: tokens,
    }) as unknown as Ast;
    return Object.assign(tree, { comments, twoWays: readsTwoWays(tokens) });
  } catch {
    return null;
  }
}

function classicForms(tree: Ast, into: Reach): void {
  const lexical = lexicalIn(tree.body as unknown[]);
  const vars = [...varsIn(tree, new Set(), sloppyScript(tree))].filter(
    (name) => !lexical.includes(name),
  );
  for (const name of vars) bump(into.forms, `a var at a script's top level ("${name}")`);
  for (const name of [...lexical, ...vars])
    if (windowName(name)) bump(into.forms, `the global "${name}" declared`);
}

const commentsOf = (tree: Ast) => (tree.comments as string[] | undefined) ?? [];

export function scriptReach(
  tree: Ast,
  code: string,
  into: Reach,
  makers: Makers = makersOf([tree]),
  bindings: Bindings = pageBindingsOf([tree]),
): void {
  source = code;
  statement = null;
  pageMakers = makers;
  textIntoScript(tree);
  pageBindings = bindings;
  values = (tree.body as unknown[]).length === 1 && /^\s*window\.__EFFECT_PARAMS\w*\s*=/.test(code);
  if (makers.tags.opaque.has(tree) || makers.markup.opaque.has(tree)) pin(into, OPAQUE, tree);
  if (makers.tangled.has(tree)) pin(into, TANGLED, tree);
  if (tree.twoWays) pin(into, TWO_WAYS, tree);
  for (const text of commentsOf(tree)) commentInto(text, into);
  if (tree.sourceType !== "module") classicForms(tree, into);
  scriptWalk(tree, [], into);
}

const grown = (
  before: Map<string, number>,
  after: Map<string, number>,
  counts: (key: string) => boolean,
) => [...after].find(([key, count]) => counts(key) && count > (before.get(key) ?? 0))?.[0];

function memberAdded(was: Reach, now: Reach): string | null {
  const denied = grown(was.members, now.members, (m) => MEMBER_DENY.has(m) || handlerName(m));
  if (denied) return `".${denied}" in a script, used more often than the page did`;
  const known = (m: string) => MEMBER_WORDS.has(m) || was.members.has(m) || was.keys.has(m);
  const fresh = grown(was.members, now.members, (m) => !known(m));
  if (fresh) return `".${fresh}" in a script, a member the page's scripts do not use`;
  const global = grown(was.globals, now.globals, (m) => !was.globals.has(m));
  if (global) return `".${global}" read off the window, which the page's scripts do not read there`;
  const key = grown(was.keys, now.keys, (k) => MEMBER_DENY.has(k) || handlerName(k));
  if (key) return `the key "${key}" in a script, used more often than the page did`;
  const attr = grown(was.attrs, now.attrs, (a) => ATTR_DENY.has(a) || a.startsWith("on"));
  if (attr) return `the attribute "${attr}" set from a script`;
  const newAttr = grown(was.attrs, now.attrs, (a) => !ATTR_WORDS.has(a) && !was.attrs.has(a));
  return newAttr
    ? `the attribute "${newAttr}" set from a script, which the page does not set`
    : null;
}

const BOUND = / ⟦[^⟧]*⟧$/;

function formShown(form: string, was: Reach): string {
  const text = form.replace(BOUND, "");
  const rebound = [...was.forms.keys()].some(
    (one) => one !== form && one.replace(BOUND, "") === text,
  );
  return `${text.slice(0, 160)} in a script${rebound ? ", with its names now standing for other values" : ""}`;
}

/** What `now`'s scripts can reach that `was`'s could not, or null. */
export function scriptAdded(was: Reach, now: Reach): string | null {
  const form = grown(was.forms, now.forms, () => true);
  if (form) return formShown(form, was);
  const danger = grown(was.names, now.names, (name) => DANGER.has(name));
  if (danger) return `the name "${danger}" in a script, used more often than the page did`;
  const free = grown(
    was.names,
    now.names,
    (name) => !SAFE_GLOBALS.has(name) && !was.names.has(name),
  );
  if (free)
    return `the name "${free}" in a script, which the page did not use and the edit does not declare`;
  return memberAdded(was, now);
}
