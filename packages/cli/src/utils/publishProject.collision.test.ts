import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AdmZip from "adm-zip";
import { parseHTML } from "linkedom";
import { describe, expect, it, onTestFinished } from "vitest";
import { createPublishArchive, readStaged, stagePublishFiles } from "./publishProject.js";

const sources = (html: string) =>
  [...parseHTML(html).document.querySelectorAll("img")].map((img) => img.getAttribute("src"));

describe("an outside file whose _ext name is already taken", () => {
  it.each([Infinity, 1])(
    "gets the next free name and leaves project files intact (on-disk threshold %s)",
    (threshold) => {
      const root = mkdtempSync(join(tmpdir(), "hf-publish-collision-"));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const project = join(root, "film", "project");
      mkdirSync(join(project, "_ext", "shared"), { recursive: true });
      mkdirSync(join(root, "film", "shared"));
      mkdirSync(join(root, "shared"));
      writeFileSync(join(project, "_ext", "shared", "logo.png"), "project logo");
      writeFileSync(join(project, "_ext", "shared", "logo_2.png"), "project logo 2");
      writeFileSync(join(root, "film", "shared", "logo.png"), "outside logo");
      writeFileSync(join(root, "shared", "logo.png"), "farther logo");
      const html =
        '<html><body><img src="_ext/shared/logo.png"><img src="_ext/shared/logo_2.png">' +
        '<img src="../shared/logo.png"><img src="../shared/logo.png"><img src="../../shared/logo.png"></body></html>';
      writeFileSync(join(project, "index.html"), html);

      const files = stagePublishFiles(project, threshold);
      const contents = new Map([...files].map(([key, file]) => [key, readStaged(file).toString()]));
      expect(contents).toEqual(
        new Map([
          ["index.html", expect.any(String)],
          ["_ext/shared/logo.png", "project logo"],
          ["_ext/shared/logo_2.png", "project logo 2"],
          ["_ext/shared/logo_3.png", "outside logo"],
          ["_ext/shared/logo_4.png", "farther logo"],
        ]),
      );
      const rewritten = [
        "_ext/shared/logo.png",
        "_ext/shared/logo_2.png",
        "_ext/shared/logo_3.png",
        "_ext/shared/logo_3.png",
        "_ext/shared/logo_4.png",
      ];
      expect(sources(contents.get("index.html")!)).toEqual(rewritten);

      const archive = createPublishArchive(project);
      const zip = new AdmZip(archive.buffer);
      expect(archive.fileCount).toBe(5);
      expect(zip.readAsText("_ext/shared/logo.png")).toBe("project logo");
      expect(zip.readAsText("_ext/shared/logo_2.png")).toBe("project logo 2");
      expect(zip.readAsText("_ext/shared/logo_3.png")).toBe("outside logo");
      expect(zip.readAsText("_ext/shared/logo_4.png")).toBe("farther logo");
      expect(sources(zip.readAsText("index.html"))).toEqual(rewritten);
      expect(readFileSync(join(project, "index.html"), "utf-8")).toBe(html);
      expect(readFileSync(join(project, "_ext", "shared", "logo.png"), "utf-8")).toBe(
        "project logo",
      );
    },
  );
});
