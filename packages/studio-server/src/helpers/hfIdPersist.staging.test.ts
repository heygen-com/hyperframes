import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stampProjectHfIds, stampProjectHfIdsAsync } from "./hfIdPersist.js";

const stage = vi.hoisted(() => vi.fn<() => void>());
const rename = vi.hoisted(() => vi.fn<() => void>());
vi.mock("@hyperframes/core/atomic-file", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hyperframes/core/atomic-file")>();
  return {
    ...actual,
    replaceFileAtomically: (...args: Parameters<typeof actual.replaceFileAtomically>) => {
      args[3] = {
        ...fs,
        renameSync(from, to) {
          rename();
          fs.renameSync(from, to);
        },
        chmodSync(path, mode) {
          fs.chmodSync(path, mode);
          stage();
        },
      };
      return actual.replaceFileAtomically(...args);
    },
    replaceFileAtomicallyAsync: (...args: Parameters<typeof actual.replaceFileAtomicallyAsync>) => {
      args[3] = {
        ...fsp,
        async rename(from, to) {
          rename();
          await fsp.rename(from, to);
        },
        async chmod(path, mode) {
          await fsp.chmod(path, mode);
          stage();
        },
      };
      return actual.replaceFileAtomicallyAsync(...args);
    },
  };
});

const page = (words: string) => `<div data-composition-id="scene"><p>${words}</p></div>`;
let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), "hf-staging-"));
  file = join(dir, "index.html");
  fs.writeFileSync(file, page("old"));
});
afterEach(() => {
  stage.mockReset();
  rename.mockReset();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe.each([
  ["sync", stampProjectHfIds],
  ["async", stampProjectHfIdsAsync],
] as const)("%s ID stamping", (_, stamp) => {
  function editorSaves() {
    fs.writeFileSync(file + ".editor", page("new"));
    fs.renameSync(file + ".editor", file);
  }

  function expectStampedSave() {
    const saved = fs.readFileSync(file, "utf8");
    expect(saved).toContain(">new<");
    expect(saved).toContain("data-hf-id=");
    expect(fs.readdirSync(dir).sort()).toEqual([".hyperframes", "index.html"]);
  }

  it("adds ids to the version saved while staging the page", async () => {
    stage.mockImplementationOnce(editorSaves);
    await stamp(dir);
    expectStampedSave();
  });

  it("keeps an editor save when Windows holds the first rename", async () => {
    rename.mockImplementationOnce(() => {
      editorSaves();
      throw Object.assign(new Error("held"), { code: "EPERM" });
    });
    const { platform } = process;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      await stamp(dir);
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
    expectStampedSave();
  });

  it("leaves the second save for the next pass when the retry also races", async () => {
    stage
      .mockImplementationOnce(() => fs.writeFileSync(file, page("one")))
      .mockImplementationOnce(() => fs.writeFileSync(file, page("two")));

    await stamp(dir);

    expect(fs.readFileSync(file, "utf8")).toBe(page("two"));
    const record = fs.readFileSync(join(dir, ".hyperframes", "hf-ids-stamped.json"), "utf8");
    expect(JSON.parse(record)).not.toHaveProperty(["index.html"]);
    await stamp(dir);
    expect(fs.readFileSync(file, "utf8")).toContain("data-hf-id=");
  });

  it("does not recreate a deleted page", async () => {
    stage.mockImplementationOnce(() => fs.unlinkSync(file));
    await stamp(dir);
    expect(fs.readdirSync(dir)).toEqual([".hyperframes"]);
  });

  it.skipIf(process.platform === "win32")("does not follow a moved folder on retry", async () => {
    const scenes = join(dir, "scenes");
    const outside = join(dir, ".other");
    fs.mkdirSync(scenes);
    fs.mkdirSync(outside);
    fs.renameSync(file, join(scenes, "index.html"));
    const other = join(outside, "index.html");
    fs.writeFileSync(other, page("other"));
    stage.mockImplementationOnce(() => {
      fs.renameSync(scenes, join(dir, ".moved"));
      fs.symlinkSync(outside, scenes, "dir");
    });

    await stamp(dir);

    expect(fs.readFileSync(other, "utf8")).toBe(page("other"));
  });

  it("leaves an unrelated page at the same path alone", async () => {
    const replacement = "<p>Other page</p>";
    stage.mockImplementationOnce(() => fs.writeFileSync(file, replacement));
    await stamp(dir);
    expect(fs.readFileSync(file, "utf8")).toBe(replacement);
  });
});
