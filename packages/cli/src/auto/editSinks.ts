// Where a script's values end up as an address, a style or text: a property or attribute that names a file, a style
// property that can load one, text a node shows, an argument a library is given. The page's own scripts write these, so
// an edit may change only the words, numbers and on-origin addresses written out in what reaches them.
import { words } from "./editPieces.js";
import { type Ast, type Call, isAst, isFunctionNode, nameOf, patternLeaves } from "./editScope.js";

// Members the check knows: one used more often is not new, and a call to one is not a call into a library.
export const MEMBER_WORDS = words(
  "to from fromTo set timeline add addLabel call play pause resume seek progress totalProgress duration " +
    "totalDuration delay repeat repeatDelay yoyo kill restart reverse reversed time totalTime timeScale then " +
    "getById getProperty quickSetter quickTo utils toArray clamp mapRange interpolate random snap wrap " +
    "wrapYoyo distribute normalize registerPlugin context revert isActive invalidate vars targets labels " +
    "querySelector querySelectorAll getElementById getElementsByClassName getElementsByTagName closest matches " +
    "children firstElementChild lastElementChild nextElementSibling previousElementSibling parentElement " +
    "parentNode body documentElement classList className id dataset style textContent innerText " +
    "getBoundingClientRect offsetWidth offsetHeight offsetLeft offsetTop clientWidth clientHeight scrollWidth " +
    "scrollHeight getComputedStyle getTotalLength getPointAtLength getBBox appendChild append prepend after " +
    "before remove removeChild replaceChildren insertBefore createElement createElementNS createTextNode toggle " +
    "contains length push pop shift unshift map filter forEach reduce find findIndex some every includes indexOf " +
    "lastIndexOf join split slice splice concat sort flat flatMap fill keys values entries at trim toUpperCase " +
    "toLowerCase padStart padEnd startsWith endsWith charAt repeat replace replaceAll match test toFixed " +
    "toString min max round floor ceil abs sqrt pow sin cos tan atan2 PI sign hypot trunc now opacity " +
    "transform transformOrigin display visibility color backgroundColor borderColor fontSize fontWeight " +
    "fontFamily lineHeight letterSpacing textAlign left top right bottom width height zIndex margin padding " +
    "borderRadius borderWidth boxShadow textShadow whiteSpace overflow position inset gap innerWidth innerHeight",
);

const TWEENS = words("to from fromTo set timeline");

/** Properties whose value names a file: what is written there, and what the element written to is, are followed. */
const ADDRESS_PROPS = words(
  "src href srcset imageSrcset poster action formAction background lowsrc dynsrc codeBase cite longDesc " +
    "manifest useMap icon ping archive baseVal cssText style",
);

/** Properties that set the text a node shows, which a style element reads as its sheet. */
const TEXT_PROPS = words("textContent innerText outerText nodeValue data text");

const QUIET_ATTRS = words(
  "class id x y x1 y1 x2 y2 cx cy r rx ry fx fy d points width height viewbox opacity fill-opacity " +
    "stroke-opacity stroke-width stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin " +
    "stroke-miterlimit transform offset stop-color stop-opacity font-size font-weight font-family text-anchor " +
    "dominant-baseline dx dy rotate textlength startoffset pathlength preserveaspectratio gradienttransform " +
    "gradientunits spreadmethod patternunits patterntransform role title alt lang dir tabindex hidden " +
    "draggable visibility display color",
);

const quietAttr = (name: string): boolean => {
  const lower = name.toLowerCase();
  return QUIET_ATTRS.has(lower) || /^(data|aria)-[\w-]+$/.test(lower);
};

