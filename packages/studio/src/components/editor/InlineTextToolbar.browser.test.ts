// Real Chrome, sealed and unsealed: words selected in an open text edit show the formatting toolbar over them, and
// its Bold saves them as one span.
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { closeTestChrome, launchTestChrome } from "../../../tests/chromeTestUtils";
import { openEdit, type Editing } from "../../../tests/inlineTextFixture";
import { buildStudioBundle } from "../../../tests/sealedPreviewHarness";
import { PARITY_MODES as MODES } from "../../../tests/parityModes";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const WORDS = "Launch day news";
let browser: Browser;
let bundle: string;

beforeAll(async () => {
  browser = await launchTestChrome();
  bundle = await buildStudioBundle([
    `export { mountTextEditing } from "../tests/inlineTextMount";`,
  ]);
});
afterAll(() => closeTestChrome(browser));

async function boldMiddleWord(mode: string) {
  const { studio, frame } = await openEdit(browser, bundle, mode, WORDS);
  try {
    await frame.evaluate(() => {
      const words = document.getElementById("t")!.firstChild!;
      const range = document.createRange();
      range.setStart(words, "Launch ".length);
      range.setEnd(words, "Launch day".length);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    });
    const bold = await studio
      .waitForSelector('[data-inline-text-toolbar] [aria-label="Bold"]', { timeout: 5_000 })
      .catch(() => null);
    if (!bold) return { toolbar: false, saved: null };
    await bold.click();
    await frame.waitForFunction(() => document.querySelector("#t span") !== null);
    await studio.evaluate(() => (window as unknown as Editing).__text.controls().commit());
    await studio.waitForFunction(() => {
      const text = (window as unknown as Editing).__text;
      return text.writes.length > 0 && !text.pending();
    });
    const saved = await studio.evaluate(() => (window as unknown as Editing).__text.saved());
    return { toolbar: true, saved };
  } finally {
    await studio.close();
  }
}

it.each(MODES)(
  "words selected in a %s text edit show the toolbar, and Bold saves one span",
  async (mode) => {
    expect(await boldMiddleWord(mode)).toEqual({
      toolbar: true,
      saved: expect.stringMatching(
        /^Launch <span data-hf-id="[\w-]+" style="font-weight: 700;?">day<\/span> news$/,
      ),
    });
  },
);

// fails without the fix: selecting words right after focus before React's passive effect attaches left toolbar hidden.
it("unsealed words selected before the toolbar effect attaches still show the toolbar", async () => {
  const { studio, frame } = await openEdit(browser, bundle, "unsealed", WORDS);
  try {
    await studio.evaluate(() => {
      const w = window as unknown as Editing;
      w.__text.controls().cancel();
    });
    await frame.waitForFunction(() => !document.getElementById("t")!.isContentEditable);
    const cdp = await studio.createCDPSession();
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 12 });
    await studio.evaluate(() => {
      const w = window as unknown as Editing;
      const fdoc = document.querySelector("iframe")!.contentDocument!;
      const t = fdoc.getElementById("t")!;
      w.__text.controls().start(t);
      return new Promise<void>((resolve) => {
        const poll = () => {
          if (t.isContentEditable && fdoc.activeElement === t) {
            const words = t.firstChild!;
            const range = fdoc.createRange();
            range.setStart(words, "Launch ".length);
            range.setEnd(words, "Launch day".length);
            fdoc.defaultView!.getSelection()!.removeAllRanges();
            fdoc.defaultView!.getSelection()!.addRange(range);
            resolve();
            return;
          }
          fdoc.defaultView!.requestAnimationFrame(poll);
        };
        fdoc.defaultView!.requestAnimationFrame(poll);
      });
    });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    const bold = await studio
      .waitForSelector('[data-inline-text-toolbar] [aria-label="Bold"]', { timeout: 5_000 })
      .catch(() => null);
    expect(Boolean(bold)).toBe(true);
    await bold!.click();
    await frame.waitForFunction(() => document.querySelector("#t span") !== null);
  } finally {
    await studio.close();
  }
});

// Each word's colour as it paints, and the swatch and picker that must show it in both modes.
const COLOURS = {
  variable: { style: "--x: #00ff00; color: var(--x)", swatch: "rgb(0, 255, 0)", picker: "#00ff00" },
  current: { style: "color: currentColor", swatch: "rgb(0, 0, 255)", picker: "#0000ff" },
  named: { style: "color: red", swatch: "rgb(255, 0, 0)", picker: "#ff0000" },
  alpha: {
    style: "color: rgba(255, 0, 0, 0.5)",
    swatch: "rgba(255, 0, 0, 0.5)",
    picker: "#ff0000",
  },
  wide: { style: "color: oklch(0.7 0.4 150)", swatch: "oklch(0.7 0.4 150)", picker: "#00d600" },
};
const COLOURED = Object.entries(COLOURS)
  .map(([id, { style }]) => `<span id="${id}" style="${style}">${id}</span>`)
  .join(" ")
  .replace(/(<span id="current"[^>]*>current<\/span>)/, '<span style="color: blue">$1</span>');

