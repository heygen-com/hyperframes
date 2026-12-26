import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readWhileOpen, stopServingFolder } from "./servedFiles";

describe("stopServingFolder", () => {
  it("ends a read in the folder and settles only once it has closed, leaving a folder named alike", async () => {
    let close = () => {};
    const ended: string[] = [];
    const read = (name: string, closed: Promise<void>) =>
      readWhileOpen(join("/projects", name, "clip.mp4"), (signal) => {
        signal.addEventListener("abort", () => ended.push(name));
        return closed;
      });
    const reading = read("Film", new Promise<void>((closed) => (close = closed)));
    void read("Film 2", new Promise<void>(() => {}));

    let settled = false;
    const letGo = stopServingFolder("/projects/Film").then(() => (settled = true));
    await new Promise(setImmediate);
    expect({ ended, settled }).toEqual({ ended: ["Film"], settled: false });

    close();
    await Promise.all([letGo, reading]);
    expect(ended).toEqual(["Film"]);
  });

  it("also ends a read whose page has gone", async () => {
    const page = new AbortController();
    const reading = readWhileOpen(
      "/projects/Film/clip.mp4",
      (signal) => new Promise((ended) => signal.addEventListener("abort", () => ended("ended"))),
      page.signal,
    );
    page.abort();
    expect(await reading).toBe("ended");
  });
});
