const texts = (value: unknown, out: string[] = []): string[] => {
  if (typeof value === "string") out.push(value.trim());
  else if (Array.isArray(value)) for (const one of value) texts(one, out);
  else if (value && typeof value === "object")
    for (const one of Object.values(value)) texts(one, out);
  return out;
};
// ponytail: only photos and clips count; a .png is as often a texture as a photo, so it is let through.
const PHOTO = /\.(jpe?g|webp|mp4|webm|mov)$/i;

/** Why values still show the creator's sample words (one word is let through) or photos; null when all are this clip's. */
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
