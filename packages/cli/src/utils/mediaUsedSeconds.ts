import { parseHTML } from "@hyperframes/parsers/linkedom";
import { readMediaOffsetSeconds } from "@hyperframes/parsers/media-duration";

const number = (value: string | null | undefined): number | undefined => {
  const parsed = Number(value);
  return value !== null && value !== undefined && value.trim() !== "" && Number.isFinite(parsed)
    ? parsed
    : undefined;
};

/** `clip.mov?x#y`, `./clip.mov` and `/clip.mov` all name the file `/clip.mov`. */
function pathnameOf(src: string): string {
  const bare = src
    .replace(/[?#].*$/, "")
    .replace(/^\.\//, "")
    .replace(/^\/+/, "");
  try {
    return `/${decodeURIComponent(bare)}`;
  } catch {
    return `/${bare}`;
  }
}

function plannedDuration(video: Element): number | undefined {
  for (let node: Element | null = video; node; node = node.parentElement) {
    const duration = number(node.getAttribute("data-duration"));
    if (duration !== undefined) return duration;
  }
  return undefined;
}

/** Where in each file the composition plays, by pathname; a file with any unknown use is left out. */
export function mediaUsedWindows(
  html: string,
): Map<string, { fromSeconds: number; toSeconds: number }> {
  const { document } = parseHTML(html);
  const used = new Map<string, { fromSeconds: number; toSeconds: number }>();
  const whole = new Set<string>();
  for (const element of document.querySelectorAll("[src]")) {
    const pathname = pathnameOf(element.getAttribute("src") ?? "");
    const video = element.tagName === "VIDEO" ? element : null;
    const duration = video ? plannedDuration(video) : undefined;
    if (!video || duration === undefined || video.hasAttribute("loop")) {
      whole.add(pathname);
      continue;
    }
    const rate = Math.max(1, number(video.getAttribute("data-playback-rate")) ?? 1);
    const offset = readMediaOffsetSeconds((name) => video.getAttribute(name));
    const seen = used.get(pathname);
    used.set(pathname, {
      fromSeconds: Math.min(seen?.fromSeconds ?? offset, offset),
      toSeconds: Math.max(seen?.toSeconds ?? 0, offset + duration * rate),
    });
  }
  for (const pathname of whole) used.delete(pathname);
  return used;
}
