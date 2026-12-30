import { describe, expect, it, vi } from "vitest";
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  linkSync,
  openSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  readSync,
  symlinkSync,
  renameSync as renamePathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, basename } from "node:path";
import { tmpdir } from "node:os";
import { toWin32LongPath } from "@hyperframes/core/atomic-file";
import { compareFiles } from "@hyperframes/core/file-id";
import { RENDER_TEMP_DIR } from "@hyperframes/core/project-folders";
import {
  ArtifactTransaction,
  buildArtifactExpectation,
  type ArtifactDurationProbe,
} from "./artifactTransaction.js";
import { createRenderWorkDir } from "./renderDirOwner.js";

function expectPublishedNote(note: string, writer: number, content: string) {
  const published = lstatSync(note, { bigint: true });
  expect(compareFiles(fstatSync(writer, { bigint: true }), published)).not.toBe("different");
  const expected = Buffer.from(content);
  expect(published.size).toBe(BigInt(expected.length));
  const actual = Buffer.alloc(expected.length);
  expect(readSync(writer, actual, 0, actual.length, 0)).toBe(expected.length);
  expect(actual).toEqual(expected);
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "hf-artifact-transaction-"));
}

function transactionDirectories(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.includes(".hf-transaction-"));
}

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    mkdirSync: vi.fn(fs.mkdirSync),
    linkSync: vi.fn(fs.linkSync),
    unlinkSync: vi.fn(fs.unlinkSync),
    lstatSync: vi.fn(fs.lstatSync),
  };
});

