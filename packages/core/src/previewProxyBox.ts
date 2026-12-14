/** Query parameter carrying the largest box, in device pixels, a preview shows a proxied video at. */
export const PREVIEW_PROXY_BOX_PARAM = "hf-proxy-box";

export const PREVIEW_ASSET_REVISION_PARAM = "hf-rev";

export function withoutAssetRevision(url: string): string {
  if (!url.includes(`${PREVIEW_ASSET_REVISION_PARAM}=`)) return url;
  const query = url.indexOf("?");
  if (query < 0) return url;
  const hash = url.indexOf("#", query);
  const tail = hash < 0 ? "" : url.slice(hash);
  const kept = url
    .slice(query + 1, hash < 0 ? undefined : hash)
    .split("&")
    .filter((pair) => pair !== "" && pair.split("=")[0] !== PREVIEW_ASSET_REVISION_PARAM);
  return `${url.slice(0, query)}${kept.length > 0 ? `?${kept.join("&")}` : ""}${tail}`;
}

export const PREVIEW_PROXY_LIGHT_PARAM = "hf-proxy-light";

export const PREVIEW_PROXY_RETRY_PARAM = "hf-proxy-retry";

export const PREVIEW_PROXY_STILL_PARAM = "hf-proxy-still";
export const PREVIEW_PROXY_PROGRESS_HEADER = "X-HF-Proxy-Progress";
export const PREVIEW_PROXY_PRIORITY_HEADER = "X-HF-Proxy-Priority";
export const PREVIEW_PROXY_REV_HEADER = "X-HF-Copy-Rev";

export type ProxyPriorityHint = {
  priority?: boolean;
  background?: boolean;
  playing?: boolean;
};

export function formatProxyPriorityHeader({
  priority,
  background,
  playing,
}: ProxyPriorityHint): string | undefined {
  const rank = priority ? "1" : background ? "0" : "";
  if (rank && playing) return `${rank};playing`;
  if (rank) return rank;
  return playing ? "playing" : undefined;
}

export function parseProxyPriorityHeader(raw: string | undefined): ProxyPriorityHint {
  if (!raw) return { priority: false };
  const parts = raw
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  const playing = parts.includes("playing");
  const rank = parts[0];
  if (rank === "0") return playing ? { background: true, playing: true } : { background: true };
  if (rank === "1") return playing ? { priority: true, playing: true } : { priority: true };
  return playing ? { priority: false, playing: true } : { priority: false };
}

export type PreviewProxyBox = { width: number; height: number };

// 256 * 2^(k/4), even: nearby boxes share one cached copy, and a rung overshoots by at most ~19%.
const RUNGS = [
  256, 304, 362, 430, 512, 608, 724, 862, 1024, 1218, 1448, 1722, 2048, 2436, 2896, 3444, 4096,
  4870, 5792, 6888, 8192,
];

function rungAtLeast(pixels: number): number | null {
  if (!(pixels > 0)) return null;
  return RUNGS.find((rung) => rung >= pixels) ?? null;
}

/** Rounds a shown box up to the size ladder; null when it is empty or larger than any rung. */
export function quantizePreviewProxyBox(width: number, height: number): PreviewProxyBox | null {
  const w = rungAtLeast(width);
  const h = rungAtLeast(height);
  return w && h ? { width: w, height: h } : null;
}

export function formatPreviewProxyBox(box: PreviewProxyBox): string {
  return `${box.width}x${box.height}`;
}

/** Accepts only ladder rungs, so a client cannot make one cached copy per pixel. */
export function parsePreviewProxyBox(raw: string): PreviewProxyBox | null {
  const match = /^(\d{3,4})x(\d{3,4})$/.exec(raw);
  if (!match) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return RUNGS.includes(width) && RUNGS.includes(height) ? { width, height } : null;
}

export const PREVIEW_QUALITY_LEVELS = [1, 0.5, 0.25, 0.125] as const;
export type PreviewQuality = (typeof PREVIEW_QUALITY_LEVELS)[number];

export function isPreviewQuality(value: unknown): value is PreviewQuality {
  return PREVIEW_QUALITY_LEVELS.some((level) => level === value);
}

export type PreviewSourceFacts = {
  width: number;
  height: number;
  bitDepth: number;
  bitrate: number;
  codec?: string;
  frameRate?: number;
  variableFrameRate?: boolean;
  sampleAspectRatio?: number;
  rotation?: number;
  hasAlpha?: boolean;
  hasAudio?: boolean;
  bytes?: number;
};

export const HEAVY_PIXEL_SHARE = 0.5;
export const HEAVY_BITRATE = 40_000_000;

export function scalePreviewProxyBox(box: PreviewProxyBox, level: PreviewQuality): PreviewProxyBox {
  return quantizePreviewProxyBox(box.width * level, box.height * level) ?? box;
}

