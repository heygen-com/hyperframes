import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import AdmZip from "adm-zip";
import {
  buildPublishFileMap,
  createPublishArchive,
  localizeExternalAssets,
  stagePublishFiles,
} from "./publishProject.js";

const walk = vi.hoisted(() => ({ maxEntries: undefined as number | undefined }));

vi.mock("./walkBudget.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./walkBudget.js")>();
  const capped = (max: number) => {
    let seen = 0;
    return (entries: number) => (seen += entries) <= max;
  };
  return {
    walkBudget: () => (walk.maxEntries === undefined ? real.walkBudget() : capped(walk.maxEntries)),
  };
});

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-abs-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  walk.maxEntries = undefined;
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

/** A project whose index.html is `html(external, project)`, beside a folder holding song.mp3. */
function stage(html: (external: string, project: string) => string) {
  const project = temp();
  const external = temp();
  writeFileSync(join(external, "song.mp3"), "audio");
  mkdirSync(join(project, "media"));
  writeFileSync(join(project, "media", "inside.mp3"), "audio");
  writeFileSync(join(project, "index.html"), html(external, project));
  const files = stagePublishFiles(project, Infinity);
  const index = files.get("index.html")!.toString("utf-8");
  return { files, index, external };
}

describe("a media file referenced by its filesystem path", () => {
  it("outside the project is archived under _ext and the reference points at it", () => {
    const { files, index, external } = stage(
      (ext) => `<html><audio id="music" src="${join(ext, "song.mp3")}"></audio></html>`,
    );
    expect([...files.keys()].filter((key) => key.startsWith("_ext/"))).toHaveLength(1);
    expect(index).toMatch(/src="_ext\/[^"]*song\.mp3"/);
    expect(index).not.toContain(external);
  });

  it("inside the project is rewritten to its path in the archive", () => {
    const { files, index } = stage(
      (_ext, project) =>
        `<html><audio id="music" src="${join(project, "media/inside.mp3")}"></audio></html>`,
    );
    expect(files.has("media/inside.mp3")).toBe(true);
    expect(index).toContain('src="media/inside.mp3"');
  });

  it("keeps its #fragment and ?query after the archive path", () => {
    const inside = stage(
      (_ext, project) =>
        `<html><audio id="a" src="${join(project, "media/inside.mp3")}#t=1"></audio></html>`,
    );
    expect(inside.index).toContain('src="media/inside.mp3#t=1"');
    const outside = stage(
      (ext) => `<html><audio id="a" src="${join(ext, "song.mp3")}?v=2"></audio></html>`,
    );
    expect(outside.index).toMatch(/src="_ext\/[^"]*song\.mp3\?v=2"/);
  });

  it("keeps existing project files when a template imports a file with the same archive name", () => {
    const { files, index, external } = stage((ext, project) => {
      const folder = join(project, "_ext", basename(ext));
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "song.mp3"), "project");
      writeFileSync(join(folder, "song_2.mp3"), "second");
      return `<html><audio src="_ext/${basename(ext)}/song.mp3"></audio><template><audio src="${join(ext, "song.mp3")}"></audio></template></html>`;
    });
    const prefix = `_ext/${basename(external)}/song`;
    expect(files.get(`${prefix}.mp3`)?.toString()).toBe("project");
    expect(files.get(`${prefix}_2.mp3`)?.toString()).toBe("second");
    expect(files.get(`${prefix}_3.mp3`)?.toString()).toBe("audio");
    expect(index).toContain(`src="${prefix}.mp3"`);
    expect(index).toContain(`src="${prefix}_3.mp3"`);
  });

  it("reserves a project file that a later page brings back into the archive", () => {
    const root = temp();
    const project = join(root, "project");
    mkdirSync(join(project, "_ext"), { recursive: true });
    writeFileSync(join(project, "_ext", "song.mp3"), "project");
    writeFileSync(join(root, "song.mp3"), "external");
    const files = new Map([
      ["index.html", Buffer.from('<template><audio src="../song.mp3"></audio></template>')],
      ["scene.html", Buffer.from('<audio src="_ext/song.mp3"></audio>')],
    ]);
    localizeExternalAssets(project, files);
    expect(files.get("_ext/song.mp3")?.toString()).toBe("project");
    expect(files.get("_ext/song_2.mp3")?.toString()).toBe("external");
  });

  it("outside the project is archived and rewritten inside a sub-composition's <template> too", () => {
    const { files, index, external } = stage((ext) => {
      writeFileSync(join(ext, "bg.png"), "image");
      writeFileSync(join(ext, "inline.png"), "inline");
      writeFileSync(join(ext, "set.png"), "set");
      const bg = join(ext, "bg.png");
      return (
        `<html><template><audio src="${join(ext, "song.mp3")}"></audio>` +
        `<style>.a{background:url("${bg}")}</style><div StYLe="background:url(${join(ext, "inline.png")})"></div>` +
        `<template><img SrCsEt="${join(ext, "set.png")} 1x"></template></template></html>`
      );
    });
    const archived = [...files.keys()].filter((key) => key.startsWith("_ext/"));
    expect(archived.map((key) => basename(key)).sort()).toEqual([
      "bg.png",
      "inline.png",
      "set.png",
      "song.mp3",
    ]);
    expect(index).not.toContain(external);
  });

  it("archives an external file when only the query is templated", () => {
    const { index } = stage(
      (ext) => `<html><audio src="${join(ext, "song.mp3")}?v={{version}}"></audio></html>`,
    );
    expect(index).toContain("song.mp3?v={{version}}");
    expect(index).toContain('src="_ext/');
  });

  it("keeps an unused template with a missing draft image", () => {
    const { index } = stage(() => `<html><template><img src="unused-draft.png"></template></html>`);
    expect(index).toContain('src="unused-draft.png"');
  });

  it("requires a concrete video file even with a templated query", () => {
    expect(() =>
      stage(() => `<html><video src="missing.mp4?v={{version}}"></video></html>`),
    ).toThrow("missing.mp4");
  });

  it("does not require a mixed-case placeholder to exist before substitution", () => {
    const { index } = stage(() => `<html><video SRC="{{avatar}}"></video></html>`);
    expect(index).toContain("{{avatar}}");
  });

  it("leaves a template placeholder for the script that fills it", () => {
    const { index } = stage(() => `<html><template><img src="{{avatar}}"></template></html>`);
    expect(index).toContain('src="{{avatar}}"');
  });

  it("that does not exist is left as written, like any root-relative URL", () => {
    const { index } = stage(() => `<html><img src="/assets/none.png"></html>`);
    expect(index).toContain('src="/assets/none.png"');
  });
});

