import { afterEach, describe, expect, it, vi } from "vitest";
import {
  pageText,
  shownFile,
  shownText,
  urlsIn,
  withoutFileNames,
  withoutFileNamesDeep,
} from "./withoutFileNames.js";

describe("withoutFileNames", () => {
  it.each([
    [
      "GET http://127.0.0.1:9/art/logo.png resource=image",
      "GET http://127.0.0.1:9/….png resource=image",
    ],
    ["(https://cdn.test/a/b.js:12:3).", "(https://cdn.test/….js:12:3)."],
    ["'http://h.test/don't%20(1).mp4'", "'http://h.test/….mp4'"],
    ["http://h.test/photo(1).png, http://h.test/plain", "http://h.test/….png, http://h.test/…"],
    ["HTTP://h.test/art/Logo.PNG", "HTTP://h.test/….PNG"],
    ["see file:///home/me/film/index.html", "see file:///….html"],
    ["http://h.test/?id=7&token=hidden", "http://h.test/…"],
    ["http://h.test/a.png?token=hidden", "http://h.test/….png"],
    ["http://h.test?token=hidden", "http://h.test?…"],
    [
      "at http://127.0.0.1:9 and http://127.0.0.1:9/",
      "at http://127.0.0.1:9 and http://127.0.0.1:9/",
    ],
    ["GET http://h.test/favicon.ico", "GET http://h.test/…/favicon.ico"],
    ["no address here: 3 images", "no address here: 3 images"],
  ])("%j becomes %j", (text, expected) => {
    expect(withoutFileNames(text)).toBe(expected);
    expect(pageText({ fileNamesInErrors: false }, text)).toBe(expected);
    expect(pageText({}, text)).toBe(text);
  });

  it("finds the address of a script without its position", () => {
    const text =
      "Error: x [thrown at: at init (http://h.test/js/scene.js:12:5) <- http://h.test/b.js:1]";
    expect(urlsIn(text)).toEqual(["http://h.test/js/scene.js", "http://h.test/b.js"]);
  });

  it("reads a long run of punctuation once, not once per character", () => {
    // Guards the render process from a page that prints one long line: 2.8 s for this one when it was read again each time.
    const text = `http://h.test/${".:1".repeat(400_000)}x`;
    const started = performance.now();
    expect(withoutFileNames(text)).toBe("http://h.test/…");
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("reaches every string in a value and keeps the rest", () => {
    const value = { sources: ["http://h.test/a.png"], timeoutMs: 5, in: { at: "http://h.test/b" } };
    expect(withoutFileNamesDeep(value)).toEqual({
      sources: ["http://h.test/….png"],
      timeoutMs: 5,
      in: { at: "http://h.test/…" },
    });
  });
});

describe("shownFile, for messages from before the page opens", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["scenes/first cut.html", "….html"],
    ["../art/logo.PNG?v=2", "….PNG"],
    ["fonts/README", "…"],
    ["index.html", "index.html"],
    ["https://cdn.test/kit/scene.js", "https://cdn.test/….js"],
    ["https://cdn.test/kit/first cut.mp3?key=a b", "https://cdn.test/….mp3"],
    [`https://cdn.test/kit/first "cut" <1>.mp3`, "https://cdn.test/….mp3"],
    ["https://cdn.test", "https://cdn.test"],
    ["https://cdn.test/", "https://cdn.test/"],
    ["https://cdn.test?key=hidden", "https://cdn.test"],
  ])("shows %j as %j only when this machine turned file names off", (file, expected) => {
    expect(shownFile(file)).toBe(file);
    expect(shownText(`read ${file}`)).toBe(`read ${file}`);
    vi.stubEnv("PRODUCER_FILE_NAMES_IN_ERRORS", "false");
    expect(shownFile(file)).toBe(expected);
  });

  it("cuts the addresses in a text", () => {
    vi.stubEnv("PRODUCER_FILE_NAMES_IN_ERRORS", "false");
    expect(shownText("HTTP 404 for https://cdn.test/kit/scene.js")).toBe(
      "HTTP 404 for https://cdn.test/….js",
    );
  });

  it("cuts the file a text is about, wherever it stands", () => {
    vi.stubEnv("PRODUCER_FILE_NAMES_IN_ERRORS", "false");
    const said = "/p/first cut.gif: bad header; cannot read /p/first cut.gif";
    expect(shownText(said, "/p/first cut.gif")).toBe("….gif: bad header; cannot read ….gif");
    const src = "https://cdn.test/first cut.js";
    expect(shownText(`HTTP 404 for ${src}`, src)).toBe("HTTP 404 for https://cdn.test/….js");
  });
});
