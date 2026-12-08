import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { livePage } from "./fit.js";

const NO_DOM = { getElementById: () => null, querySelector: () => null };

const pageWith = (registers: string) => `<!doctype html><html><head></head><body>
<div data-composition-id="main" data-duration="4"><p>hi</p></div>
<script>const tl = {}; ${registers}</script>
</body></html>`;

const scriptsOf = (page: string): string[] =>
  page
    .split("<script>")
    .slice(1)
    .map((after) => after.split("</script>")[0]!);

it("keeps every effect's timeline in the registry, however its template registers it", () => {
  const window: { __timelines?: Record<string, unknown> } = {};
  const templates = {
    "auto-p1": "window.__timelines = { main: tl };",
    "auto-p2": "window.__timelines={'main':tl,};",
    "auto-p3": 'window.__timelines = window.__timelines || {}; window.__timelines["main"] = tl;',
  };
  for (const [id, registers] of Object.entries(templates)) {
    const live = livePage(pageWith(registers), id, `effects/${id}`, []) ?? "";
    for (const script of scriptsOf(live)) runInNewContext(script, { window, document: NO_DOM });
  }
  expect(Object.keys(window.__timelines ?? {}).sort()).toEqual(["auto-p1", "auto-p2", "auto-p3"]);
});
