import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface Answer {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}
// What getfacl answers; after `after` reads it answers `later` instead.
const reader: { answer: Answer; after: number; later?: Answer; reads: number } = {
  answer: { status: 0, stdout: "", stderr: "" },
  after: Infinity,
  reads: 0,
};
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: () => {
    reader.reads += 1;
    return reader.reads > reader.after && reader.later ? reader.later : reader.answer;
  },
}));
const { aclGrant, aclsReadable, privateCacheFolder, privateCacheProblem } =
  await import("./privateCacheFolder.js");

const missing: Answer = {
  status: null,
  stdout: "",
  stderr: "",
  error: Object.assign(new Error("spawnSync getfacl ENOENT"), { code: "ENOENT" }),
};

describe.runIf(process.platform === "linux")("reading access lists", () => {
  let home: string;
  const saved = {
    HOME: process.env.HOME,
    HYPERFRAMES_CACHE_DIR: process.env.HYPERFRAMES_CACHE_DIR,
  };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "hf-acl-read-"));
    process.env.HOME = home;
    delete process.env.HYPERFRAMES_CACHE_DIR;
    mkdirSync(join(home, ".hyperframes"), { mode: 0o700 });
    Object.assign(reader, { after: Infinity, later: undefined, reads: 0 });
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(home, { recursive: true, force: true });
  });

  it.each<[string, Answer]>([
    ["getfacl fails", { status: 1, stdout: "", stderr: "getfacl: /x: Permission denied" }],
    ["getfacl times out", { status: null, stdout: "", stderr: "", error: new Error("ETIMEDOUT") }],
    ["getfacl warns but exits 0", { status: 0, stdout: "# file: /x\n", stderr: "getfacl: odd" }],
  ])("when %s, nothing is verified and the hint names no grant", (_, answer) => {
    reader.answer = answer;
    expect(aclGrant(home)).toBeUndefined();
    expect(privateCacheFolder("catalog")).toBeUndefined();
    expect(privateCacheProblem("catalog")).toMatch(/could not be read \(getfacl failed\)/);
    expect(privateCacheProblem("catalog")).toContain("HYPERFRAMES_CACHE_DIR");
    expect(privateCacheProblem("catalog")).not.toMatch(/has an access list/);
  });

  it("without getfacl, as on macOS, a cache folder is decided by its mode alone", () => {
    reader.answer = missing;
    expect(aclGrant(home)).toBeNull();
    expect(privateCacheFolder("catalog", { create: true })?.dir).toBe(
      join(home, ".hyperframes", "catalog"),
    );
    chmodSync(join(home, ".hyperframes", "catalog"), 0o755);
    expect(privateCacheFolder("catalog")).toBeUndefined();
    expect(privateCacheProblem("catalog")).toContain("chmod 700");
  });

  it("keeps Auto's work in the project where getfacl is missing", async () => {
    reader.answer = missing;
    expect(aclsReadable()).toBe(false);
    const { workFolder } = await import("../auto/output.js");
    const project = join(home, "project");
    mkdirSync(project);
    expect(() => workFolder(project, join(home, "out"), { make: true })).toThrow(
      `on this system Auto keeps its work folder in the project. Leave out --out, or use ${join(project, ".hyperframes", "auto")}.`,
    );
    expect(workFolder(project, join(project, ".hyperframes", "auto"), { make: true })).toBe(
      join(project, ".hyperframes", "auto"),
    );
  });

  it("removes the cache folder it made when the check after making it refuses", () => {
    reader.answer = { status: 0, stdout: "# file: /\nuser::rwx\n", stderr: "" };
    Object.assign(reader, {
      after: 1,
      later: { status: 0, stdout: "# file: /made\nuser:bob:rwx\n", stderr: "" },
    });
    expect(privateCacheFolder("models", { create: true })).toBeUndefined();
    expect(reader.reads).toBeGreaterThan(1);
    expect(existsSync(join(home, ".hyperframes", "models"))).toBe(false);
  });
});
