import { stat } from "node:fs/promises";

// A preview page keeps a copy's address, stamped (hf-rev) with the file its page was built from, until the page
// reloads. Once the file is rewritten, that address is answered with the copy the page was given, never with the new
// file's copy, which a playing <video> would get as "being made" (an opaque frame's <video> then fails outright).

interface Given {
  rev: string;
  path: string;
  contentType: string;
}

// ponytail: one copy per address, the newest 256 addresses; an address's next page replaces its entry.
const MAX_ADDRESSES = 256;
const given = new Map<string, Given>();

/** One copy's address: the file, the copy it asked for and the box it asked it in. */
export const copyAddress = (
  file: string,
  variant: string,
  box: string | undefined,
  light: boolean,
) => [file, variant, box ?? "", light ? "light" : ""].join("\0");

/** Remembers the copy served under `address` for a page built from the file stamped `rev`. */
export function rememberGivenCopy(address: string, copy: Given): void {
  given.delete(address);
  given.set(address, copy);
  if (given.size > MAX_ADDRESSES) given.delete(given.keys().next().value!);
}

/** The copy a page built from the file stamped `rev` was given under `address`, while its file is still there. */
export async function givenCopy(address: string, rev: string): Promise<Given | null> {
  const copy = given.get(address);
  if (copy?.rev !== rev) return null;
  // expected: a copy the cache cleanup removed is no longer given
  if ((await stat(copy.path).catch(() => null))?.isFile()) return copy;
  if (given.get(address) === copy) given.delete(address);
  return null;
}
