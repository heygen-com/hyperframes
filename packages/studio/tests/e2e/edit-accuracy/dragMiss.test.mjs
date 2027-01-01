import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { MAX_EVENTS, dragMiss, draftMarks } from "./dragMiss.mjs";

// A page whose time origin is epoch 1000 ms and whose end mark ran at page time 500 ms, trace time 9_000_000 us.
const rec = (events) => ({
  origin: 1000,
  mark: 500,
  trace: [{ name: "edit-bench-end", cat: "blink.user_timing", ts: 9_000_000, pid: 7 }, ...events],
});
// Epoch ms of page time 400 ms, which is trace time 8_900_000 us.
const at = (pageMs) => 1000 + pageMs;
const mark = (name, ts, pid) => ({ name, cat: "blink.user_timing", ts, pid, tid: 2 });

describe("dragMiss", () => {
  it("keeps nothing for a drag whose every frame tracks", () => {
    expect(
      dragMiss({ errors: [0.1, 0.2], sampledAt: [at(380), at(400)], rec: rec([]) }),
    ).toBeNull();
  });

  // fails without the fix: a sealed drag miss left nothing in the evidence to say which step was late.
  it("keeps every frame's error and the trace around the worst frame, nothing outside it", () => {
    const events = [
      { name: "FireAnimationFrame", ts: 8_880_000, dur: 2000, pid: 7, tid: 1 },
      { name: "HandlePostMessage", ts: 8_895_000, dur: 500, pid: 7, tid: 1 },
      { name: "RunTask", ts: 8_800_000, dur: 100, pid: 7, tid: 1 },
      { name: "SomethingElse", ts: 8_890_000, dur: 100, pid: 7, tid: 1 },
      { name: "RunTask", ts: 8_890_000, dur: 100, pid: 8, tid: 1 },
    ];
    const miss = dragMiss({
      errors: [0.1, 29.07, 0.2],
      sampledAt: [at(380), at(400), at(416)],
      rec: rec(events),
    });
    expect(miss.errors).toEqual([0.1, 29.07, 0.2]);
    expect(miss.worst).toBe(1);
    // The window runs from 50 ms before the previous sample (page 330 ms) to 20 ms after the worst (page 420 ms).
    expect(miss.events.map((e) => e.n)).toEqual(["FireAnimationFrame", "HandlePostMessage"]);
    expect(miss.events[0]).toEqual({ n: "FireAnimationFrame", t: 50, d: 2, pid: 7, tid: 1 });
    expect(miss.samples).toEqual([
      { i: 0, t: 50 },
      { i: 1, t: 70 },
    ]);
  });

  // fails without the fix: a miss kept script events by name only, so it could not say whose work delayed a draft.
  it("names each kept script event's file, function and frame, without the script's path", () => {
    const events = [
      {
        name: "FunctionCall",
        ts: 8_895_000,
        dur: 800,
        pid: 7,
        tid: 1,
        args: {
          data: {
            url:
              "http://localhost:5800/api/projects/case/preview/~" +
              "t".repeat(43) +
              "/runtime.js?v=2",
            functionName: "drawFrame",
            frame: "F2",
          },
        },
      },
      {
        name: "FireAnimationFrame",
        ts: 8_896_000,
        dur: 100,
        pid: 7,
        tid: 1,
        args: { data: { id: 3, frame: "F1" } },
      },
    ];
    const miss = dragMiss({
      errors: [0.1, 5.42, 0.2],
      sampledAt: [at(380), at(400), at(416)],
      rec: rec(events),
    });
    expect(miss.events).toEqual([
      {
        n: "FunctionCall",
        t: 65,
        d: 0.8,
        pid: 7,
        tid: 1,
        src: "runtime.js",
        fn: "drawFrame",
        frame: "F2",
      },
      { n: "FireAnimationFrame", t: 66, d: 0.1, pid: 7, tid: 1, frame: "F1" },
    ]);
    expect(JSON.stringify(miss)).not.toContain("t".repeat(43));
  });

  // fails without the fix: an inline callback has its document URL, so a sealed path's token became a "file".
  it("keeps no file for a script event whose URL is a document's, only its function and frame", () => {
    const token = "k".repeat(43);
    const events = [
      {
        name: "FunctionCall",
        ts: 8_895_000,
        dur: 800,
        pid: 7,
        tid: 1,
        args: {
          data: {
            url: `http://localhost:5800/api/projects/case/preview/~${token}?hf-doc=d#x`,
            functionName: "onTick",
            frame: "F2",
          },
        },
      },
    ];
    const miss = dragMiss({
      errors: [0.1, 5.42, 0.2],
      sampledAt: [at(380), at(400), at(416)],
      rec: rec(events),
    });
    expect(miss.events).toEqual([
      { n: "FunctionCall", t: 65, d: 0.8, pid: 7, tid: 1, fn: "onTick", frame: "F2" },
    ]);
    expect(JSON.stringify(miss)).not.toContain(token);
  });

  // fails without the fix: a layout or style recalc inside a slow call was dropped, so its time read as script work.
  it("keeps each layout and style recalc in the window, with its frame", () => {
    const events = [
      {
        name: "UpdateLayoutTree",
        ts: 8_895_000,
        dur: 300,
        pid: 7,
        tid: 1,
        args: { beginData: { frame: "F2" }, elementCount: 4 },
      },
      {
        name: "Layout",
        ts: 8_895_300,
        dur: 2500,
        pid: 7,
        tid: 1,
        args: { beginData: { frame: "F2", dirtyObjects: 9, totalObjects: 40 }, endData: {} },
      },
    ];
    const miss = dragMiss({
      errors: [0.1, 5.42, 0.2],
      sampledAt: [at(380), at(400), at(416)],
      rec: rec(events),
    });
    expect(miss.events).toEqual([
      { n: "UpdateLayoutTree", t: 65, d: 0.3, pid: 7, tid: 1, frame: "F2" },
      { n: "Layout", t: 65.3, d: 2.5, pid: 7, tid: 1, frame: "F2" },
    ]);
  });

  // fails without the fix: two callbacks named alike in one frame and thread read as the same work.
  it("tells apart two script events with one name by their line and column", () => {
    const call = (ts, lineNumber, columnNumber) => ({
      name: "FunctionCall",
      ts,
      dur: 800,
      pid: 7,
      tid: 1,
      args: {
        data: { url: "", functionName: "loop", frame: "F1", lineNumber, columnNumber },
      },
    });
    const miss = dragMiss({
      errors: [0.1, 5.42, 0.2],
      sampledAt: [at(380), at(400), at(416)],
      rec: rec([call(8_895_000, 2, 14), call(8_896_000, 4, 30)]),
    });
    expect(miss.events).toEqual([
      { n: "FunctionCall", t: 65, d: 0.8, pid: 7, tid: 1, fn: "loop", frame: "F1", loc: "2:14" },
      { n: "FunctionCall", t: 66, d: 0.8, pid: 7, tid: 1, fn: "loop", frame: "F1", loc: "4:30" },
    ]);
  });

  // fails without the fix: Chrome leaves the URL empty for the bench's own loops, and their function name was dropped.
  it("keeps the function and frame of a script event with no URL", () => {
    const events = [
      {
        name: "FunctionCall",
        ts: 8_895_000,
        dur: 800,
        pid: 7,
        tid: 1,
        args: { data: { url: "", functionName: "sampleFrame", frame: "F1" } },
      },
    ];
    const miss = dragMiss({
      errors: [0.1, 5.42, 0.2],
      sampledAt: [at(380), at(400), at(416)],
      rec: rec(events),
    });
    expect(miss.events).toEqual([
      { n: "FunctionCall", t: 65, d: 0.8, pid: 7, tid: 1, fn: "sampleFrame", frame: "F1" },
    ]);
  });

  // fails without the fix: an isolated preview's events and marks were dropped with every process but the page's.
  it("keeps the preview renderer's events and this page's marks from every process, with their pid", () => {
    const events = [
      mark("edit-bench-read 0 from t1", 8_880_000, 7),
      mark("edit-bench-draft received p1.4 t1", 8_896_000, 9),
      { name: "RunTask", ts: 8_896_500, dur: 300, pid: 9, tid: 3 },
      mark("edit-bench-draft received p1.9 t2", 8_896_000, 11),
      { name: "RunTask", ts: 8_896_600, dur: 300, pid: 11, tid: 3 },
    ];
    const miss = dragMiss({ errors: [9], sampledAt: [at(400)], rec: rec(events), tag: "t1" });
    expect(miss.events.map((e) => [e.n, e.pid])).toEqual([
      ["edit-bench-read 0 from", 7],
      ["RunTask", 9],
    ]);
    expect(miss.drafts.map((d) => [d.id, d.received?.pid])).toEqual([["p1.4", 9]]);
  });

  // fails without the fix: a first sample read over 50 ms lost its start mark.
  it("opens the window at the scored read's start mark, however long the read took", () => {
    // The first sample completes at trace time 8_900_000 us after a 70 ms read.
    const events = [
      mark("edit-bench-read 0 from t1", 8_830_000, 7),
      mark("edit-bench-read 0 to t1", 8_899_000, 7),
    ];
    const miss = dragMiss({ errors: [9], sampledAt: [at(400)], rec: rec(events), tag: "t1" });
    expect(miss.events.map((e) => [e.n, e.t])).toEqual([
      ["edit-bench-read 0 from", 50],
      ["edit-bench-read 0 to", 119],
    ]);
  });

  // fails without the fix: the missed draft's send and reply fell outside the window and were dropped.
  it("keeps every recorded phase of the last draft sent before the missed read, wherever it fell", () => {
    const events = [
      mark("edit-bench-draft sent p1.2 t1", 8_600_000, 7),
      mark("edit-bench-draft replied:applied p1.2 t1", 8_610_000, 9),
      mark("edit-bench-draft sent p1.4 t1", 8_720_000, 7),
      mark("edit-bench-read 0 from t1", 8_830_000, 7),
      mark("edit-bench-read 0 to t1", 8_899_000, 7),
      mark("edit-bench-draft replied:applied p1.4 t1", 8_925_000, 9),
    ];
    const miss = dragMiss({ errors: [9], sampledAt: [at(400)], rec: rec(events), tag: "t1" });
    // The window opens 50 ms before the read's start, at 8_780_000 us; null is a phase the trace never recorded.
    expect(miss.drafts).toEqual([
      {
        id: "p1.4",
        sent: { t: -60, pid: 7 },
        received: null,
        replied: { t: 145, pid: 9 },
        result: "applied",
        lastSentBeforeRead: true,
      },
    ]);
  });

  // fails without the fix: a crop's outline is read after its end mark, so a slow outline read fell outside.
  it("closes the window after the sample completed when that is later than the read's end mark", () => {
    const events = [
      mark("edit-bench-read 0 from t1", 8_820_000, 7),
      mark("edit-bench-read 0 to t1", 8_830_000, 9),
      { name: "RunTask", ts: 8_899_000, dur: 500, pid: 7, tid: 1 },
    ];
    const miss = dragMiss({ errors: [9], sampledAt: [at(400)], rec: rec(events), tag: "t1" });
    expect(miss.events.map((e) => e.n)).toContain("RunTask");
  });

  // fails without the fix: a retried read's earlier end mark, last in the array, closed the window early.
  it("ends the window at the latest end mark of a retried read, whatever the array order", () => {
    const events = [
      mark("edit-bench-read 0 from t1", 8_780_000, 7),
      mark("edit-bench-read 0 to t1", 8_830_000, 12),
      { name: "RunTask", ts: 8_845_000, dur: 500, pid: 12, tid: 1 },
      mark("edit-bench-read 0 to t1", 8_790_000, 9),
    ];
    const miss = dragMiss({ errors: [9], sampledAt: [at(320)], rec: rec(events), tag: "t1" });
    expect(miss.events.map((e) => [e.n, e.pid])).toEqual([
      ["edit-bench-read 0 from", 7],
      ["edit-bench-read 0 to", 9],
      ["edit-bench-read 0 to", 12],
      ["RunTask", 12],
    ]);
  });

  // fails without the fix: the flag claimed the measured frame's draft, but it is only the page's last send.
  it("flags the page's last draft sent before the worst read as a timing fact, whichever port sent it", () => {
    const events = [
      mark("edit-bench-draft sent p1.4 t1", 8_820_000, 7),
      mark("edit-bench-draft sent p2.9 t1", 8_825_000, 7),
      mark("edit-bench-read 0 from t1", 8_830_000, 7),
      mark("edit-bench-read 0 to t1", 8_899_000, 7),
    ];
    const miss = dragMiss({ errors: [9], sampledAt: [at(400)], rec: rec(events), tag: "t1" });
    expect(miss.drafts.map((d) => [d.id, d.lastSentBeforeRead ?? false, "shown" in d])).toEqual([
      ["p1.4", false, false],
      ["p2.9", true, false],
    ]);
  });

  // fails without the fix: with no read-start mark, a send during the read was flagged as the last one before it.
  it("flags no draft when the trace does not say when the read started", () => {
    const events = [
      mark("edit-bench-draft sent p1.4 t1", 8_860_000, 7),
      mark("edit-bench-read 0 to t1", 8_890_000, 7),
    ];
    const miss = dragMiss({ errors: [9], sampledAt: [at(400)], rec: rec(events), tag: "t1" });
    expect(miss.drafts).toEqual([
      { id: "p1.4", sent: { t: 10, pid: 7 }, received: null, replied: null },
    ]);
  });

  it("keeps the read marks when the cap cuts the oldest events", () => {
    const start = {
      name: "edit-bench-read 0 from t1",
      cat: "blink.user_timing",
      ts: 8_880_000,
      pid: 7,
      tid: 2,
    };
    const many = Array.from({ length: MAX_EVENTS }, (_, k) => ({
      name: "RunTask",
      ts: 8_890_000 + k,
      dur: 1,
      pid: 7,
      tid: 1,
    }));
    const miss = dragMiss({
      errors: [9],
      sampledAt: [at(400)],
      rec: rec([start, ...many]),
      tag: "t1",
    });
    expect(miss.events).toHaveLength(MAX_EVENTS);
    expect(miss.events[0].n).toBe("edit-bench-read 0 from");
    expect(miss.cut).toBe(1);
  });

  it("cuts nothing from a window under the cap that holds marks", () => {
    const start = {
      name: "edit-bench-read 0 from t1",
      cat: "blink.user_timing",
      ts: 8_880_000,
      pid: 7,
      tid: 2,
    };
    const tasks = Array.from({ length: 600 }, (_, k) => ({
      name: "RunTask",
      ts: 8_890_000 + k,
      dur: 1,
      pid: 7,
      tid: 1,
    }));
    const miss = dragMiss({
      errors: [9],
      sampledAt: [at(400)],
      rec: rec([start, ...tasks]),
      tag: "t1",
    });
    expect(miss.events).toHaveLength(601);
    expect(miss.cut).toBeUndefined();
  });

  it("keeps the newest events when the window holds too many, and counts the rest", () => {
    const many = Array.from({ length: MAX_EVENTS + 50 }, (_, k) => ({
      name: "RunTask",
      ts: 8_890_000 + k,
      dur: 1,
      pid: 7,
      tid: 1,
    }));
    const miss = dragMiss({ errors: [9], sampledAt: [at(400)], rec: rec(many) });
    expect(miss.events).toHaveLength(MAX_EVENTS);
    // The window opens at 8_850_000 us; the 50 oldest (8_890_000 to 8_890_049) are the ones cut.
    expect(miss.events[0].t).toBe(40.05);
    expect(miss.cut).toBe(50);
  });

  it("keeps the errors even when the trace cannot be lined up with the samples", () => {
    expect(dragMiss({ errors: [9], sampledAt: [at(400)], rec: { trace: [] } })).toEqual({
      errors: [9],
      worst: 0,
      events: null,
    });
  });
});

