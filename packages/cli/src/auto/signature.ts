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

const texts = (value: unknown, out: string[] = []): string[] => {
  if (typeof value === "string") out.push(value.trim());
  else if (Array.isArray(value)) for (const one of value) texts(one, out);
  else if (value && typeof value === "object")
    for (const one of Object.values(value)) texts(one, out);
  return out;
};
// ponytail: only photos and clips count; a .png is as often a texture as a photo, so it is let through.
const PHOTO = /\.(jpe?g|webp|mp4|webm|mov)$/i;

/** Why values still show the original creator's sample words or photos, or null when they are all this clip's own. A
 * sample of one word is let through, as often a button's own ("Follow") as a sample. */
export function samplesKept(
  params: unknown,
  defaults: unknown,
  pictures: string[],
  made: (file: string) => boolean,
): string | null {
  const given = texts(params);
  const samples = new Set(texts(defaults).filter((one) => /\s/.test(one) && /\p{L}/u.test(one)));
  const words = given.filter((one) => samples.has(one));
  if (words.length)
    return `these are the template's sample words, about someone else: ${words
      .slice(0, 4)
      .map((one) => `"${one}"`)
      .join(", ")}; say this clip's line in their place`;
  const theirs = pictures.filter(
    (file) => PHOTO.test(file) && !made(file) && given.some((one) => one.endsWith(file)),
  );
  if (theirs.length)
    return `${theirs.join(", ")} still show the original creator's photos: name each in "pictures" to have it made new for this line, or skip the effect`;
  return null;
}
