// @vitest-environment jsdom
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { shownPreviewFrame } from "../../index";
import { announcePreviewPromoted } from "../sceneSwap";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

it("a host's shown frame is the promoted one from the moment the promotion is announced, through the package index", () => {
  const host = document.body.appendChild(document.createElement("iframe"));
  const live = document.body.appendChild(document.createElement("iframe"));
  expect(shownPreviewFrame(host), "before any promotion").toBe(host);
  let atEvent: HTMLIFrameElement | null = null;
  document.addEventListener("hf-preview-promoted", () => (atEvent = shownPreviewFrame(host)), {
    once: true,
  });
  announcePreviewPromoted({ retired: host, live });
  expect(shownPreviewFrame(host), "in the same tick").toBe(live);
  expect(atEvent, "already when the promotion event fires").toBe(live);
});

it("a held old frame keeps only the shown frame alive, not the frames promoted between them", async () => {
  const oldest = document.createElement("iframe");
  const between = (() => {
    const middle = document.createElement("iframe");
    announcePreviewPromoted({ retired: oldest, live: middle });
    return new WeakRef(middle);
  })();
  const shown = document.createElement("iframe");
  announcePreviewPromoted({ retired: between.deref()!, live: shown });
  expect(shownPreviewFrame(oldest), "an old frame still finds the one on screen").toBe(shown);
  await new Promise((done) => setTimeout(done, 0));
  gc();
  expect(between.deref(), "the frame promoted between them is still held").toBeUndefined();
});
