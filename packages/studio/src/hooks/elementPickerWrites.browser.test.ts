import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { closeTestChrome, launchTestChrome } from "../../tests/chromeTestUtils";
import { buildStudioBundle, openPreview } from "../../tests/sealedPreviewHarness";
import { PARITY_MODES as MODES } from "../../tests/parityModes";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const require = createRequire(import.meta.url);
let browser: Browser;
let studioBundle: string;

beforeAll(async () => {
  browser = await launchTestChrome();
  studioBundle = await buildStudioBundle([
    `export { createElement, useEffect } from "react";`,
    `export { createRoot } from "react-dom/client";`,
    `export { useElementPicker } from "./hooks/useElementPicker";`,
    `export { writePicked } from "./hooks/elementPickerWrites";`,
  ]);
});

afterAll(() => closeTestChrome(browser));

function previewHtml(): string {
  const runtime = readFileSync(require.resolve("@hyperframes/core/runtime"), "utf8");
  return `<!doctype html><html><head><meta charset="UTF-8" />
    <meta name="hyperframes-studio-preview" content="1" />
    </head><body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="4" data-width="1920" data-height="1080">
      <h1 class="title" data-hf-id="t1" data-start="0" data-duration="4" data-track-index="1">Hello</h1>
    </div>
    <script>${runtime}</script></body></html>`;
}

async function pickerWrites(mode: string) {
  const preview = await openPreview(browser, studioBundle, previewHtml(), mode);
  try {
    const sources = await preview.page.evaluate(async () => {
      type Studio = {
        writePicked(iframe: HTMLIFrameElement, selector: string, write: unknown): unknown;
      };
      const studio = (window as unknown as { hfStudio: Studio }).hfStudio;
      const iframe = document.querySelector("iframe")!;
      return [
        await studio.writePicked(iframe, ".title", {
          live: (el: HTMLElement) => el.style.setProperty("color", "rgb(0, 128, 0)"),
          sealed: { styles: [["color", "rgb(0, 128, 0)"]] },
        }),
        await studio.writePicked(iframe, ".title", {
          live: (el: HTMLElement) => el.setAttribute("data-mood", "calm"),
          sealed: { attributes: [["data-mood", "calm"]] },
        }),
        await studio.writePicked(iframe, ".title", {
          live: (el: HTMLElement) => {
            el.textContent = "Hi <there> & you";
          },
          sealed: { html: "Hi &lt;there&gt; &amp; you" },
        }),
        await studio.writePicked(iframe, ".missing", {
          live: () => {},
          sealed: { styles: [["color", "red"]] },
        }),
      ];
    });
    const drawn = await preview.frame.evaluate(() => {
      const title = document.querySelector<HTMLElement>(".title")!;
      return {
        color: getComputedStyle(title).color,
        mood: title.getAttribute("data-mood"),
        text: title.textContent,
      };
    });
    return { sources, drawn };
  } finally {
    await preview.page.close();
  }
}

it.each(MODES)(
  "the element picker's style, data and text edits draw in a %s preview",
  async (mode) => {
    const writes = await pickerWrites(mode);
    const source = { hfId: "t1", ownFile: "index.html" };
    expect(writes).toEqual({
      sources: [source, source, source, null],
      drawn: { color: "rgb(0, 128, 0)", mood: "calm", text: "Hi <there> & you" },
    });
  },
);

async function checkPickedParagraph(mode: string, path: "b.html" | "index.html") {
  // A shortened attribute in the sealed element description would name the wrong tag.
  const prefix = "a".repeat(2000);
  const pair = `<small data-hf-id="${prefix}">Keep</small>
    <section><p data-hf-id="${prefix}b">One</p></section>
    <section><p data-hf-id="${prefix}b">Two</p></section>`;
  const mount = `<div data-composition-file="b.html">${pair}</div>`;
  const inline = `<div data-composition-id="scene"></div><div data-composition-id="scene"></div>
    <small data-hf-id="${prefix}b">Other</small>
    <template id="scene-template"><div data-composition-id="scene">${pair}</div></template>
    <small data-hf-id="${prefix}b">Last</small>`;
  const source = path === "index.html" ? inline : pair;
  const contents = path === "index.html" ? inline : mount + mount;
  const html = previewHtml().replace("</h1>", `</h1>${contents}`);
  const { page, frame } = await openPreview(browser, studioBundle, html, mode);
  try {
    await page.evaluate(
      ({ path, source }) => {
        type Picker = ReturnType<typeof import("./useElementPicker").useElementPicker>;
        const host = window as unknown as {
          hfStudio: typeof import("react") &
            typeof import("react-dom/client") &
            typeof import("./useElementPicker");
          picker: Picker;
          saved?: Record<string, string>;
        };
        const { createElement, createRoot, useEffect, useElementPicker } = host.hfStudio;
        const ref = { current: document.querySelector("iframe")! };
        function Editor() {
          const picker = useElementPicker(ref, {
            workspaceFiles: { [path]: source },
            onSyncFiles: (changed) => {
              host.saved = changed;
            },
          });
          useEffect(() => {
            host.picker = picker;
          });
          return null;
        }
        createRoot(document.body.appendChild(document.createElement("div"))).render(
          createElement(Editor),
        );
      },
      { path, source },
    );
    await page.waitForFunction(() => "picker" in window);
    await frame.waitForFunction(() => document.querySelectorAll("section > p").length === 4);
    const picked = await frame.evaluate(() => {
      const p = document.querySelectorAll("section > p")[3]!;
      const rect = p.getBoundingClientRect();
      const runtime = window as unknown as {
        __HF_PICKER_API: { pickAtPoint: (x: number, y: number) => { textContent: string } | null };
      };
      return runtime.__HF_PICKER_API.pickAtPoint(rect.x + 5, rect.y + rect.height / 2)?.textContent;
    });
    expect(picked).toBe("Two");
    type Host = {
      picker: ReturnType<typeof import("./useElementPicker").useElementPicker>;
      saved?: Record<string, string>;
    };
    await page.waitForFunction(
      () => (window as unknown as Host).picker.pickedElement?.textContent === "Two",
    );
    await page.evaluate(() => (window as unknown as Host).picker.setTextContent("Edited"));
    await frame.waitForFunction(
      () => document.querySelectorAll("section > p")[3]?.textContent === "Edited",
    );
    expect(
      await frame.evaluate(() =>
        Array.from(document.querySelectorAll("section > p"), (el) => el.textContent),
      ),
    ).toEqual(["One", "Two", "One", "Edited"]);
    await page.waitForFunction(() => "saved" in window);
    expect(await page.evaluate(() => (window as unknown as Host).saved)).toEqual({
      [path]: source.replace("Two", "Edited"),
    });
  } finally {
    await page.close();
  }
}

it.each(MODES)("saves only the picked paragraph in a repeated %s preview", async (mode) => {
  await checkPickedParagraph(mode, "b.html");
});

it.each(MODES)("saves only the picked paragraph in a repeated inline %s preview", async (mode) => {
  await checkPickedParagraph(mode, "index.html");
});
