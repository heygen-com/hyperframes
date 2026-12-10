import { expect, it } from "vitest";
import { childSaid, FAILURE_PREFIX, failureLine, stderrTail } from "./childSaid.js";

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

it("keeps the end of a long stderr", () => {
  const long = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
  expect(stderrTail(long, 3)).toBe("line 47\nline 48\nline 49");
});

it("logs a failed cut-out as one line with the child's whole answer and stderr tail", () => {
  const stdout = '{\n "ok": false,\n "error": "fetch failed",\n "_meta": {}\n}\n';
  const line = failureLine("fx-3", stdout, "warn: slow\nTypeError: fetch failed\n", "failed", []);
  expect(line.startsWith(FAILURE_PREFIX)).toBe(true);
  expect(line).not.toContain("\n");
  const logged = JSON.parse(line.slice(FAILURE_PREFIX.length));
  expect(logged).toEqual({
    id: "fx-3",
    how: "failed",
    said: "fetch failed",
    stdout: stdout.trim(),
    stderr: "warn: slow\nTypeError: fetch failed",
  });
});

it("never logs the round's key or a presigned upload URL's signature", () => {
  const key = "cap_live_0123456789abcdef";
  const stdout = `{"ok": false, "error": "PUT https://bucket.s3.amazonaws.com/up/clip.mp4?X-Amz-Signature=abc&X-Amz-Credential=def refused"}`;
  const stderr = `x-api-key: ${key}\n`;
  const line = failureLine("fx-1", stdout, stderr, "failed", [key]);
  expect(line).not.toContain(key);
  expect(line).not.toContain("X-Amz-Signature");
  expect(line).not.toContain("X-Amz-Credential");
  expect(line).toContain("https://bucket.s3.amazonaws.com/up/clip.mp4?<redacted>");
});

it("hides a signature in JSON-escaped, \\u0026-joined or scheme-less URLs, and a key cut by the tail", () => {
  const key = "cap_live_0123456789abcdef";
  const stdout = [
    '{"ok": false, "error": "PUT https:\\/\\/b.s3.amazonaws.com\\/up?X-Amz-Algorithm=a\\u0026X-Amz-Credential=cred\\u0026X-Amz-Signature=sig1 refused",',
    ` "upload": "b.s3.amazonaws.com/up?X-Amz-Signature=sig2", "auth": ${JSON.stringify(encodeURIComponent(key))}}`,
  ].join("\n");
  const stderr = `${"x".repeat(3000)}key=${key}\n`;
  const line = failureLine("fx-2", stdout, stderr, "failed", [key], 40);
  for (const leaked of ["cred", "sig1", "sig2", "X-Amz-Credential", key, key.slice(4)])
    expect(line).not.toContain(leaked);
  const full = failureLine("fx-2", stdout, "", "failed", [key]);
  expect(full).toContain("b.s3.amazonaws.com\\\\/up?<redacted>");
  expect(full).not.toContain(encodeURIComponent(key));
});
