import { STUDIO_KEY_PARAM } from "@hyperframes/core/preview-proof";

/** The request's query for an address the server builds from it, without the Studio link code. */
export function searchWithoutStudioKey(url: URL): string {
  if (!url.searchParams.has(STUDIO_KEY_PARAM)) return url.search;
  const copy = new URL(url);
  copy.searchParams.delete(STUDIO_KEY_PARAM);
  return copy.search;
}
