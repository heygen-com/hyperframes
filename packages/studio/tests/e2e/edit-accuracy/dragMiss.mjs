// What the trace holds around a drag's worst frame, kept only when that frame misses, to tell a late send,
// a late delivery and a late apply apart in CI, where the misses happen.
import { LIMIT_PX } from "./report.mjs";

const KEPT = new Set([
  "RunTask",
  "ThreadControllerImpl::RunTask",
  "FireAnimationFrame",
  "EventDispatch",
  "HandlePostMessage",
  "FunctionCall",
  "TimerFire",
  "BeginFrame",
  "DrawFrame",
  "Commit",
  "Paint",
]);
export const MAX_EVENTS = 1000;
const BEFORE_MS = 50;
const AFTER_MS = 20;
const ms = (us) => Math.round(us / 10) / 100;

/**
 * `errors` per sampled frame, `sampledAt` the wall-clock ms of each sample, `rec` the drag's recording (its trace, its
 * end mark's page time and the page's time origin). Null unless the worst frame misses.
 */
export function dragMiss({ errors, sampledAt, rec }) {
  const worst = errors.indexOf(Math.max(...errors));
  if (worst === -1 || !(errors[worst] > LIMIT_PX)) return null;
  const anchor = rec.trace?.find(
    (e) => e.name === "edit-bench-end" && e.cat?.includes("user_timing"),
  );
  const kept = { errors: errors.map((e) => Math.round(e * 100) / 100), worst };
  if (!anchor || rec.origin == null || rec.mark == null) return { ...kept, events: null };
  const toTrace = (epochMs) => anchor.ts + (epochMs - rec.origin - rec.mark) * 1000;
  const from = toTrace((sampledAt[worst - 1] ?? sampledAt[worst]) - BEFORE_MS);
  const to = toTrace(sampledAt[worst] + AFTER_MS);
  // The trace covers the whole browser; only the page's own process (shared frames run there too) is kept.
  const inWindow = rec.trace
    .filter(
      (e) => e.pid === anchor.pid && KEPT.has(e.name) && e.ts + (e.dur ?? 0) >= from && e.ts <= to,
    )
    .sort((a, b) => a.ts - b.ts);
  const events = inWindow
    .slice(-MAX_EVENTS)
    .map((e) => ({ n: e.name, t: ms(e.ts - from), ...(e.dur && { d: ms(e.dur) }), tid: e.tid }));
  const samples = [worst - 1, worst]
    .filter((i) => sampledAt[i] != null)
    .map((i) => ({ i, t: ms(toTrace(sampledAt[i]) - from) }));
  const cut = inWindow.length - events.length;
  return { ...kept, samples, events, ...(cut > 0 && { cut }) };
}
