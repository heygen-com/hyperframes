// Real Chrome, sealed and unsealed: words typed with the keyboard into an open text edit on the canvas, and the
// keys and blur that end it.
import type { Browser } from "puppeteer-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { closeTestChrome, launchTestChrome } from "../../tests/chromeTestUtils";
import { openEdit, type Editing } from "../../tests/inlineTextFixture";
import { buildStudioBundle } from "../../tests/sealedPreviewHarness";
import { loaded } from "../../tests/sealedPreviewSequence";
import { PARITY_MODES as MODES } from "../../tests/parityModes";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
let browser: Browser;
let bundle: string;

beforeAll(async () => {
  browser = await launchTestChrome();
  bundle = await buildStudioBundle([
    `export { mountTextEditing } from "../tests/inlineTextMount";`,
  ]);
});
afterAll(() => closeTestChrome(browser));

type End = "Enter" | "blur" | "Escape";

/** Types `keys` over all of `markup` (or after it), ends the edit with `end`, and reads what stuck. A `fail`
 * edit's save is refused. */
async function typeAndEnd(
  mode: string,
  keys: Array<string | "Shift+Enter">,
  end: End,
  { after = false, fail = false, markup = "Launch day news" } = {},
) {
  const { studio, frame } = await openEdit(browser, bundle, mode, markup);
  try {
    if (fail) await studio.evaluate(() => (window as unknown as Editing).__text.fates.push("fail"));
    await frame.evaluate((after) => {
      const range = document.createRange();
      range.selectNodeContents(document.getElementById("t")!);
      if (after) range.collapse(false);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
    }, after);
    for (const key of keys) {
      if (key !== "Shift+Enter") await studio.keyboard.type(key);
      else {
        await studio.keyboard.down("Shift");
        await studio.keyboard.press("Enter");
        await studio.keyboard.up("Shift");
      }
    }
    if (end === "blur") await frame.evaluate(() => document.getElementById("t")!.blur());
    else await studio.keyboard.press(end);
    // A sealed frame ends the edit itself and tells Studio after, so its own flag is not the end.
    await studio.waitForFunction(() => {
      const text = (window as unknown as Editing).__text;
      return text.controls().session === null && !text.pending();
    });
    // A failed first save draws the file again with a reload.
    await loaded(studio, frame);
    await frame.waitForFunction(() => !document.getElementById("t")!.isContentEditable);
    const file = await studio.evaluate(() => {
      const text = (window as unknown as Editing).__text;
      const saved = text.saved().replace(/ data-hf-[a-z-]+="[^"]*"/g, "");
      return { saved, writes: text.writes, reported: text.reported };
    });
    const canvas = await frame.evaluate(() => document.getElementById("t")!.innerHTML);
    return { ...file, canvas };
  } finally {
    await studio.close();
  }
}

it.each(MODES)(
  "words typed in a %s text edit save on Enter and show on the canvas",
  async (mode) => {
    expect(await typeAndEnd(mode, ["Big news"], "Enter")).toEqual({
      saved: "Big news",
      writes: ["Big news"],
      reported: [],
      canvas: "Big news",
    });
  },
);

it.each(MODES)("Shift+Enter in a %s text edit types a line break", async (mode) => {
  expect(await typeAndEnd(mode, ["Big", "Shift+Enter", "news"], "Enter")).toEqual({
    saved: "Big<br>news",
    writes: ["Big<br>news"],
    reported: [],
    canvas: "Big<br>news",
  });
});

it.each(MODES)("words typed in a %s text edit save when it loses focus", async (mode) => {
  expect(await typeAndEnd(mode, [" today"], "blur", { after: true })).toEqual({
    saved: "Launch day news today",
    writes: ["Launch day news today"],
    reported: [],
    canvas: "Launch day news today",
  });
});

it.each(MODES)("Escape in a %s text edit keeps the typed words and saves them", async (mode) => {
  expect(await typeAndEnd(mode, ["Big news"], "Escape")).toEqual({
    saved: "Big news",
    writes: ["Big news"],
    reported: [],
    canvas: "Big news",
  });
});

it.each(MODES)(
  "a %s text edit whose save fails shows its words again and says so",
  async (mode) => {
    expect(await typeAndEnd(mode, ["Big news"], "Enter", { fail: true })).toEqual({
      saved: "Launch day news",
      writes: [],
      reported: [expect.stringContaining("write refused")],
      canvas: "Launch day news",
    });
  },
);

// fails without the fix: a sealed frame would not open a text edit on markup over 200,000 characters.
it.each(MODES)("words typed after a %s text over 200,000 characters save", async (mode) => {
  const long = "Launch day news ".repeat(15_625).trimEnd();
  const typed = await typeAndEnd(mode, [" today"], "Enter", { after: true, markup: long });
  const shown = (text: string) => ({ length: text.length, end: text.slice(-10) });
  expect({
    saved: shown(typed.saved),
    writes: typed.writes.map(shown),
    reported: typed.reported,
    canvas: shown(typed.canvas),
  }).toEqual({
    saved: { length: 250_005, end: "news today" },
    writes: [{ length: 250_005, end: "news today" }],
    reported: [],
    canvas: { length: 250_005, end: "news today" },
  });
});