describe("draftMarks", () => {
  class MessagePort {
    postMessage(message) {
      this.posted = message;
    }
    set onmessage(handler) {
      this.handler = handler;
    }
  }
  const install = () => {
    const marked = [];
    const page = { MessagePort, performance: { mark: (name) => marked.push(name) } };
    runInNewContext(`(${draftMarks})("t1")`, page);
    return { page, marked };
  };

  // fails without the fix: two previews' drafts shared ids, and an empty reply was marked drawn.
  it("marks each draft with an id both port ends carry, and what the preview's reply drew", () => {
    const { page, marked } = install();
    const [studioA, studioB] = [new page.MessagePort(), new page.MessagePort()];
    studioA.postMessage({ id: 4, kind: "draft", params: {} });
    studioB.postMessage({ id: 4, kind: "draft", params: {} });
    studioB.postMessage({ id: 5, kind: "geometry", params: {} });
    expect(studioB.posted).toEqual({ id: 5, kind: "geometry", params: {} });
    const frame = new page.MessagePort();
    let handled = null;
    frame.onmessage = (event) => (handled = event.data.id);
    frame.handler({ data: { id: 4, kind: "draft", bench: "p2.4" } });
    frame.postMessage({ id: 9, ok: true, result: {} });
    frame.postMessage({ id: 4, ok: true, result: { drawn: 0, chromeDrawn: false } });
    expect(handled).toBe(4);
    expect(marked).toEqual([
      "edit-bench-draft sent p1.4 t1",
      "edit-bench-draft sent p2.4 t1",
      "edit-bench-draft received p2.4 t1",
      "edit-bench-draft replied:unapplied p2.4 t1",
    ]);
  });

  it("tells an applied, a chrome-only and a failed reply apart", () => {
    const { page, marked } = install();
    const frame = new page.MessagePort();
    frame.onmessage = () => {};
    const replies = [
      { ok: true, result: { drawn: 1, chromeDrawn: true } },
      { ok: true, result: { drawn: 0, chromeDrawn: true } },
      { ok: false, error: { code: "invalid-params" } },
    ];
    replies.forEach((reply, id) => {
      frame.handler({ data: { id, kind: "draft", bench: `p1.${id}` } });
      frame.postMessage({ id, ...reply });
    });
    expect(marked.filter((m) => m.includes("replied"))).toEqual([
      "edit-bench-draft replied:applied p1.0 t1",
      "edit-bench-draft replied:chrome-only p1.1 t1",
      "edit-bench-draft replied:failed p1.2 t1",
    ]);
  });
});
