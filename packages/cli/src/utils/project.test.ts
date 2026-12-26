import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  InvalidProjectError,
  projectRootForFile,
  resolveLintTarget,
  resolveProjectOrThrow,
} from "./project.js";
import { resolveSnapshotTarget } from "../commands/snapshotEntry.js";

describe("resolveProjectOrThrow", () => {
  it("rejects # as a project directory with a helpful message", () => {
    try {
      resolveProjectOrThrow("#");
      expect.unreachable("expected InvalidProjectError");
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidProjectError);
      const error = err as InvalidProjectError;
      expect(error.title).toBe("Invalid project directory: #");
      expect(error.hint).toContain("URL fragment");
      expect(error.suggestion).toContain("hyperframes preview .");
    }
  });

  it("rejects a missing directory", () => {
    const missing = join(tmpdir(), `hf-missing-${Date.now()}`);
    expect(() => resolveProjectOrThrow(missing)).toThrowError(/Not a directory/);
  });

  it("names the project folder when given a file inside it", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-file-arg-project-"));
    try {
      mkdirSync(join(dir, "assets"));
      writeFileSync(join(dir, "index.html"), "<html></html>");
      writeFileSync(join(dir, "assets", "music.mp3"), "x");
      const file = join(dir, "assets", "music.mp3");
      expect(() => resolveProjectOrThrow(file)).toThrowError(
        expect.objectContaining({
          title: "Not a directory: " + file,
          hint: "music.mp3 is a file; this command takes the project folder.",
          suggestion: "Pass the folder that holds index.html: " + dir,
        }),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a directory without index.html", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-empty-project-"));
    try {
      expect(() => resolveProjectOrThrow(dir)).toThrowError(/No composition found/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts a directory without index.html when an explicit entry will be resolved", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-explicit-entry-project-"));
    try {
      const project = resolveProjectOrThrow(dir, { requireIndex: false });
      expect(project.dir).toBe(dir);
      expect(project.indexPath).toBe(join(dir, "index.html"));
      expect(project.name).toBe(basename(dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["", " \n\t", "\uFEFF"])("says index.html is empty when it holds %j", (html) => {
    const dir = mkdtempSync(join(tmpdir(), "hf-empty-index-"));
    try {
      writeFileSync(join(dir, "index.html"), html);
      expect(() => resolveProjectOrThrow(dir)).toThrowError(
        "index.html is empty: " + join(dir, "index.html"),
      );
      expect(resolveProjectOrThrow(dir, { allowEmptyIndex: true }).dir).toBe(dir);
      expect(resolveProjectOrThrow(dir, { entry: "scene.html" }).dir).toBe(dir);
      expect(() => resolveProjectOrThrow(dir, { entry: "./index.html" })).toThrowError(/is empty/);
      expect(resolveProjectOrThrow(dir, { requireIndex: false }).dir).toBe(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts a directory with index.html", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-valid-project-"));
    try {
      writeFileSync(join(dir, "index.html"), '<html data-composition-id="test"></html>');
      const project = resolveProjectOrThrow(dir);
      expect(project.dir).toBe(dir);
      expect(project.indexPath).toBe(join(dir, "index.html"));
      expect(project.name).toBe(basename(dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("projectRootForFile", () => {
  const tree = (files: string[]) => {
    const root = mkdtempSync(join(tmpdir(), "hf-project-root-"));
    for (const file of files) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), "x");
    }
    return root;
  };
  const inTree = (files: string[], check: (root: string) => void) => {
    const root = tree(files);
    try {
      check(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const board = "a/b/board.html";

  it("takes the nearest folder holding index.html or hyperframes.json", () => {
    inTree(["index.html", "a/hyperframes.json", board], (root) => {
      expect(projectRootForFile(join(root, board), "/nowhere")).toBe(join(root, "a"));
    });
    inTree(["index.html", "a/b/index.html"], (root) => {
      expect(projectRootForFile(join(root, board), "/nowhere")).toBe(join(root, "a/b"));
    });
  });

  it("counts the folder holding .git, then stops there", () => {
    inTree(["a/index.html", "a/.git", board], (root) => {
      expect(projectRootForFile(join(root, board), "/nowhere")).toBe(join(root, "a"));
    });
    inTree(["index.html", "a/.git", board], (root) => {
      expect(projectRootForFile(join(root, board), "/nowhere")).toBe(join(root, "a/b"));
    });
  });

  it("stops below home and never takes home as the project", () => {
    inTree(["index.html", board], (root) => {
      expect(projectRootForFile(join(root, board), join(root, "a"))).toBe(join(root, "a/b"));
    });
    inTree(["a/index.html", "a/board.html"], (root) => {
      expect(projectRootForFile(join(root, "a/board.html"), join(root, "a"))).toBe(join(root, "a"));
    });
    inTree(["index.html", "a/board.html"], (root) => {
      expect(projectRootForFile(join(root, "a/board.html"), join(root, "a"))).toBe(join(root, "a"));
    });
  });

  it("falls back to the file's own folder when nothing up to the boundary holds a project", () => {
    inTree([".git", board], (root) => {
      expect(projectRootForFile(join(root, board), "/nowhere")).toBe(join(root, "a/b"));
    });
  });
});

describe("resolveLintTarget", () => {
  const project = () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-lint-target-"));
    mkdirSync(join(dir, "compositions"));
    writeFileSync(join(dir, "index.html"), "<html></html>");
    writeFileSync(join(dir, "compositions", "intro.html"), "<template></template>");
    return dir;
  };

  it("takes a composition file as the entry of the project that holds it", () => {
    const dir = project();
    try {
      const file = join(dir, "compositions", "intro.html");
      const target = resolveLintTarget(file);
      expect(target.entryFile).toBe(file);
      expect(target.project.dir).toBe(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lints a project's own index.html as the whole project", () => {
    const dir = project();
    try {
      const target = resolveLintTarget(join(dir, "index.html"));
      expect(target.entryFile).toBeUndefined();
      expect(target.project.dir).toBe(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses an empty index.html passed by name, in lint and in snapshot", () => {
    const dir = project();
    const index = join(dir, "index.html");
    writeFileSync(index, "");
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(() => resolveLintTarget(index)).toThrow();
      expect(() => resolveSnapshotTarget(index)).toThrow();
      const said = vi.mocked(console.error).mock.calls.flat().join("\n");
      expect(said.match(/index\.html is empty/g)).toHaveLength(2);
      expect(resolveLintTarget(join(dir, "compositions", "intro.html")).project.dir).toBe(dir);
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("still takes a directory", () => {
    const dir = project();
    try {
      expect(resolveLintTarget(dir)).toEqual({ project: resolveProjectOrThrow(dir) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("finds a parent project only when no directory was explicitly supplied", () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-parent-project-"));
  const child = join(dir, "compositions");
  mkdirSync(child);
  writeFileSync(join(dir, "index.html"), "<html></html>");
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(child);
  try {
    expect(resolveProjectOrThrow(undefined, { searchParents: true }).dir).toBe(dir);
    expect(() => resolveProjectOrThrow(child, { searchParents: true })).toThrow(
      "No composition found",
    );
  } finally {
    cwd.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  }
});
