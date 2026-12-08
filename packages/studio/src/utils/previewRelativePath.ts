import { PREVIEW_PATH } from "../player/lib/frameToken";
import { buildProjectApiPath } from "./projectRouting";

/** A media src as its project-relative preview path, or null (other origin, or a ".", ".." or empty segment). */
export function resolvePreviewRelative(
  src: string | undefined,
  pid: string,
  origin: string,
): string | null {
  if (!src) return null;
  try {
    const parsed = new URL(src, origin);
    const studioOrigin = new URL(origin).origin;
    if (studioOrigin === "null" || parsed.origin !== studioOrigin) return null;
    const base = new URL(buildProjectApiPath(pid, `/preview/`), origin).pathname;
    if (!parsed.pathname.startsWith(base)) return null;
    const pathname = parsed.pathname.replace(PREVIEW_PATH, "$1/preview");
    const relative = decodeURIComponent(pathname.slice(base.length));
    const segments = relative.split(/[\\/]/);
    return segments.some((segment) => segment === "" || segment === "." || segment === "..")
      ? null
      : relative;
  } catch {
    return null;
  }
}
