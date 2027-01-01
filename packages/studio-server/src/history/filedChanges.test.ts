import { describe, expect, it } from "vitest";
import { takeFiled, takePendingAndFiled, type LateClaim } from "./filedChanges";
import type { HistoryEntry, HistoryFileChange, HistoryLog } from "./historyLog";

const path = "a.html";
const change = (before: string, after: string): HistoryFileChange => ({ path, before, after });
const entry = (id: string, files: HistoryFileChange[], more = {}): HistoryEntry => ({
  id,
  who: { kind: "agent", name: "Agent" },
  label: id,
  startedAt: 0,
  endedAt: 0,
  files,
  ...more,
});

/** Entries `filed` by one open window, oldest first, then whatever `after` names. */
function late(filed: HistoryEntry[], claim: Partial<LateClaim>, after: HistoryEntry[] = []) {
  const log: HistoryLog = { baseline: new Map(), entries: [...filed, ...after], pins: new Set() };
  const window = {
    changes: new Map<string, HistoryFileChange>(),
    parts: new Set(filed.map(({ id }) => id)),
  };
  const whole: LateClaim = {
    path,
    cut: undefined,
    hasCutBytes: true,
    cutIsForgotten: false,
    seenOldestFirst: [],
    onDisk: filed.at(-1)?.files[0]?.after ?? null,
    ownWrites: undefined,
    windows: [window],
    ...claim,
  };
  const left = () =>
    log.entries.map(({ id, files }) => [id, files.map((file) => `${file.before} > ${file.after}`)]);
  return { log, window, claim: whole, left };
}

describe("takeFiled", () => {
  it("joins every part back to the version the claimer overwrote", () => {
    const parts = [
      entry("one", [change("A", "B")]),
      entry("two", [change("B", "C")]),
      entry("three", [change("C", "D")]),
    ];
    const { log, claim, left } = late(parts, { cut: "B", seenOldestFirst: ["A", "B", "C", "D"] });
    expect(takeFiled(log, claim)).toEqual([change("B", "D")]);
    expect(left()).toEqual([["one", ["A > B"]]]);
  });

  it("splits the newest part when it began with a version seen again after the cut", () => {
    const { log, claim, left } = late([entry("one", [change("A", "C")])], {
      cut: "B",
      seenOldestFirst: ["B", "A", "C"],
    });
    expect(takeFiled(log, claim)).toEqual([change("B", "C")]);
    expect(left()).toEqual([["one", ["A > B"]]]);
  });

  it("takes nothing when the history no longer knows the version the claimer overwrote", () => {
    const { log, claim, left } = late([entry("one", [change("A", "B")])], { cutIsForgotten: true });
    expect(takeFiled(log, claim)).toEqual([]);
    expect(left()).toEqual([["one", ["A > B"]]]);
  });

  it("takes nothing when the claimer overwrote what is on disk", () => {
    const { log, claim, left } = late([entry("one", [change("A", "B")])], {
      cut: "B",
      seenOldestFirst: ["A", "B"],
    });
    expect(takeFiled(log, claim)).toEqual([]);
    expect(left()).toEqual([["one", ["A > B"]]]);
  });

  it("keeps an emptied entry a restore names", () => {
    const restore = entry("restore", [{ path: "b.html", before: "1", after: "2" }], {
      restoredTo: "one",
    });
    const { log, claim, left } = late([entry("one", [change("A", "B")])], {}, [restore]);
    expect(takeFiled(log, claim)).toEqual([change("A", "B")]);
    expect(left()).toEqual([
      ["one", []],
      ["restore", ["1 > 2"]],
    ]);
  });
});

describe("takePendingAndFiled", () => {
  const seenOldestFirst = ["A", "B", "C"];
  const withPending = (filed: HistoryEntry[], claim: Partial<LateClaim>) => {
    const made = late(filed, { cut: "A", seenOldestFirst, ...claim });
    made.window.changes.set(path, change("B", "C"));
    return made;
  };

  it("joins a pending change to the filed part before it", () => {
    const { log, claim, window, left } = withPending([entry("one", [change("A", "B")])], {});
    expect(takePendingAndFiled(log, claim)).toEqual([change("A", "C")]);
    expect([left(), window.changes.size]).toEqual([[], 0]);
  });

  it.each([
    [
      "the server wrote it itself",
      [entry("one", [change("A", "B")])],
      { ownWrites: new Map([["C", "B"]]) },
    ],
    [
      "the filed parts stop before the cut",
      [entry("one", [change("X", "B")])],
      { seenOldestFirst: ["A", "X", "B", "C"] },
    ],
    [
      "the cut's bytes are gone",
      [entry("one", [change("0", "B")])],
      { hasCutBytes: false, seenOldestFirst: ["0", ...seenOldestFirst] },
    ],
  ])("leaves the pending change where it is when %s", (_, filed, more) => {
    const { log, claim, window, left } = withPending(filed, more);
    const before = left();
    expect(takePendingAndFiled(log, claim)).toEqual([]);
    expect([left(), window.changes.size]).toEqual([before, 1]);
  });
});
