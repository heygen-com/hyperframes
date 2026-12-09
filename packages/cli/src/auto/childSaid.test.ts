import { expect, it } from "vitest";
import { childSaid } from "./childSaid.js";

it("reads the error of a --json child's answer on stdout", () => {
  const stdout = '{\n  "ok": false,\n  "error": "No HeyGen credentials found",\n  "_meta": {}\n}\n';
  expect(childSaid(stdout, "")).toBe("No HeyGen credentials found");
  expect(childSaid('{"ok": false, "error": {"message": "quota spent"}}', "")).toBe("quota spent");
});

it("names a crashed child's error line, not the brace that ends its dump", () => {
  const stderr = [
    "node:internal/modules/cjs/loader:1228",
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'tar'",
    "    at resolve (node:internal/modules/esm/resolve:1)",
    "{",
    "  code: 'ERR_MODULE_NOT_FOUND'",
    "}",
    "",
  ].join("\n");
  expect(childSaid("", stderr)).toBe("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'tar'");
});

it("falls back to the last line with words in it", () => {
  expect(childSaid("", "upload refused\n}\n")).toBe("upload refused");
  expect(childSaid("partial\n}\n", "")).toBe("partial");
  expect(childSaid("", "}\n")).toBeNull();
});

it("reads a --json answer that follows a progress line, and an error with only a code", () => {
  const stdout = 'uploading...\n{\n  "ok": false,\n  "error": "quota spent",\n  "_meta": {}\n}\n';
  expect(childSaid(stdout, "")).toBe("quota spent");
  expect(childSaid('{"ok": false, "error": {"code": "NO_CREDENTIALS"}}', "")).toBe(
    "NO_CREDENTIALS",
  );
});
