import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AFTER_FONTS_CLAIM,
  AFTER_FONTS_SCRIPT_TYPE,
  deferScriptsUntilFonts,
} from "../compiler/scriptRuns";
import {
  FONT_WAIT_TIMEOUT_MS,
  LAYOUT_WAIT_TIMEOUT_MS,
  PREVIEW_SCRIPT_SLICE_MS,
} from "./afterFonts";

type Face = { family: string; status: FontFaceLoadStatus; load?: () => Promise<unknown> };

// jsdom runs scripts in its own global, so they report through the shared document.
const logs = (entry: string) =>
  `document.getElementById("log").textContent += ${JSON.stringify(`${entry} `)};`;

function mountDeferredScripts(): void {
  document.body.innerHTML =
    `<output id="log"></output>` +
    `<div data-composition-id="main" data-root="true" data-start="0" data-width="1920" data-height="1080">` +
    `<div id="scene"><script type="${AFTER_FONTS_SCRIPT_TYPE}">${logs("a")}` +
    `document.addEventListener("DOMContentLoaded", function () { ${logs("ready")} });` +
    `if (document.currentScript.closest("#scene")) { ${logs("in-place")} }</script></div></div>` +
    `<script type="${AFTER_FONTS_SCRIPT_TYPE}">${logs("b")}</script>`;
}

function serveFonts(ready: Promise<unknown>, faces: Face[]): void {
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { ready, [Symbol.iterator]: () => faces[Symbol.iterator]() },
  });
}

async function parseThenLoad(): Promise<void> {
  Object.defineProperty(document, "readyState", { configurable: true, get: () => "loading" });
  vi.resetModules();
  await import("./entry");
  delete (document as { readyState?: unknown }).readyState;
  document.dispatchEvent(new Event("DOMContentLoaded"));
}

const log = () => document.getElementById("log")!.textContent;
const claims = (claimed: boolean) =>
  claimed
    ? ((window as unknown as Record<string, unknown>)[AFTER_FONTS_CLAIM] = true)
    : delete (window as unknown as Record<string, unknown>)[AFTER_FONTS_CLAIM];

// A page compiled elsewhere and imported, so jsdom runs none of its scripts; the test runs the fallback.
function compilePage(scripts = `<script>${logs("a")}</script><script>${logs("b")}</script>`): void {
  const compiled = new DOMParser().parseFromString(
    `<output id="log"></output>${scripts}`,
    "text/html",
  );
  deferScriptsUntilFonts(compiled);
  const fallback = compiled.head.querySelector("script")!;
  expect(fallback.textContent).toContain("no web-font gate");
  document.body.replaceChildren(
    ...Array.from(compiled.body.childNodes, (node) => document.importNode(node, true)),
  );
  new Function(fallback.textContent!)();
}

