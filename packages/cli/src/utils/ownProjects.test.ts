import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Creation times, inodes and device ids a test sets for its folders: a test cannot make a folder in the past, make a
// file system give a freed inode out again, or mount another volume, on every file system.
const births = vi.hoisted(() => new Map<string, number>());
const inodes = vi.hoisted(() => new Map<string, bigint>());
const devices = vi.hoisted(() => new Map<string, bigint>());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const statSync = ((path: string, options?: { bigint?: boolean }) => {
    const stats = actual.statSync(path, options as never);
    if (!options?.bigint || !stats) return stats;
    const born = births.get(String(path));
    const ino = inodes.get(String(path));
    const dev = devices.get(String(path));
    if (born !== undefined)
      Object.assign(stats, { birthtimeMs: BigInt(born), birthtimeNs: BigInt(born) * 1_000_000n });
    if (ino !== undefined) Object.assign(stats, { ino });
    if (dev !== undefined) Object.assign(stats, { dev });
    return stats;
  }) as typeof actual.statSync;
  return { ...actual, statSync };
});

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addOwnProject, isOwnProject, ownProjectsFile } from "./ownProjects.js";
import { recordStudioOpened } from "./studioOpened.js";

let root: string;
let config: string;

// The own-projects rule came in on 2026-12-17; records from before it are the only ones the seed takes.
const BEFORE_RULE = "2026-11-01T00:00:00.000Z";
const AFTER_RULE = "2026-12-18T00:00:00.000Z";
const writeApprovals = (record: Record<string, string[]>, changedAt: string) => {
  const file = join(config, "outside-files.json");
  writeFileSync(file, JSON.stringify(record));
  utimesSync(file, new Date(changedAt), new Date(changedAt));
};

const folder = (name: string, bornAt?: string) => {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  const real = realpathSync.native(dir);
  if (bornAt) births.set(real, Date.parse(bornAt));
  return real;
};

/** Deletes a folder and makes a different one at its path. */
const replace = (dir: string, bornAt?: string) => {
  rmSync(dir, { recursive: true, force: true });
  births.delete(dir);
  mkdirSync(dir);
  if (bornAt) births.set(dir, Date.parse(bornAt));
};

const LONG_BEFORE = "2026-10-01T00:00:00.000Z";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hf-own-projects-"));
  config = folder("config");
  vi.stubEnv("HYPERFRAMES_CONFIG_DIR", config);
});

