// The tags of an effect's page, read without a parser: text inside a comment, a script or a style only looks like markup,
// and rewriting it would put values where the page never reads them.

export const ROOT_TAG = /<[^>]*data-composition-id=[^>]*>/;
export const SLOT_TAG = /<[^>]*data-footage-slot="([^"]+)"[^>]*>/;
export const HEAD_TAG = /<head[^>]*>/;
export const TEXT_SLOT_TAG = /<[^>]*data-slot="([^"]+)"[^>]*>/;
// A layer that lasts the whole film: not the root and not footage, with a data-duration.
export const LAYER_TAG =
  /<(?![^>]*data-composition-id)(?![^>]*data-footage-slot)[^>]*\sdata-duration="([^"]*)"[^>]*>/;
export const CLIP_AUDIO_TAG = /<audio\b[^>]*\ssrc="([^"]*)"[^>]*>/;

const TAG = /<[^<>]*>/g;
const HELD_OPEN = /<!--|<(script|style)\b[^<>]*>/gi;
const HELD_CLOSE: Record<string, RegExp> = { script: /<\/script\s*>/gi, style: /<\/style\s*>/gi };

export interface Found {
  start: number;
  end: number;
  text: string;
  /** Capture groups, 1-based as in a RegExp match. */
  [group: number]: string | undefined;
}

/** The spans of the page's comments, scripts and styles. */
// fallow-ignore-next-line complexity
function held(page: string): [number, number][] {
  const out: [number, number][] = [];
  const unclosed = new Set<string>();
  let at = 0;
  for (;;) {
    HELD_OPEN.lastIndex = at;
    const opened = HELD_OPEN.exec(page);
    if (!opened) break;
    const kind = (opened[1] ?? "--").toLowerCase();
    const after = opened.index + opened[0].length;
    let end = -1;
    if (!unclosed.has(kind)) {
      if (kind === "--") {
        const close = page.indexOf("-->", after);
        end = close >= 0 ? close + 3 : -1;
      } else {
        const closing = HELD_CLOSE[kind]!;
        closing.lastIndex = after;
        const found = closing.exec(page);
        end = found ? found.index + found[0].length : -1;
      }
    }
    if (end < 0) {
      unclosed.add(kind);
      at = opened.index + 1;
      continue;
    }
    out.push([opened.index, end]);
    at = end;
  }
  return out;
}

/** The pattern's matches that are tags of the page, not text inside a comment, a script or a style. */
export function* tags(pattern: RegExp, page: string): Generator<Found> {
  const spans = held(page);
  let k = 0;
  let after = 0;
  const anchored = new RegExp(`^(?:${pattern.source})`, pattern.flags.replace("g", ""));
  for (const tag of page.matchAll(TAG)) {
    const start = tag.index;
    while (k < spans.length && spans[k]![1] <= start) k += 1;
    const span = spans[k];
    if (start < after || (span && span[0] <= start)) continue;
    const found = anchored.exec(tag[0]);
    if (!found) continue;
    after = start + found[0].length;
    const out: Found = { start, end: after, text: found[0] };
    found.forEach((group, i) => {
      if (i) out[i] = group;
    });
    yield out;
  }
}

export function retag(pattern: RegExp, change: (found: Found) => string, page: string): string {
  const out: string[] = [];
  let at = 0;
  for (const found of tags(pattern, page)) {
    out.push(page.slice(at, found.start), change(found));
    at = found.end;
  }
  return out.join("") + page.slice(at);
}

/** Python's html.escape: & < > " and ' as entities. */
export const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
