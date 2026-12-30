// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { sanitizeCssValue } from "../runtime/applyVariableBindings";
import { decodeCssEscapes } from "@hyperframes/parsers/asset-paths";
import { parseCss } from "@hyperframes/parsers/postcss";
import { expect, it } from "vitest";
import { bundleToSingleHtml } from "./htmlBundler";
import { parseHTMLContent } from "./htmlDocument";

it.each([
  "Todays forecast",
  "Q3 (draft",
  "List [one",
  "Sale /* today",
  "url(/*) (( */x)",
  'url(a"b")',
  'url(a")")',
  'url(a")/*")',
  'url(a"()/*")',
  'url(a"(b")',
  "myurl(()",
  "myurl([)",
  "End ) ]",
  "Mixed ([)]",
  "Buy now !important",
  "Today's forecast",
  "Backslash before a quote: \\' and \\\"",
  'A 12" display',
  "C:\\41\\",
  "First\nAfter",
  "First\r\nSecond",
])("keeps the title %j and the spacing default that follows it", async (title) => {
  const dir = mkdtempSync(join(tmpdir(), "title-default-"));
  try {
    const variables = JSON.stringify([
      { id: "title", label: "Title", type: "string", default: title },
      { id: "spacing", label: "Spacing", type: "number", default: 12 },
    ]).replaceAll('"', "&quot;");
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><body>
          <section id="root" data-composition-id="card" data-width="640" data-height="360"
            data-start="0" data-duration="2" data-no-timeline
            data-composition-variables="${variables}"></section>
        </body></html>`,
    );
    const page = parseHTMLContent(await bundleToSingleHtml(dir, { runtime: "placeholder" }));
    const defaults: Record<string, string> = {};
    for (const sheet of page.querySelectorAll("style")) {
      parseCss(sheet.textContent ?? "").walkDecls(/^--(title|spacing)$/, (declaration) => {
        defaults[declaration.prop] = decodeCssEscapes(declaration.value);
      });
    }
    expect(defaults).toEqual({ "--title": title, "--spacing": "12" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  '"Inter", sans-serif',
  "'DejaVu Serif', serif",
  'url("a.png")',
  'url( "a.png")',
  '"Hi"',
  'url("assets/Bob\'s photo (1).png")',
  '"Q3 (draft /* early!"',
  '"a \\"quote\\" inside"',
  "url(/images/hero.png)",
  "rgb(var(--red), 2, 3)",
  "calc(100% /* gutter */ - 2px)",
  "calc(24px /* ( */ - 2px)",
])("keeps the CSS expression %s usable", (value) => {
  expect(sanitizeCssValue(value)).toBe(value);
});

it("keeps the host image path ahead of the Gallery Tunnel default", () => {
  const block = readFileSync(
    new URL("../../../../registry/blocks/gallery-tunnel/gallery-tunnel.html", import.meta.url),
    "utf8",
  );
  const readers = block.slice(block.indexOf("function raw(id)"), block.indexOf("var SPEED ="));
  const image = "assets/Bob's photo (1).png";
  const images = runInNewContext(readers + '\nlist("images")', {
    CS: {
      getPropertyValue: (name: string) => (name === "--images" ? sanitizeCssValue(image) : ""),
    },
    V: { images: "override.png" },
    DECL: { images: "default.png" },
  });
  expect(images).toEqual([image]);
});
