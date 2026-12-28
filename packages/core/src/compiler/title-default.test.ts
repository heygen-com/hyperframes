// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeCssEscapes } from "@hyperframes/parsers/asset-paths";
import { parseCss } from "@hyperframes/parsers/postcss";
import { expect, it } from "vitest";
import { bundleToSingleHtml } from "./htmlBundler";
import { parseHTMLContent } from "./htmlDocument";

it.each([
  "Todays forecast",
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
