import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { realFileBelow } from "./fileBelow.js";
import { Refused } from "./refused.js";

const FONT_NAME = /^[^\\/:]+\.(?:woff2?|ttf|otf)$/i;
const MOST_FONT_BYTES = 32 * 1024 * 1024;

export const isFontName = (name: string): boolean => FONT_NAME.test(name) && name.trim() === name;

/** A plain font file name as a regular file of a font's size in `folder`, links followed; else refused. */
export function fontIn(folder: string, name: string): string {
  const file = isFontName(name) ? realFileBelow(folder, name) : null;
  const kind = file ? statSync(file, { throwIfNoEntry: false }) : undefined;
  if (!file || !kind?.isFile() || kind.size > MOST_FONT_BYTES)
    throw new Refused(`${JSON.stringify(name)} is not a font file in ${folder}.`);
  return file;
}

export async function fontUrls(
  names: string[],
  fileOf: (name: string) => string,
): Promise<Map<string, string>> {
  const files = names.map((name) => [name, fileOf(name)] as const);
  return new Map(
    await Promise.all(
      files.map(
        async ([name, file]) =>
          [name, `data:font/woff2;base64,${(await readFile(file)).toString("base64")}`] as const,
      ),
    ),
  );
}
