export const PAGE_DESTS: readonly string[];
export function pageLoadFromAnotherOrigin(
  headers: {
    fetchSite?: string;
    fetchDest?: string;
    host?: string;
    origin?: string;
    referer?: string;
  },
  pageDests?: readonly string[],
): "serve" | "refuse" | "refuse-if-page";
export function isPageType(contentType: string | null | undefined): boolean;
