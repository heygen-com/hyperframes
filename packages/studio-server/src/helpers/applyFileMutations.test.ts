import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import {
  applyFileMutations,
  FileChangedError,
  FileOutsideProjectError,
} from "./applyFileMutations.js";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import {
  onFileOverwritten,
  fileContentVersion,
  identifyFileWrite,
  resetFileWriteReceipts,
} from "./fileVersion.js";

import { snapshotBeforeWrite } from "./backupJournal.js";

vi.mock("@hyperframes/core/atomic-file", { spy: true });
vi.mock("./backupJournal.js", { spy: true });

function expectStaleMutation(after: string, pinVersion = true): void {
  const projectDir = mkdtempSync(join(tmpdir(), "hf-mutation-version-"));
  const path = join(projectDir, "index.html");
  try {
    writeFileSync(path, "before", "utf8");
    const expectedVersion = fileContentVersion(readFileSync(path, "utf8"));
    writeFileSync(path, "external", "utf8");
    expect(() =>
      applyFileMutations(projectDir, [
        {
          sourceFile: "index.html",
          absPath: path,
          before: "before",
          after,
          ...(pinVersion ? { expectedVersion } : {}),
        },
      ]),
    ).toThrow(FileChangedError);
    expect(readFileSync(path, "utf8")).toBe("external");
  } finally {
    rmSync(projectDir, { recursive: true, force: true });
  }
}

