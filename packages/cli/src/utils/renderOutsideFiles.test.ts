import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addOwnProject, isOwnProject, ownProjectsFile } from "./ownProjects.js";
import { outsideAssetsAllowedOrWarn } from "./renderOutsideFiles.js";
import { recordStudioOpened } from "./studioOpened.js";

let root: string;
let projectDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hf-render-outside-"));
  vi.stubEnv("HYPERFRAMES_CONFIG_DIR", join(root, "config"));
  projectDir = join(root, "downloaded");
  mkdirSync(projectDir);
  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside", "photo.png"), "x");
  writeFileSync(join(projectDir, "index.html"), '<img src="../outside/photo.png">');
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("outsideAssetsAllowedOrWarn", () => {
  it("leaves out the outside files of a project with no record that is not the person's own", () => {
    expect(outsideAssetsAllowedOrWarn(projectDir, undefined)).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("../outside/photo.png"));
    expect(isOwnProject(projectDir)).toBe(false);
  });

  it("leaves them out of a folder this version opened in Studio before the list was ever read", () => {
    recordStudioOpened(projectDir);
    expect(outsideAssetsAllowedOrWarn(projectDir, undefined)).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("../outside/photo.png"));
    expect(isOwnProject(projectDir)).toBe(false);
  });

  it("takes them with --include-outside-files, and lists the project for later renders", () => {
    expect(outsideAssetsAllowedOrWarn(projectDir, undefined, true)).toBe(true);
    expect(isOwnProject(projectDir)).toBe(true);
    expect(outsideAssetsAllowedOrWarn(projectDir, undefined)).toBe(true);
  });

  it("leaves them out of a different folder put at the path of a listed project that was deleted", () => {
    expect(addOwnProject(projectDir)).toBe(true);
    expect(outsideAssetsAllowedOrWarn(projectDir, undefined)).toBe(true);
    rmSync(projectDir, { recursive: true });
    mkdirSync(projectDir);
    writeFileSync(join(projectDir, "index.html"), '<img src="../outside/photo.png">');
    expect(outsideAssetsAllowedOrWarn(projectDir, undefined)).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("../outside/photo.png"));
  });

  it("names the list it could not add the project to", () => {
    mkdirSync(join(root, "config"));
    writeFileSync(ownProjectsFile(), "{oops");
    expect(outsideAssetsAllowedOrWarn(projectDir, undefined, true)).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(ownProjectsFile()));
  });
});