async function colourReadings(mode: string, lie?: string) {
  const { studio, frame } = await openEdit(browser, bundle, mode, COLOURED);
  try {
    // A composition owns its frame, so it can make the colour the runtime reads as painted say anything.
    if (lie)
      await frame.evaluate((lie) => {
        const computed = window.getComputedStyle.bind(window);
        window.getComputedStyle = (element, pseudo) => {
          const style = computed(element, pseudo);
          const read = style.getPropertyValue.bind(style);
          return Object.assign(Object.create(style), {
            getPropertyValue: (name: string) => (name === "color" ? lie : read(name)),
          });
        };
      }, lie);
    const readings: Record<string, unknown> = {};
    for (const id of Object.keys(COLOURS)) {
      await frame.evaluate(() => getSelection()!.removeAllRanges());
      await studio.waitForFunction(() => !document.querySelector("[data-inline-text-toolbar]"));
      await frame.evaluate((id) => {
        const range = document.createRange();
        range.selectNodeContents(document.getElementById(id)!);
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(range);
      }, id);
      await studio.waitForSelector("[data-inline-text-toolbar]");
      readings[id] = await studio.evaluate(() => {
        const bar = document.querySelector("[data-inline-text-toolbar]")!;
        const swatch = bar.querySelector<HTMLElement>("span[aria-hidden]")!;
        return {
          swatch: getComputedStyle(swatch).backgroundColor,
          picker: bar.querySelector<HTMLInputElement>('input[type="color"]')!.value,
          drawn: swatch.getAttribute("style"),
        };
      });
    }
    return readings;
  } finally {
    await studio.close();
  }
}

it.each(MODES)(
  "a %s text edit's swatch and picker show each word's colour as it paints",
  async (mode) => {
    const expected = Object.fromEntries(
      Object.entries(COLOURS).map(([id, { swatch, picker }]) => [
        id,
        { swatch, picker, drawn: expect.any(String) },
      ]),
    );
    expect(await colourReadings(mode)).toEqual(expected);
  },
);

it.each(["url(x)", "red; background: url(x)"])(
  "a sealed frame that calls %s a colour gets none of it into Studio's swatch",
  async (lie) => {
    const readings = Object.values(await colourReadings("sealed", lie));
    expect(readings.map((reading) => JSON.stringify(reading)).join()).not.toContain("url(");
  },
);

// fails without the fix: text coloured by the composition's stylesheet, not inline, drew a white swatch.
async function sheetReadings(mode: string) {
  const { studio, frame } = await openEdit(
    browser,
    bundle,
    mode,
    'Launch <span style="color: rgb(0, 255, 0)">day</span> news',
  );
  try {
    await frame.evaluate(() => {
      const sheet = document.createElement("style");
      sheet.textContent = "#t { color: rgb(255, 0, 0); }";
      document.head.append(sheet);
    });
    const readings: Record<string, unknown> = {};
    // "Launch" alone, painted by the stylesheet; then through "day", painted by its span.
    for (const [name, throughDay] of [
      ["sheet", false],
      ["both", true],
    ] as const) {
      await frame.evaluate(() => getSelection()!.removeAllRanges());
      await studio.waitForFunction(() => !document.querySelector("[data-inline-text-toolbar]"));
      await frame.evaluate((throughDay) => {
        const launch = document.getElementById("t")!.firstChild!;
        const range = document.createRange();
        range.setStart(launch, 0);
        if (throughDay) range.setEnd(document.querySelector("#t span")!.firstChild!, "day".length);
        else range.setEnd(launch, "Launch".length);
        getSelection()!.removeAllRanges();
        getSelection()!.addRange(range);
      }, throughDay);
      await studio.waitForSelector("[data-inline-text-toolbar]");
      readings[name] = await studio.evaluate(() => {
        const swatch = document.querySelector<HTMLElement>(
          "[data-inline-text-toolbar] span[aria-hidden]",
        )!;
        const { backgroundColor, backgroundImage } = getComputedStyle(swatch);
        return { backgroundColor, backgroundImage };
      });
    }
    return readings;
  } finally {
    await studio.close();
  }
}

it.each(MODES)("a %s text edit's swatch shows a colour the stylesheet paints", async (mode) => {
  expect(await sheetReadings(mode)).toEqual({
    sheet: { backgroundColor: "rgb(255, 0, 0)", backgroundImage: "none" },
    both: {
      backgroundColor: "rgba(0, 0, 0, 0)",
      backgroundImage: "linear-gradient(135deg, rgb(255, 0, 0) 0%, rgb(0, 255, 0) 100%)",
    },
  });
});