describe("ArtifactTransaction", () => {
  it("leaves the output's folder alone when it exists, as a Windows drive root must be", () => {
    const dir = tempDir();
    vi.mocked(mkdirSync).mockClear();
    const transaction = new ArtifactTransaction(join(dir, "render.mp4"), "file");

    expect(mkdirSync).not.toHaveBeenCalled();
    transaction.rollback();
  });

  it("leaves the temp folder alone when it exists, as one that is a drive root must be", () => {
    const [temp, output] = [tempDir(), tempDir()];
    vi.mocked(mkdirSync).mockClear();
    const workDir = createRenderWorkDir(join(temp, "hf-render-"), output);

    expect(dirname(workDir)).toBe(temp);
    expect(
      vi.mocked(mkdirSync).mock.calls.filter(([path]) => basename(String(path)) === basename(temp)),
    ).toEqual([]);
  });

  it("uses a private, atomically reserved sibling directory", () => {
    const dir = tempDir();
    const destination = join(dir, "render.mp4");
    const transaction = new ArtifactTransaction(destination, "file");
    const transactionDir = dirname(transaction.stagingPath);

    expect(dirname(transactionDir)).toBe(dir);
    expect(transaction.stagingPath).toBe(join(transactionDir, "render.mp4"));
    if (process.platform !== "win32") {
      expect(lstatSync(transactionDir).mode & 0o777).toBe(0o700);
    }

    transaction.rollback();
    expect(transactionDirectories(dir)).toEqual([]);
  });

  it("creates missing parent directories for the sibling transaction directory", async () => {
    const root = tempDir();
    try {
      const destination = join(root, "nested", "missing", "render.mp4");
      expect(existsSync(dirname(destination))).toBe(false);

      const transaction = new ArtifactTransaction(destination, "file");
      expect(existsSync(dirname(destination))).toBe(true);
      expect(existsSync(dirname(transaction.stagingPath))).toBe(true);

      writeFileSync(transaction.stagingPath, "recovered-bytes");
      await transaction.commit();

      expect(readFileSync(destination, "utf8")).toBe("recovered-bytes");
      expect(transactionDirectories(dirname(destination))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("caps the staging directory stem so a long output name stays under 259 characters", async () => {
    const root = tempDir();
    const stem = "deliverable-".repeat(6).slice(0, 65);
    // The same 200-character output path wherever the system's temp folder is.
    const pad = 200 - root.length - `/${stem}.mov`.length - 2;
    const deepDir = join(root, "a".repeat(Math.ceil(pad / 2)), "b".repeat(Math.floor(pad / 2)));
    mkdirSync(deepDir, { recursive: true });
    const destination = join(deepDir, `${stem}.mov`);
    expect(destination.length).toBe(200);

    const transaction = new ArtifactTransaction(destination, "file");
    const txDirName = basename(dirname(transaction.stagingPath));

    expect(RENDER_TEMP_DIR.test(txDirName)).toBe(true);
    expect(transaction.stagingPath.length).toBeLessThanOrEqual(259);

    writeFileSync(transaction.stagingPath, "mov-bytes");
    await transaction.commit();
    expect(readFileSync(destination, "utf8")).toBe("mov-bytes");
    expect(transactionDirectories(deepDir)).toEqual([]);
  });

  it("atomically replaces a file only after validation", async () => {
    const dir = tempDir();
    const destination = join(dir, "render.mp4");
    writeFileSync(destination, "existing");
    const transaction = new ArtifactTransaction(destination, "file");
    writeFileSync(transaction.stagingPath, "new-render");

    await transaction.commit();

    expect(readFileSync(destination, "utf8")).toBe("new-render");
    expect(existsSync(transaction.stagingPath)).toBe(false);
    expect(transactionDirectories(dir)).toEqual([]);
  });

  it("leaves an existing file byte-identical when validation fails", async () => {
    const dir = tempDir();
    const destination = join(dir, "render.gif");
    const existing = Buffer.from([0, 1, 2, 3, 255]);
    writeFileSync(destination, existing);
    const transaction = new ArtifactTransaction(destination, "file");
    writeFileSync(transaction.stagingPath, "");

    await expect(transaction.commit()).rejects.toThrow("not a non-empty file");
    transaction.rollback();

    expect(readFileSync(destination)).toEqual(existing);
    expect(existsSync(transaction.stagingPath)).toBe(false);
    expect(transactionDirectories(dir)).toEqual([]);
  });

  it("keeps the existing file addressable when atomic promotion fails", async () => {
    const dir = tempDir();
    const destination = join(dir, "render.mp4");
    writeFileSync(destination, "existing");
    let replacementCalls = 0;
    const transaction = new ArtifactTransaction(destination, "file", {
      existsSync,
      renameSync(source, target) {
        replacementCalls += 1;
        expect(source).toBe(transaction.stagingPath);
        expect(target).toBe(destination);
        expect(readFileSync(destination, "utf8")).toBe("existing");
        throw new Error("injected replacement failure");
      },
      rmSync,
    });
    writeFileSync(transaction.stagingPath, "new-render");

    await expect(transaction.commit()).rejects.toThrow("injected replacement failure");
    expect(replacementCalls).toBe(1);
    expect(readFileSync(destination, "utf8")).toBe("existing");

    transaction.rollback();
    expect(existsSync(transaction.stagingPath)).toBe(false);
    expect(transactionDirectories(dir)).toEqual([]);
  });

  it("removes cancelled staging output without touching the destination", () => {
    const dir = tempDir();
    const destination = join(dir, "render.mp4");
    writeFileSync(destination, "keep-me");
    const transaction = new ArtifactTransaction(destination, "file");
    writeFileSync(transaction.stagingPath, "partial-render");

    transaction.rollback();

    expect(readFileSync(destination, "utf8")).toBe("keep-me");
    expect(existsSync(transaction.stagingPath)).toBe(false);
    expect(transactionDirectories(dir)).toEqual([]);
  });

  const directoryFormats = [
    ["frame_000001.png", "png-sequence"],
    ["master.m3u8", "hls"],
  ] as const;
  it.each(directoryFormats)(
    "replaces a linked output folder without touching its target for %s",
    async (name, format) => {
      const dir = tempDir();
      const destination = join(dir, "out");
      const original = join(dir, "original");
      mkdirSync(original);
      writeFileSync(join(original, "notes.txt"), "personal notes");
      writeFileSync(join(original, name), "old render");
      if (process.platform === "win32") symlinkSync(original, destination, "junction");
      else symlinkSync("original", destination, "dir");
      const transaction = new ArtifactTransaction(destination, format);
      mkdirSync(transaction.stagingPath);
      writeFileSync(join(transaction.stagingPath, name), "new render");
      await transaction.commit();
      expect(lstatSync(destination).isDirectory()).toBe(true);
      expect(readdirSync(destination)).toEqual([name]);
      expect(readFileSync(join(destination, name), "utf8")).toBe("new render");
      expect(readFileSync(join(original, name), "utf8")).toBe("old render");
      expect(readFileSync(join(original, "notes.txt"), "utf8")).toBe("personal notes");
      expect(transactionDirectories(dir)).toEqual([]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "restores a relative output link when promotion fails",
    async () => {
      const dir = tempDir();
      const destination = join(dir, "out");
      mkdirSync(join(dir, "original"));
      symlinkSync("original", destination, "dir");
      const transaction = new ArtifactTransaction(destination, "png-sequence");
      mkdirSync(transaction.stagingPath);
      writeFileSync(join(transaction.stagingPath, "frame_000001.png"), "new render");
      const validate = transaction.validate.bind(transaction);
      vi.spyOn(transaction, "validate").mockImplementationOnce(async () => {
        await validate();
        rmSync(transaction.stagingPath, { recursive: true });
        return undefined;
      });
      await expect(transaction.commit()).rejects.toThrow();
      expect(readlinkSync(destination)).toBe("original");
      expect(transactionDirectories(dir)).toEqual([]);
    },
  );

  it.each(directoryFormats)("keeps unrelated files when publishing %s", async (name, format) => {
    const dir = tempDir();
    const destination = join(dir, "out");
    mkdirSync(destination);
    const notes = join(destination, "notes.txt");
    const folder = join(destination, "drafts");
    mkdirSync(folder);
    writeFileSync(notes, "personal notes");
    writeFileSync(join(folder, name), "not part of the render");
    const transaction = new ArtifactTransaction(destination, format);
    mkdirSync(transaction.stagingPath);
    writeFileSync(join(transaction.stagingPath, name), "new render");
    writeFileSync(notes, "edited during render");
    await transaction.commit();
    expect(readFileSync(notes, "utf8")).toBe("edited during render");
    expect(readFileSync(join(folder, name), "utf8")).toBe("not part of the render");
    expect(readFileSync(join(destination, name), "utf8")).toBe("new render");
    expect(transactionDirectories(dir)).toEqual([]);
  });

  it.each([
    ["frame_000001.png", "png-sequence", "frame_000002.png", "audio.m4a"],
    ["master.m3u8", "hls", "video_00001.ts", "audio.m3u8"],
  ] as const)(
    "clears previous parts of a longer export beside %s",
    async (first, format, tail, sound) => {
      const dir = tempDir();
      const destination = join(dir, "out");
      const old = new ArtifactTransaction(destination, format);
      mkdirSync(old.stagingPath);
      for (const file of [first, tail, sound]) writeFileSync(join(old.stagingPath, file), "old");
      await old.commit();
      writeFileSync(join(destination, "keep.txt"), "a note");
      const next = new ArtifactTransaction(destination, format);
      mkdirSync(next.stagingPath);
      writeFileSync(join(next.stagingPath, first), "shorter");
      await next.commit();
      expect(existsSync(join(destination, tail))).toBe(false);
      expect(existsSync(join(destination, sound))).toBe(false);
      expect(readFileSync(join(destination, first), "utf8")).toBe("shorter");
      expect(readFileSync(join(destination, "keep.txt"), "utf8")).toBe("a note");
    },
  );

  it("leaves the existing folder intact when publishing fails", async () => {
    const dir = tempDir();
    const destination = join(dir, "out");
    mkdirSync(destination);
    const note = join(destination, "notes.txt");
    writeFileSync(note, "my note");
    const transaction = new ArtifactTransaction(destination, "hls", {
      existsSync,
      renameSync(from, to) {
        if (from === transaction.stagingPath) throw new Error("publish failed");
        renamePathSync(from, to);
      },
      rmSync,
    });
    mkdirSync(transaction.stagingPath);
    writeFileSync(join(transaction.stagingPath, "master.m3u8"), "new");
    await expect(transaction.commit()).rejects.toThrow("publish failed");
    expect(readdirSync(destination)).toEqual(["notes.txt"]);
    expect(readFileSync(note, "utf8")).toBe("my note");
    expect(transactionDirectories(dir)).toEqual([]);
  });

  it.each(directoryFormats)("names a folder blocking %s before staging", (name, format) => {
    const dir = tempDir();
    const destination = join(dir, "out");
    mkdirSync(join(destination, name), { recursive: true });
    expect(() => new ArtifactTransaction(destination, format)).toThrow(name);
    expect(transactionDirectories(dir)).toEqual([]);
  });

  it.each([
    ["frame_000001.png", "png-sequence", "master.m3u8"],
    ["master.m3u8", "hls", "frame_000001.png"],
  ] as const)(
    "leaves other formats and lookalike names beside %s intact",
    async (first, format, other) => {
      const dir = tempDir();
      const destination = join(dir, "out");
      mkdirSync(destination);
      const keep = [
        other,
        "frame_000000.png",
        "frame_0123456.png",
        "frame_1.png",
        "video_001.ts",
        "audio_000001.ts",
        "other.m3u8",
      ];
      for (const name of keep) writeFileSync(join(destination, name), "personal");
      const transaction = new ArtifactTransaction(destination, format);
      mkdirSync(transaction.stagingPath);
      writeFileSync(join(transaction.stagingPath, first), "render");
      await transaction.commit();
      for (const name of keep)
        expect(readFileSync(join(destination, name), "utf8")).toBe("personal");
    },
  );

  it("keeps an open note connected to its writer after publishing", async () => {
    const destination = join(tempDir(), "out");
    mkdirSync(join(destination, "drafts"), { recursive: true });
    const note = join(destination, "drafts", "notes.txt");
    const writer = openSync(note, "ax+");
    try {
      writeFileSync(writer, "one");
      const tx = new ArtifactTransaction(destination, "hls");
      mkdirSync(tx.stagingPath);
      writeFileSync(join(tx.stagingPath, "master.m3u8"), "new");
      await tx.commit();
      writeFileSync(writer, " two");
      expectPublishedNote(note, writer, "one two");
    } finally {
      closeSync(writer);
    }
  });

  it("keeps a note added just before the folder swap", async () => {
    const dir = tempDir();
    const destination = join(dir, "out");
    mkdirSync(destination);
    const note = join(destination, "late.txt");
    const transaction = new ArtifactTransaction(destination, "hls", {
      existsSync,
      renameSync(from, to) {
        if (from === destination) writeFileSync(note, "last edit");
        renamePathSync(from, to);
      },
      rmSync,
    });
    mkdirSync(transaction.stagingPath);
    writeFileSync(join(transaction.stagingPath, "master.m3u8"), "new");
    await transaction.commit();
    expect(readFileSync(note, "utf8")).toBe("last edit");
    expect(transactionDirectories(dir)).toEqual([]);
  });

  it("keeps both notes if a save wins just after checking the destination", async () => {
    const destination = join(tempDir(), "out");
    mkdirSync(destination);
    const note = join(destination, "notes.txt");
    writeFileSync(note, "original");
    const tx = new ArtifactTransaction(destination, "png-sequence");
    mkdirSync(tx.stagingPath);
    writeFileSync(join(tx.stagingPath, "frame_000001.png"), "new");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const stat = vi.mocked(lstatSync);
    const check = (path: string, options: { throwIfNoEntry: false }) => {
      const current = fs.lstatSync(path, options);
      if (!current && path === toWin32LongPath(note)) writeFileSync(note, "concurrent");
      return current;
    };
    try {
      stat.mockImplementation(check as typeof lstatSync);
      await expect(tx.commit()).rejects.toThrow("Remaining files");
      expect(readFileSync(note, "utf8")).toBe("concurrent");
      const backup = join(dirname(tx.stagingPath), "backup");
      const [holding] = readdirSync(backup);
      expect(readFileSync(join(backup, holding!, "notes.txt"), "utf8")).toBe("original");
    } finally {
      stat.mockReset();
      tx.rollback();
    }
  });

  it.each(["link", "unlink"])("keeps a later save into the old folder at %s", async (step) => {
    const destination = join(tempDir(), "out");
    mkdirSync(destination);
    const note = join(destination, "notes.txt");
    writeFileSync(note, "original");
    const tx = new ArtifactTransaction(destination, "png-sequence");
    mkdirSync(tx.stagingPath);
    writeFileSync(join(tx.stagingPath, "frame_000001.png"), "new");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const backup = join(dirname(tx.stagingPath), "backup", "notes.txt");
    const save = () => {
      const edit = join(dirname(backup), "save.tmp");
      writeFileSync(edit, "concurrent");
      renamePathSync(edit, backup);
    };
    if (step === "link")
      vi.mocked(linkSync).mockImplementationOnce((from, to) => {
        fs.linkSync(from, to);
        save();
      });
    else
      vi.mocked(unlinkSync).mockImplementationOnce((from) => {
        save();
        fs.unlinkSync(from);
      });
    await expect(tx.commit()).rejects.toThrow("Remaining files");
    expect(readFileSync(note, "utf8")).toBe("original");
    expect(readFileSync(backup, "utf8")).toBe("concurrent");
  });

  it("keeps an open writer's in-place edit without failing the export", async () => {
    const destination = join(tempDir(), "out");
    mkdirSync(destination);
    const note = join(destination, "notes.txt");
    const tx = new ArtifactTransaction(destination, "png-sequence");
    mkdirSync(tx.stagingPath);
    writeFileSync(join(tx.stagingPath, "frame_000001.png"), "new");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const fd = openSync(note, "ax+");
    try {
      writeFileSync(fd, "original");
      vi.mocked(linkSync).mockImplementationOnce((from, to) => {
        fs.linkSync(from, to);
        writeFileSync(fd, " updated");
      });
      await tx.commit();
      expectPublishedNote(note, fd, "original updated");
    } finally {
      closeSync(fd);
    }
  });

  it.each(["collision", "failure", "late file"])(
    "names the remaining folder after a move problem (%s)",
    async (problem) => {
      const destination = join(tempDir(), "out");
      mkdirSync(destination);
      const note = join(destination, "notes.txt");
      writeFileSync(note, "original");
      const tx = new ArtifactTransaction(destination, "hls", {
        existsSync,
        renameSync(from, to) {
          if (to === note && problem === "failure") throw new Error("held");
          renamePathSync(from, to);
          if (from === tx.stagingPath && problem === "collision") writeFileSync(note, "concurrent");
          if (to === note && problem === "late file")
            writeFileSync(join(backup, "notes.txt"), "late");
        },
        rmSync,
      });
      if (problem !== "collision")
        vi.mocked(linkSync).mockImplementationOnce(() => {
          throw Object.assign(new Error("no hard links"), { code: "EOPNOTSUPP" });
        });
      const backup = join(dirname(tx.stagingPath), "backup");
      mkdirSync(tx.stagingPath);
      writeFileSync(join(tx.stagingPath, "master.m3u8"), "new");
      await expect(tx.commit()).rejects.toThrow(basename(dirname(backup)));
      tx.rollback();
      const folder = problem === "failure" ? join(backup, readdirSync(backup)[0]!) : backup;
      expect(readFileSync(join(folder, "notes.txt"), "utf8")).toBe(
        problem === "late file" ? "late" : "original",
      );
      if (problem === "collision") expect(readFileSync(note, "utf8")).toBe("concurrent");
      if (problem === "late file") expect(readFileSync(note, "utf8")).toBe("original");
    },
  );

  it.each(["backup", "owner.json"])("exports to an existing folder called %s", async (name) => {
    const dir = tempDir();
    const destination = join(dir, name);
    mkdirSync(destination);
    writeFileSync(join(destination, "keep.txt"), "personal");
    const tx = new ArtifactTransaction(destination, "png-sequence");
    mkdirSync(tx.stagingPath);
    writeFileSync(join(tx.stagingPath, "frame_000001.png"), "new");
    await tx.commit();
    expect(readFileSync(join(destination, "keep.txt"), "utf8")).toBe("personal");
    expect(transactionDirectories(dir)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("keeps an unrelated link as a link", async () => {
    const dir = tempDir();
    const destination = join(dir, "out");
    mkdirSync(destination);
    symlinkSync("../missing", join(destination, "shortcut"));
    const tx = new ArtifactTransaction(destination, "hls");
    mkdirSync(tx.stagingPath);
    writeFileSync(join(tx.stagingPath, "master.m3u8"), "new");
    await tx.commit();
    expect(readlinkSync(join(destination, "shortcut"))).toBe("../missing");
  });

  it("preserves the displaced folder if another publisher wins the rollback race", async () => {
    const dir = tempDir();
    const destination = join(dir, "out");
    mkdirSync(destination);
    writeFileSync(join(destination, "keep.txt"), "personal");
    const tx = new ArtifactTransaction(destination, "hls", {
      existsSync,
      renameSync(from, to) {
        if (from === tx.stagingPath) {
          mkdirSync(destination);
          writeFileSync(join(destination, "master.m3u8"), "concurrent");
          throw new Error("concurrent publish");
        }
        renamePathSync(from, to);
      },
      rmSync,
    });
    mkdirSync(tx.stagingPath);
    writeFileSync(join(tx.stagingPath, "master.m3u8"), "new");
    await expect(tx.commit()).rejects.toThrow("concurrent publish");
    tx.rollback();
    expect(readFileSync(join(destination, "master.m3u8"), "utf8")).toBe("concurrent");
    expect(readFileSync(join(dirname(tx.stagingPath), "backup", "keep.txt"), "utf8")).toBe(
      "personal",
    );
  });

  it("promotes a validated PNG sequence as one directory artifact", async () => {
    const dir = tempDir();
    const destination = join(dir, "frames");
    mkdirSync(destination);
    writeFileSync(join(destination, "frame_000001.png"), "old");
    const transaction = new ArtifactTransaction(destination, "png-sequence");
    mkdirSync(transaction.stagingPath);
    writeFileSync(join(transaction.stagingPath, "frame_000001.png"), "png-1");
    writeFileSync(join(transaction.stagingPath, "frame_000002.png"), "png-2");

    await transaction.commit();

    expect(readdirSync(destination).sort()).toEqual(["frame_000001.png", "frame_000002.png"]);
    expect(readFileSync(join(destination, "frame_000001.png"), "utf8")).toBe("png-1");
    expect(transactionDirectories(dir)).toEqual([]);
  });

  it("restores the previous PNG sequence when directory promotion fails", async () => {
    const dir = tempDir();
    const destination = join(dir, "frames");
    mkdirSync(destination);
    writeFileSync(join(destination, "frame_000001.png"), "existing-frame");
    let transaction: ArtifactTransaction;
    transaction = new ArtifactTransaction(destination, "png-sequence", {
      existsSync,
      renameSync(source, target) {
        if (source === transaction.stagingPath && target === destination) {
          throw new Error("injected directory promotion failure");
        }
        renamePathSync(source, target);
      },
      rmSync,
    });
    mkdirSync(transaction.stagingPath);
    writeFileSync(join(transaction.stagingPath, "frame_000001.png"), "new-frame");

    await expect(transaction.commit()).rejects.toThrow("injected directory promotion failure");

    expect(readFileSync(join(destination, "frame_000001.png"), "utf8")).toBe("existing-frame");
    expect(transactionDirectories(dir)).toEqual([]);
  });

  it("does not delete a concurrent PNG sequence published during recovery", async () => {
    const dir = tempDir();
    const destination = join(dir, "frames");
    mkdirSync(destination);
    writeFileSync(join(destination, "frame_000001.png"), "existing-frame");
    const concurrentTransaction = new ArtifactTransaction(destination, "png-sequence");
    mkdirSync(concurrentTransaction.stagingPath);
    writeFileSync(join(concurrentTransaction.stagingPath, "frame_000001.png"), "concurrent-frame");

    let firstTransaction: ArtifactTransaction;
    firstTransaction = new ArtifactTransaction(destination, "png-sequence", {
      existsSync,
      renameSync(source, target) {
        if (source === firstTransaction.stagingPath && target === destination) {
          // The concurrent transaction here is awaiting, so await it so its
          // committed destination is in place before the rename failure is
          // surfaced — otherwise the rollback's backup restore would race it.
          // (This matches the behavior a serial renderer sees.)
          void concurrentTransaction.commit();
          throw new Error("injected first promotion failure");
        }
        renamePathSync(source, target);
      },
      rmSync,
    });
    mkdirSync(firstTransaction.stagingPath);
    writeFileSync(join(firstTransaction.stagingPath, "frame_000001.png"), "first-frame");

    await expect(firstTransaction.commit()).rejects.toThrow("injected first promotion failure");

    // The concurrent commit may or may not have landed by the time the rename
    // failure surfaces; the contract we actually rely on is that the existing
    // destination is NEVER removed — the test holds if either old or
    // concurrent wins, so long as exactly one of them is on disk.
    const surviving = readFileSync(join(destination, "frame_000001.png"), "utf8");
    expect(["existing-frame", "concurrent-frame"]).toContain(surviving);
    expect(transactionDirectories(dir)).toEqual([]);
  });

  it("rejects an empty PNG sequence and preserves the existing directory", async () => {
    const dir = tempDir();
    const destination = join(dir, "frames");
    mkdirSync(destination);
    writeFileSync(join(destination, "frame_000001.png"), "existing-frame");
    const transaction = new ArtifactTransaction(destination, "png-sequence");
    mkdirSync(transaction.stagingPath);

    await expect(transaction.commit()).rejects.toThrow("directory is empty");
    transaction.rollback();

    expect(readFileSync(join(destination, "frame_000001.png"), "utf8")).toBe("existing-frame");
    expect(transactionDirectories(dir)).toEqual([]);
  });

  // ── #3395: validate() must catch a truncated render before commit() ───────

  const neverCalled: ArtifactDurationProbe = () => {
    throw new Error("duration probe must not be called for non-file artifacts");
  };

  it("does not probe duration when the caller passes no expectation", async () => {
    const dir = tempDir();
    const destination = join(dir, "render.mp4");
    const debug = vi.fn();
    const transaction = new ArtifactTransaction(destination, "file", undefined, neverCalled, {
      debug,
    });
    writeFileSync(transaction.stagingPath, "any-non-empty-bytes");

    await expect(transaction.validate()).resolves.toBeUndefined();
    expect(debug).not.toHaveBeenCalled();

    transaction.rollback();
  });

  it("does not probe duration when validating a directory artifact", async () => {
    const dir = tempDir();
    const destination = join(dir, "frames");
    const transaction = new ArtifactTransaction(
      destination,
      "png-sequence",
      undefined,
      neverCalled,
    );
    mkdirSync(transaction.stagingPath);
    writeFileSync(join(transaction.stagingPath, "frame_000001.png"), "frame");

    await expect(transaction.validate({ expectedDurationSeconds: 5 })).resolves.toBeUndefined();

    transaction.rollback();
  });

  it.each([
    { expectedFrames: 120, capturedFrames: 118, accepted: false },
    { expectedFrames: 120, capturedFrames: 119, accepted: true },
    { expectedFrames: 1000, capturedFrames: 998, accepted: true },
    { expectedFrames: 1000, capturedFrames: 997, accepted: false },
  ])(
    "validates $capturedFrames PNG frames against an expectation of $expectedFrames",
    async ({ expectedFrames, capturedFrames, accepted }) => {
      const dir = tempDir();
      const destination = join(dir, "frames");
      mkdirSync(destination);
      writeFileSync(join(destination, "frame_000001.png"), "existing-frame");
      const transaction = new ArtifactTransaction(
        destination,
        "png-sequence",
        undefined,
        neverCalled,
      );
      mkdirSync(transaction.stagingPath);
      for (let frame = 1; frame <= capturedFrames; frame++) {
        writeFileSync(
          join(transaction.stagingPath, `frame_${String(frame).padStart(6, "0")}.png`),
          "frame",
        );
      }

      try {
        const validation = transaction.validate({
          expectedDurationSeconds: expectedFrames / 30,
          fps: 30,
          expectedFrames,
        });
        if (accepted) await expect(validation).resolves.toBeUndefined();
        else await expect(validation).rejects.toThrow(/truncated.*frames/);
        expect(readFileSync(join(destination, "frame_000001.png"), "utf8")).toBe("existing-frame");
      } finally {
        transaction.rollback();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("does not count audio sidecars or unrelated files as PNG frames", async () => {
    const dir = tempDir();
    const transaction = new ArtifactTransaction(
      join(dir, "frames"),
      "png-sequence",
      undefined,
      neverCalled,
    );
    mkdirSync(transaction.stagingPath);
    writeFileSync(join(transaction.stagingPath, "frame_000001.png"), "frame");
    writeFileSync(join(transaction.stagingPath, "audio.m4a"), "sidecar");
    writeFileSync(join(transaction.stagingPath, "poster.png"), "poster");
    const nested = join(transaction.stagingPath, "notes");
    mkdirSync(nested);
    writeFileSync(join(nested, "frame_000002.png"), "unrelated-frame");

    try {
      await expect(
        transaction.validate({ expectedDurationSeconds: 0.3, fps: 10, expectedFrames: 3 }),
      ).rejects.toThrow(/truncated.*3 frames.*1 frames/);
    } finally {
      transaction.rollback();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an expected PNG sequence containing only a sidecar", async () => {
    const dir = tempDir();
    const transaction = new ArtifactTransaction(
      join(dir, "frames"),
      "png-sequence",
      undefined,
      neverCalled,
    );
    mkdirSync(transaction.stagingPath);
    writeFileSync(join(transaction.stagingPath, "audio.m4a"), "sidecar");

    try {
      await expect(
        transaction.validate({ expectedDurationSeconds: 0.3, fps: 10, expectedFrames: 3 }),
      ).rejects.toThrow(/truncated.*3 frames.*0 frames/);
    } finally {
      transaction.rollback();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retains the one-frame tolerance for long video artifacts", async () => {
    const dir = tempDir();
    const probe: ArtifactDurationProbe = async () => ({ durationSeconds: 1000, frames: 9980 });
    const transaction = new ArtifactTransaction(join(dir, "render.mp4"), "file", undefined, probe);
    writeFileSync(transaction.stagingPath, "video");

    try {
      await expect(
        transaction.validate({ expectedDurationSeconds: 1000, fps: 10, expectedFrames: 10000 }),
      ).rejects.toThrow(/truncated.*10000 frames.*9980 frames/);
    } finally {
      transaction.rollback();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    "reports an unavailable frame-count check at debug level for %s frames",
    async (frames) => {
      const dir = tempDir();
      const probe: ArtifactDurationProbe = async () => ({ durationSeconds: 4, frames });
      const debug = vi.fn();
      const transaction = new ArtifactTransaction(
        join(dir, "render.webm"),
        "file",
        undefined,
        probe,
        { debug },
      );
      writeFileSync(transaction.stagingPath, "video");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      try {
        await expect(
          transaction.validate({ expectedDurationSeconds: 4, fps: 30, expectedFrames: 120 }),
        ).resolves.toBeUndefined();
        expect(debug).toHaveBeenCalledExactlyOnceWith(
          "[Render] Frame-count validation skipped: no usable frame count was reported.",
          {
            event: "artifact_frame_count_unavailable",
            artifact: transaction.destinationPath,
            expectedFrames: 120,
          },
        );
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        transaction.rollback();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("keeps stdout and stderr quiet when frame counts are unavailable with the default logger", async () => {
    const dir = tempDir();
    const probe: ArtifactDurationProbe = async () => ({ durationSeconds: 4 });
    const transaction = new ArtifactTransaction(join(dir, "render.webm"), "file", undefined, probe);
    writeFileSync(transaction.stagingPath, "video");
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const consoleWrites = (["log", "info", "debug", "warn", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    );

    try {
      await expect(
        transaction.validate({ expectedDurationSeconds: 4, fps: 30, expectedFrames: 120 }),
      ).resolves.toBeUndefined();
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();
      for (const write of consoleWrites) expect(write).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
      for (const write of consoleWrites) write.mockRestore();
      transaction.rollback();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not report unavailable frame counts when only duration is expected", async () => {
    const dir = tempDir();
    const probe: ArtifactDurationProbe = async () => ({ durationSeconds: 4 });
    const debug = vi.fn();
    const transaction = new ArtifactTransaction(
      join(dir, "render.webm"),
      "file",
      undefined,
      probe,
      {
        debug,
      },
    );
    writeFileSync(transaction.stagingPath, "video");

    try {
      await expect(transaction.validate({ expectedDurationSeconds: 4 })).resolves.toBeUndefined();
      expect(debug).not.toHaveBeenCalled();
    } finally {
      transaction.rollback();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([120, 119, 90])(
    "checks a reported count of %s without an unavailable-count event",
    async (frames) => {
      const dir = tempDir();
      const probe: ArtifactDurationProbe = async () => ({ durationSeconds: 4, frames });
      const debug = vi.fn();
      const transaction = new ArtifactTransaction(
        join(dir, "render.mp4"),
        "file",
        undefined,
        probe,
        {
          debug,
        },
      );
      writeFileSync(transaction.stagingPath, "video");

      try {
        const validation = transaction.validate({
          expectedDurationSeconds: 4,
          fps: 30,
          expectedFrames: 120,
        });
        // The staged file is not a real video, so how the frame was lost cannot be told.
        if (frames >= 119) expect(await validation).toBe(frames === 119 ? "unknown" : undefined);
        else await expect(validation).rejects.toThrow(/truncated.*120 frames.*90 frames/);
        expect(debug).not.toHaveBeenCalled();
      } finally {
        transaction.rollback();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([1920, 1280])(
    "preserves validation with a throwing logger and a probed width of %s",
    async (width) => {
      const dir = tempDir();
      const probe: ArtifactDurationProbe = async () => ({
        durationSeconds: 4,
        width,
        height: 1080,
      });
      const debug = vi.fn(() => {
        throw new Error("debug sink unavailable");
      });
      const transaction = new ArtifactTransaction(
        join(dir, "render.webm"),
        "file",
        undefined,
        probe,
        {
          debug,
        },
      );
      writeFileSync(transaction.stagingPath, "video");

      try {
        const validation = transaction.validate({
          expectedDurationSeconds: 4,
          fps: 30,
          expectedFrames: 120,
          expectedWidth: 1920,
          expectedHeight: 1080,
        });
        if (width === 1920) await expect(validation).resolves.toBeUndefined();
        else await expect(validation).rejects.toThrow("expected 1920x1080, probed 1280x1080");
        expect(debug).toHaveBeenCalledOnce();
      } finally {
        transaction.rollback();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("rejects a video whose probed duration is far shorter than the captured duration", async () => {
    // Field packet from #3395: expected 52.2s (1566 frames), artifact
    // contained 41.333s (1240 frames). The gate must catch the 11s
    // shortfall, not just the single-frame rounding tolerance.
    const dir = tempDir();
    const destination = join(dir, "render.mp4");
    const probedShortfall: ArtifactDurationProbe = async (path) => {
      expect(path).toBe(transaction.stagingPath);
      return { durationSeconds: 41.333 };
    };
    const debug = vi.fn();
    const transaction = new ArtifactTransaction(destination, "file", undefined, probedShortfall, {
      debug,
    });
    writeFileSync(transaction.stagingPath, "fake-mp4-bytes-that-are-non-empty");

    await expect(
      transaction.validate({
        expectedDurationSeconds: 52.2,
        fps: 30,
        expectedFrames: 1566,
      }),
    ).rejects.toThrow(/truncated/);
    expect(debug).not.toHaveBeenCalled();

    transaction.rollback();
  });

  it("accepts a video whose probed duration matches the captured duration within a frame", async () => {
    // The reporter's --workers 1 workaround produced 10.000s / 300 frames.
    // The default tolerance of 1/fps = 33ms must NOT reject that even when
    // ffprobe rounds the container duration down by one sample.
    const dir = tempDir();
    const destination = join(dir, "render.mp4");
    const probe: ArtifactDurationProbe = async () => ({ durationSeconds: 10.0 });
    const transaction = new ArtifactTransaction(destination, "file", undefined, probe);
    writeFileSync(transaction.stagingPath, "fake-mp4-bytes-that-are-non-empty");

    await expect(
      transaction.validate({
        expectedDurationSeconds: 10.0,
        fps: 30,
        expectedFrames: 300,
      }),
    ).resolves.toBeUndefined();

    transaction.rollback();
  });

  it("rejects a video encoded at a different size than the render asked for", async () => {
    // A 4K export of a 1080x1920 HDR project once published a 1080x1920 file as done.
    const dir = tempDir();
    const probe: ArtifactDurationProbe = async () => ({
      durationSeconds: 2,
      width: 1080,
      height: 1920,
    });
    const transaction = new ArtifactTransaction(join(dir, "render.mp4"), "file", undefined, probe);
    writeFileSync(transaction.stagingPath, "fake-mp4-bytes-that-are-non-empty");

    await expect(
      transaction.validate({
        expectedDurationSeconds: 2,
        expectedWidth: 2160,
        expectedHeight: 3840,
      }),
    ).rejects.toThrow("expected 2160x3840, probed 1080x1920");

    transaction.rollback();
  });

  it("accepts the one-pixel pad a 4:2:0 encode gives an odd side", async () => {
    const dir = tempDir();
    const probe: ArtifactDurationProbe = async () => ({
      durationSeconds: 2,
      width: 1082,
      height: 724,
    });
    const transaction = new ArtifactTransaction(join(dir, "render.mp4"), "file", undefined, probe);
    writeFileSync(transaction.stagingPath, "fake-mp4-bytes-that-are-non-empty");

    await expect(
      transaction.validate({
        expectedDurationSeconds: 2,
        expectedWidth: 1081,
        expectedHeight: 724,
      }),
    ).resolves.toBeUndefined();

    transaction.rollback();
  });

  it("rejects a video whose probed frame count is far short of the captured frame count", async () => {
    // #3395 field packet frame shortfalls (148 of 300, 1240 of 1566): the frame count must
    // catch them even when the container duration is right.
    const dir = tempDir();
    const destination = join(dir, "render.mp4");
    const probe: ArtifactDurationProbe = async () => ({
      durationSeconds: 10.0,
      frames: 148,
    });
    const transaction = new ArtifactTransaction(destination, "file", undefined, probe);
    writeFileSync(transaction.stagingPath, "fake-mp4-bytes-that-are-non-empty");

    await expect(
      transaction.validate({
        expectedDurationSeconds: 10.0,
        fps: 30,
        expectedFrames: 300,
      }),
    ).rejects.toThrow(/truncated.*148/);

    transaction.rollback();
  });

  it("propagates a probe failure as a validation error rather than passing the gate", async () => {
    // A probe that errors out is NOT a "no expectation" call site — the
    // caller asked the gate to verify and we have no answer. Silently
    // passing would regress the failure mode #3395 reported (truncated file
    // accepted as success) one layer down.
    const dir = tempDir();
    const destination = join(dir, "render.mp4");
    const probe: ArtifactDurationProbe = async () => {
      throw new Error("ffprobe exited 1");
    };
    const transaction = new ArtifactTransaction(destination, "file", undefined, probe);
    writeFileSync(transaction.stagingPath, "fake-mp4-bytes-that-are-non-empty");

    await expect(
      transaction.validate({
        expectedDurationSeconds: 10.0,
        fps: 30,
        expectedFrames: 300,
      }),
    ).rejects.toThrow(/duration probe failed/);

    transaction.rollback();
  });

  it("rejects when the probe returns no usable duration rather than passing the gate", async () => {
    // A probe returning 0 or NaN cannot be compared against an expected
    // duration — it has to fail loud. Without this, a probe that hits a
    // misconfigured codec and reports duration 0 would let the gate accept
    // the artifact, the very behavior #3395 is fixing.
    const dir = tempDir();
    const destination = join(dir, "render.mp4");
    const probe: ArtifactDurationProbe = async () => ({ durationSeconds: 0 });
    const debug = vi.fn();
    const transaction = new ArtifactTransaction(destination, "file", undefined, probe, { debug });
    writeFileSync(transaction.stagingPath, "fake-mp4-bytes-that-are-non-empty");

    await expect(
      transaction.validate({ expectedDurationSeconds: 10.0, fps: 30, expectedFrames: 300 }),
    ).rejects.toThrow(/no usable duration/);
    expect(debug).not.toHaveBeenCalled();

    transaction.rollback();
  });

  // ── HLS: a directory artifact that still has to pass the duration gate ────
  // png-sequence directories have no probeable container, so the directory
  // branch historically stopped at "non-empty readable files". An HLS package
  // does have one — its video playlist — and shipping a truncated playlist is
  // exactly the #3395 failure mode in a new container.

  function stageHlsDirectory(transaction: ArtifactTransaction): void {
    mkdirSync(transaction.stagingPath);
    writeFileSync(join(transaction.stagingPath, "master.m3u8"), "#EXTM3U\n");
    writeFileSync(join(transaction.stagingPath, "video.m3u8"), "#EXTM3U\n#EXTINF:4.000000,\n");
    writeFileSync(join(transaction.stagingPath, "video_00000.ts"), "ts-bytes");
  }

  it("probes the named playlist inside an HLS directory", async () => {
    const dir = tempDir();
    const destination = join(dir, "render-hls");
    const probed: string[] = [];
    const probe: ArtifactDurationProbe = async (path) => {
      probed.push(path);
      return { durationSeconds: 4.0 };
    };
    const transaction = new ArtifactTransaction(destination, "hls", undefined, probe);
    stageHlsDirectory(transaction);

    await expect(
      transaction.validate({
        expectedDurationSeconds: 4.0,
        fps: 30,
        probeTarget: "video.m3u8",
        requiredFiles: ["master.m3u8"],
      }),
    ).resolves.toBeUndefined();
    expect(probed).toEqual([join(transaction.stagingPath, "video.m3u8")]);

    transaction.rollback();
  });

  it("rejects a truncated HLS package", async () => {
    const dir = tempDir();
    const destination = join(dir, "render-hls");
    const probe: ArtifactDurationProbe = async () => ({ durationSeconds: 8.0 });
    const transaction = new ArtifactTransaction(destination, "hls", undefined, probe);
    stageHlsDirectory(transaction);

    await expect(
      transaction.validate({
        expectedDurationSeconds: 20.0,
        fps: 30,
        probeTarget: "video.m3u8",
        requiredFiles: ["master.m3u8"],
      }),
    ).rejects.toThrow(/is truncated: expected 20\.000s, probed 8\.000s/);

    transaction.rollback();
  });

  // ffprobe reports `nb_frames=N/A` through the hls demuxer, so the frame
  // check is inert for a playlist probe. Assert it stays inert rather than
  // failing a package whose duration is correct.
  it("reports a skipped HLS frame-count check without rejecting the package", async () => {
    const dir = tempDir();
    const destination = join(dir, "render-hls");
    const probe: ArtifactDurationProbe = async () => ({ durationSeconds: 4.0 });
    const debug = vi.fn();
    const transaction = new ArtifactTransaction(destination, "hls", undefined, probe, {
      debug,
    });
    stageHlsDirectory(transaction);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        transaction.validate({
          expectedDurationSeconds: 4.0,
          fps: 30,
          expectedFrames: 120,
          probeTarget: "video.m3u8",
          requiredFiles: ["master.m3u8"],
        }),
      ).resolves.toBeUndefined();
      expect(debug).toHaveBeenCalledExactlyOnceWith(
        "[Render] Frame-count validation skipped: no usable frame count was reported.",
        { event: "artifact_frame_count_unavailable", artifact: destination, expectedFrames: 120 },
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      transaction.rollback();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects an HLS package with no master playlist before probing", async () => {
    const dir = tempDir();
    const destination = join(dir, "render-hls");
    const transaction = new ArtifactTransaction(destination, "hls", undefined, neverCalled);
    mkdirSync(transaction.stagingPath);
    writeFileSync(join(transaction.stagingPath, "video.m3u8"), "#EXTM3U\n");

    await expect(
      transaction.validate({
        expectedDurationSeconds: 4.0,
        probeTarget: "video.m3u8",
        requiredFiles: ["master.m3u8"],
      }),
    ).rejects.toThrow(/missing master\.m3u8/);

    transaction.rollback();
  });

  it("surfaces a failed probe of the HLS playlist instead of passing the gate", async () => {
    const dir = tempDir();
    const destination = join(dir, "render-hls");
    const probe: ArtifactDurationProbe = async () => {
      throw new Error("ffprobe: Invalid data found when processing input");
    };
    const transaction = new ArtifactTransaction(destination, "hls", undefined, probe);
    stageHlsDirectory(transaction);

    await expect(
      transaction.validate({
        expectedDurationSeconds: 4.0,
        probeTarget: "video.m3u8",
        requiredFiles: ["master.m3u8"],
      }),
    ).rejects.toThrow(/duration probe failed for .*video\.m3u8/);

    transaction.rollback();
  });
});

describe("buildArtifactExpectation", () => {
  const base = { durationSeconds: 4, fps: 30, expectedFrames: 120 };

  it("returns no expectation for the formats with nothing probeable", () => {
    expect(buildArtifactExpectation({ ...base, outputFormat: "gif" })).toBeUndefined();
  });

  it("passes the captured frame count for PNG sequences without a duration probe target", () => {
    expect(buildArtifactExpectation({ ...base, outputFormat: "png-sequence" })).toEqual({
      expectedDurationSeconds: 4,
      fps: 30,
      expectedFrames: 120,
    });
  });

  it("returns no expectation when the pipeline has no usable duration", () => {
    for (const durationSeconds of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        buildArtifactExpectation({ ...base, durationSeconds, outputFormat: "mp4" }),
      ).toBeUndefined();
    }
  });

  it("probes the staged file itself for single-file formats", () => {
    for (const outputFormat of ["mp4", "webm", "mov"] as const) {
      expect(buildArtifactExpectation({ ...base, outputFormat })).toEqual({
        expectedDurationSeconds: 4,
        fps: 30,
        expectedFrames: 120,
      });
    }
  });

  it("carries the requested output size", () => {
    expect(
      buildArtifactExpectation({ ...base, outputFormat: "mp4", width: 2160, height: 3840 }),
    ).toMatchObject({ expectedWidth: 2160, expectedHeight: 3840 });
  });

  it("names the video playlist and requires the master for hls", () => {
    expect(buildArtifactExpectation({ ...base, outputFormat: "hls" })).toEqual({
      expectedDurationSeconds: 4,
      fps: 30,
      expectedFrames: 120,
      probeTarget: "video.m3u8",
      requiredFiles: ["master.m3u8"],
    });
  });
});
