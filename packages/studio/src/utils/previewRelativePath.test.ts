import { describe, expect, it } from "vitest";
import { resolvePreviewRelative } from "./previewRelativePath";

const ORIGIN = "http://127.0.0.1:4173";
const PREVIEW = "/api/projects/demo/preview";

describe("resolvePreviewRelative", () => {
  it("returns the decoded project-relative path for this project's own preview file", () => {
    expect(resolvePreviewRelative(`${ORIGIN}${PREVIEW}/assets/vo%201.mp3`, "demo", ORIGIN)).toBe(
      "assets/vo 1.mp3",
    );
    expect(resolvePreviewRelative(`${PREVIEW}/a.mp3`, "demo", ORIGIN)).toBe("a.mp3");
  });

  // Fails without the fix: a sealed preview's media sit under `preview/~<token>/`, which the PCM route does not serve.
  it("drops a sealed preview's frame token from the path", () => {
    const token = "a".repeat(43);
    expect(resolvePreviewRelative(`${PREVIEW}/~${token}/assets/voice.wav`, "demo", ORIGIN)).toBe(
      "assets/voice.wav",
    );
    expect(resolvePreviewRelative(`${PREVIEW}/~short/voice.wav`, "demo", ORIGIN)).toBe(
      "~short/voice.wav",
    );
  });

  it("refuses an off-origin URL that imitates the preview route", () => {
    expect(resolvePreviewRelative(`http://other.test${PREVIEW}/a.mp3`, "demo", ORIGIN)).toBeNull();
  });

  it.each([
    ["an encoded dot-dot segment", `${PREVIEW}/x%2F..%2F..%2F..%2Fapi%2Fother`],
    ["an encoded dot segment", `${PREVIEW}/x%2F.%2Fa.mp3`],
    ["an empty segment", `${PREVIEW}/x%2F%2Fa.mp3`],
    ["a backslash dot-dot segment", `${PREVIEW}/x%5C..%5Ca.mp3`],
    ["a fully encoded dot-dot segment", `${PREVIEW}/%2E%2E%2F%2E%2E%2Fa.mp3`],
  ])("refuses a path with %s", (_name, path) => {
    expect(resolvePreviewRelative(`${ORIGIN}${path}`, "demo", ORIGIN)).toBeNull();
  });
});