export function isOversizedForPreview(facts: PreviewSourceFacts, box: PreviewProxyBox): boolean {
  return box.width * box.height <= HEAVY_PIXEL_SHARE * facts.width * facts.height;
}

export function isHeavyForPreview(facts: PreviewSourceFacts, copyBox: PreviewProxyBox): boolean {
  return (
    isOversizedForPreview(facts, copyBox) || facts.bitDepth > 8 || facts.bitrate >= HEAVY_BITRATE
  );
}

export function wantsLighterCopy(
  facts: PreviewSourceFacts,
  box: PreviewProxyBox,
  level: PreviewQuality,
): boolean {
  return level < 1 ? isHeavyForPreview(facts, box) : isOversizedForPreview(facts, box);
}

export const PREVIEW_PROXY_PARAM = "hf-proxy";

export function previewCopyAddress(
  src: string,
  base: string,
  { variant = "auto", box = null, light = false, retry = false }: CopyAsk = {},
): string {
  const url = new URL(src, base);
  url.searchParams.set(PREVIEW_PROXY_PARAM, variant);
  if (box) url.searchParams.set(PREVIEW_PROXY_BOX_PARAM, formatPreviewProxyBox(box));
  if (light && box) url.searchParams.set(PREVIEW_PROXY_LIGHT_PARAM, "1");
  if (retry) url.searchParams.set(PREVIEW_PROXY_RETRY_PARAM, "1");
  return url.href;
}

type CopyAsk = { variant?: string; box?: PreviewProxyBox | null; light?: boolean; retry?: boolean };

export type CopyWait = {
  live: () => boolean;
  deadlineMs: number;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
  headers?: () => Record<string, string>;
  onAnswer?: (answer: Response | null) => void;
  addressAfterFirstAsk?: (href: string) => string;
};

const MAX_FAILED_COPY_ASKS = 3;
const GIVE_UP_ON_A_FULL_COPY_QUEUE_AFTER_MS = 120_000;

type CopyAsks = { failed: number; busySince: number | null };

export type CopyOutcome = "served" | "busy" | "failed";

function copyVerdict(status: number, asks: CopyAsks, at: number): CopyOutcome | "ask-again" {
  const busySince = status === 503 ? (asks.busySince ?? at) : null;
  asks.busySince = busySince;
  if (busySince !== null) {
    return at - busySince >= GIVE_UP_ON_A_FULL_COPY_QUEUE_AFTER_MS ? "busy" : "ask-again";
  }
  if (status === 202) return "ask-again";
  if (Math.floor(status / 100) === 2) return "served";
  return ++asks.failed > MAX_FAILED_COPY_ASKS ? "failed" : "ask-again";
}

function lastAskBy(asks: CopyAsks, until: number): number {
  const busyUntil =
    asks.busySince === null ? Infinity : asks.busySince + GIVE_UP_ON_A_FULL_COPY_QUEUE_AFTER_MS;
  return Math.min(until, busyUntil);
}

async function askOnce(href: string, wait: CopyWait, by: number, now: () => number) {
  const headers = { Range: "bytes=0-0", ...wait.headers?.() };
  const stop = new AbortController();
  const answer = fetch(href, { headers, cache: "no-store", signal: stop.signal }).catch(() => null);
  if (!Number.isFinite(by)) return answer;
  const late = wait.sleep(Math.max(0, by - now())).then(() => "late" as const);
  const first = await Promise.race([answer, late]);
  if (first === "late") stop.abort();
  return first;
}

export async function waitForServedCopy(href: string, wait: CopyWait): Promise<boolean> {
  return (await waitForCopyOutcome(href, wait)) === "served";
}

/** Asks for one byte per Retry-After while the server answers 202 (copy being made) or 503 (queue full). */
export async function waitForCopyOutcome(href: string, wait: CopyWait): Promise<CopyOutcome> {
  const now = wait.now ?? Date.now;
  const until = now() + wait.deadlineMs;
  const asks: CopyAsks = { failed: 0, busySince: null };
  let ask = href;
  while (wait.live() && now() < lastAskBy(asks, until)) {
    const answer = await askOnce(ask, wait, lastAskBy(asks, until), now);
    if (answer === "late") break;
    ask = wait.addressAfterFirstAsk?.(href) ?? href;
    void answer?.body?.cancel().catch(() => {});
    wait.onAnswer?.(answer);
    const verdict = copyVerdict(answer?.status ?? 0, asks, now());
    if (verdict !== "ask-again") return verdict;
    const seconds = Math.min(Number(answer?.headers.get("Retry-After")) || 2, 30);
    await wait.sleep(Math.min(seconds * 1000, Math.max(0, lastAskBy(asks, until) - now())));
  }
  return asks.busySince === null ? "failed" : "busy";
}
