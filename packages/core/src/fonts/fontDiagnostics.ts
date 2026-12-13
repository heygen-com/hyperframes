export type FontDiagPath = "bundled_supplement" | "direct_google";

export interface FontAssetDiag {
  total: number;
  diskCacheHit: number;
  seedCacheHit?: number;
  fetchedOk: number;
  nonOk: Record<string, number>;
  /** Fetches that ended in an error instead of an HTTP response. */
  errored: number;
}

export interface FontAttemptDiag {
  path: FontDiagPath;
  urlSource: "authored" | "default";
  textParam: "present" | "absent";
  cssCache: "hit" | "fresh";
  /** The real HTTP status of the CSS lookup; null when no HTTP response was recorded for that attempt. */
  cssStatus: number | null;
  /** blocksTotal > 0 with regexMatches 0 is a coarse stage: no block had a woff2 url in the expected shape. */
  blocksTotal: number;
  regexMatches: number;
  assets: FontAssetDiag;
}

export interface FontFamilyDiag {
  required: boolean;
  resolved: boolean;
  attempts: FontAttemptDiag[];
}

/** Resolver stage record, in resolver family order. Enums, counts and HTTP statuses only: no names, URLs or text. */
export interface FontDiagnostics {
  families: FontFamilyDiag[];
}

const HEADER_TEXT_LIMIT = 32;
const REFUSAL_KINDS_LIMIT = 4;

const headerText = (headers: Headers, name: string): string =>
  (headers.get(name) ?? "-").replace(/[^A-Za-z0-9._/-]/g, "_").slice(0, HEADER_TEXT_LIMIT) || "-";

export class FontDiagCollector {
  private readonly families: FontFamilyDiag[] = [];
  private current: FontFamilyDiag | undefined;
  private readonly refusals = new Map<string, number>();

  noteRefusal(status: number, headers: Headers): void {
    const kind = `${status}[server:${headerText(headers, "server")},via:${headerText(headers, "via")}]`;
    const known = this.refusals.has(kind) || this.refusals.size < REFUSAL_KINDS_LIMIT;
    const key = known ? kind : "other";
    this.refusals.set(key, (this.refusals.get(key) ?? 0) + 1);
  }

  refusalSummary(): string {
    return [...this.refusals].map(([kind, seen]) => `${kind}x${seen}`).join(";");
  }

  beginFamily(required: boolean): void {
    this.current = { required, resolved: false, attempts: [] };
    this.families.push(this.current);
  }

  endFamily(resolved: boolean): void {
    if (this.current) this.current.resolved = resolved;
    this.current = undefined;
  }

  startAttempt(
    path: FontDiagPath,
    urlSource: FontAttemptDiag["urlSource"],
    textParam: FontAttemptDiag["textParam"],
  ): FontAttemptDiag {
    const attempt: FontAttemptDiag = {
      path,
      urlSource,
      textParam,
      cssCache: "fresh",
      cssStatus: null,
      blocksTotal: 0,
      regexMatches: 0,
      assets: { total: 0, diskCacheHit: 0, fetchedOk: 0, nonOk: {}, errored: 0 },
    };
    this.current?.attempts.push(attempt);
    return attempt;
  }

  snapshot(): FontDiagnostics {
    return { families: this.families };
  }
}

const usableFiles = (attempt: FontAttemptDiag): number =>
  attempt.assets.diskCacheHit + attempt.assets.fetchedOk;

const lookupFailed = ({ cssStatus }: FontAttemptDiag): boolean =>
  cssStatus === null || cssStatus < 200 || cssStatus >= 300;

const bundledFacesOnly = (family: FontFamilyDiag): boolean => {
  const supplements = family.attempts.filter((attempt) => attempt.path === "bundled_supplement");
  return family.resolved && supplements.length > 0 && !supplements.some(usableFiles);
};

const count = <T>(items: readonly T[], matches: (item: T) => unknown): number =>
  items.filter(matches).length;

const sum = <T>(items: readonly T[], value: (item: T) => number): number =>
  items.reduce((total, item) => total + value(item), 0);

export function summarizeFontDiagnostics(
  { families }: FontDiagnostics,
  mode: "open" | "closed",
  refusals = "",
): string {
  const attempts = families.flatMap((family) => family.attempts);
  const fields: Array<[string, string | number]> = [
    ["mode", mode],
    ["families", families.length],
    ["resolved", count(families, (family) => family.resolved)],
    ["unresolved_required", count(families, (family) => !family.resolved && family.required)],
    ["unresolved_optional", count(families, (family) => !family.resolved && !family.required)],
    ["bundled_faces_only", count(families, bundledFacesOnly)],
    ["css_lookups", attempts.length],
    ["css_cache_hit", count(attempts, (attempt) => attempt.cssCache === "hit")],
    ["css_failed", count(attempts, lookupFailed)],
    ["files", sum(attempts, (attempt) => attempt.assets.total)],
    ["files_cache_hit", sum(attempts, (attempt) => attempt.assets.diskCacheHit)],
    ["files_fetched", sum(attempts, (attempt) => attempt.assets.fetchedOk)],
    [
      "files_failed",
      sum(attempts, (attempt) => sum(Object.values(attempt.assets.nonOk), (failed) => failed)),
    ],
    ["files_errored", sum(attempts, (attempt) => attempt.assets.errored)],
  ];
  const seedHits = sum(attempts, (attempt) => attempt.assets.seedCacheHit ?? 0);
  if (seedHits > 0) fields.push(["files_seed_hit", seedHits]);
  if (refusals) fields.push(["refused", refusals]);
  return fields.map(([name, value]) => `${name}=${value}`).join(" ");
}
