import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkCacheKey, readCachedPass, storePass } from "./checkCache.js";
import type { CheckOptions, CheckReport } from "./checkTypes.js";

const BASE_OPTIONS: CheckOptions = {
  samples: 5,
  atTransitions: true,
  maxIssues: 50,
  collapseStatic: true,
  tolerance: 0.01,
  timeout: 30_000,
  contrast: true,
  strict: false,
  snapshots: false,
};

const PASS = { ok: true, findings: [] } as unknown as CheckReport;
const made: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the check cache", () => {
  it("stores a pass and replays it under the same key", () => {
    const project = temp("hf-check-cache-");
    storePass(project, "key", PASS);
    expect(readCachedPass(project, "key")?.ok).toBe(true);
    expect(readCachedPass(project, "other")).toBeUndefined();
  });

  it("ignores video-state backup, invalid copies, and atomic temp siblings in the check cache key", () => {
    const project = temp("hf-check-cache-bak-");
    mkdirSync(join(project, ".hyperframes"), { recursive: true });
    writeFileSync(join(project, "index.html"), "<html></html>");
    const before = checkCacheKey(project, BASE_OPTIONS, "0.10.32", "chrome-test");
    writeFileSync(join(project, ".hyperframes", "video-state.json.bak"), '{"version":1}');
    writeFileSync(join(project, ".hyperframes", "video-state.json.invalid-1234"), "{bad");
    writeFileSync(join(project, ".hyperframes", "video-state.json.bak.hf1a2b3c.tmp"), "{}");
    const after = checkCacheKey(project, BASE_OPTIONS, "0.10.32", "chrome-test");
    expect(before).toBeDefined();
    expect(after).toBe(before);
  });

  it("keeps the key when the check writes its own codec record, and changes it for a script put there", () => {
    const project = temp("hf-check-cache-codec-");
    mkdirSync(join(project, ".hyperframes"), { recursive: true });
    writeFileSync(join(project, "index.html"), "<html></html>");
    const key = () => checkCacheKey(project, BASE_OPTIONS, "0.10.32", "chrome-test");
    const before = key();
    writeFileSync(join(project, ".hyperframes", "media-codec-cache.json"), '{"v":2}');
    writeFileSync(join(project, ".hyperframes", "media-codec-cache.json.hf1a2b3c.tmp"), "{");
    expect(before).toBeDefined();
    expect(key()).toBe(before);
    writeFileSync(join(project, ".hyperframes", "page.js.hf1a2b3c.tmp"), "1");
    expect(key()).not.toBe(before);
  });

  // A received project can carry a link at the record or at a folder above it.
  it.skipIf(process.platform === "win32").each([
    ["check.json", [".hyperframes", "cache"], "check.json"],
    ["cache", [".hyperframes"], "cache"],
    [".hyperframes", [], ".hyperframes"],
  ])("never writes through a link at %s", (_what, folders, linked) => {
    const project = temp("hf-check-cache-");
    const outside = temp("hf-check-outside-");
    // The link's target holds what the write would land on, at each depth.
    mkdirSync(join(outside, "cache"), { recursive: true });
    for (const file of ["victim", join("cache", "check.json"), "check.json"])
      writeFileSync(join(outside, file), "the person's file");
    mkdirSync(join(project, ...folders), { recursive: true });
    const target = linked === "check.json" ? join(outside, "victim") : outside;
    symlinkSync(target, join(project, ...folders, linked));
    const before = readdirSync(outside, { recursive: true }).sort();

    storePass(project, "key", PASS);

    for (const file of ["victim", join("cache", "check.json"), "check.json"])
      expect(readFileSync(join(outside, file), "utf8")).toBe("the person's file");
    expect(readdirSync(outside, { recursive: true }).sort()).toEqual(before);
  });
});

it("does not replay the default page's pass for a different entry in the same project", () => {
  const project = temp("hf-check-entry-");
  writeFileSync(join(project, "index.html"), "<html></html>");
  writeFileSync(join(project, "portrait.html"), "<html></html>");
  const key = checkCacheKey(project, BASE_OPTIONS, "1", "chrome");
  expect(key).toBeDefined();
  expect(checkCacheKey(project, BASE_OPTIONS, "1", "chrome", "portrait.html")).not.toBe(key);
});
