import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { publishDiffPictures } from "./diffPictures.js";

it.each(["garbage", "directory", "future", "windows"])(
  "recovers from a %s record without accumulating sheets",
  (kind) => {
    const dir = mkdtempSync(join(tmpdir(), "hf-diff-record-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const stage = join(dir, "stage");
    const empty = join(dir, "empty");
    mkdirSync(stage);
    mkdirSync(empty);
    const sheet = join(stage, "worst.jpg");
    const index = join(dir, ".hyperframes-diff-pictures");
    writeFileSync(sheet, "First");
    const first = publishDiffPictures(stage, dir)(sheet);
    if (kind === "windows")
      writeFileSync(index, readFileSync(index, "utf8").replaceAll("\n", "\r\n"));
    else if (kind === "directory") {
      rmSync(index);
      mkdirSync(index);
      writeFileSync(join(index, "notes.txt"), "Notes");
    } else writeFileSync(index, kind === "future" ? "hyperframes-diff-v2\n" : "garbage\n");

    writeFileSync(sheet, "Second");
    const second = publishDiffPictures(stage, dir)(sheet);
    writeFileSync(sheet, "Third");
    expect(publishDiffPictures(stage, dir)(sheet)).toBe(second);
    expect(readFileSync(second, "utf8")).toBe("Third");
    publishDiffPictures(empty, dir);
    expect(existsSync(second)).toBe(false);
    if (kind === "windows") expect(second).toBe(first);
    else {
      expect(readFileSync(first, "utf8")).toBe("First");
      expect(readdirSync(dir).filter((n) => n.endsWith(".jpg"))).toEqual(["worst.jpg"]);
      if (kind === "directory")
        expect(readFileSync(join(index, "notes.txt"), "utf8")).toBe("Notes");
      else
        expect(readFileSync(index, "utf8")).toBe(
          kind === "future" ? "hyperframes-diff-v2\n" : "garbage\n",
        );
    }
  },
);
