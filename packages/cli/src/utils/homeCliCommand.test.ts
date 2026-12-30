import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const home = vi.hoisted(() => ({ dir: "" }));
vi.mock("node:os", async (actual) => ({
  ...(await actual<typeof import("node:os")>()),
  homedir: () => home.dir,
}));

const { privateHomeFolder } = await import("./homeCliCommand.js");

describe("privateHomeFolder where the OS has no user ids", () => {
  const realGeteuid = process.geteuid;
  let root = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "hf-home-above-"));
    home.dir = join(root, "Users", "me");
    mkdirSync(home.dir, { recursive: true });
    Object.defineProperty(process, "geteuid", { value: undefined, configurable: true });
  });
  afterEach(() => {
    Object.defineProperty(process, "geteuid", { value: realGeteuid, configurable: true });
    rmSync(root, { recursive: true, force: true });
  });

  it("starts npm in a home folder with no npm project above it", () => {
    expect(privateHomeFolder("The skills install")).toEqual({ cwd: home.dir });
  });

  it.each([
    ["node_modules", "folder"],
    ["package.json", "file"],
    [".npmrc", "file"],
  ])("refuses when a folder above home holds %s", (name, kind) => {
    const planted = join(root, name);
    if (kind === "folder") mkdirSync(join(planted, "skills"), { recursive: true });
    else writeFileSync(planted, "{}");
    const location = privateHomeFolder("The skills install");
    expect(location).not.toHaveProperty("cwd");
    expect(location).toMatchObject({ reason: expect.stringContaining(planted) });
  });

  it("refuses for a node_modules folder just above home", () => {
    mkdirSync(join(root, "Users", "node_modules"));
    expect(privateHomeFolder()).toMatchObject({
      reason: expect.stringContaining(join(root, "Users", "node_modules")),
    });
  });

  it("leaves npm files inside home itself alone", () => {
    writeFileSync(join(home.dir, "package.json"), "{}");
    mkdirSync(join(home.dir, "node_modules"));
    expect(privateHomeFolder()).toEqual({ cwd: home.dir });
  });
});
