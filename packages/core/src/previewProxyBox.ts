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

export type CopyWaitOutcome = "served" | "failed" | "busy" | "cancelled";

export type CopyWait = {
  live: () => boolean;
  deadlineMs: number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  headers?: () => Record<string, string>;
  onAnswer?: (answer: Response | null) => void;
  addressAfterFirstAsk?: (href: string) => string;
  signal?: AbortSignal;
  busyDeadlineMs?: () => number | null;
  onBusyPolicyChange?: (listener: () => void) => () => void;
  onOutcome?: (outcome: CopyWaitOutcome) => void;
};

const MAX_FAILED_COPY_ASKS = 3;

type FetchAbortReason = null | "cancel" | "busy" | "overall";
type AttemptCap = { ms: number; reason: "busy" | "overall" };

function remainingBusyMs(
  busyStartedAt: number | null,
  wait: CopyWait,
  currentNow: number,
): number | null {
  const limit = wait.busyDeadlineMs?.() ?? null;
  if (busyStartedAt === null || limit === null) return null;
  return Math.max(0, busyStartedAt + limit - currentNow);
}

function nextAttemptCap(
  until: number,
  busyStartedAt: number | null,
  wait: CopyWait,
  currentNow: number,
): AttemptCap | null {
  const overall = Math.max(0, until - currentNow);
  const busy = remainingBusyMs(busyStartedAt, wait, currentNow);
  if (busy !== null && busy <= overall) return { ms: busy, reason: "busy" };
  return Number.isFinite(overall) ? { ms: overall, reason: "overall" } : null;
}

async function fetchOneCopyAsk(
  ask: string,
  wait: CopyWait,
  computeCap: () => AttemptCap | null,
): Promise<{ answer: Response | null; abortedBy: FetchAbortReason }> {
  if (wait.signal?.aborted) return { answer: null, abortedBy: "cancel" };
  const attempt = new AbortController();
  const state: { abortedBy: FetchAbortReason; timerCancel: AbortController | null } = {
    abortedBy: null,
    timerCancel: null,
  };
  const abortWith = (reason: Exclude<FetchAbortReason, null>) => {
    if (state.abortedBy !== null) return;
    state.abortedBy = reason;
    attempt.abort();
  };
  const armTimer = (cap: AttemptCap | null) => {
    state.timerCancel?.abort();
    state.timerCancel = null;
    if (!cap) return;
    if (cap.ms <= 0) return abortWith(cap.reason);
    const local = new AbortController();
    state.timerCancel = local;
    void wait.sleep(cap.ms, local.signal).then(() => {
      if (!local.signal.aborted) abortWith(cap.reason);
    });
  };
  const onCancel = () => abortWith("cancel");
  wait.signal?.addEventListener("abort", onCancel, { once: true });
  armTimer(computeCap());
  const unsubscribe = wait.onBusyPolicyChange?.(() => {
    if (state.abortedBy === null) armTimer(computeCap());
  });
  if (state.abortedBy !== null) {
    state.timerCancel?.abort();
    unsubscribe?.();
    wait.signal?.removeEventListener("abort", onCancel);
    return { answer: null, abortedBy: state.abortedBy };
  }
  const headers = { Range: "bytes=0-0", ...wait.headers?.() };
  const aborted = new Promise<null>((resolve) => {
    attempt.signal.addEventListener("abort", () => resolve(null), { once: true });
  });
  const request = fetch(ask, { headers, cache: "no-store", signal: attempt.signal }).catch(
    () => null,
  );
  try {
    const answer = await Promise.race([request, aborted]);
    if (state.abortedBy !== null) void request.then((late) => late?.body?.cancel().catch(() => {}));
    return { answer, abortedBy: state.abortedBy };
  } finally {
    state.timerCancel?.abort();
    unsubscribe?.();
    wait.signal?.removeEventListener("abort", onCancel);
  }
}

function computeSleepStepMs(
  targetWakeAt: number,
  until: number,
  busy: number | null,
  currentNow: number,
): number {
  const overall = Math.max(0, until - currentNow);
  const cap = busy === null ? overall : Math.min(overall, busy);
  return Math.min(targetWakeAt - currentNow, cap);
}

async function interruptibleSleep(ms: number, wait: CopyWait): Promise<void> {
  const local = new AbortController();
  const wake = () => local.abort();
  wait.signal?.addEventListener("abort", wake, { once: true });
  const unsubscribe = wait.onBusyPolicyChange?.(wake);
  try {
    await wait.sleep(ms, local.signal);
  } finally {
    unsubscribe?.();
    wait.signal?.removeEventListener("abort", wake);
  }
}

