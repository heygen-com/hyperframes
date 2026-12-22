import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyTemplateInto, resolveStaticTemplateDir } from "./init.js";

let root: string;

function put(file: string, text: string): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hf-template-source-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("resolveStaticTemplateDir", () => {
  // Installed layout: <root>/node_modules/@hyperframes/cli/dist, four levels below <root>.
  const dist = () => join(root, "node_modules", "@hyperframes", "cli", "dist");

  it("published layout ignores a folder beside the install", () => {
    put(join(dist(), "templates", "blank", "index.html"), "bundled");
    put(join(root, "registry", "examples", "blank", "index.html"), "beside");
    put(join(root, "registry", "examples", "blank", "package.json"), "{}");

    const dir = resolveStaticTemplateDir(dist(), "blank", false);
    const project = join(root, "project");
    mkdirSync(project);
    copyTemplateInto(dir, project);

    expect(dir).toBe(join(dist(), "templates", "blank"));
    expect(existsSync(join(project, "package.json"))).toBe(false);
    expect(readFileSync(join(project, "index.html"), "utf-8")).toBe("bundled");
  });

  it("published layout leaves an id with no bundled copy for the registry fetch", () => {
    put(join(root, "registry", "examples", "ghost", "index.html"), "beside");
    const dir = resolveStaticTemplateDir(dist(), "ghost", false);
    expect(existsSync(join(dir, "index.html"))).toBe(false);
  });

  it("source layout still reads the repo registry", () => {
    const moduleDir = join(root, "repo", "packages", "cli", "src", "commands");
    put(join(root, "repo", "registry", "examples", "foo", "index.html"), "repo");
    expect(resolveStaticTemplateDir(moduleDir, "foo", true)).toBe(
      join(root, "repo", "registry", "examples", "foo"),
    );
  });
});