// Style properties that take no url(), as one word in lower case: every other property may load a file.
const QUIET_CSS = words(
  "opacity visibility display position zindex overflow overflowx overflowy top right bottom left inset width " +
    "height minwidth minheight maxwidth maxheight margin margintop marginright marginbottom marginleft padding " +
    "paddingtop paddingright paddingbottom paddingleft gap rowgap columngap flex flexgrow flexshrink flexbasis " +
    "flexdirection flexwrap order alignitems alignself aligncontent justifycontent justifyitems justifyself " +
    "placeitems placecontent placeself gridtemplatecolumns gridtemplaterows gridcolumn gridrow gridarea " +
    "gridautoflow color backgroundcolor bordercolor bordertopcolor borderrightcolor borderbottomcolor " +
    "borderleftcolor outlinecolor textdecorationcolor caretcolor accentcolor columnrulecolor backgroundposition " +
    "backgroundpositionx backgroundpositiony backgroundsize backgroundrepeat backgroundclip backgroundorigin " +
    "backgroundblendmode border borderwidth borderstyle bordertop borderright borderbottom borderleft " +
    "borderradius bordertopleftradius bordertoprightradius borderbottomleftradius borderbottomrightradius " +
    "outline outlinewidth outlinestyle outlineoffset boxshadow textshadow boxsizing font fontsize fontweight " +
    "fontfamily fontstyle fontvariant fontstretch fontvariationsettings fontfeaturesettings lineheight " +
    "letterspacing wordspacing textalign texttransform textindent textdecoration textdecorationline " +
    "textdecorationstyle textdecorationthickness textunderlineoffset whitespace wordbreak overflowwrap " +
    "textoverflow verticalalign direction writingmode transform transformorigin transformstyle perspective " +
    "perspectiveorigin backfacevisibility translate rotate scale x y z xpercent ypercent rotation rotationx " +
    "rotationy rotationz rotatex rotatey rotatez scalex scaley scalez skew skewx skewy svgorigin smoothorigin " +
    "force3d transformperspective autoalpha mixblendmode isolation objectfit objectposition pointerevents " +
    "userselect willchange fillopacity strokeopacity strokewidth strokedasharray strokedashoffset strokelinecap " +
    "strokelinejoin strokemiterlimit stopcolor stopopacity floodcolor floodopacity lightingcolor transition " +
    "transitionproperty transitionduration transitiondelay transitiontimingfunction aspectratio columns " +
    "columncount columnwidth clip",
);

/** A style property as one lower-case word without its vendor prefix, however it is spelled. */
export const cssWord = (name: string): string =>
  name
    .replace(/^-(webkit|moz|ms|o)-/i, "")
    .replace(/^([Ww]ebkit|[Mm]oz|ms|O)(?=[A-Z])/, "")
    .replaceAll("-", "")
    .toLowerCase();

export const quietCss = (name: string): boolean =>
  !name.startsWith("--") && QUIET_CSS.has(cssWord(name));

/** A tween's own keys, which gsap reads itself and never sets on its target. */
const TWEEN_KEYS = words(
  "duration delay ease repeat repeatDelay repeatRefresh yoyo yoyoEase stagger overwrite immediateRender paused " +
    "reversed runBackwards lazy id callbackScope inherit onStart onComplete onUpdate onRepeat onReverseComplete " +
    "onInterrupt onStartParams onCompleteParams onUpdateParams onRepeatParams onReverseCompleteParams " +
    "smoothChildTiming autoRemoveChildren modifiers snap motionPath scrollTrigger clearProps attr easeEach data parent " +
    "stringFilter autoRevert easeReverse",
);

export const gsapKey = (name: string): boolean => TWEEN_KEYS.has(name);

const TWEEN_NESTED = words("css startAt defaults keyframes");

/** A key whose value is itself a list of a tween's properties: its css, its start, or one of its keyframes. */
export const nestedKey = (name: string): boolean =>
  TWEEN_NESTED.has(name) || /^\d+(\.\d+)?%$/.test(name);

const FRAME_OWN = words("ease easeEach");

const listed = (value: unknown) => isAst(value) && value.type === "ArrayExpression";

export const holdsTweenVars = (name: string, value: unknown, frames: boolean): boolean =>
  frames ? name !== "" && !FRAME_OWN.has(name) && !listed(value) : nestedKey(name);

export const framesWithin = (name: string, frames: boolean): boolean =>
  !frames && name === "keyframes";

export const styleSink = (name: string): boolean => !TWEEN_KEYS.has(name) && !quietCss(name);

/** Methods that never load what they are given: drawing on a canvas, formatting a number, reading an attribute. */
const QUIET_METHODS = words(
  "fillText strokeText measureText fillRect strokeRect clearRect rect roundRect beginPath closePath moveTo " +
    "lineTo arc arcTo ellipse bezierCurveTo quadraticCurveTo stroke clip save restore translate rotate scale " +
    "setTransform resetTransform setLineDash createLinearGradient createRadialGradient createConicGradient " +
    "addColorStop getContext getImageData putImageData createImageData getAttribute hasAttribute removeAttribute addEventListener removeEventListener " +
    "toLocaleString toLocaleDateString toLocaleTimeString toPrecision localeCompare lookAt",
);

/** Globals whose methods and constructors take values, not addresses. */
const QUIET_CALLS = words(
  "Math Number String Boolean Array JSON Date Object Symbol console gsap parseFloat parseInt isNaN isFinite " +
    "requestAnimationFrame cancelAnimationFrame Set Map WeakMap WeakSet Promise Error Float32Array Float64Array " +
    "Int8Array Int16Array Int32Array Uint8Array Uint8ClampedArray Uint16Array Uint32Array ArrayBuffer DataView",
);

/** What a statement hands to a sink: values judged where they are written, and elements followed to where they are
 * found, so a changed lookup counts as a new sink. */
export interface Sunk {
  values: unknown[];
  receivers: unknown[];
}

