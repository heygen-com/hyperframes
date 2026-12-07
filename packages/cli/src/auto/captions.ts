// The captions: every word once, in groups of a few, key words big on a line of their own, in the video's style, one
// layer over the whole clip and off the effects that fill the frame with words.
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { type JsonObject, numberText, objectOf, round } from "./json.js";
import { fontFormat } from "./brand.js";
import type { Style } from "./plan.js";
import { shown, type Word } from "./words.js";

const GROUP_WORDS = 5;
const GROUP_LETTERS = 26;
const PAUSE = 0.5;
const JOIN = 0.7;
const HELD = 0.3;
const ROOM = 0.86;
const BAND = 0.075;
const TITLE_ROOM = 0.17;

const middle = (word: Word) => (word.start + word.end) / 2;

/** Where the captions' middle is, as a part of the frame's height: under the chin, clear of the edge. */
export function captionY(chin: number, clip: { width: number; height: number }): number {
  return clip.height >= clip.width
    ? round(Math.min(0.8, Math.max(0.56, chin + 0.12)))
    : round(Math.min(0.87, Math.max(0.8, chin + 0.12)));
}

export const bandOf = (y: number): [number, number] => [round(y - BAND), round(y + BAND)];

/** Where a treatment hangs: the chin, and a line above the hair or, with no room there, under the words. */
export function captionPlace(
  box: number[] | null,
  clip: { width: number; height: number },
): { chin: number; y: number } {
  if (!box) return { chin: 0.5, y: 0.75 };
  const tall = (1080 * clip.height) / Math.min(clip.width, clip.height);
  const [, top = 0, , chin = 0] = box;
  return {
    chin,
    y: top >= TITLE_ROOM ? round(top - 0.015) : round(Math.min(0.9, chin + 480 / tall)),
  };
}

export interface CaptionGroup extends JsonObject {
  start: number;
  end: number;
  y: number;
  lines: { key: boolean; words: { text: string; start: number }[]; size: number }[];
}

/** Every word once, in groups of a few: key words on a line of their own, the rest small. `bare` are spans the captions
 * leave alone; `chinAt` gives the chin in a group's seconds. */
