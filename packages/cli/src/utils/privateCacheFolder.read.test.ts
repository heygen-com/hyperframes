import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface Answer {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}
type Reply = (paths: string[]) => Answer;
// What getfacl answers for the folders it is asked about; after `after` reads it answers `later` instead.
const reader: { answer: Reply; after: number; later?: Reply; reads: number; onRead?: () => void } =
  {
    answer: () => ok(""),
    after: Infinity,
    reads: 0,
  };
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: (_: string, args: string[]) => {
    reader.reads += 1;
    reader.onRead?.();
    const paths = args.filter((arg) => !arg.startsWith("-"));
    return (reader.reads > reader.after && reader.later ? reader.later : reader.answer)(paths);
  },
}));
// An account with no name, as in a container run under an arbitrary uid.
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  userInfo: () => {
    throw new Error("no name for this account");
  },
}));
const { aclGrant, aclsReadable, privateCacheFolder, privateCacheProblem } =
  await import("./privateCacheFolder.js");
const { workFolder } = await import("../auto/output.js");

const ok = (stdout: string): Answer => ({ status: 0, stdout, stderr: "" });
const listing = (paths: string[], grant = false) =>
  paths
    .map(
      (at, i) =>
        `# file: ${at}\nuser::rwx\n${grant && i === 0 ? "user:65534:rwx\n" : ""}group::---\nother::---\n`,
    )
    .join("\n");
const clean: Reply = (paths) => ok(listing(paths));
const granted: Reply = (paths) => ok(listing(paths, true));
const missing: Reply = () => ({
  status: null,
  stdout: "",
  stderr: "",
  error: Object.assign(new Error("spawnSync getfacl ENOENT"), { code: "ENOENT" }),
});

describe.runIf(process.platform === "linux")("reading access lists", () => {
  let home: string;
  let project: string;
  const saved = {
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    HYPERFRAMES_CACHE_DIR: process.env.HYPERFRAMES_CACHE_DIR,
  };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "hf-acl-read-"));
    process.env.HOME = home;
    delete process.env.HYPERFRAMES_CACHE_DIR;
    mkdirSync(join(home, ".hyperframes"), { mode: 0o700 });
    project = join(home, "project");
    mkdirSync(project);
    mkdirSync(join(home, "temp"), { mode: 0o700 });
    process.env.TMPDIR = join(home, "temp");
    Object.assign(reader, {
      answer: clean,
      after: Infinity,
      later: undefined,
      reads: 0,
      onRead: undefined,
    });
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    rmSync(home, { recursive: true, force: true });
  });

  it.each<[string, Reply]>([
    ["getfacl fails", () => ({ status: 1, stdout: "", stderr: "getfacl: /x: Permission denied" })],
    [
      "getfacl times out",
      () => ({ status: null, stdout: "", stderr: "", error: new Error("ETIMEDOUT") }),
    ],
    ["getfacl warns but exits 0", (paths) => ({ ...clean(paths), stderr: "getfacl: odd" })],
    ["getfacl prints nothing and exits 0", () => ok("")],
    ["getfacl leaves a folder out", (paths) => clean(paths.slice(1))],
    [
      "getfacl lists a folder without its other:: entry",
      (paths) => ok(listing(paths).replace(/other::---\n$/, "")),
    ],
  ])("when %s, nothing is verified and the hint names no grant", (_, answer) => {
    reader.answer = answer;
    expect(aclGrant(home)).toBeUndefined();
    expect(privateCacheFolder("catalog")).toBeUndefined();
    expect(privateCacheProblem("catalog")).toMatch(/could not be read \(getfacl failed\)/);
    expect(privateCacheProblem("catalog")).toContain("HYPERFRAMES_CACHE_DIR");
    expect(privateCacheProblem("catalog")).not.toMatch(/has an access list/);
  });

  it.each<[string, Reply]>([
    ["getfacl is gone after the check that it is there", missing],
    ["getfacl prints nothing and exits 0", () => ok("")],
    ["getfacl leaves a folder out", (paths) => clean(paths.slice(1))],
  ])("when %s, Auto takes no folder outside the project", (_, later) => {
    Object.assign(reader, { after: 1, later });
    expect(() => workFolder(project, join(home, "temp", "r1"), { make: true })).toThrow(
      /outside a private folder of yours/,
    );
    reader.reads = 0;
    expect(() =>
      workFolder(project, join(home, ".hyperframes", "auto", "r1"), { make: true }),
    ).toThrow(/outside a private folder of yours/);
    expect(existsSync(join(home, ".hyperframes", "auto"))).toBe(false);
  });

  it("with a complete clean read, Auto takes a folder in the person's temp folder", () => {
    expect(workFolder(project, join(home, "temp", "r1"), { make: true })).toBe(
      join(home, "temp", "r1"),
    );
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

  it("keeps Auto's work in the project where getfacl is missing", () => {
    reader.answer = missing;
    expect(aclsReadable()).toBe(false);
    expect(() => workFolder(project, join(home, "out"), { make: true })).toThrow(
      `on this system Auto keeps its work folder in the project. Leave out --out, or use ${join(project, ".hyperframes", "auto")}.`,
    );
    expect(workFolder(project, join(project, ".hyperframes", "auto"), { make: true })).toBe(
      join(project, ".hyperframes", "auto"),
    );
  });

  it("an account with no name gets a cache folder, and a grant is still named", () => {
    expect(privateCacheFolder("catalog", { create: true })?.dir).toBe(
      join(home, ".hyperframes", "catalog"),
    );
    reader.answer = granted;
    expect(privateCacheProblem("catalog")).toMatch(/has an access list/);
  });

  it("removes the cache folder it made when the check after making it refuses", () => {
    Object.assign(reader, { after: 1, later: granted });
    expect(privateCacheFolder("models", { create: true })).toBeUndefined();
    expect(reader.reads).toBeGreaterThan(1);
    expect(existsSync(join(home, ".hyperframes", "models"))).toBe(false);
  });

  it("leaves a cache folder another run has written into while this one refuses", () => {
    const theirs = join(home, ".hyperframes", "models", "theirs.bin");
    Object.assign(reader, { after: 1, later: granted });
    reader.onRead = () => {
      if (reader.reads === 2) writeFileSync(theirs, "kept");
    };
    expect(privateCacheFolder("models", { create: true })).toBeUndefined();
    expect(existsSync(theirs)).toBe(true);
  });

  it("leaves a cache folder another run made first", () => {
    const folder = join(home, ".hyperframes", "models");
    Object.assign(reader, { after: 1, later: granted });
    reader.onRead = () => {
      if (reader.reads === 1) mkdirSync(folder, { mode: 0o700 });
    };
    expect(privateCacheFolder("models", { create: true })).toBeUndefined();
    expect(existsSync(folder)).toBe(true);
  });
});
