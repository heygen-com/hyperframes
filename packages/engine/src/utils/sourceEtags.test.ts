import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { ownerFilesOf } from "../services/ownerFiles.js";
import {
  assertSourceEtag,
  InvalidSourceEtagError,
  currentSourceEtags,
  ifMatchArgs,
  sourceRefusalWatcher,
  SourceUrlRefusedError,
  withSourceEtags,
} from "./sourceEtags.js";

const URL_A = "https://store.example/a.mp4?signature=secret";
const source = (etag: string, url = URL_A) => ({ url, etag, path: "media/a.mp4" });

describe("assertSourceEtag", () => {
  it("accepts a strong ETag, also one of a file stored in parts", () => {
    assertSourceEtag(source('"9b2cf535f27731c974343645a3985328"'));
    assertSourceEtag(source('"9b2cf535f27731c974343645a3985328-14"'));
  });

  // Guards the request: a line break or a second quote in the ETag could add a header of its own.
  it.each([
    ['"a"\r\nX-Other: 1'],
    ['"a\nb"'],
    ['"a\rb"'],
    ['"a\0b"'],
    ['"a" , "b"'],
    ['"a b"'],
    ['"\u00e9"'],
    ["abc"],
    ["*"],
    ['""'],
    [""],
  ])("refuses %j", (etag) => {
    expect(() => assertSourceEtag(source(etag))).toThrow("invalid etag for media/a.mp4");
  });

  it("says why a weak ETag is refused", () => {
    expect(() => assertSourceEtag(source('W/"abc"'))).toThrow("never matches a weak ETag");
  });

  it("refuses an ETag on something that is not read over http(s), and never prints the URL", () => {
    expect(() => assertSourceEtag(source('"a"', "file:///a.mp4?signature=secret"))).toThrow(
      /^invalid etag for media\/a\.mp4: only an http\(s\) URL can be read with an ETag$/,
    );
  });
});

describe("withSourceEtags", () => {
  // Guards every caller that gives no ETag: its requests and its errors stay as they were.
  it("changes nothing without an ETag", async () => {
    expect(ifMatchArgs(URL_A)).toEqual([]);
    expect(sourceRefusalWatcher([URL_A])).toBeUndefined();
    const own = new Error("HTTP error 412");
    await expect(withSourceEtags([], () => Promise.reject(own))).rejects.toBe(own);
  });

  it("sends the ETag as given, for that URL only", async () => {
    await withSourceEtags([source('"v1"')], async () => {
      expect(ifMatchArgs(URL_A)).toEqual(["-headers", 'If-Match: "v1"\r\n']);
      expect(ifMatchArgs("https://store.example/b.mp4")).toEqual([]);
      expect(currentSourceEtags()).toEqual([source('"v1"')]);
    });
    expect(currentSourceEtags()).toEqual([]);
  });

  // Guards two renders in one process that were given different versions of one file.
  it("keeps two runs apart", async () => {
    const seen = await Promise.all(
      ['"v1"', '"v2"'].map((etag) =>
        withSourceEtags([source(etag)], async () => {
          await new Promise((resolve) => setImmediate(resolve));
          return ifMatchArgs(URL_A)[1];
        }),
      ),
    );
    expect(seen).toEqual(['If-Match: "v1"\r\n', 'If-Match: "v2"\r\n']);
  });

  it.each([
    ["412 Precondition Failed", "SOURCE_FILE_CHANGED"],
    ["404 Not Found", "SOURCE_FILE_MISSING"],
    ["403 Forbidden", "SOURCE_URL_REFUSED"],
  ])("fails a run that recovered from HTTP error %s", async (status, code) => {
    const error = await withSourceEtags([source('"v1"')], async () => {
      const read = sourceRefusalWatcher([URL_A])!;
      const line = `[https @ 0x1] HTTP error ${status} ${URL_A}\n`;
      // Split inside the words the status is found by.
      read(line.slice(0, 22));
      read(line.slice(22));
      return "recovered";
    }).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ code, retryable: false, projectPaths: ["media/a.mp4"] });
    expect((error as Error).cause).toBeUndefined();
    expect(String((error as Error).stack)).not.toContain("secret");
  });

  it("names the source for its owner only, when this machine turned file names off", () => {
    vi.stubEnv("PRODUCER_FILE_NAMES_IN_ERRORS", "false");
    const error = new SourceUrlRefusedError(["media/a.mp4", "media/a.mp4 (audio file)"]);
    expect(inspect(error)).not.toContain("media");
    expect(ownerFilesOf(error)).toEqual(["media/a.mp4"]);
    const weak = new InvalidSourceEtagError("media/a.mp4 (audio file)", "it is weak");
    expect(weak.message).toBe("invalid etag for …: it is weak");
    expect(ownerFilesOf(weak)).toEqual(["media/a.mp4"]);
    vi.unstubAllEnvs();
  });
});