export function captionGroups(
  words: Word[],
  key: number[][],
  bare: [number, number][],
  clip: { width: number; height: number; seconds: number },
  style: Style,
  chinAt: (from: number, to: number) => number,
): CaptionGroup[] {
  const keyAt = new Map<number, [number, number]>();
  for (const [from = 0, to = 0] of key)
    for (let k = from; k <= to; k += 1) keyAt.set(k, [from, to]);
  const bareAt = (t: number) => bare.find(([from, to]) => t >= from && t < to);
  const groupsOfWords: number[][] = [];
  // fallow-ignore-next-line complexity
  words.forEach((word, k) => {
    if (bareAt(middle(word))) return;
    const last = groupsOfWords.at(-1);
    const before = last?.at(-1);
    const beforeText = before === undefined ? "" : words[before]!.text.trim();
    const ended =
      before === undefined ||
      before !== k - 1 ||
      word.start - words[before]!.end >= PAUSE ||
      /[.?!…]["”’]?$/.test(beforeText) ||
      (/[,;:]$/.test(beforeText) && (last?.length ?? 0) >= 3);
    const opensAt = keyAt.get(k)?.[0];
    if (ended && opensAt !== undefined && opensAt < k && before === k - 1) last!.push(k);
    else if (ended) groupsOfWords.push([k]);
    else last!.push(k);
  });
  const letters = (some: number[]) => some.reduce((sum, k) => sum + words[k]!.text.length + 1, 0);
  const groups = groupsOfWords.flatMap((some) => {
    const parts = Math.max(
      Math.ceil(some.length / GROUP_WORDS),
      Math.ceil(letters(some) / GROUP_LETTERS),
    );
    const out: number[][] = [[]];
    for (const k of some) {
      const inRun = keyAt.has(k) && keyAt.get(k)![0] < k;
      const left = out.slice(0, -1).flat().length;
      const current = out.at(-1)!;
      if (
        out.length < parts &&
        current.length &&
        !inRun &&
        letters(some.slice(0, left + current.length)) + (words[k]!.text.length + 1) / 2 >=
          (letters(some) / parts) * out.length
      )
        out.push([]);
      out.at(-1)!.push(k);
    }
    return out;
  });
  // fallow-ignore-next-line complexity
  return groups.map((some, n) => {
    const first = words[some[0]!]!;
    const last = words[some.at(-1)!]!;
    const nextGroup = groups[n + 1];
    const next = nextGroup ? words[nextGroup[0]!] : undefined;
    const stop =
      bare
        .map(([from]) => from)
        .filter((t) => t > middle(last))
        .sort((a, b) => a - b)[0] ?? clip.seconds;
    const open = Math.max(
      first.start,
      bare
        .map(([, to]) => to)
        .filter((t) => t <= middle(first))
        .sort((a, b) => b - a)[0] ?? 0,
    );
    const end = Math.min(
      stop,
      clip.seconds,
      next && next.start - last.end <= JOIN ? next.start : last.end + HELD,
    );
    const lines: CaptionGroup["lines"] = [];
    for (const k of some) {
      const isKey = keyAt.has(k);
      if (!lines.length || lines.at(-1)!.key !== isKey)
        lines.push({ key: isKey, words: [], size: 0 });
      lines
        .at(-1)!
        .words.push({ text: shown(words[k]!.text), start: round(Math.max(open, words[k]!.start)) });
    }
    for (const line of lines) {
      const look = objectOf(style.captions[line.key ? "key" : "lead"]);
      const size = Number(look.size);
      const longest = line.key ? line.words.map((w) => w.text).join(" ").length : 0;
      const width = (1080 * clip.width) / Math.min(clip.width, clip.height);
      line.size = Math.round(
        Math.min(size, longest ? (width * ROOM) / (longest * Number(look.wide)) : size),
      );
    }
    return {
      start: round(open),
      end: round(Math.max(end, open + 0.1)),
      y: captionY(chinAt(open, end), clip),
      lines,
    };
  });
}

/** The captions' template with this style's fonts in it. */
export const facesIn = (template: string, style: Style): string =>
  template.replace(
    "/*FACES*/",
    style.faces
      .map(
        ([family, weight, kind, file]) =>
          `@font-face { font-family: "${family}"; font-style: ${kind}; font-weight: ${weight}; src: url("fonts/${file}") format("${fontFormat(file)}"); font-display: block; }`,
      )
      .join("\n    "),
  );

/** Where an effect's folder keeps the style's font files. */
export const STYLE_FONTS = "style-fonts";

/** The style's heading and body fonts as an effect page's own: every face the styles ship for each family, its file
 * in STYLE_FONTS. The plan sets these fonts on every effect, and a template ships only its own. */
export function styleFaces(
  style: Style,
  styles: Style[],
  brandFamilies: Set<string>,
): { css: string; files: string[] } {
  const faces = new Map(
    styles
      .flatMap((one) => one.faces)
      .filter(([family]) => style.fonts.includes(family) && !brandFamilies.has(family))
      .map((face) => [face[3], face] as const),
  );
  return {
    css: [...faces.values()]
      .map(
        ([family, weight, kind, file]) =>
          `@font-face { font-family: "${family}"; font-style: ${kind}; font-weight: ${weight}; src: url("${STYLE_FONTS}/${file}") format("${fontFormat(file)}"); font-display: block; }`,
      )
      .join("\n"),
    files: [...faces.keys()],
  };
}

export const looksOf = (style: Style): JsonObject =>
  Object.fromEntries(
    Object.entries(style.captions).map(([name, look]) => [
      name,
      { ...look, colour: style.colours[String(look.colour ?? "words")] ?? null },
    ]),
  );

/** A caption template as one layer over the whole clip: without its footage, its values and fonts written in. */
export function captionPage(
  template: string,
  id: string,
  params: JsonObject,
  clip: { width: number; height: number; seconds: number },
  font: (name: string) => string,
): string {
  const { document } = parseHTML(template);
  const bare = (tag: string) =>
    [...document.querySelectorAll(tag)]
      .filter((one) => one.attributes.length === 0)
      .map((one) => one.textContent ?? "");
  const style = bare("style").join("\n");
  const script = bare("script").at(-1) ?? "";
  const values = JSON.stringify(params).replace(/</g, "\\u003c");
  return `<!doctype html>
<html>
  <head><meta charset="UTF-8" /></head>
  <body>
    <template>
      <style>${style.replace(/url\("fonts\/([^"]+)"\)/g, (_, name: string) => `url("${font(name)}")`)}</style>
      <div id="${id}-root" data-composition-id="${id}" data-start="0" data-duration="${numberText(clip.seconds)}" data-width="${clip.width}" data-height="${clip.height}" style="position: absolute; inset: 0">
        <div id="${id}-layer"></div>
      </div>
      <script>${script.replace("window.__EFFECT_PARAMS || {}", () => values).replace('__timelines["main"]', `__timelines["${id}"]`)}</script>
    </template>
  </body>
</html>
`;
}
