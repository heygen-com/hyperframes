import path from "node:path";
import { describe, expect, it } from "vitest";
import { fileBelow, isBelow } from "./fileBelow.js";

describe("fileBelow with Windows paths", () => {
  const root = "C:\\work\\project";
  const below = (name: string) => fileBelow(root, name, path.win32);

  it("takes a name inside the folder", () => {
    expect(below("fonts\\a.woff2")).toBe("C:\\work\\project\\fonts\\a.woff2");
    expect(below("assets/brand/logo.png")).toBe("C:\\work\\project\\assets\\brand\\logo.png");
  });

  it("takes no share, drive, rooted, device or parent name", () => {
    for (const name of [
      "\\\\host\\share\\a.woff2",
      "//host/share/a.woff2",
      "\\\\?\\C:\\work\\project\\a.woff2",
      "\\\\.\\pipe\\a",
      "D:\\fonts\\a.woff2",
      "D:a.woff2",
      "C:\\work\\project\\a.woff2",
      "\\work\\project\\a.woff2",
      "fonts\\nul.woff2",
      "CON",
      "..\\a.woff2",
      "fonts\\..\\..\\a.woff2",
      "",
      "   ",
    ])
      expect(below(name), name).toBeNull();
  });

  it("reads a folder on another drive or share as not below", () => {
    expect(isBelow(root, "D:\\work\\project\\a", path.win32)).toBe(false);
    expect(isBelow(root, "\\\\host\\share\\a", path.win32)).toBe(false);
    expect(isBelow(root, root, path.win32)).toBe(false);
    expect(isBelow(root, "C:\\work\\project\\..a", path.win32)).toBe(true);
  });
});

describe("fileBelow with POSIX paths", () => {
  const root = "/home/me/project";
  const below = (name: string) => fileBelow(root, name, path.posix);

  it("takes a name inside the folder and nothing rooted, shared or above it", () => {
    expect(below("fonts/a.woff2")).toBe("/home/me/project/fonts/a.woff2");
    for (const name of [
      "/etc/a.woff2",
      "//host/share/a",
      "\\\\host\\share\\a",
      "C:/a",
      "../a",
      "a/../../b",
    ])
      expect(below(name), name).toBeNull();
  });
});
