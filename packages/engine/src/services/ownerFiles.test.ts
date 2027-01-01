import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { ownerFilesOf, withOwnerFiles, withOwnerPaths } from "./ownerFiles.js";

const PAGE = "http://localhost:42957";
const filesOf = (...sources: string[]) =>
  ownerFilesOf(withOwnerFiles(new Error("stopped"), sources, PAGE));

describe("ownerFilesOf", () => {
  it("has the project path of a file the page's own server sent, without its query", () => {
    expect(filesOf(`${PAGE}/assets/my%20logo.png?key=hidden#part`)).toEqual(["assets/my logo.png"]);
  });

  it.each([
    "https://cdn.example/assets/logo.png",
    "data:image/png;base64,AAAA",
    "blob:http://localhost:42957/1",
    "assets/logo.png",
    `${PAGE}/`,
    `${PAGE}/_remote_media/copy_1.png`,
    `${PAGE}/_animated_gif/copy_1.png`,
    `${PAGE}/_heif_images/copy_1.png`,
    `${PAGE}/__hf_runtime_audio/copy_1.png`,
    `${PAGE}/__hyperframes_video_frames/copy_1.png`,
    `${PAGE}/__hyperframes_video_frames__/copy_1.png`,
    `${PAGE}/%ZZ.png`,
    "",
  ])("has nothing for %j, which is not a file of the project", (source) => {
    expect(filesOf(source)).toEqual([]);
  });

  it("has nothing when the page's own address is not known", () => {
    const error = withOwnerFiles(new Error("stopped"), ["data:image/png;base64,AAAA", "x"], "");
    expect(ownerFilesOf(error)).toEqual([]);
  });

  it("has nothing for a copy the render made, when it is given project paths", () => {
    const error = withOwnerPaths(new Error("stopped"), [
      "_remote_media/copy_1.heic",
      "renders/work-1/downloads/_remote_media/copy_1.heic",
      "art/a.heic",
    ]);
    expect(ownerFilesOf(error)).toEqual(["art/a.heic"]);
  });

  it("takes the files again for an error two elements share", () => {
    const error = withOwnerPaths(new Error("stopped"), ["a.mp4"]);
    expect(ownerFilesOf(withOwnerPaths(error, ["a.mp4"]))).toEqual(["a.mp4"]);
  });

  it("has at most three files, each once", () => {
    const urls = ["a", "a", "b", "c", "d"].map((name) => `${PAGE}/${name}.png`);
    expect(filesOf(...urls)).toEqual(["a.png", "b.png", "c.png"]);
  });

  it("finds the files under the errors a render wraps its failure in", () => {
    const stopped = withOwnerFiles(new Error("stopped"), [`${PAGE}/a.png`], PAGE);
    const wrapped = new Error("stage", { cause: new Error("worker", { cause: stopped }) });
    expect(ownerFilesOf(wrapped)).toEqual(["a.png"]);
  });

  it.each([undefined, null, "text", new Error("other")])("has nothing for %j", (error) => {
    expect(ownerFilesOf(error)).toEqual([]);
  });

  it("is in nothing that prints the error", () => {
    const error = withOwnerFiles(new Error("stopped"), [`${PAGE}/secret.png`], PAGE);
    const printed = [inspect(error), JSON.stringify(error), String(error), `${error.stack}`];
    expect(printed.join()).not.toContain("secret");
    expect(Reflect.ownKeys({ ...error })).toEqual([]);
  });
});
