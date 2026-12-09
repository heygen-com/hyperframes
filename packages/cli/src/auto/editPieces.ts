// Markup a script puts together at run time is made of pieces: a tag left open in one string and closed by another, or
// a handler name that a later piece gives a value. A piece is judged on its own text, whatever it is joined with.
export const words = (text: string) => new Set(text.split(" "));
const EVENTS = words(
  "abort afterprint animationcancel animationend animationiteration animationstart auxclick beforecopy beforecut " +
    "beforeinput beforematch beforepaste beforeprint beforetoggle beforeunload begin blur cancel canplay " +
    "canplaythrough change click close contentvisibilityautostatechange contextlost contextmenu contextrestored " +
    "copy cuechange cut dblclick drag dragend dragenter dragexit dragleave dragover dragstart drop durationchange " +
    "emptied end ended error focus focusin focusout formdata fullscreenchange fullscreenerror gotpointercapture " +
    "hashchange input invalid keydown keypress keyup languagechange load loadeddata loadedmetadata loadend " +
    "loadstart lostpointercapture message messageerror mousedown mouseenter mouseleave mousemove mouseout " +
    "mouseover mouseup mousewheel offline online pagehide pagereveal pageshow pageswap paste pause play playing " +
    "pointercancel pointerdown pointerenter pointerleave pointermove pointerout pointerover pointerrawupdate " +
    "pointerup popstate progress ratechange rejectionhandled repeat reset resize scroll scrollend " +
    "scrollsnapchange scrollsnapchanging search seeked seeking select selectionchange " +
    "selectstart show slotchange stalled storage submit suspend timeupdate toggle touchcancel touchend touchmove " +
    "touchstart transitioncancel transitionend transitionrun transitionstart unhandledrejection unload " +
    "volumechange waiting webkitanimationend webkitanimationiteration webkitanimationstart webkittransitionend " +
    "wheel zoom",
);
export const NOT_HANDLERS = words(
  "one ones once only onto online onset onsets onward onwards ongoing onion onions",
);
const COMPLETE_TAG = /<[a-z!?/][^<>]*>/gi;
const OPEN_TAG = /<[a-z!?/][^<>]*$/i;
const NAMED = /(?:^|[^\w$-])(on[a-z]+)(\s*=)?/gi;
const SRCDOC = /(?:^|[^\w$-])srcdoc\b/i;

export const eventAttribute = (name: string): boolean =>
  name.startsWith("on") && EVENTS.has(name.slice(2));

const handlerIn = (text: string) =>
  [...text.matchAll(NAMED)].some(([, name = "", set]) => {
    const lower = name.toLowerCase();
    return set ? !NOT_HANDLERS.has(lower) : eventAttribute(lower);
  });

const outsideTags = (text: string) => text.replace(COMPLETE_TAG, " ");

export const strayBracket = (text: string): boolean => /[<>]/.test(outsideTags(text));

export const textPiece = (text: string): boolean =>
  OPEN_TAG.test(outsideTags(text)) || handlerIn(text) || SRCDOC.test(text);

// An `=` after an operator (gsap's "+=1") or inside a selector's brackets ('[data-x="1"]') names no attribute.
const SETS = /(?:^|[^+\-*/%])=/;
const SELECTOR = /\[[^[\]<>]*\]/g;

export const scriptPiece = (text: string): boolean =>
  textPiece(text) || SETS.test(outsideTags(text).replace(SELECTOR, " "));