const styleOf = (member: unknown) =>
  isAst(member) && member.type === "MemberExpression" && nameOf(member.property) === "style";

const valueProp = (leaf: Ast, name: string) =>
  ADDRESS_PROPS.has(name) || TEXT_PROPS.has(name) || (styleOf(leaf.object) && !quietCss(name));

function memberSink(leaf: Ast, value: unknown, into: Sunk): void {
  const name = leaf.type === "MemberExpression" && !leaf.computed ? nameOf(leaf.property) : null;
  if (name && ADDRESS_PROPS.has(name)) into.receivers.push(leaf.object);
  if (name && valueProp(leaf, name)) into.values.push(value);
}

export function writeSinks(target: unknown, value: unknown): Sunk {
  const into: Sunk = { values: [], receivers: [] };
  for (const leaf of patternLeaves(target)) memberSink(leaf, value, into);
  return into;
}

const argsOf = (call: Call, raw: unknown[]) => (call.unknown ? raw : call.args);

const literalText = (node: unknown) =>
  isAst(node) && node.type === "Literal" && typeof node.value === "string" ? node.value : null;

/** The index of the value each setter is given, after the name it sets. */
const SETTERS = new Map([
  ["setAttribute", 1],
  ["setAttributeNS", 2],
  ["setProperty", 1],
]);

function quietSetter(call: Call, at: number): boolean {
  const name = call.unknown ? null : literalText(call.args[at - 1]);
  if (name === null) return false;
  return call.name === "setProperty" ? quietCss(name) : quietAttr(name);
}

function setterSink(call: Call, raw: unknown[], into: Sunk): boolean {
  const at = SETTERS.get(call.name);
  if (at === undefined) return false;
  if (quietSetter(call, at)) return true;
  into.values.push(...(call.unknown ? raw : [call.args[at]]));
  into.receivers.push(call.callee.object);
  return true;
}

const keyOf = (one: Ast) => (one.type === "Property" && !one.computed ? nameOf(one.key) : null);

function entrySinks(one: Ast, into: Sunk, frames: boolean): void {
  const name = keyOf(one);
  if (name === null) into.values.push(one.type === "Property" ? one.value : one);
  else if (holdsTweenVars(name, one.value, frames))
    nestedSinks(one.value, into, framesWithin(name, frames));
  else if (name === "attr" || styleSink(name)) into.values.push(one.value);
}

function varsSinks(vars: Ast, into: Sunk, frames = false): void {
  for (const one of vars.properties as Ast[]) entrySinks(one, into, frames);
}

const NESTED: Record<string, (node: Ast, into: Sunk, frames: boolean) => void> = {
  ObjectExpression: varsSinks,
  ArrayExpression: (node, into) => {
    for (const one of node.elements as unknown[]) nestedSinks(one, into, false);
  },
};

function nestedSinks(value: unknown, into: Sunk, frames: boolean): void {
  if (!isAst(value)) return;
  const nested = NESTED[value.type];
  if (nested) nested(value, into, frames);
  else into.values.push(value);
}

const rootOf = (node: Ast): Ast =>
  node.type === "MemberExpression" && isAst(node.object) ? rootOf(node.object) : node;

const quietRoot = (callee: Ast) => {
  const root = rootOf(callee);
  return root.type === "Identifier" && QUIET_CALLS.has(String(root.name));
};

const knownMethod = (name: string) => MEMBER_WORDS.has(name) || QUIET_METHODS.has(name);

const OUTSIDE: Record<string, (call: Call) => boolean> = {
  Identifier: (call) => !QUIET_CALLS.has(call.name),
  MemberExpression: (call) =>
    !call.callee.computed && !knownMethod(call.name) && !quietRoot(call.callee),
};

/** Whether a call goes into code the page does not show: a method the check does not know, off anything but a known
 * global, or a global function that is not one of them. */
export const outside = (call: Call): boolean => OUTSIDE[call.callee.type]?.(call) ?? false;

export const tweenObjects = (call: Call): Ast[] =>
  (TWEENS.has(call.name) ? call.args : []).filter(
    (one): one is Ast => isAst(one) && one.type === "ObjectExpression",
  );

const notFunction = (node: unknown) => !isAst(node) || !isFunctionNode(node);

/** What a call hands to a sink: an attribute or a style property that can name a file, a tween's style properties, or
 * any argument of a call into code the page does not show (`library`). */
export function callSinks(call: Call, raw: unknown[], library: boolean): Sunk {
  const into: Sunk = { values: [], receivers: [] };
  if (setterSink(call, raw, into)) return into;
  for (const vars of tweenObjects(call)) varsSinks(vars, into);
  if (library) into.values.push(...argsOf(call, raw).filter(notFunction));
  return into;
}
