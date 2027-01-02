import { describe, expect, it } from "vitest";
import { takeFiled, takePendingAndFiled, type LateClaim } from "./filedChanges";
import type { HistoryEntry, HistoryFileChange, HistoryLog } from "./historyLog";
import { SeenVersions } from "./projectHistory";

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

/** Entries `filed` by one open window, oldest first, one per ten sightings, then whatever `after` names. */
function late(filed: HistoryEntry[], claim: Partial<LateClaim>, after: HistoryEntry[] = []) {
  const log: HistoryLog = { baseline: new Map(), entries: [...filed, ...after], pins: new Set() };
  const window = {
    changes: new Map<string, HistoryFileChange>(),
    parts: new Map(filed.map(({ id }, i) => [id, new Map([[path, i * 10]])])),
    seenFrom: 0,
  };
  const whole: LateClaim = {
    path,
    cut: undefined,
    hasCutBytes: true,
    cutSeenAt: 0,
    filedAt: filed.length * 10,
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
    const { log, claim, left } = late(parts, { cut: "B", cutSeenAt: 10 });
    expect(takeFiled(log, claim)).toEqual([change("B", "D")]);
    expect(left()).toEqual([["one", ["A > B"]]]);
  });

  it("splits the part in which the path held the cut", () => {
    const { log, claim, left } = late([entry("one", [change("A", "C")])], {
      cut: "B",
      cutSeenAt: 5,
    });
    expect(takeFiled(log, claim)).toEqual([change("B", "C")]);
    expect(left()).toEqual([["one", ["A > B"]]]);
  });

  it("takes nothing when the part that held the cut is no longer in the log", () => {
    const parts = [entry("one", [change("A", "B")]), entry("two", [change("B", "C")])];
    const { log, claim, left } = late(parts, { cut: "X", cutSeenAt: 5 });
    log.entries.shift();
    expect(takeFiled(log, claim)).toEqual([]);
    expect(left()).toEqual([["two", ["B > C"]]]);
  });

  it("takes nothing when the history no longer knows the version the claimer overwrote", () => {
    const { log, claim, left } = late([entry("one", [change("A", "B")])], { cut: undefined });
    expect(takeFiled(log, claim)).toEqual([]);
    expect(left()).toEqual([["one", ["A > B"]]]);
  });

  it("takes nothing when the claimer overwrote what is on disk", () => {
    const { log, claim, left } = late([entry("one", [change("A", "B")])], {
      cut: "B",
      cutSeenAt: 9,
    });
    expect(takeFiled(log, claim)).toEqual([]);
    expect(left()).toEqual([["one", ["A > B"]]]);
  });

  it("keeps an emptied entry a restore names", () => {
    const restore = entry("restore", [{ path: "b.html", before: "1", after: "2" }], {
      restoredTo: "one",
    });
    const { log, claim, left } = late([entry("one", [change("A", "B")])], { cut: "A" }, [restore]);
    expect(takeFiled(log, claim)).toEqual([change("A", "B")]);
    expect(left()).toEqual([
      ["one", []],
      ["restore", ["1 > 2"]],
    ]);
  });
});

describe("takePendingAndFiled", () => {
  const withPending = (filed: HistoryEntry[], claim: Partial<LateClaim>) => {
    const made = late(filed, { cut: "A", ...claim });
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
    ["the filed parts stop before the cut", [entry("one", [change("X", "B")])], {}],
    [
      "the cut's bytes are gone",
      [entry("one", [change("0", "B")])],
      { hasCutBytes: false, cutSeenAt: 5 },
    ],
    [
      "the cut came after the last filed part",
      [entry("one", [change("A", "B")])],
      { cutSeenAt: 15 },
    ],
  ])("leaves the pending change where it is when %s", (_, filed, more) => {
    const { log, claim, window, left } = withPending(filed, more);
    const before = left();
    expect(takePendingAndFiled(log, claim)).toEqual([]);
    expect([left(), window.changes.size]).toEqual([before, 1]);
  });
});

it("does not vouch for a text from before the turn once older sightings may be dropped", () => {
  const seen = new SeenVersions();
  seen.note("b.html", "B0");
  seen.clear();
  expect(seen.sawOnceAt("b.html", "B0")).toBe(0);
  for (const hash of ["B1", "B0"]) seen.note("b.html", hash);
  for (let n = 0; n < 4096; n++) seen.note("b.html", `V${n}`);
  expect(seen.sawOnceAt("b.html", "B0")).toBeUndefined();
});