describe("an env file outside the project", () => {
  it("is not archived, whether named by its path or by a relative reference", () => {
    const project = temp();
    const external = temp();
    writeFileSync(join(external, ".env"), "SECRET=1");
    writeFileSync(join(external, ".env.production"), "SECRET=1");
    writeFileSync(join(external, "song.mp3"), "audio");
    const sibling = `../${basename(external)}`;
    writeFileSync(
      join(project, "index.html"),
      `<link href="${join(external, ".env")}"><link href="${sibling}/.env.production">` +
        `<audio src="${sibling}/song.mp3"></audio>`,
    );
    const keys = [...stagePublishFiles(project, Infinity).keys()];
    expect(keys.filter((key) => key.startsWith("_ext/"))).toEqual([
      expect.stringMatching(/song\.mp3$/),
    ]);
  });
});

describe("a reference to a file outside the project in a private location", () => {
  /** Writes `files` under a fresh folder, stages `<root>/<projectPath>`, and collects the warnings. */
  function stageIn(projectPath: string, files: Record<string, string>) {
    const root = temp();
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), body.replaceAll("<root>", root));
    }
    const warnings: string[] = [];
    const staged = stagePublishFiles(join(root, projectPath), Infinity, (w) => warnings.push(w));
    const ext = [...staged.keys()].filter((key) => key.startsWith("_ext/"));
    return { root, warnings, ext };
  }

  it("leaves out a ../ reference into a hidden folder and names the file and reference", () => {
    const { warnings, ext } = stageIn("p", {
      ".ssh/id_ed25519": "KEY",
      "p/index.html": "<html></html>",
      "p/compositions/intro.html": `<img src="../../.ssh/id_ed25519"><img src="../../.ssh/id_ed25519">`,
    });
    expect(ext).toEqual([]);
    expect(warnings).toEqual([
      "compositions/intro.html references ../../.ssh/id_ed25519, which is outside the project in a private location; it was left out of the upload.",
    ]);
  });

  it("leaves out an absolute reference under a hidden folder", () => {
    const { root, warnings, ext } = stageIn("p", {
      ".aws/credentials": "KEY",
      "p/index.html": `<link href="<root>/.aws/credentials">`,
    });
    expect(ext).toEqual([]);
    expect(warnings).toEqual([
      `index.html references ${root}/.aws/credentials, which is outside the project in a private location; it was left out of the upload.`,
    ]);
  });

  it("leaves out an ordinary-looking outside file that links into a hidden folder", () => {
    const root = temp();
    mkdirSync(join(root, ".aws"));
    mkdirSync(join(root, "p"));
    writeFileSync(join(root, ".aws", "credentials"), "KEY");
    symlinkSync(join(root, ".aws", "credentials"), join(root, "link.png"));
    writeFileSync(join(root, "p", "index.html"), `<img src="../link.png">`);
    const warnings: string[] = [];
    const staged = stagePublishFiles(join(root, "p"), Infinity, (w) => warnings.push(w));
    expect([...staged.keys()].some((key) => key.startsWith("_ext/"))).toBe(false);
    expect(warnings).toEqual([expect.stringMatching(/^index\.html references \.\.\/link\.png,/)]);
  });

  it.skipIf(process.platform === "win32")("leaves out a file under /etc", () => {
    const { warnings, ext } = stageIn("p", { "p/index.html": `<link href="/etc/hosts">` });
    expect(ext).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it("warns when it leaves out an env file outside the project", () => {
    const { warnings, ext } = stageIn("p", {
      "shared/.env.production": "SECRET=1",
      "p/index.html": `<link href="../shared/.env.production">`,
    });
    expect(ext).toEqual([]);
    expect(warnings).toEqual([
      expect.stringMatching(/^index\.html references \.\.\/shared\/\.env\.production,/),
    ]);
  });

  it("still copies an ordinary outside file, without a warning", () => {
    const { warnings, ext } = stageIn("p", {
      "shared/logo.png": "png",
      "p/index.html": `<img src="../shared/logo.png">`,
    });
    expect(ext).toEqual(["_ext/shared/logo.png"]);
    expect(warnings).toEqual([]);
  });

  it("does not count hidden folders the project itself sits in", () => {
    const { warnings, ext } = stageIn(".work/p", {
      ".work/shared/logo.png": "png",
      ".work/p/index.html": `<img src="../shared/logo.png">`,
    });
    expect(ext).toEqual(["_ext/shared/logo.png"]);
    expect(warnings).toEqual([]);
  });

  it("keeps a referenced file under a hidden folder inside the project, without a warning", () => {
    const root = temp();
    mkdirSync(join(root, ".media"));
    writeFileSync(join(root, ".media", "clip.mp4"), "v");
    writeFileSync(join(root, "index.html"), `<video src=".media/clip.mp4"></video>`);
    const warnings: string[] = [];
    const staged = stagePublishFiles(root, Infinity, (w) => warnings.push(w));
    expect(staged.has(".media/clip.mp4")).toBe(true);
    expect(warnings).toEqual([]);
  });

  it("leaves out a project file that links to a private file outside the project", () => {
    const root = temp();
    mkdirSync(join(root, ".ssh"));
    mkdirSync(join(root, "p"));
    writeFileSync(join(root, ".ssh", "id_ed25519"), "KEY");
    symlinkSync(join(root, ".ssh", "id_ed25519"), join(root, "p", "logo.png"));
    writeFileSync(join(root, "p", "index.html"), "<html></html>");
    const warnings: string[] = [];
    const staged = stagePublishFiles(join(root, "p"), Infinity, (w) => warnings.push(w));
    expect([...staged.keys()]).toEqual(["index.html"]);
    expect(warnings).toEqual([
      "logo.png links to a file outside the project in a private location; it was left out of the upload.",
    ]);
  });

  it("leaves out a referenced project file that links to a private file outside the project", () => {
    const root = temp();
    mkdirSync(join(root, ".ssh"));
    mkdirSync(join(root, "p"));
    writeFileSync(join(root, ".ssh", "id_ed25519"), "KEY");
    symlinkSync(join(root, ".ssh", "id_ed25519"), join(root, "p", "logo.png"));
    writeFileSync(join(root, "p", "index.html"), `<img src="logo.png"><img src="./logo.png">`);
    const warnings: string[] = [];
    const staged = stagePublishFiles(join(root, "p"), Infinity, (w) => warnings.push(w));
    expect([...staged.keys()]).toEqual(["index.html"]);
    expect(warnings).toEqual([
      "logo.png links to a file outside the project in a private location; it was left out of the upload.",
    ]);
  });

  it("still uploads a project file that links to an ordinary file outside the project", () => {
    const root = temp();
    mkdirSync(join(root, "shared"));
    mkdirSync(join(root, "p"));
    writeFileSync(join(root, "shared", "logo.png"), "png");
    symlinkSync(join(root, "shared", "logo.png"), join(root, "p", "logo.png"));
    writeFileSync(join(root, "p", "index.html"), "<html></html>");
    const warnings: string[] = [];
    const staged = stagePublishFiles(join(root, "p"), Infinity, (w) => warnings.push(w));
    expect([...staged.keys()].sort()).toEqual(["index.html", "logo.png"]);
    expect(warnings).toEqual([]);
  });

  it("leaves out references into the home AppData and Library, but not iCloud Drive", () => {
    const home = temp();
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    try {
      const files = [
        "AppData/Roaming/token.json",
        "Library/Cookies/c.binarycookies",
        "Library/Mobile Documents/shared/logo.png",
      ];
      for (const file of files) {
        mkdirSync(dirname(join(home, file)), { recursive: true });
        writeFileSync(join(home, file), "x");
      }
      const project = temp();
      writeFileSync(
        join(project, "index.html"),
        files.map((file) => `<img src="${join(home, file)}">`).join(""),
      );
      const warnings: string[] = [];
      const staged = stagePublishFiles(project, Infinity, (w) => warnings.push(w));
      const ext = [...staged.keys()].filter((key) => key.startsWith("_ext/"));
      expect(ext).toEqual([expect.stringMatching(/Mobile Documents\/shared\/logo\.png$/)]);
      expect(warnings).toHaveLength(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("still copies outside assets for a project that itself sits in the home AppData", () => {
    const home = temp();
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    try {
      const temps = join(home, "AppData", "Local", "Temp");
      mkdirSync(join(temps, "shared"), { recursive: true });
      mkdirSync(join(temps, "p"));
      writeFileSync(join(temps, "shared", "logo.png"), "png");
      writeFileSync(join(temps, "p", "index.html"), `<img src="../shared/logo.png">`);
      const warnings: string[] = [];
      const staged = stagePublishFiles(join(temps, "p"), Infinity, (w) => warnings.push(w));
      expect([...staged.keys()].filter((key) => key.startsWith("_ext/"))).toEqual([
        "_ext/shared/logo.png",
      ]);
      expect(warnings).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("leaves out a Library file referenced by a project on iCloud Drive", () => {
    const home = temp();
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    try {
      const drive = join(home, "Library", "Mobile Documents", "com~apple~CloudDocs");
      const token = join(home, "Library", "Application Support", "app", "token.json");
      mkdirSync(join(drive, "p"), { recursive: true });
      mkdirSync(dirname(token), { recursive: true });
      writeFileSync(token, "KEY");
      writeFileSync(join(drive, "p", "index.html"), `<img src="${token}">`);
      const warnings: string[] = [];
      const staged = stagePublishFiles(join(drive, "p"), Infinity, (w) => warnings.push(w));
      expect([...staged.keys()].some((key) => key.startsWith("_ext/"))).toBe(false);
      expect(warnings).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("treats Library/CloudStorage like iCloud Drive, in both directions", () => {
    const home = temp();
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    try {
      const dropbox = join(home, "Library", "CloudStorage", "Dropbox");
      const token = join(home, "Library", "Application Support", "app", "token.json");
      const logo = join(dropbox, "shared", "logo.png");
      for (const file of [token, logo]) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, "x");
      }
      mkdirSync(join(dropbox, "p"));
      writeFileSync(join(dropbox, "p", "index.html"), `<img src="${token}">`);
      const inDrive: string[] = [];
      const fromDrive = stagePublishFiles(join(dropbox, "p"), Infinity, (w) => inDrive.push(w));
      expect([...fromDrive.keys()].some((key) => key.startsWith("_ext/"))).toBe(false);
      expect(inDrive).toHaveLength(1);

      const project = temp();
      writeFileSync(join(project, "index.html"), `<img src="${logo}">`);
      const outside: string[] = [];
      const toDrive = stagePublishFiles(project, Infinity, (w) => outside.push(w));
      expect([...toDrive.keys()].filter((key) => key.startsWith("_ext/"))).toHaveLength(1);
      expect(outside).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("still copies a sibling asset folder named library or AppData outside the home folder", () => {
    const { ext, warnings } = stageIn("p", {
      "library/logo.png": "png",
      "AppData/clip.png": "png",
      "p/index.html": `<img src="../library/logo.png"><img src="../AppData/clip.png">`,
    });
    expect(ext.sort()).toEqual(["_ext/AppData/clip.png", "_ext/library/logo.png"]);
    expect(warnings).toEqual([]);
  });

  it("says nothing about a reference into a hidden folder that does not exist", () => {
    const { warnings } = stageIn("p", { "p/index.html": `<a href="../.nothing/here.png">x</a>` });
    expect(warnings).toEqual([]);
  });
});

describe("outside references in files that came in with an imported project", () => {
  /** A project `p` beside `shared/logo.png`; `received` lists project files as the desktop app records them. */
  function stageReceived(files: Record<string, string>, received: unknown) {
    const root = temp();
    mkdirSync(join(root, "shared"));
    writeFileSync(join(root, "shared", "logo.png"), "png");
    mkdirSync(join(root, "p", ".hyperframes"), { recursive: true });
    for (const [name, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, "p", name)), { recursive: true });
      writeFileSync(join(root, "p", name), body.replaceAll("<root>", root));
    }
    writeFileSync(
      join(root, "p", ".hyperframes", "received-files.json"),
      typeof received === "string" ? received : JSON.stringify(received),
    );
    const warnings: string[] = [];
    const staged = stagePublishFiles(join(root, "p"), Infinity, (w) => warnings.push(w));
    const ext = [...staged.keys()].filter((key) => key.startsWith("_ext/"));
    return { root, staged, warnings, ext };
  }

  it("leaves out ../, absolute and percent-encoded spellings, and names the file and reference", () => {
    const { root, warnings, ext } = stageReceived(
      {
        "index.html": `<img src="../shared/logo.png"><img src="<root>/shared/logo.png">`,
        "scenes/a.html": `<img srcset="%2e%2e/%2e%2e/shared/logo.png 1x">`,
        "style.css": `body { background: url("../shared/logo.png"); }`,
      },
      { files: ["index.html", "scenes/a.html", "style.css"] },
    );
    expect(ext).toEqual([]);
    expect(warnings.sort()).toEqual(
      [
        `index.html references ${root}/shared/logo.png, which leads outside the project and came in with an imported project; it was left out of the upload.`,
        "index.html references ../shared/logo.png, which leads outside the project and came in with an imported project; it was left out of the upload.",
        "scenes/a.html references %2e%2e/%2e%2e/shared/logo.png, which leads outside the project and came in with an imported project; it was left out of the upload.",
        "style.css references ../shared/logo.png, which leads outside the project and came in with an imported project; it was left out of the upload.",
      ].sort(),
    );
  });

  it("leaves out the outside reference of a listed file renamed outside Studio", () => {
    const { root, ext, warnings } = stageReceived(
      { "index.html": "<html></html>", "scene.html": `<img src="../shared/logo.png">` },
      { files: ["index.html", "scene.html"] },
    );
    expect(ext).toEqual([]);
    expect(warnings).toHaveLength(1);
    renameSync(join(root, "p", "scene.html"), join(root, "p", "opening.html"));
    const after: string[] = [];
    const staged = stagePublishFiles(join(root, "p"), Infinity, (w) => after.push(w));
    expect([...staged.keys()].filter((key) => key.startsWith("_ext/"))).toEqual([]);
    expect(after).toEqual([
      "opening.html references ../shared/logo.png, which leads outside the project and came in with an imported project; it was left out of the upload. scene.html is listed as received but is gone, so every page, stylesheet, script and SVG counts as received. To clear this, put the file back, or take its line out of .hyperframes/received-files.json once you know where its content went.",
    ]);
  });

  it("still copies the same reference from a file the person wrote", () => {
    const { ext, warnings } = stageReceived(
      {
        "index.html": `<img src="../shared/logo.png">`,
        "mine.html": `<img src="../shared/logo.png">`,
      },
      { files: ["index.html"] },
    );
    expect(ext).toEqual(["_ext/shared/logo.png"]);
    expect(warnings).toHaveLength(1);
  });

  it("is left out of publish's file map and feedback's repro archive, with the warning", () => {
    const { root } = stageReceived(
      { "index.html": `<img src="../shared/logo.png">` },
      { files: ["index.html"] },
    );
    const published: string[] = [];
    const map = buildPublishFileMap(join(root, "p"), (w) => published.push(w));
    const repro: string[] = [];
    const zip = new AdmZip(createPublishArchive(join(root, "p"), (w) => repro.push(w)).buffer);
    expect([...map.keys()]).toEqual(["index.html"]);
    expect(zip.getEntries().map((entry) => entry.entryName)).toEqual(["index.html"]);
    expect(published).toEqual([
      expect.stringMatching(/^index\.html references \.\.\/shared\/logo\.png,/),
    ]);
    expect(repro).toEqual(published);
  });

  it("never reads a file: URL", () => {
    const { staged, ext } = stageReceived(
      { "index.html": `<img src="file://<root>/shared/logo.png">` },
      { files: ["index.html"] },
    );
    expect(ext).toEqual([]);
    expect(staged.get("index.html")!.toString()).toContain("file://");
  });

  it("leaves out a received file's outside reference when only its subfolder is staged", () => {
    const { root } = stageReceived(
      {
        "index.html": "<html></html>",
        "sub/index.html": `<img src="../../shared/logo.png">`,
        "sub/mine.html": `<img src="../../shared/logo.png">`,
      },
      { files: ["index.html", "sub/index.html"] },
    );
    const warnings: string[] = [];
    const staged = stagePublishFiles(join(root, "p", "sub"), Infinity, (w) => warnings.push(w));
    expect([...staged.keys()].filter((key) => key.startsWith("_ext/"))).toEqual([
      "_ext/shared/logo.png",
    ]);
    expect(warnings).toEqual([
      "index.html references ../../shared/logo.png, which leads outside the project and came in with an imported project; it was left out of the upload.",
    ]);
  });

  it("keeps the project's record when the staged subfolder carries its own record listing nothing", () => {
    const { root } = stageReceived(
      {
        "index.html": "<html></html>",
        "sub/index.html": `<img src="../../shared/logo.png">`,
        "sub/.hyperframes/received-files.json": JSON.stringify({ files: [] }),
      },
      { files: ["index.html", "sub/index.html", "sub/.hyperframes/received-files.json"] },
    );
    const warnings: string[] = [];
    const staged = stagePublishFiles(join(root, "p", "sub"), Infinity, (w) => warnings.push(w));
    expect([...staged.keys()].filter((key) => key.startsWith("_ext/"))).toEqual([]);
    expect(warnings).toEqual([
      "index.html references ../../shared/logo.png, which leads outside the project and came in with an imported project; it was left out of the upload.",
    ]);
  });

  it("counts a file a nested record lists even when the project's record does not", () => {
    const { root } = stageReceived(
      {
        "index.html": "<html></html>",
        "sub/index.html": `<img src="../../shared/logo.png">`,
        "sub/.hyperframes/received-files.json": JSON.stringify({ files: ["index.html"] }),
      },
      { files: ["index.html"] },
    );
    const staged = stagePublishFiles(join(root, "p", "sub"), Infinity);
    expect([...staged.keys()].filter((key) => key.startsWith("_ext/"))).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "skips a parent folder whose state it cannot read, and still copies the person's reference",
    () => {
      const root = temp();
      mkdirSync(join(root, "shared"));
      writeFileSync(join(root, "shared", "logo.png"), "png");
      mkdirSync(join(root, ".hyperframes"));
      mkdirSync(join(root, "p"));
      writeFileSync(join(root, "p", "index.html"), `<img src="../shared/logo.png">`);
      chmodSync(join(root, ".hyperframes"), 0o000);
      try {
        const staged = stagePublishFiles(join(root, "p"), Infinity);
        expect([...staged.keys()].filter((key) => key.startsWith("_ext/"))).toEqual([
          "_ext/shared/logo.png",
        ]);
      } finally {
        chmodSync(join(root, ".hyperframes"), 0o755);
      }
    },
  );

  it("counts every file received below a parent whose record cannot be parsed", () => {
    const root = temp();
    mkdirSync(join(root, "shared"));
    writeFileSync(join(root, "shared", "logo.png"), "png");
    mkdirSync(join(root, ".hyperframes"));
    writeFileSync(join(root, ".hyperframes", "received-files.json"), "{oops");
    mkdirSync(join(root, "p"));
    writeFileSync(join(root, "p", "index.html"), `<img src="../shared/logo.png">`);
    const staged = stagePublishFiles(join(root, "p"), Infinity);
    expect([...staged.keys()].filter((key) => key.startsWith("_ext/"))).toEqual([]);
  });

  it("matches a listed file under another spelling of the same file on disk", () => {
    const { root, ext, warnings } = stageReceived(
      { "index.html": "<html></html>", "assets/a.html": `<img src="../../shared/logo.png">` },
      { files: ["index.html", "Assets/a.html"] },
    );
    const caseInsensitive = existsSync(join(root, "p", "ASSETS", "a.html"));
    expect(ext).toEqual([]);
    expect(warnings).toHaveLength(1);
    const gone = "Assets/a.html is listed as received but is gone";
    if (caseInsensitive) expect(warnings[0]).not.toContain(gone);
    else expect(warnings[0]).toContain(gone);
  });

  it("says so when the project has too many folders to search for records", () => {
    const { root } = stageReceived({ "index.html": "<html></html>" }, { files: ["index.html"] });
    writeFileSync(join(root, "p", "mine.html"), `<img src="../shared/logo.png">`);
    walk.maxEntries = 10;
    for (let i = 0; i <= 10; i++) mkdirSync(join(root, "p", "many", `d${i}`), { recursive: true });
    const warnings: string[] = [];
    stagePublishFiles(join(root, "p"), Infinity, (w) => warnings.push(w));
    expect(warnings).toEqual([
      "mine.html references ../shared/logo.png, which leads outside the project and came in with an imported project; it was left out of the upload. The project has too many folders to search them all for received-files records, so every file counts as received.",
    ]);
  });

  it("treats every file as received when the record cannot be read", () => {
    const { ext, warnings } = stageReceived(
      { "index.html": `<img src="../shared/logo.png">` },
      "{not json",
    );
    expect(ext).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32")(
    "leaves out a received link that leads outside, and a reference through a linked folder",
    () => {
      const root = temp();
      mkdirSync(join(root, "shared"));
      writeFileSync(join(root, "shared", "logo.png"), "png");
      mkdirSync(join(root, "p", ".hyperframes"), { recursive: true });
      symlinkSync(join(root, "shared", "logo.png"), join(root, "p", "logo.png"));
      symlinkSync(join(root, "shared"), join(root, "p", "linked"));
      writeFileSync(join(root, "p", "index.html"), `<img src="linked/logo.png">`);
      writeFileSync(
        join(root, "p", ".hyperframes", "received-files.json"),
        JSON.stringify({ files: ["index.html", "logo.png"] }),
      );
      const warnings: string[] = [];
      const staged = stagePublishFiles(join(root, "p"), Infinity, (w) => warnings.push(w));
      expect([...staged.keys()]).toEqual(["index.html"]);
      expect(warnings.sort()).toEqual([
        "index.html references linked/logo.png, which leads outside the project and came in with an imported project; it was left out of the upload.",
        "logo.png links to a file outside the project and came in with an imported project; it was left out of the upload.",
      ]);
    },
  );
});

describe("a project inside a hidden or app-data folder", () => {
  /** Stages `<home>/<project>` whose index.html refers to `<home>/<secret>` by `spell(secret, project)`. */
  function reach(project: string, secret: string, spell: (abs: string, rel: string) => string) {
    const home = temp();
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    try {
      const projectDir = join(home, project);
      const secretPath = join(home, secret);
      mkdirSync(projectDir, { recursive: true });
      mkdirSync(dirname(secretPath), { recursive: true });
      writeFileSync(secretPath, "KEY");
      symlinkSync(dirname(secretPath), join(home, "alias"));
      const rel = relative(projectDir, secretPath).replaceAll("\\", "/");
      writeFileSync(
        join(projectDir, "index.html"),
        `<link href="${spell(secretPath, rel).replace("<alias>", join(home, "alias"))}">`,
      );
      const warnings: string[] = [];
      const staged = stagePublishFiles(projectDir, Infinity, (w) => warnings.push(w));
      return { ext: [...staged.keys()].filter((key) => key.startsWith("_ext/")), warnings };
    } finally {
      vi.unstubAllEnvs();
    }
  }

  const cases: [string, string][] = [
    [".tool/worktrees/x/p", ".tool/auth.json"],
    ["AppData/Local/Temp/p", "AppData/Roaming/app/token.json"],
    ["Library/Application Support/app/p", "Library/Cookies/Cookies.binarycookies"],
  ];
  const spellings: [string, (abs: string, rel: string) => string][] = [
    ["a ../ chain", (_abs, rel) => rel],
    ["an absolute path", (abs) => abs],
    ["a percent-encoded chain", (_abs, rel) => rel.replaceAll(".", "%2e").replaceAll(" ", "%20")],
    ["a linked spelling", (abs) => `<alias>/${basename(abs)}`],
  ];
  for (const [project, secret] of cases) {
    for (const [name, spell] of spellings) {
      it.skipIf(process.platform === "win32")(
        `leaves out ${secret} from ${project}, written as ${name}`,
        () => {
          const { ext, warnings } = reach(project, secret, spell);
          expect(ext).toEqual([]);
          expect(warnings).toHaveLength(1);
        },
      );
    }
  }
});
