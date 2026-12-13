// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import {
  clearElementScreenshotIsolation,
  getElementScreenshotClip,
  THUMBNAIL_NO_AUTHORED_CODE_META,
  thumbnailSeekReadyInBrowser,
} from "./screenshotClip";

afterEach(() => {
  document.body.innerHTML = "";
  document.head.innerHTML = "";
});

describe("getElementScreenshotClip", () => {
  it("returns undefined (not throws) when the selector is CSS-invalid", () => {
    // Regression: an HTML element with `id="0"` produces the selector `#0`,
    // which is invalid per the CSS spec — `document.querySelectorAll('#0')`
    // throws SyntaxError. Puppeteer surfaces that as a page.evaluate error,
    // which used to bubble up and fail the whole thumbnail. The clip helper
    // now swallows the SyntaxError so callers fall back to a full-page shot.
    const el = document.createElement("div");
    el.id = "0";
    Object.assign(el.style, {
      width: "100px",
      height: "80px",
    });
    document.body.appendChild(el);

    expect(() => getElementScreenshotClip("#0")).not.toThrow();
    expect(getElementScreenshotClip("#0")).toBeUndefined();
  });

  it("returns undefined (not throws) for garbage selectors", () => {
    expect(() => getElementScreenshotClip("::: garbage :::")).not.toThrow();
    expect(getElementScreenshotClip("::: garbage :::")).toBeUndefined();
  });

  it("returns a clip for a well-formed selector matching a visible element", () => {
    const el = document.createElement("div");
    el.id = "hero";
    el.getBoundingClientRect = () =>
      ({
        left: 10,
        top: 20,
        width: 100,
        height: 80,
        right: 110,
        bottom: 100,
        x: 10,
        y: 20,
        toJSON: () => ({}),
      }) as DOMRect;
    document.body.appendChild(el);

    const clip = getElementScreenshotClip("#hero");
    expect(clip).toBeDefined();
    expect(clip?.width).toBeGreaterThan(0);
    expect(clip?.height).toBeGreaterThan(0);
  });

  it("fades every sibling on the element's ancestor path and nothing else", () => {
    document.body.innerHTML = `
      <div id="stage">
        <div id="title" style="opacity: 1 !important">Title</div>
        <svg id="star"></svg>
        <div id="waves"><div id="frame" style="visibility: visible">.:-=</div></div>
      </div>
      <div id="outside" style="--alpha: 1; opacity: var(--alpha, 0|1)"></div>`;
    const outside = document.getElementById("outside")!.style.getPropertyValue("opacity");
    const hidden = (id: string) => getComputedStyle(document.getElementById(id)!).opacity === "0";

    getElementScreenshotClip("#waves");
    expect(["title", "star", "outside"].every(hidden)).toBe(true);
    expect(["stage", "waves", "frame"].some(hidden)).toBe(false);

    clearElementScreenshotIsolation();
    getElementScreenshotClip("#title");
    expect(["waves", "star", "outside"].every(hidden)).toBe(true);
    expect(["stage", "title"].some(hidden)).toBe(false);

    clearElementScreenshotIsolation();
    const title = document.getElementById("title")!.style;
    expect([title.getPropertyValue("opacity"), title.getPropertyPriority("opacity")]).toEqual([
      "1",
      "important",
    ]);
    expect(document.getElementById("waves")!.style.getPropertyValue("opacity")).toBe("");
    expect(document.getElementById("outside")!.style.getPropertyValue("opacity")).toBe(outside);
  });
});

describe("thumbnailSeekReadyInBrowser", () => {
  const mark = `<meta name="${THUMBNAIL_NO_AUTHORED_CODE_META}">`;
  afterEach(() => {
    for (const key of ["__timelines", "__renderReady"]) Reflect.deleteProperty(window, key);
  });

  it.each([
    ["a registered timeline, before the runtime is ready", { __timelines: { main: {} } }, "", true],
    [
      "a page marked as having no code, once the runtime is ready",
      { __renderReady: true },
      mark,
      true,
    ],
    ["a page whose code may still register a timeline", { __renderReady: true }, "", false],
    [
      "an empty timeline registry on such a page",
      { __renderReady: true, __timelines: {} },
      "",
      false,
    ],
    ["a marked page whose runtime is not ready yet", {}, mark, false],
  ])("%s", (_page, state, head, ready) => {
    document.head.innerHTML = head;
    for (const [key, value] of Object.entries(state)) Reflect.set(window, key, value);
    expect(thumbnailSeekReadyInBrowser()).toBe(ready);
  });
});
