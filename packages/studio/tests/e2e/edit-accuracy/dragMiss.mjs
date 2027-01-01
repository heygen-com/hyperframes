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
  "UpdateLayoutTree",
  "Layout",
]);
const BENCH_MARK = "edit-bench-";
const DRAFT = `${BENCH_MARK}draft `;
export const MAX_EVENTS = 1000;

const SCRIPT_FILE = /\.(?:[cm]?js|jsx|tsx?)$/;

/** Where a call starts in its file (Chrome's 1-based line:column), to tell apart callbacks of one name. */
const startOf = ({ lineNumber: line, columnNumber: col }) =>
  Number.isInteger(line) && Number.isInteger(col) ? { loc: `${line}:${col}` } : {};

/** Whose script work an event was: a script file's own name (never a document's URL), its function, its frame. */
function whose(data) {
  if (!data) return {};
  const file =
    typeof data.url === "string" ? (data.url.split(/[?#]/)[0].split("/").pop() ?? "") : "";
  return {
    ...(SCRIPT_FILE.test(file) && { src: file.slice(0, 80) }),
    ...(typeof data.functionName === "string" &&
      data.functionName && { fn: data.functionName.slice(0, 80) }),
    ...(typeof data.frame === "string" && { frame: data.frame }),
    ...startOf(data),
  };
}
const BEFORE_MS = 50;
const AFTER_MS = 20;
const ms = (us) => Math.round(us / 10) / 100;

/** The mark a scored read of sample `i` leaves on its `edge` ("from" or "to"), riding page calls the read makes. */
export const readMark = (tag, i, edge) => `${BENCH_MARK}read ${i} ${edge} ${tag}`;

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
  const named = (e) => e.name.slice(0, -suffix.length);
  // A retried read leaves an end mark per try, in any order; its latest is where the read ended.
  const readAt = (i, edge) => {
    const ts = rec.trace
      .filter((e) => ours(e) && e.name === readMark(tag, i, edge))
      .map((e) => e.ts);
    return ts.length ? Math.max(...ts) : undefined;
  };
  // Opens at the earlier sample's read start, so a slow read keeps its start and the draft before it.
  const first = worst > 0 ? worst - 1 : worst;
  const from = (readAt(first, "from") ?? toTrace(sampledAt[first])) - BEFORE_MS * 1000;
  // A crop reads its outline after the end mark, so the window also runs to the sample's completion.
  const to =
    Math.max(readAt(worst, "to") ?? -Infinity, toTrace(sampledAt[worst])) + AFTER_MS * 1000;
  const inWindow = (e) => e.ts + (e.dur ?? 0) >= from && e.ts <= to;
  const at = (e) => ({ t: ms(e.ts - from), pid: e.pid });
  // The trace covers the whole browser: keep the page's process and any renderer this page's marks came from (an
  // isolated preview), and only this page's marks.
  const pids = new Set([anchor.pid, ...rec.trace.filter(ours).map((e) => e.pid)]);
  const isDraft = (e) => ours(e) && e.name.startsWith(DRAFT);
  const traced = rec.trace
    .filter((e) => pids.has(e.pid) && (KEPT.has(e.name) || (ours(e) && !isDraft(e))) && inWindow(e))
    .sort((a, b) => a.ts - b.ts);
  // Over the cap, the oldest events go first; the read marks always stay.
  const marks = traced.filter(ours);
  const rest = traced.filter((e) => !ours(e));
  const keptRest = rest.slice(Math.max(0, rest.length - (MAX_EVENTS - marks.length)));
  const events = [...marks, ...keptRest]
    .sort((a, b) => a.ts - b.ts)
    .map((e) => ({
      n: ours(e) ? named(e) : e.name,
      ...at(e),
      ...(e.dur && { d: ms(e.dur) }),
      tid: e.tid,
      // A layout or style recalc names its frame in beginData.
      ...whose(e.args?.data ?? e.args?.beginData),
    }));
  const samples = [worst - 1, worst]
    .filter((i) => sampledAt[i] != null)
    .map((i) => ({ i, t: ms(toTrace(sampledAt[i]) - from) }));
  // Without a start mark the read's start is unknown, so no draft is flagged.
  const readStart = readAt(worst, "from");
  const drafts = draftsOf(rec.trace.filter(isDraft), named, inWindow, at, readStart);
  const cut = traced.length - events.length;
  return { ...kept, samples, events, drafts, ...(cut > 0 && { cut }) };
}

/**
 * Every recorded phase of each draft with a phase in the window, and of the page's last draft sent before the worst
 * read started (when a mark says when), wherever the phase fell. A phase the trace never recorded is null. That last
 * send is a timing fact only: it may be another preview's, or carry only chrome.
 */
function draftsOf(marks, named, inWindow, at, readStart) {
  const byId = new Map();
  for (const e of [...marks].sort((a, b) => a.ts - b.ts)) {
    const [phase, id] = named(e).slice(DRAFT.length).split(" ");
    const [step, result] = phase.split(":");
    const draft = byId.get(id) ?? { id, sent: null, received: null, replied: null };
    draft[step] = at(e);
    if (result) draft.result = result;
    draft.near ||= inWindow(e);
    if (step === "sent" && readStart != null && e.ts <= readStart) draft.sentAt = e.ts;
    byId.set(id, draft);
  }
  const all = [...byId.values()];
  const last = all.filter((d) => d.sentAt != null).sort((a, b) => b.sentAt - a.sentAt)[0];
  return all
    .filter((d) => d.near || d === last)
    .map((d) => {
      const { near: _near, sentAt: _sentAt, ...phases } = d;
      return d === last ? { ...phases, lastSentBeforeRead: true } : phases;
    });
}

/**
 * Page script: marks each draft Studio sends with an id both port ends carry (the port's serial and the request id),
 * the preview receiving it, and the preview's reply with what it drew.
 */
export function draftMarks(tag) {
  const proto = MessagePort.prototype;
  const post = proto.postMessage;
  const onmessage = Object.getOwnPropertyDescriptor(proto, "onmessage");
  const serials = new WeakMap();
  const received = new WeakMap();
  let ports = 0;
  const mark = (phase, id) => performance.mark(`edit-bench-draft ${phase} ${id} ${tag}`);
  const outcome = (reply) => {
    if (!reply.ok) return "failed";
    if (reply.result?.drawn > 0) return "applied";
    return reply.result?.chromeDrawn ? "chrome-only" : "unapplied";
  };
  proto.postMessage = function (message, ...rest) {
    if (message?.kind === "draft") {
      if (!serials.has(this)) serials.set(this, ++ports);
      message = { ...message, bench: `p${serials.get(this)}.${message.id}` };
      mark("sent", message.bench);
    } else {
      const bench = received.get(this)?.get(message?.id);
      if (bench) {
        received.get(this).delete(message.id);
        mark(`replied:${outcome(message)}`, bench);
      }
    }
    return post.call(this, message, ...rest);
  };
  Object.defineProperty(proto, "onmessage", {
    ...onmessage,
    set(handler) {
      const marked = function (event) {
        const { kind, id, bench } = event.data ?? {};
        if (kind === "draft" && bench) {
          if (!received.has(this)) received.set(this, new Map());
          received.get(this).set(id, bench);
          mark("received", bench);
        }
        return handler.call(this, event);
      };
      onmessage.set.call(this, typeof handler === "function" ? marked : handler);
    },
  });
}