afterEach(() => {
  births.clear();
  inodes.clear();
  devices.clear();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("the own-projects list", () => {
  it("lists a project once it is added, and keeps the list in the CLI's config folder", () => {
    const made = folder("made");
    expect(isOwnProject(made)).toBe(false);
    expect(addOwnProject(made)).toBe(true);
    expect(isOwnProject(made)).toBe(true);
    expect(isOwnProject(join(made, "."))).toBe(true);
    expect(ownProjectsFile()).toBe(join(config, "own-projects.json"));
    const saved = JSON.parse(readFileSync(ownProjectsFile(), "utf-8"));
    expect(Object.keys(saved.projects)).toEqual([made]);
  });

  it("starts with the folders this CLI opened in Studio or approved outside files for before the rule, once", () => {
    const opened = folder("opened", LONG_BEFORE);
    const approved = folder("approved", LONG_BEFORE);
    const later = folder("later", LONG_BEFORE);
    const gone = join(root, "gone");
    writeFileSync(
      join(config, "studio-opened.json"),
      JSON.stringify({ [opened]: BEFORE_RULE, [gone]: BEFORE_RULE }),
    );
    writeApprovals({ [approved]: ["/x.png"] }, BEFORE_RULE);
    expect(isOwnProject(opened)).toBe(true);
    expect(isOwnProject(approved)).toBe(true);
    expect(isOwnProject(gone)).toBe(false);

    writeFileSync(join(config, "studio-opened.json"), JSON.stringify({ [later]: BEFORE_RULE }));
    expect(isOwnProject(later)).toBe(false);
  });

  it("does not seed a folder Studio opened after the rule came in, or one with an unreadable time", () => {
    const opened = folder("opened", LONG_BEFORE);
    const odd = folder("odd", LONG_BEFORE);
    writeFileSync(
      join(config, "studio-opened.json"),
      JSON.stringify({ [opened]: AFTER_RULE, [odd]: "yesterday" }),
    );
    expect(isOwnProject(opened)).toBe(false);
    expect(isOwnProject(odd)).toBe(false);
  });

  it("does not seed outside-file approvals from a file changed after the rule came in", () => {
    const approved = folder("approved", LONG_BEFORE);
    writeApprovals({ [approved]: ["/x.png"] }, AFTER_RULE);
    expect(isOwnProject(approved)).toBe(false);
  });

  it("seeds nothing on a fresh install, and a folder opened in Studio afterwards stays off the list", () => {
    const received = folder("received");
    recordStudioOpened(received);
    const saved = JSON.parse(readFileSync(ownProjectsFile(), "utf-8"));
    expect(saved).toEqual({ projects: {}, folders: {}, seededAt: expect.any(String) });
    expect(isOwnProject(received)).toBe(false);
  });

  it("seeds before Studio records a folder, so opening it again keeps an earlier record", () => {
    const opened = folder("opened", LONG_BEFORE);
    const received = folder("received", LONG_BEFORE);
    writeFileSync(join(config, "studio-opened.json"), JSON.stringify({ [opened]: BEFORE_RULE }));
    recordStudioOpened(opened);
    recordStudioOpened(received, new Date(BEFORE_RULE));
    expect(isOwnProject(opened)).toBe(true);
    expect(isOwnProject(received)).toBe(false);
  });

  it("seeds once a list the desktop app started, and keeps what the app listed", () => {
    const opened = folder("opened", LONG_BEFORE);
    const byApp = folder("by-app");
    const at = new Date().toISOString();
    writeFileSync(join(config, "studio-opened.json"), JSON.stringify({ [opened]: BEFORE_RULE }));
    writeFileSync(ownProjectsFile(), JSON.stringify({ projects: { [byApp]: at }, other: 1 }));
    expect(isOwnProject(opened)).toBe(true);
    expect(isOwnProject(byApp)).toBe(true);
    const saved = JSON.parse(readFileSync(ownProjectsFile(), "utf-8"));
    expect(saved.other).toBe(1);
    expect(typeof saved.seededAt).toBe("string");
  });

  it("does not take a different folder made later at a listed project's path for it", () => {
    const made = folder("made", BEFORE_RULE);
    expect(addOwnProject(made)).toBe(true);
    replace(made, AFTER_RULE);
    expect(isOwnProject(made)).toBe(false);
  });

  it("tells a folder apart from a later one that was given the same inode", () => {
    const made = folder("made", BEFORE_RULE);
    inodes.set(made, 42n);
    expect(addOwnProject(made)).toBe(true);
    births.set(made, Date.parse(LONG_BEFORE));
    expect(isOwnProject(made)).toBe(true);

    replace(made, AFTER_RULE);
    inodes.set(made, 42n);
    expect(isOwnProject(made)).toBe(false);
  });

  it("does not take a folder made at the old path of a listed project that moved", () => {
    const made = folder("made");
    expect(addOwnProject(made)).toBe(true);
    renameSync(made, join(root, "moved"));
    mkdirSync(made);
    expect(isOwnProject(made)).toBe(false);
  });

  it("keeps a listed project its own after edits inside it", () => {
    const made = folder("made");
    expect(addOwnProject(made)).toBe(true);
    writeFileSync(join(made, "index.html"), "<p>edited</p>");
    mkdirSync(join(made, "assets"));
    rmSync(join(made, "index.html"));
    utimesSync(made, new Date(), new Date());
    expect(isOwnProject(made)).toBe(true);
  });

  it("takes a project the desktop app listed with only a time while it is the folder that was there then", () => {
    const byApp = folder("by-app", LONG_BEFORE);
    const later = folder("later", AFTER_RULE);
    writeFileSync(
      ownProjectsFile(),
      JSON.stringify({
        projects: { [byApp]: BEFORE_RULE, [later]: BEFORE_RULE },
        seededAt: BEFORE_RULE,
      }),
    );
    inodes.set(byApp, 7n);
    expect(isOwnProject(byApp)).toBe(true);
    expect(isOwnProject(later)).toBe(false);

    replace(byApp, LONG_BEFORE);
    inodes.set(byApp, 8n);
    expect(isOwnProject(byApp)).toBe(false);
  });

  it("takes a folder whose creation time reads a moment after the time it was listed", () => {
    const byApp = folder("by-app", "2026-11-01T00:00:01.000Z");
    writeFileSync(
      ownProjectsFile(),
      JSON.stringify({ projects: { [byApp]: BEFORE_RULE }, seededAt: BEFORE_RULE }),
    );
    expect(isOwnProject(byApp)).toBe(true);
  });

  it("checks a project again when an older CLI lists its path anew", () => {
    const made = folder("made", LONG_BEFORE);
    expect(addOwnProject(made, new Date(BEFORE_RULE))).toBe(true);
    replace(made, AFTER_RULE);
    const saved = JSON.parse(readFileSync(ownProjectsFile(), "utf-8"));
    saved.projects[made] = "2026-12-01T00:00:00.000Z";
    writeFileSync(ownProjectsFile(), JSON.stringify(saved));
    expect(isOwnProject(made)).toBe(false);

    saved.projects[made] = new Date().toISOString();
    writeFileSync(ownProjectsFile(), JSON.stringify(saved));
    expect(isOwnProject(made)).toBe(true);
  });

  it("does not seed a folder made after its Studio record, and still seeds an untouched one", () => {
    const opened = folder("opened", LONG_BEFORE);
    const untouched = folder("untouched", LONG_BEFORE);
    writeFileSync(
      join(config, "studio-opened.json"),
      JSON.stringify({ [opened]: BEFORE_RULE, [untouched]: BEFORE_RULE }),
    );
    replace(opened, AFTER_RULE);
    expect(isOwnProject(opened)).toBe(false);
    expect(isOwnProject(untouched)).toBe(true);
    const saved = JSON.parse(readFileSync(ownProjectsFile(), "utf-8"));
    expect(Object.keys(saved.projects)).toEqual([untouched]);
  });

  it("does not seed a folder made after the outside-file approvals were last written", () => {
    const approved = folder("approved", AFTER_RULE);
    writeApprovals({ [approved]: ["/x.png"] }, BEFORE_RULE);
    expect(isOwnProject(approved)).toBe(false);
  });

  it("lists nothing from a damaged list and never writes over it", () => {
    const made = folder("made");
    writeFileSync(ownProjectsFile(), "{oops");
    expect(isOwnProject(made)).toBe(false);
    expect(addOwnProject(made)).toBe(false);
    expect(readFileSync(ownProjectsFile(), "utf-8")).toBe("{oops");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps a list it may not read instead of starting a new one over it",
    () => {
      const made = folder("made");
      const other = folder("other");
      expect(addOwnProject(made)).toBe(true);
      const saved = readFileSync(ownProjectsFile(), "utf-8");
      chmodSync(ownProjectsFile(), 0o000);
      expect(isOwnProject(made)).toBe(false);
      expect(addOwnProject(other)).toBe(false);
      chmodSync(ownProjectsFile(), 0o600);
      expect(readFileSync(ownProjectsFile(), "utf-8")).toBe(saved);
    },
  );

  it("does not list a folder by a record inside a project", () => {
    const downloaded = folder("downloaded");
    mkdirSync(join(downloaded, ".hyperframes"));
    writeFileSync(
      join(downloaded, ".hyperframes", "own-projects.json"),
      JSON.stringify({ [downloaded]: new Date().toISOString() }),
    );
    expect(isOwnProject(downloaded)).toBe(false);
  });

  it("does not take a folder for the listed one where the file system reports inode 0", () => {
    const made = folder("made", BEFORE_RULE);
    inodes.set(made, 0n);
    expect(addOwnProject(made)).toBe(true);
    expect(isOwnProject(made)).toBe(false);
    replace(made, AFTER_RULE);
    inodes.set(made, 0n);
    expect(isOwnProject(made)).toBe(false);
  });

  it("does not take a folder for the listed one where the file system keeps no creation time", () => {
    const made = folder("made", BEFORE_RULE);
    births.set(made, 0);
    expect(addOwnProject(made)).toBe(true);
    expect(isOwnProject(made)).toBe(false);
    replace(made, AFTER_RULE);
    births.set(made, 0);
    expect(isOwnProject(made)).toBe(false);
  });

  it("does not take a folder for the listed one with neither an inode nor a creation time", () => {
    const made = folder("made", BEFORE_RULE);
    inodes.set(made, 0n);
    births.set(made, 0);
    expect(addOwnProject(made)).toBe(true);
    expect(isOwnProject(made)).toBe(false);
    const saved = JSON.parse(readFileSync(ownProjectsFile(), "utf-8"));
    expect(saved.folders).toEqual({});
  });

  it("does not take a later folder given the same inode with no creation time", () => {
    const made = folder("made", BEFORE_RULE);
    inodes.set(made, 42n);
    expect(addOwnProject(made)).toBe(true);
    expect(isOwnProject(made)).toBe(true);
    replace(made);
    inodes.set(made, 42n);
    births.set(made, 0);
    expect(isOwnProject(made)).toBe(false);
  });

  it("does not take a folder on a different volume mounted at the listed path", () => {
    const made = folder("made", BEFORE_RULE);
    inodes.set(made, 42n);
    devices.set(made, 1n);
    expect(addOwnProject(made)).toBe(true);
    expect(isOwnProject(made)).toBe(true);
    devices.set(made, 2n);
    expect(isOwnProject(made)).toBe(false);
  });

  it("does not pin a path listed with only a time on a creation time of 0", () => {
    const byApp = folder("by-app", LONG_BEFORE);
    births.set(byApp, 0);
    writeFileSync(
      ownProjectsFile(),
      JSON.stringify({ projects: { [byApp]: BEFORE_RULE }, seededAt: BEFORE_RULE }),
    );
    expect(isOwnProject(byApp)).toBe(false);
  });
});