describe("runtime entry: composition scripts after web fonts", () => {
  // The runtime's module graph transforms once, cold; outside a test's budget, a loaded runner keeps under it.
  beforeAll(() => import("./init"), 30_000);

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.__hfRuntimeTeardown?.();
    document.body.innerHTML = "";
    window.__timelines = {};
    claims(true);
    delete window.__player;
    delete (window as { __hyperframeRuntimeBootstrapped?: boolean })
      .__hyperframeRuntimeBootstrapped;
    delete (document as { fonts?: unknown }).fonts;
    delete (document as { addEventListener?: unknown }).addEventListener;
  });

  it("runs deferred scripts once fonts are ready, in order and in place, then boots and fires their DOMContentLoaded", async () => {
    let fontsLoaded = () => {};
    serveFonts(new Promise<void>((resolve) => (fontsLoaded = resolve)), []);
    mountDeferredScripts();

    await parseThenLoad();
    await Promise.resolve();
    expect(log()).toBe("");
    expect(window.__player).toBeUndefined();

    fontsLoaded();
    await vi.waitFor(() => expect(window.__player).toBeDefined());
    expect(log()).toBe("a in-place b ready ");
    expect(document.querySelectorAll(`script[type="${AFTER_FONTS_SCRIPT_TYPE}"]`)).toHaveLength(0);
  });

  it("deferred scripts read bound variable text, not the authored text", async () => {
    serveFonts(Promise.resolve(), []);
    const win = window as { __hfVariables?: unknown };
    document.documentElement.setAttribute(
      "data-composition-variables",
      '[{"id":"title","type":"string","label":"Title","default":"Hello"}]',
    );
    win.__hfVariables = { title: "World" };
    document.body.innerHTML =
      `<output id="log"></output>` +
      `<div data-composition-id="main" data-root="true" data-start="0" data-width="1920" data-height="1080">` +
      `<h1 id="t" data-var-text="title">Hello</h1></div>` +
      `<script type="${AFTER_FONTS_SCRIPT_TYPE}">` +
      `document.getElementById("log").textContent += document.getElementById("t").textContent;</script>`;
    try {
      await parseThenLoad();
      await vi.waitFor(() => expect(window.__player).toBeDefined());
      expect(log()).toBe("World");
    } finally {
      document.documentElement.removeAttribute("data-composition-variables");
      delete win.__hfVariables;
    }
  });

  it.each([
    [
      "a preview gives the page a turn once a slice of scripts has run",
      false,
      "a in-place turn b ready ",
    ],
    [
      "a render's virtual clock gets no turns, so its scripts run back to back",
      true,
      "a in-place b ready ",
    ],
  ])("%s", async (_name, rendering, expected) => {
    const clock = [0, 0, PREVIEW_SCRIPT_SLICE_MS + 1];
    vi.spyOn(performance, "now").mockImplementation(
      () => clock.shift() ?? PREVIEW_SCRIPT_SLICE_MS + 1,
    );
    const turn = vi.fn(async () => {
      document.getElementById("log")!.textContent += "turn ";
    });
    vi.stubGlobal("scheduler", { yield: turn });
    if (rendering) vi.stubGlobal("__HF_VIRTUAL_TIME__", {});
    serveFonts(Promise.resolve(), []);
    mountDeferredScripts();

    await parseThenLoad();
    await vi.waitFor(() => expect(window.__player).toBeDefined());
    expect(log()).toBe(expected);
    expect(turn).toHaveBeenCalledTimes(rendering ? 0 : 1);
    vi.unstubAllGlobals();
  });

  it("runs each waiting script as it was served, though an earlier one rewrote its text and type", async () => {
    serveFonts(Promise.resolve(), []);
    const rewrite =
      'var later = document.getElementById("later");' +
      `later.textContent = ${JSON.stringify(logs("rewritten"))};` +
      'later.setAttribute("type", "module");';
    document.body.innerHTML =
      `<output id="log"></output>` +
      `<script type="${AFTER_FONTS_SCRIPT_TYPE}">${logs("a")}${rewrite}</script>` +
      `<script id="later" type="${AFTER_FONTS_SCRIPT_TYPE}">${logs("b")}</script>`;

    await parseThenLoad();
    await vi.waitFor(() => expect(window.__player).toBeDefined());
    expect(log()).toBe("a b ");
  });

  it("keeps an empty script waiting, so text put into it later never runs", async () => {
    serveFonts(Promise.resolve(), []);
    document.body.innerHTML =
      `<output id="log"></output>` +
      `<script id="empty" type="${AFTER_FONTS_SCRIPT_TYPE}"></script>` +
      `<script type="${AFTER_FONTS_SCRIPT_TYPE}">${logs("a")}</script>`;

    await parseThenLoad();
    await vi.waitFor(() => expect(window.__player).toBeDefined());
    expect(log()).toBe("a ");
    expect(document.getElementById("empty")?.getAttribute("type")).toBe(AFTER_FONTS_SCRIPT_TYPE);
  });

  it("keeps an addEventListener wrapper a deferred script installs while its load events are held", async () => {
    serveFonts(Promise.resolve(), []);
    document.body.innerHTML =
      `<output id="log"></output>` +
      `<script type="${AFTER_FONTS_SCRIPT_TYPE}">var add = document.addEventListener;` +
      `document.addEventListener = function () { ${logs("wrapped")} return add.apply(this, arguments); };` +
      `</script>`;

    await parseThenLoad();
    await vi.waitFor(() => expect(window.__player).toBeDefined());
    const before = log();
    document.addEventListener("hf-later", () => {});
    expect(log()).toBe(`${before}wrapped `);
  });

  it.each(["", " defer"])(
    "runs an inline script after an external one only once the external one has loaded (%s)",
    async (when) => {
      serveFonts(Promise.resolve(), []);
      // jsdom fetches no src: the test loads the library, once the runtime has put its script in place.
      const library = new MutationObserver((records) => {
        for (const node of records.flatMap((record) => [...record.addedNodes])) {
          if (!(node instanceof HTMLScriptElement) || !node.src || node.type) continue;
          document.body.dataset.lib = "loaded";
          node.dispatchEvent(new Event("load"));
        }
      });
      library.observe(document.body, { childList: true });
      document.body.innerHTML =
        `<output id="log"></output>` +
        `<script type="${AFTER_FONTS_SCRIPT_TYPE}"${when} src="https://cdn.example/lib.js"></script>` +
        `<script type="${AFTER_FONTS_SCRIPT_TYPE}"${when}${when && ' data-hf-inlined-src="main.js"'}>` +
        `document.getElementById("log").textContent += "lib:" + document.body.dataset.lib;</script>`;

      await parseThenLoad();
      await vi.waitFor(() => expect(window.__player).toBeDefined());
      library.disconnect();
      delete document.body.dataset.lib;
      expect(log()).toBe("lib:loaded");
    },
  );

  it("starts loading a declared face no laid-out text uses, so scripts run once it is in", async () => {
    let fontsLoaded = () => {};
    let faceLoaded = () => {};
    const scriptOnly: Face = {
      family: "Caveat",
      status: "unloaded",
      load: vi.fn(() => {
        scriptOnly.status = "loading";
        return new Promise<void>((resolve) => (faceLoaded = resolve));
      }),
    };
    const inUse: Face = { family: "Inter", status: "loaded", load: vi.fn() };
    serveFonts(new Promise<void>((resolve) => (fontsLoaded = resolve)), [scriptOnly, inUse]);
    mountDeferredScripts();

    await parseThenLoad();
    await Promise.resolve();
    expect(scriptOnly.load).toHaveBeenCalledTimes(1);
    expect(inUse.load).not.toHaveBeenCalled();
    expect(log()).toBe("");

    faceLoaded();
    scriptOnly.status = "loaded";
    fontsLoaded();
    await vi.waitFor(() => expect(window.__player).toBeDefined());
    expect(log()).toBe("a in-place b ready ");
  });

  it("runs the scripts at the timeout when a declared face fails to load or never settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const posted = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const missing: Face = {
      family: "Missing Face",
      status: "unloaded",
      load: vi.fn(() => {
        missing.status = "error";
        return Promise.reject(new Error("404"));
      }),
    };
    const silent: Face = {
      family: "Silent Face",
      status: "unloaded",
      load: vi.fn(() => {
        silent.status = "loading";
        return new Promise(() => {});
      }),
    };
    serveFonts(new Promise(() => {}), [
      missing,
      silent,
      { family: "Hanken Grotesk", status: "loading" },
    ]);
    mountDeferredScripts();

    await parseThenLoad();
    await vi.advanceTimersByTimeAsync(FONT_WAIT_TIMEOUT_MS - 1);
    expect(missing.load).toHaveBeenCalledTimes(1);
    expect(silent.load).toHaveBeenCalledTimes(1);
    expect(log()).toBe("");

    await vi.advanceTimersByTimeAsync(1);
    expect(log()).toMatch(/^a .*b /);
    expect(posted).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "diagnostic",
        code: "runtime_font_wait_timeout",
        details: {
          loadingFamilies: ["Silent Face", "Hanken Grotesk"],
          timeoutMs: FONT_WAIT_TIMEOUT_MS,
        },
      }),
      "*",
    );
  });

  it("runs the scripts at the font timeout and reports the families still loading", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const posted = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    serveFonts(new Promise(() => {}), [
      { family: "Hanken Grotesk", status: "loading" },
      { family: "Inter", status: "loaded" },
    ]);
    mountDeferredScripts();

    await parseThenLoad();
    await vi.advanceTimersByTimeAsync(FONT_WAIT_TIMEOUT_MS - 1);
    expect(log()).toBe("");

    await vi.advanceTimersByTimeAsync(1);
    expect(log()).toMatch(/^a .*b /);
    expect(posted).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "diagnostic",
        code: "runtime_font_wait_timeout",
        details: { loadingFamilies: ["Hanken Grotesk"], timeoutMs: FONT_WAIT_TIMEOUT_MS },
      }),
      "*",
    );
  });

  it.each([
    [
      "an inlined deferred file after the classic scripts",
      ' data-hf-inlined-src="main.js"',
      "classic deferred ",
    ],
    ["an authored inline defer script in place, as the browser does", "", "deferred classic "],
  ])("runs %s", async (_, inlined, expected) => {
    serveFonts(Promise.resolve(), []);
    document.body.innerHTML =
      `<output id="log"></output>` +
      `<script type="${AFTER_FONTS_SCRIPT_TYPE}" defer${inlined}>${logs("deferred")}</script>` +
      `<script type="${AFTER_FONTS_SCRIPT_TYPE}">${logs("classic")}</script>`;

    await parseThenLoad();
    await vi.waitFor(() => expect(window.__player).toBeDefined());
    expect(log()).toBe(expected);
  });

  it.each([
    ["an inlined deferred file last", ' data-hf-inlined-src="main.js"', "classic deferred "],
    ["an authored inline defer script in place", "", "deferred classic "],
  ])("runs %s through the fallback too", (_, inlined, expected) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    claims(false);
    compilePage(
      `<script defer${inlined}>${logs("deferred")}</script><script>${logs("classic")}</script>`,
    );

    document.dispatchEvent(new Event("DOMContentLoaded"));
    expect(log()).toBe(expected);
  });

  describe("and the document's layout", () => {
    let observers: Array<() => void>;
    let watched: Element[];
    let rects: number;
    beforeEach(() => {
      observers = [];
      watched = [];
      rects = 0;
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(fire: () => void) {
            observers.push(fire);
          }
          observe(target: Element) {
            watched.push(target);
          }
          disconnect() {}
        },
      );
      vi.spyOn(document.documentElement, "getClientRects").mockImplementation(
        () => ({ length: rects }) as DOMRectList,
      );
      serveFonts(Promise.resolve(), []);
      mountDeferredScripts();
    });
    afterEach(() => vi.unstubAllGlobals());

    it("adds no wait when the document already has layout", async () => {
      rects = 1;
      await parseThenLoad();
      await vi.waitFor(() => expect(window.__player).toBeDefined());
      expect(log()).toBe("a in-place b ready ");
      expect(watched).not.toContain(document.documentElement);
    });

    it("holds the scripts until the document has layout, then runs them", async () => {
      await parseThenLoad();
      await vi.waitFor(() => expect(watched).toEqual([document.documentElement]));
      observers[0]!();
      expect(log()).toBe("");

      rects = 1;
      observers[0]!();
      await vi.waitFor(() => expect(window.__player).toBeDefined());
      expect(log()).toBe("a in-place b ready ");
    });

    it("runs the scripts without layout at the bound, and reports it", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const posted = vi.spyOn(window.parent, "postMessage").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});

      await parseThenLoad();
      await vi.advanceTimersByTimeAsync(LAYOUT_WAIT_TIMEOUT_MS - 1);
      expect(log()).toBe("");

      await vi.advanceTimersByTimeAsync(1);
      expect(log()).toMatch(/^a .*b /);
      expect(posted).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "diagnostic",
          code: "runtime_layout_wait_timeout",
          details: { timeoutMs: LAYOUT_WAIT_TIMEOUT_MS },
        }),
        "*",
      );
    });
  });

  it("runs deferred scripts once and in order through the page's fallback when the runtime predates the gate", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    claims(false);
    compilePage();

    document.dispatchEvent(new Event("DOMContentLoaded"));
    document.dispatchEvent(new Event("DOMContentLoaded"));
    expect(log()).toBe("a b ");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no web-font gate"));
  });

  it("leaves the scripts to a runtime with the gate, which runs them once after fonts", async () => {
    let fontsLoaded = () => {};
    serveFonts(new Promise<void>((resolve) => (fontsLoaded = resolve)), []);
    claims(false);
    compilePage();

    await parseThenLoad();
    await Promise.resolve();
    expect(log()).toBe("");
    fontsLoaded();
    await vi.waitFor(() => expect(window.__player).toBeDefined());
    document.dispatchEvent(new Event("DOMContentLoaded"));
    expect(log()).toBe("a b ");
  });
});
