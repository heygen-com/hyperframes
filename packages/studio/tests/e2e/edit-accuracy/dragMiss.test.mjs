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
    expect(miss.events[0]).toEqual({ n: "FireAnimationFrame", t: 50, d: 2, tid: 1 });
    expect(miss.samples).toEqual([
      { i: 0, t: 50 },
      { i: 1, t: 70 },
    ]);
  });

  // fails without the fix: the misses' traces could not say whether the draft was sent, received or drawn late.
  it("keeps the bench's draft and read marks in the window", () => {
    const marks = ["edit-bench-draft sent 4", "edit-bench-draft drawn 4", "edit-bench-read"].map(
      (name, k) => ({ name, cat: "blink.user_timing", ts: 8_895_000 + k * 1000, pid: 7, tid: 2 }),
    );
    const miss = dragMiss({ errors: [9], sampledAt: [at(400)], rec: rec(marks) });
    expect(miss.events.map((e) => e.n)).toEqual(marks.map((m) => m.name));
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
    runInNewContext(`(${draftMarks})()`, page);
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
      "edit-bench-draft sent 4",
      "edit-bench-draft received 4",
      "edit-bench-draft drawn 4",
    ]);
  });
});
