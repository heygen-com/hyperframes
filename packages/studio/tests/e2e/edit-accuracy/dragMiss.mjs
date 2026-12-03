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
const BENCH_MARK = "edit-bench-";
export const MAX_EVENTS = 1000;
const BEFORE_MS = 50;
const AFTER_MS = 20;
const ms = (us) => Math.round(us / 10) / 100;

/**
 * `errors` per sampled frame, `sampledAt` the wall-clock ms of each sample, `rec` the drag's recording (its trace, its
 * end mark's page time and the page's time origin), `tag` this page's mark suffix. Null unless the worst frame misses.
 */
export function dragMiss({ errors, sampledAt, rec, tag }) {
  const worst = errors.indexOf(Math.max(...errors));
  if (worst === -1 || !(errors[worst] > LIMIT_PX)) return null;
  const anchor = rec.trace?.find(
    (e) => e.name === "edit-bench-end" && e.cat?.includes("user_timing"),
  );
  const kept = { errors: errors.map((e) => Math.round(e * 100) / 100), worst };
  if (!anchor || rec.origin == null || rec.mark == null) return { ...kept, events: null };
  const toTrace = (epochMs) => anchor.ts + (epochMs - rec.origin - rec.mark) * 1000;
  const suffix = ` ${tag}`;
  const ours = (e) => e.name.startsWith(BENCH_MARK) && e.name.endsWith(suffix);
  const readMark = (i, edge) =>
    rec.trace.find((e) => e.name === `${BENCH_MARK}read ${i} ${edge}${suffix}`)?.ts;
  // Opens at the earlier sample's read start, so a slow read keeps its start and the draft before it.
  const first = worst > 0 ? worst - 1 : worst;
  const from = (readMark(first, "from") ?? toTrace(sampledAt[first])) - BEFORE_MS * 1000;
  const to = (readMark(worst, "to") ?? toTrace(sampledAt[worst])) + AFTER_MS * 1000;
  // The trace covers the whole browser: keep the page's process and any renderer this page's marks came from (an
  // isolated preview), and only this page's marks.
  const pids = new Set([anchor.pid, ...rec.trace.filter(ours).map((e) => e.pid)]);
  const inWindow = rec.trace
    .filter(
      (e) =>
        pids.has(e.pid) &&
        (KEPT.has(e.name) || ours(e)) &&
        e.ts + (e.dur ?? 0) >= from &&
        e.ts <= to,
    )
    .sort((a, b) => a.ts - b.ts);
  // Over the cap, the oldest events go first; this page's marks always stay.
  const marks = inWindow.filter(ours);
  const rest = inWindow.filter((e) => !ours(e));
  const keptRest = rest.slice(Math.max(0, rest.length - (MAX_EVENTS - marks.length)));
  const shown = [...marks, ...keptRest].sort((a, b) => a.ts - b.ts);
  const events = shown.map((e) => ({
    n: ours(e) ? e.name.slice(0, -suffix.length) : e.name,
    t: ms(e.ts - from),
    ...(e.dur && { d: ms(e.dur) }),
    pid: e.pid,
    tid: e.tid,
  }));
  const samples = [worst - 1, worst]
    .filter((i) => sampledAt[i] != null)
    .map((i) => ({ i, t: ms(toTrace(sampledAt[i]) - from) }));
  const cut = inWindow.length - events.length;
  return { ...kept, samples, events, ...(cut > 0 && { cut }) };
}

/** Page script: marks each draft Studio sends, the frame receiving it and the frame's reply once drawn. */
export function draftMarks(tag) {
  const proto = MessagePort.prototype;
  const post = proto.postMessage;
  const onmessage = Object.getOwnPropertyDescriptor(proto, "onmessage");
  const mark = (step, id) => performance.mark(`edit-bench-draft ${step} ${id} ${tag}`);
  proto.postMessage = function (message, ...rest) {
    if (message?.kind === "draft") mark("sent", message.id);
    else if (message?.result?.gsapSetTakesDrafts) mark("drawn", message.id);
    return post.call(this, message, ...rest);
  };
  Object.defineProperty(proto, "onmessage", {
    ...onmessage,
    set(handler) {
      const marked = function (event) {
        if (event.data?.kind === "draft") mark("received", event.data.id);
        return handler.call(this, event);
      };
      onmessage.set.call(this, typeof handler === "function" ? marked : handler);
    },
  });
}

/** Runs the scored geometry `read` of sample `i` between two page marks, so the trace orders it against the drafts. */
export async function markedRead(page, tag, i, read) {
  const mark = (edge) =>
    page.evaluate((name) => void performance.mark(name), `${BENCH_MARK}read ${i} ${edge} ${tag}`);
  await mark("from");
  const value = await read();
  await mark("to");
  return value;
}
