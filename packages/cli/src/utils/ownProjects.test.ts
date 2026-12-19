import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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

const folder = (name: string) => {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return realpathSync.native(dir);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hf-own-projects-"));
  config = folder("config");
  vi.stubEnv("HYPERFRAMES_CONFIG_DIR", config);
});

afterEach(() => {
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
    const opened = folder("opened");
    const approved = folder("approved");
    const later = folder("later");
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
    const opened = folder("opened");
    const odd = folder("odd");
    writeFileSync(
      join(config, "studio-opened.json"),
      JSON.stringify({ [opened]: AFTER_RULE, [odd]: "yesterday" }),
    );
    expect(isOwnProject(opened)).toBe(false);
    expect(isOwnProject(odd)).toBe(false);
  });

  it("does not seed outside-file approvals from a file changed after the rule came in", () => {
    const approved = folder("approved");
    writeApprovals({ [approved]: ["/x.png"] }, AFTER_RULE);
    expect(isOwnProject(approved)).toBe(false);
  });

  it("seeds nothing on a fresh install, and a folder opened in Studio afterwards stays off the list", () => {
    const received = folder("received");
    recordStudioOpened(received);
    const saved = JSON.parse(readFileSync(ownProjectsFile(), "utf-8"));
    expect(saved).toEqual({ projects: {}, seededAt: expect.any(String) });
    expect(isOwnProject(received)).toBe(false);
  });

  it("seeds before Studio records a folder, so opening it again keeps an earlier record", () => {
    const opened = folder("opened");
    const received = folder("received");
    writeFileSync(join(config, "studio-opened.json"), JSON.stringify({ [opened]: BEFORE_RULE }));
    recordStudioOpened(opened);
    recordStudioOpened(received, new Date(BEFORE_RULE));
    expect(isOwnProject(opened)).toBe(true);
    expect(isOwnProject(received)).toBe(false);
  });

  it("seeds once a list the desktop app started, and keeps what the app listed", () => {
    const opened = folder("opened");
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
});
