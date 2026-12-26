import { describe, expect, it } from "vitest";
import { addressWithoutCode } from "./studioKeyGate.js";

const ORIGIN = "http://localhost:3002";

const resolved = (raw: string) => new URL(addressWithoutCode(new URL(raw, ORIGIN)), ORIGIN);

describe("the address a page goes to once the link code is dropped", () => {
  it.each([
    ["two slashes and a host", "//evil.example/x?hf_key=c&t=1", "/evil.example/x?t=1"],
    ["a backslash after the first slash", "/\\evil.example/x?hf_key=c", "/evil.example/x"],
    ["slashes and backslashes mixed", "/\\/\\evil.example/x?hf_key=c", "/evil.example/x"],
    ["many slashes", "////evil.example?hf_key=c", "/evil.example"],
  ])("stays on the preview's origin for a path with %s", (_, raw, expected) => {
    const target = resolved(`${ORIGIN}${raw}`);
    expect(target.origin).toBe(ORIGIN);
    expect(`${target.pathname}${target.search}`).toBe(expected);
  });

  it.each([
    ["/?hf_key=c", "/"],
    ["/?hf_key=c&lang=en", "/?lang=en"],
    ["/index.html?hf_key=c", "/index.html"],
    ["/api/projects/p/preview?hf_key=c", "/api/projects/p/preview"],
    [
      "/api/projects/p/preview/~t/index.html?hf_key=c&t=1",
      "/api/projects/p/preview/~t/index.html?t=1",
    ],
    ["/a//b?hf_key=c", "/a//b"],
  ])("keeps the path of %s and drops only the code", (raw, expected) => {
    expect(addressWithoutCode(new URL(`${ORIGIN}${raw}`))).toBe(expected);
  });
});