async function sleepUntilNextAsk(
  targetWakeAt: number,
  until: number,
  busyStartedAt: number | null,
  wait: CopyWait,
  now: () => number,
): Promise<"continue" | "busy" | "cancelled"> {
  while (true) {
    if (wait.signal?.aborted || !wait.live()) return "cancelled";
    const currentNow = now();
    const busy = remainingBusyMs(busyStartedAt, wait, currentNow);
    if (busy !== null && busy <= 0) return "busy";
    const remaining = computeSleepStepMs(targetWakeAt, until, busy, currentNow);
    if (remaining <= 0) return "continue";
    await interruptibleSleep(remaining, wait);
  }
}

type AnswerStep =
  | { kind: "done"; outcome: CopyWaitOutcome }
  | { kind: "retry"; sleepMs: number; busyStartedAt: number | null; failed: number };

function updateBusyClock(
  status: number | undefined,
  busyStartedAt: number | null,
  now: () => number,
): number | null {
  if (status === 202) return null;
  if (status === 503) return busyStartedAt ?? now();
  return busyStartedAt;
}

function retryAfterMs(answer: Response | null): number {
  const seconds = Math.min(Number(answer?.headers.get("Retry-After")) || 2, 30);
  return seconds * 1000;
}

function busyExpired(
  status: number | undefined,
  nextBusy: number | null,
  wait: CopyWait,
  now: () => number,
): boolean {
  if (status !== 503) return false;
  const left = remainingBusyMs(nextBusy, wait, now());
  return left !== null && left <= 0;
}

function evaluateCopyAnswer(
  answer: Response | null,
  busyStartedAt: number | null,
  failed: number,
  wait: CopyWait,
  now: () => number,
): AnswerStep {
  wait.onAnswer?.(answer);
  const status = answer?.status;
  const nextBusy = updateBusyClock(status, busyStartedAt, now);
  if (busyExpired(status, nextBusy, wait, now)) return { kind: "done", outcome: "busy" };
  if (status === 202 || status === 503) {
    return { kind: "retry", sleepMs: retryAfterMs(answer), busyStartedAt: nextBusy, failed };
  }
  if (answer?.ok) return { kind: "done", outcome: "served" };
  const nextFailed = failed + 1;
  if (nextFailed > MAX_FAILED_COPY_ASKS) return { kind: "done", outcome: "failed" };
  return {
    kind: "retry",
    sleepMs: retryAfterMs(answer),
    busyStartedAt: nextBusy,
    failed: nextFailed,
  };
}

function abortOutcome(abortedBy: FetchAbortReason, wait: CopyWait): CopyWaitOutcome | null {
  if (abortedBy === "cancel" || wait.signal?.aborted || !wait.live()) return "cancelled";
  if (abortedBy === "busy") return "busy";
  return abortedBy === "overall" ? "failed" : null;
}

function preAttemptExit(
  until: number,
  busyStartedAt: number | null,
  wait: CopyWait,
  now: () => number,
): CopyWaitOutcome | null {
  const pre = abortOutcome(null, wait);
  if (pre) return pre;
  const currentNow = now();
  if (currentNow >= until) return "failed";
  const preBusy = remainingBusyMs(busyStartedAt, wait, currentNow);
  return preBusy !== null && preBusy <= 0 ? "busy" : null;
}

/** Polls per Retry-After on 202/503; any 202 resets the 503 busy clock (alternating 202/503 keeps waiting). */
export async function waitForServedCopy(href: string, wait: CopyWait): Promise<boolean> {
  const now = wait.now ?? Date.now;
  const until = now() + wait.deadlineMs;
  let failed = 0;
  let ask = href;
  let busyStartedAt: number | null = null;
  const finish = (outcome: CopyWaitOutcome): boolean => {
    wait.onOutcome?.(outcome);
    return outcome === "served";
  };
  while (true) {
    const early = preAttemptExit(until, busyStartedAt, wait, now);
    if (early) return finish(early);
    const { answer, abortedBy } = await fetchOneCopyAsk(ask, wait, () =>
      nextAttemptCap(until, busyStartedAt, wait, now()),
    );
    ask = wait.addressAfterFirstAsk?.(href) ?? href;
    void answer?.body?.cancel().catch(() => {});
    const aborted = abortOutcome(abortedBy, wait);
    if (aborted) return finish(aborted);
    const step = evaluateCopyAnswer(answer, busyStartedAt, failed, wait, now);
    if (step.kind === "done") return finish(step.outcome);
    busyStartedAt = step.busyStartedAt;
    failed = step.failed;
    const nap = await sleepUntilNextAsk(now() + step.sleepMs, until, busyStartedAt, wait, now);
    if (nap !== "continue") return finish(nap);
  }
}
