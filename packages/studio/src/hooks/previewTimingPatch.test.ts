// @vitest-environment jsdom
import { afterEach, expect, it } from "vitest";
import type { TimelineElement } from "../player/store/playerStore";
import { removeIframeTimelineElements } from "./previewTimingPatch";

afterEach(() => {
  document.body.innerHTML = "";
});

function preview(): HTMLIFrameElement {
  const iframe = document.createElement("iframe");
  document.body.appendChild(iframe);
  const doc = iframe.contentDocument!;
  doc.open();
  doc.write(`<!doctype html><html><body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="8">
      <div id="a" class="clip" data-start="0" data-duration="4"></div>
      <div id="host" data-composition-id="intro" data-composition-src="intro.html" data-composition-file="intro.html"></div>
    </div></body></html>`);
  doc.close();
  return iframe;
}

const present = (iframe: HTMLIFrameElement) =>
  ["root", "a", "host"].filter((id) => iframe.contentDocument!.getElementById(id));

it("a timeline delete never removes the root composition, even for a clip it cannot find", () => {
  const iframe = preview();
  const unfound = { id: "outro", kind: "composition", compositionSrc: "outro.html" };
  const bare = { id: "main", kind: "composition", compositionSrc: "missing.html" };
  removeIframeTimelineElements(
    iframe,
    [unfound, bare] as unknown as TimelineElement[],
    "index.html",
  );
  expect(present(iframe)).toEqual(["root", "a", "host"]);

  const host = { id: "intro", kind: "composition", compositionSrc: "intro.html" };
  removeIframeTimelineElements(iframe, [host] as unknown as TimelineElement[], "index.html");
  expect(present(iframe)).toEqual(["root", "a"]);
});

it("refuses same-origin removal of flattened or preserved sub-composition roots", () => {
  const iframe = document.createElement("iframe");
  document.body.appendChild(iframe);
  const doc = iframe.contentDocument!;
  doc.open();
  doc.write(`<!doctype html><html><body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="10">
      <div id="slot" data-composition-id="slot" data-composition-file="compositions/scene-1.html" data-start="0" data-duration="5">
        <div id="scene-root" data-composition-id="scene-1" data-start="0" data-duration="5">
          <div id="clip" data-start="0" data-duration="4">Hi</div>
        </div>
      </div>
      <div id="flat-host" data-composition-id="scene-2" data-composition-file="compositions/scene-2.html" data-start="5" data-duration="5">
        <div id="flat-root" data-hf-inner-root="true" data-start="0" data-duration="5"></div>
      </div>
    </div></body></html>`);
  doc.close();
  removeIframeTimelineElements(
    iframe,
    [
      {
        id: "scene-root",
        domId: "scene-root",
        selector: "#scene-root",
        sourceFile: "compositions/scene-1.html",
      },
      {
        id: "flat-root",
        domId: "flat-root",
        selector: "#flat-root",
        sourceFile: "compositions/scene-2.html",
      },
    ] as unknown as TimelineElement[],
    "index.html",
  );
  expect(doc.getElementById("scene-root")).not.toBeNull();
  expect(doc.getElementById("flat-root")).not.toBeNull();

  removeIframeTimelineElements(
    iframe,
    [
      { id: "clip", domId: "clip", selector: "#clip", sourceFile: "compositions/scene-1.html" },
    ] as unknown as TimelineElement[],
    "index.html",
  );
  expect(doc.getElementById("clip")).toBeNull();
  expect(doc.getElementById("scene-root")).not.toBeNull();
});

// fails without the fix: same-origin preview refused to remove an external mount beside the page root.
it("removes an external mount sitting beside the explicit page root in same-origin preview", () => {
  const iframe = document.createElement("iframe");
  document.body.appendChild(iframe);
  const doc = iframe.contentDocument!;
  doc.open();
  doc.write(`<!doctype html><html><body>
    <div id="root" data-composition-id="main" data-root="true" data-start="0" data-duration="10"></div>
    <div id="ext-host" data-composition-id="scene-1" data-composition-file="compositions/scene-1.html" data-start="0" data-duration="5">
      <div id="ext-inner" data-hf-inner-root="true" data-start="0" data-duration="5"></div>
    </div></body></html>`);
  doc.close();
  removeIframeTimelineElements(
    iframe,
    [
      {
        id: "ext-inner",
        domId: "ext-inner",
        selector: "#ext-inner",
        sourceFile: "compositions/scene-1.html",
      },
    ] as unknown as TimelineElement[],
    "index.html",
  );
  expect(doc.getElementById("ext-inner")).not.toBeNull();

  removeIframeTimelineElements(
    iframe,
    [
      {
        id: "scene-1",
        domId: "ext-host",
        kind: "composition",
        compositionSrc: "compositions/scene-1.html",
      },
    ] as unknown as TimelineElement[],
    "index.html",
  );
  expect(doc.getElementById("ext-host")).toBeNull();
  expect(doc.getElementById("root")).not.toBeNull();
});