describe("applyFileMutations", () => {
  // fails without the fix: a path outside the project was written, with no backup and no error
  it.each(["above the project", "through a link out of the project"])(
    "refuses a file %s and changes nothing",
    (where) => {
      if (where.includes("link") && process.platform === "win32") return;
      const root = mkdtempSync(join(tmpdir(), "hf-mutation-outside-"));
      const projectDir = join(root, "project");
      const inside = join(projectDir, "index.html");
      const outside = join(root, "outside.html");
      try {
        mkdirSync(projectDir);
        writeFileSync(inside, "inside", "utf8");
        writeFileSync(outside, "outside", "utf8");
        const absPath = where.includes("link") ? join(projectDir, "linked.html") : outside;
        if (where.includes("link")) symlinkSync(outside, absPath);
        expect(() =>
          applyFileMutations(projectDir, [
            { sourceFile: "index.html", absPath: inside, after: "inside-after" },
            { sourceFile: "outside.html", absPath, after: "written" },
          ]),
        ).toThrow(FileOutsideProjectError);
        expect(readFileSync(inside, "utf8")).toBe("inside");
        expect(readFileSync(outside, "utf8")).toBe("outside");
        expect(existsSync(join(projectDir, ".hyperframes"))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("refuses a file whose version changed since the caller read it", () => {
    expectStaleMutation("after");
  });

  it("refuses a stale no-op instead of silently accepting it", () => {
    expectStaleMutation("before");
  });

  it("keeps a save to an earlier file when a later file's conflict rolls the batch back", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-mutation-version-"));
    const first = join(projectDir, "first.html");
    const second = join(projectDir, "second.html");
    try {
      writeFileSync(first, "first-before", "utf8");
      writeFileSync(second, "second-before", "utf8");
      const writeFile = (path: string, content: string | Uint8Array, encoding: "utf-8") => {
        writeFileSync(path, content, encoding);
        if (path !== first || content !== "first-after") return;
        writeFileSync(first, "first-saved", "utf8");
        writeFileSync(second, "second-saved", "utf8");
      };
      expect(() =>
        applyFileMutations(
          projectDir,
          ["first", "second"].map((name) => ({
            sourceFile: `${name}.html`,
            absPath: join(projectDir, `${name}.html`),
            before: `${name}-before`,
            after: `${name}-after`,
            expectedVersion: fileContentVersion(`${name}-before`),
          })),
          undefined,
          writeFile,
        ),
      ).toThrow("file changed since the timeline was read");
      expect(readFileSync(first, "utf8")).toBe("first-saved");
      expect(readFileSync(second, "utf8")).toBe("second-saved");
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("writes nothing when a later file is already stale", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-mutation-version-"));
    try {
      for (const name of ["first", "second"])
        writeFileSync(join(projectDir, `${name}.html`), `${name}-before`, "utf8");
      writeFileSync(join(projectDir, "second.html"), "second-saved", "utf8");
      let writes = 0;
      expect(() =>
        applyFileMutations(
          projectDir,
          ["first", "second"].map((name) => ({
            sourceFile: `${name}.html`,
            absPath: join(projectDir, `${name}.html`),
            before: `${name}-before`,
            after: `${name}-after`,
            expectedVersion: fileContentVersion(`${name}-before`),
          })),
          undefined,
          () => {
            writes += 1;
          },
        ),
      ).toThrow("file changed since the timeline was read");
      expect(writes).toBe(0);
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("refuses a file that changed since the caller read it, without an expected version", () => {
    expectStaleMutation("after", false);
  });

  it("leaves a receipt saying which bytes the write started from", () => {
    resetFileWriteReceipts();
    const projectDir = mkdtempSync(join(tmpdir(), "hf-mutation-from-"));
    const path = join(projectDir, "index.html");
    try {
      // Someone else's change lands before the patch reads the file: the receipt names it as the start.
      writeFileSync(path, "external", "utf8");
      applyFileMutations(
        projectDir,
        [{ sourceFile: "index.html", absPath: path, after: "patched" }],
        "hand",
      );
      expect(identifyFileWrite(path, fileContentVersion("patched"))).toMatchObject({
        writeToken: "hand",
        from: fileContentVersion("external"),
      });
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("refuses a byte change during backup even when decoded text looks unchanged", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-backup-change-"));
    const absPath = join(dir, "index.html");
    const external = Buffer.from("è", "latin1");
    try {
      writeFileSync(absPath, Buffer.from("é", "latin1"));
      vi.mocked(snapshotBeforeWrite).mockImplementationOnce(() => {
        writeFileSync(absPath, external);
        return { backupPath: null };
      });
      expect(() =>
        applyFileMutations(dir, [{ sourceFile: "index.html", absPath, after: "edited" }]),
      ).toThrow(FileChangedError);
      expect(readFileSync(absPath)).toEqual(external);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves a concurrent save alone if the atomic replacement never landed", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-unpublished-"));
    const absPath = join(dir, "index.html");
    try {
      writeFileSync(absPath, "original");
      vi.mocked(replaceFileAtomically).mockImplementationOnce(() => {
        writeFileSync(absPath, "another writer");
        throw new Error("rename failed");
      });
      expect(() =>
        applyFileMutations(dir, [{ sourceFile: "index.html", absPath, after: "edited" }]),
      ).toThrow("rename failed");
      expect(readFileSync(absPath, "utf8")).toBe("another writer");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restores the exact bytes of both completed and partial writes", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-rollback-bytes-"));
    const history: Buffer[] = [];
    const stop = onFileOverwritten((_path, _version, bytes) => history.push(Buffer.from(bytes)));
    try {
      const files = ["first.html", "second.html"].map((sourceFile) => ({
        sourceFile,
        absPath: join(dir, sourceFile),
        after: "edited",
      }));
      const original = Buffer.from("<p>café</p>", "latin1");
      for (const file of files) writeFileSync(file.absPath, original);
      expect(() =>
        applyFileMutations(dir, files, undefined, (path, content, encoding) => {
          if (path === files[1]!.absPath && content === "edited") {
            // Both accents decode to the same replacement character in UTF-8.
            writeFileSync(path, Buffer.from("<p>cafè</p>", "latin1"));
            throw new Error("second write failed");
          }
          writeFileSync(path, content, encoding);
        }),
      ).toThrow("second write failed");
      for (const file of files) expect(readFileSync(file.absPath)).toEqual(original);
      expect(history).toEqual([original]);
    } finally {
      stop();
      resetFileWriteReceipts();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clears receipts for writes rolled back after a partial batch", () => {
    resetFileWriteReceipts();
    const projectDir = mkdtempSync(join(tmpdir(), "hf-mutation-rollback-"));
    const first = join(projectDir, "first.html");
    const second = join(projectDir, "second.html");
    try {
      writeFileSync(first, "first-before", "utf8");
      writeFileSync(second, "second-before", "utf8");
      let writes = 0;
      expect(() =>
        applyFileMutations(
          projectDir,
          [
            {
              sourceFile: "first.html",
              absPath: first,
              before: "first-before",
              after: "first-after",
            },
            {
              sourceFile: "second.html",
              absPath: second,
              before: "second-before",
              after: "second-after",
            },
          ],
          undefined,
          (path, content, encoding) => {
            writes += 1;
            if (writes === 2) {
              writeFileSync(path, "second-partial", encoding);
              throw new Error("second write failed");
            }
            writeFileSync(path, content, encoding);
          },
        ),
      ).toThrow("second write failed");
      expect(readFileSync(first, "utf8")).toBe("first-before");
      expect(readFileSync(second, "utf8")).toBe("second-before");
      expect(identifyFileWrite(first, fileContentVersion("first-after"))).toBeNull();
    } finally {
      resetFileWriteReceipts();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    "changes nothing when one of the files is read-only, the others included",
    () => {
      resetFileWriteReceipts();
      const projectDir = mkdtempSync(join(tmpdir(), "hf-mutation-readonly-file-"));
      const first = join(projectDir, "first.html");
      const locked = join(projectDir, "index.html");
      try {
        writeFileSync(first, "first-before", "utf8");
        writeFileSync(locked, "locked-before", "utf8");
        chmodSync(locked, 0o444);
        expect(() =>
          applyFileMutations(projectDir, [
            { sourceFile: "first.html", absPath: first, after: "first-after" },
            { sourceFile: "index.html", absPath: locked, after: "locked-after" },
          ]),
        ).toThrow(expect.objectContaining({ code: expect.stringMatching(/^(EACCES|EPERM)$/) }));
        expect(readFileSync(first, "utf8")).toBe("first-before");
        expect(readFileSync(locked, "utf8")).toBe("locked-before");
      } finally {
        chmodSync(locked, 0o644);
        resetFileWriteReceipts();
        rmSync(projectDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports the write error, not a failed rollback, when a later file was never written",
    () => {
      resetFileWriteReceipts();
      const projectDir = mkdtempSync(join(tmpdir(), "hf-mutation-readonly-"));
      const first = join(projectDir, "first.html");
      const lockedDir = join(projectDir, "locked");
      const second = join(lockedDir, "second.html");
      try {
        mkdirSync(lockedDir);
        writeFileSync(first, "first-before", "utf8");
        writeFileSync(second, "second-before", "utf8");
        chmodSync(lockedDir, 0o555);
        let thrown: unknown;
        try {
          applyFileMutations(projectDir, [
            { sourceFile: "first.html", absPath: first, after: "first-after" },
            { sourceFile: "locked/second.html", absPath: second, after: "second-after" },
          ]);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).not.toBeInstanceOf(AggregateError);
        expect(thrown).toMatchObject({ code: "EACCES" });
        expect(readFileSync(first, "utf8")).toBe("first-before");
        expect(readFileSync(second, "utf8")).toBe("second-before");
        expect(identifyFileWrite(first, fileContentVersion("first-after"))).toBeNull();
      } finally {
        if (existsSync(lockedDir)) chmodSync(lockedDir, 0o755);
        resetFileWriteReceipts();
        rmSync(projectDir, { recursive: true, force: true });
      }
    },
  );

  it("still reports an incomplete rollback when a written file cannot be restored", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "hf-mutation-restore-"));
    try {
      for (const name of ["first", "second"])
        writeFileSync(join(projectDir, `${name}.html`), `${name}-before`, "utf8");
      let writes = 0;
      expect(() =>
        applyFileMutations(
          projectDir,
          ["first", "second"].map((name) => ({
            sourceFile: `${name}.html`,
            absPath: join(projectDir, `${name}.html`),
            after: `${name}-after`,
          })),
          undefined,
          (path, content, encoding) => {
            writes += 1;
            if (writes === 2) throw new Error("second write failed");
            if (writes === 3) throw new Error("first restore failed");
            writeFileSync(path, content, encoding);
          },
        ),
      ).toThrow("File mutation failed and rollback did not complete");
      expect(readFileSync(join(projectDir, "first.html"), "utf8")).toBe("first-after");
    } finally {
      resetFileWriteReceipts();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});
