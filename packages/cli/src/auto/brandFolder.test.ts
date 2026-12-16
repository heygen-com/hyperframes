import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { brandIn, brandOf } from "./brand.js";
import { brandNote } from "./brandFolder.js";

let project = "";
let dir = "";
beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "hf-brand-folder-"));
  dir = join(project, ".hyperframes", "brand");
  mkdirSync(join(dir, "fonts"), { recursive: true });
  mkdirSync(join(dir, "logos"), { recursive: true });
  writeFileSync(join(dir, "fonts", "Acme-Bold.woff2"), "font");
  writeFileSync(join(dir, "fonts", "Acme-Text.woff2"), "font");
  writeFileSync(join(dir, "logos", "acme.svg"), "<svg/>");
  writeFileSync(join(dir, "logos", "acme-mark.png"), "png");
  writeFileSync(join(project, "outside.woff2"), "font");
});
afterEach(() => rmSync(project, { recursive: true, force: true }));

const kit = (over: object = {}) =>
  writeFileSync(
    join(dir, "brand.json"),
    JSON.stringify({
      id: "bk_1",
      name: "Acme",
      colors: [
        { hex: "#ff5a2b", role: "primary" },
        { hex: "#FFFFFF", role: "background" },
        { hex: "#111111", role: "text" },
      ],
      fonts: [
        {
          family: "Acme Display",
          role: "heading",
          file: "fonts/Acme-Bold.woff2",
        },
        { family: "Acme Text", role: "body", file: "fonts/Acme-Text.woff2" },
      ],
      logos: [
        { file: "logos/acme-mark.png", kind: "mark" },
        { file: "logos/acme.svg", kind: "full" },
      ],
      ...over,
    }),
  );

describe("brandNote", () => {
  it("writes the lines the run reads a Desktop kit from", () => {
    kit();
    const note = brandNote(project, dir);
    expect(note).not.toBeNull();
    const { block } = brandIn(`make it punchy\n\n${note}`);
    expect(block).not.toBeNull();
    const brand = brandOf(project, block!);
    expect(brand.name).toBe("Acme");
    expect(brand.fonts).toEqual([
      {
        family: "Acme Display",
        weight: 700,
        file: join(dir, "fonts", "Acme-Bold.woff2"),
      },
      {
        family: "Acme Text",
        weight: 400,
        file: join(dir, "fonts", "Acme-Text.woff2"),
      },
    ]);
    expect(brand.logo).toBe(join(dir, "logos", "acme.svg"));
    expect(block).toContain("Colors: primary #FF5A2B (primary), background #FFFFFF (background)");
  });

  it("is no kit when the folder has none", () => {
    expect(brandNote(project, join(project, "nowhere"))).toBeNull();
  });

  it("is no kit without a colour", () => {
    kit({ colors: [{ hex: "red", role: "primary" }] });
    expect(brandNote(project, dir)).toBeNull();
  });

  it("leaves out a file outside the kit's folder", () => {
    kit({
      fonts: [
        {
          family: "Acme Display",
          role: "heading",
          file: "../../outside.woff2",
        },
        { family: "Acme Text", role: "body", file: "fonts/Acme-Text.woff2" },
      ],
    });
    const brand = brandOf(project, brandIn(brandNote(project, dir)!).block!);
    expect(brand.fonts.map((face) => face.family)).toEqual(["Acme Text"]);
  });

  it("lists no file from a kit folder that is a link out of the project", () => {
    kit();
    const elsewhere = mkdtempSync(join(tmpdir(), "hf-brand-folder-elsewhere-"));
    cpSync(dir, join(elsewhere, "brand"), { recursive: true });
    const linked = join(project, ".hyperframes", "linked-brand");
    symlinkSync(join(elsewhere, "brand"), linked, "junction");
    const note = brandNote(project, linked);
    rmSync(elsewhere, { recursive: true, force: true });
    expect(note).not.toBeNull();
    expect(note).not.toMatch(/Font files|Logos/);
  });
});
