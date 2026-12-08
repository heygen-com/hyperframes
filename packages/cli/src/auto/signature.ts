// A channel component is used as it was reversed: an edit may change its words, numbers, colours and where it sits,
// never the look that makes it that creator's (its font, the size of its type and boxes, its motion, its blur and glow).
const LOCKED = new Set(
  [
    "font",
    "font-family",
    "font-size",
    "font-weight",
    "font-style",
    "letter-spacing",
    "line-height",
    "text-transform",
    "width",
    "height",
    "border-radius",
    "filter",
    "backdrop-filter",
    "animation",
    "transition",
    "ease",
    "duration",
    "stagger",
  ].flatMap((name) => [name, name.replace(/-(\w)/g, (_, c: string) => c.toUpperCase())]),
);
const COLOUR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\([^)]*\)/gi;
const DECLARATION = /([a-zA-Z-]+)\s*:\s*([^;,}\n]+)/g;

/** Each locked property's values in the text, colours taken out (a colour may change, the shape around it may not). */
function lockedValues(text: string): string[] {
  const found: string[] = [];
  for (const [, name, value] of text.matchAll(DECLARATION))
    if (name && LOCKED.has(name))
      found.push(`${name}:${(value ?? "").replace(COLOUR, "C").replace(/\s+/g, " ").trim()}`);
  return found.sort();
}

/** Why an edit breaks the component's signature, or null when it changes only what is free. */
export function signatureTouched(edit: { old: string; new: string }): string | null {
  const [before, after] = [lockedValues(edit.old), lockedValues(edit.new)];
  if (before.join("\n") === after.join("\n")) return null;
  const changed =
    after.find((one) => !before.includes(one)) ?? before.find((one) => !after.includes(one));
  return `this edit changes the component's look (${changed}): only its words, numbers, colours and position may change; keep its font, type size, boxes, motion, blur and glow as they are`;
}
