import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChildCliError, childCli } from "./childCli.js";
import { selfCommand, useCli, useProjectFolders } from "./cutouts.js";

describe.skipIf(process.platform === "win32")("the CLI the steps bundle starts", () => {
  let root: string;
  let project: string;
  let work: string;
  let installed: string;
  const path = process.env.PATH;

  const program = (dir: string, marker: string) => {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "hyperframes");
    writeFileSync(file, `#!/bin/sh\necho ${marker} > "${join(root, "ran")}"\n`, { mode: 0o755 });
    return file;
  };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "hf-auto-cli-")));
    project = join(root, "project");
    work = join(project, ".hyperframes", "auto");
    mkdirSync(work, { recursive: true });
    installed = program(join(root, "installed", "bin"), "installed");
  });
  afterEach(() => {
    process.env.PATH = path;
    useCli(() => [process.execPath, []]);
    rmSync(root, { recursive: true, force: true });
  });

  it("is found by absolute path in a trusted PATH folder when HF_AUTO_CLI is unset", () => {
    process.env.PATH = join(root, "installed", "bin");
    expect(childCli(undefined, [project, work])).toEqual([installed, []]);
  });

  it("never comes from the project or work folder, though PATH names it", () => {
    for (const inProject of [join(project, "node_modules", ".bin"), join(work, "bin")]) {
      program(inProject, "project copy");
      process.env.PATH = inProject;
      expect(() => childCli(undefined, [project, work])).toThrow(ChildCliError);
      expect(() => childCli(join(inProject, "hyperframes"), [project, work])).toThrow(
        ChildCliError,
      );
    }
  });

  it("is refused when no trusted folder has it, rather than started by bare name", () => {
    process.env.PATH = join(root, "empty");
    expect(() => childCli(undefined, [project, work])).toThrow(/HF_AUTO_CLI/);
  });

  it("takes HF_AUTO_CLI only as an absolute path or a program name", () => {
    expect(() => childCli("./hyperframes", [project, work])).toThrow(ChildCliError);
    expect(() => childCli("bin/hyperframes", [project, work])).toThrow(ChildCliError);
    expect(childCli(installed, [project, work])).toEqual([installed, []]);
  });

  it("runs a .js CLI under this Node", () => {
    const script = join(root, "installed", "cli.js");
    writeFileSync(script, "");
    expect(childCli(script, [project, work])).toEqual([process.execPath, [script]]);
  });

  it("starts the one it found, never a copy in the working folder", async () => {
    program(project, "project copy");
    process.env.PATH = `.:${join(root, "installed", "bin")}`;
    useCli((folders) => childCli(undefined, folders));
    useProjectFolders(project, work);
    const [command, args] = selfCommand(["--version"]);
    expect(isAbsolute(command)).toBe(true);
    await promisify(execFile)(command, args, { cwd: project });
    expect(readFileSync(join(root, "ran"), "utf8").trim()).toBe("installed");
  });

  it("is checked against the project and work folder of the opened run", () => {
    program(join(project, "bin"), "project copy");
    process.env.PATH = `${join(project, "bin")}:${join(root, "installed", "bin")}`;
    useCli((folders) => childCli(undefined, folders));
    useProjectFolders(join(root, "elsewhere"), join(root, "elsewhere", ".hyperframes", "auto"));
    expect(selfCommand([])[0]).toBe(join(project, "bin", "hyperframes"));
    useProjectFolders(project, work);
    expect(() => selfCommand([])).toThrow(ChildCliError);
  });

  it("is never started by a name without a folder", () => {
    useCli(() => ["hyperframes", []]);
    expect(() => selfCommand(["snapshot"])).toThrow(/absolute path/);
  });
});
