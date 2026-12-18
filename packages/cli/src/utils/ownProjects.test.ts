import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addOwnProject, isOwnProject, ownProjectsFile } from "./ownProjects.js";

let root: string;
let config: string;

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

  it("starts with the folders this CLI opened in Studio or approved outside files for, once", () => {
    const opened = folder("opened");
    const approved = folder("approved");
    const later = folder("later");
    const at = new Date().toISOString();
    const gone = join(root, "gone");
    writeFileSync(join(config, "studio-opened.json"), JSON.stringify({ [opened]: at, [gone]: at }));
    writeFileSync(join(config, "outside-files.json"), JSON.stringify({ [approved]: ["/x.png"] }));
    expect(isOwnProject(opened)).toBe(true);
    expect(isOwnProject(approved)).toBe(true);
    expect(isOwnProject(gone)).toBe(false);

    writeFileSync(join(config, "studio-opened.json"), JSON.stringify({ [later]: at }));
    expect(isOwnProject(later)).toBe(false);
  });

  it("seeds once a list the desktop app started, and keeps what the app listed", () => {
    const opened = folder("opened");
    const byApp = folder("by-app");
    const at = new Date().toISOString();
    writeFileSync(join(config, "studio-opened.json"), JSON.stringify({ [opened]: at }));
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
