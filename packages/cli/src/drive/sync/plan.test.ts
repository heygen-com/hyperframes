import { describe, expect, it } from "vitest";
import { conflictName, planSync } from "./plan.js";
import type { IndexEntry, RemoteFile } from "./types.js";

const entry = (rev: string, hash: string): IndexEntry => ({
  rev,
  hash,
  size: 1,
  mtimeMs: 0,
  hashedAt: 0,
});
const remote = (rev: string, hash: string): RemoteFile => ({ rev, hash, size: 1 });

type Row = {
  name: string;
  local?: string;
  index?: [string, string];
  remote?: [string, string];
  expect: Partial<Record<keyof ReturnType<typeof planSync>, string[]>>;
};

const rows: Row[] = [
  { name: "new local file", local: "a", expect: { upload: ["f"] } },
  { name: "new remote file", remote: ["r1", "a"], expect: { download: ["f"] } },
  {
    name: "unchanged on both sides",
    local: "a",
    index: ["r1", "a"],
    remote: ["r1", "a"],
    expect: {},
  },
  {
    name: "edited locally",
    local: "b",
    index: ["r1", "a"],
    remote: ["r1", "a"],
    expect: { upload: ["f"] },
  },
  {
    name: "edited remotely",
    local: "a",
    index: ["r1", "a"],
    remote: ["r2", "b"],
    expect: { download: ["f"] },
  },
  {
    name: "edited on both sides",
    local: "c",
    index: ["r1", "a"],
    remote: ["r2", "b"],
    expect: { conflicts: ["f"], remoteChanged: ["f"] },
  },
  {
    name: "same edit on both sides",
    local: "b",
    index: ["r1", "a"],
    remote: ["r2", "b"],
    expect: { adopt: ["f"] },
  },
  {
    name: "exists remotely, unknown locally",
    local: "a",
    remote: ["r1", "b"],
    expect: { conflicts: ["f"], remoteChanged: ["f"] },
  },
  {
    name: "deleted locally, remote unchanged",
    index: ["r1", "a"],
    remote: ["r1", "a"],
    expect: { deletes: ["f"], download: ["f"] },
  },
  {
    name: "deleted locally, edited remotely",
    index: ["r1", "a"],
    remote: ["r2", "b"],
    expect: { download: ["f"], remoteChanged: ["f"] },
  },
  {
    name: "deleted remotely, local unchanged",
    local: "a",
    index: ["r1", "a"],
    expect: { remoteRemoved: ["f"] },
  },
  {
    name: "deleted remotely, edited locally",
    local: "b",
    index: ["r1", "a"],
    expect: { upload: ["f"], remoteChanged: ["f"] },
  },
  { name: "gone on both sides", index: ["r1", "a"], expect: { forget: ["f"] } },
];

describe("planSync", () => {
  it.each(rows)("$name", (row) => {
    const plan = planSync(
      new Map(row.local ? [["f", { hash: row.local }]] : []),
      row.index ? { f: entry(...row.index) } : {},
      new Map(row.remote ? [["f", remote(...row.remote)]] : []),
    );
    const empty = {
      upload: [],
      download: [],
      conflicts: [],
      remoteChanged: [],
      deletes: [],
      adopt: [],
      remoteRemoved: [],
      forget: [],
    };
    expect(plan).toEqual({ ...empty, ...row.expect });
  });
});

describe("conflictName", () => {
  const when = new Date(2026, 11, 24, 9, 5, 7);
  it("puts the stamp before the extension", () => {
    expect(conflictName("a/b/scene.html", when)).toBe(
      "a/b/scene (conflict 2026-12-24 090507).html",
    );
  });
  it("handles names with no extension and dotfiles", () => {
    expect(conflictName("notes", when)).toBe("notes (conflict 2026-12-24 090507)");
    expect(conflictName(".hidden", when)).toBe(".hidden (conflict 2026-12-24 090507)");
  });
  it("keeps only the last extension", () => {
    expect(conflictName("x.tar.gz", when)).toBe("x.tar (conflict 2026-12-24 090507).gz");
  });
});
