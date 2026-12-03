import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { MAX_EVENTS, dragMiss, draftMarks, markedRead } from "./dragMiss.mjs";

// A page whose time origin is epoch 1000 ms and whose end mark ran at page time 500 ms, trace time 9_000_000 us.
const rec = (events) => ({
  origin: 1000,
  mark: 500,
  trace: [{ name: "edit-bench-end", cat: "blink.user_timing", ts: 9_000_000, pid: 7 }, ...events],
});
// Epoch ms of page time 400 ms, which is trace time 8_900_000 us.
const at = (pageMs) => 1000 + pageMs;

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

  // fails without the fix: the misses' traces could not say whether the draft was sent, received or drawn late.
  it("keeps this run's marks and the preview renderer's events, from every process, with their pid", () => {
    const mark = (name, ts, pid) => ({ name, cat: "blink.user_timing", ts, pid, tid: 2 });
    const events = [
      mark("edit-bench-draft sent 4 t1", 8_895_000, 7),
      mark("edit-bench-draft received 4 t1", 8_896_000, 9),
      { name: "RunTask", ts: 8_896_500, dur: 300, pid: 9, tid: 3 },
      mark("edit-bench-draft drawn 4 t1", 8_897_000, 9),
      mark("edit-bench-read 0 from t1", 8_898_000, 7),
      mark("edit-bench-draft received 9 t2", 8_896_000, 11),
      { name: "RunTask", ts: 8_896_600, dur: 300, pid: 11, tid: 3 },
    ];
    const miss = dragMiss({ errors: [9], sampledAt: [at(400)], rec: rec(events), tag: "t1" });
    expect(miss.events.map((e) => [e.n, e.pid])).toEqual([
      ["edit-bench-draft sent 4", 7],
      ["edit-bench-draft received 4", 9],
      ["RunTask", 9],
      ["edit-bench-draft drawn 4", 9],
      ["edit-bench-read 0 from", 7],
    ]);
  });

  // fails without the fix: a first sample read over 50 ms lost its start mark and its draft's marks.
  it("opens the window at the scored read's start mark, however long the read took", () => {
    const mark = (name, ts, pid) => ({ name, cat: "blink.user_timing", ts, pid, tid: 2 });
    // The first sample completes at trace time 8_900_000 us after a 70 ms read.
    const events = [
      mark("edit-bench-draft sent 4 t1", 8_826_000, 7),
      mark("edit-bench-draft received 4 t1", 8_827_000, 9),
      mark("edit-bench-draft drawn 4 t1", 8_828_000, 9),
      mark("edit-bench-read 0 from t1", 8_830_000, 7),
      mark("edit-bench-read 0 to t1", 8_899_000, 7),
    ];
    const miss = dragMiss({ errors: [9], sampledAt: [at(400)], rec: rec(events), tag: "t1" });
    expect(miss.events.map((e) => e.n)).toEqual([
      "edit-bench-draft sent 4",
      "edit-bench-draft received 4",
      "edit-bench-draft drawn 4",
      "edit-bench-read 0 from",
      "edit-bench-read 0 to",
    ]);
  });

  it("keeps this page's marks when the cap cuts the oldest events", () => {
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
  it("marks a draft when it is sent, received and drawn, and nothing else", () => {
    class MessagePort {
      postMessage(message) {
        this.posted = message;
      }
      set onmessage(handler) {
        this.handler = handler;
      }
    }
    const marked = [];
    const page = { MessagePort, performance: { mark: (name) => marked.push(name) } };
    runInNewContext(`(${draftMarks})("t1")`, page);
    const studio = new page.MessagePort();
    studio.postMessage({ id: 4, kind: "draft", params: {} });
    studio.postMessage({ id: 5, kind: "geometry", params: {} });
    const frame = new page.MessagePort();
    let handled = null;
    frame.onmessage = (event) => (handled = event.data.id);
    frame.handler({ data: { id: 4, kind: "draft" } });
    frame.postMessage({ id: 4, ok: true, result: { gsapSetTakesDrafts: true } });
    expect(studio.posted.id).toBe(5);
    expect(handled).toBe(4);
    expect(marked).toEqual([
      "edit-bench-draft sent 4 t1",
      "edit-bench-draft received 4 t1",
      "edit-bench-draft drawn 4 t1",
    ]);
  });
});

describe("markedRead", () => {
  // fails without the fix: the read mark stamped a style query, not the geometry the sample was scored on.
  it("marks the page before the scored read starts and after it returns", async () => {
    const order = [];
    const page = { evaluate: async (_, name) => void order.push(name) };
    const value = await markedRead(page, "t1", 3, async () => (order.push("read"), "quad"));
    expect(value).toBe("quad");
    expect(order).toEqual(["edit-bench-read 3 from t1", "read", "edit-bench-read 3 to t1"]);
  });
});
