import { describe, expect, it } from "vitest";
import { lintHyperframeHtml } from "../hyperframeLinter.js";

const section = '<div id="b2"></div>';
const curve = '<svg><path id="b2" d="M0 0L1 1"/></svg>';
const lookup = 'document.getElementById("b2")';

async function lint(script: string, markup = section + curve) {
  const result = await lintHyperframeHtml(
    `<!doctype html><html><head></head><body><div data-composition-id="main" data-no-timeline data-width="320" data-height="180" data-duration="2">
      ${markup}
    </div>
    <script>${script}</script></body></html>`,
  );
  return {
    ok: result.ok,
    warnings: result.findings.filter((f) => f.code === "duplicate_script_id"),
  };
}

describe("duplicate_script_id", () => {
  it.each([lookup, 'document.querySelector("#b2")'])("warns once for %s", async (call) => {
    const { ok, warnings } = await lint(`tl.to(${call}, { strokeDashoffset: 0 }); ${call};`);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ elementId: "b2", severity: "warning", line: 4 });
    expect(warnings[0]?.message).toContain("b2");
    expect(ok).toBe(true);
  });

  it.each([
    'document.getElementById("other")',
    "document.getElementById(variable)",
    'document.querySelectorAll("#b2")',
    'document.querySelector("svg #b2")',
    'element.querySelector("#b2")',
    `// ${lookup}\nconst text = '${lookup}';`,
  ])("ignores unrelated or indirect lookups in %s", async (script) => {
    expect((await lint(script)).warnings).toEqual([]);
  });

  it("ignores unique ids and non-executable script text", async () => {
    expect((await lint(lookup, section)).warnings).toEqual([]);
    const data = `<script type="text/plain">${lookup}</script>`;
    expect((await lint("", section + curve + data)).warnings).toEqual([]);
  });

  it.each(["noscript", "iframe"])("counts the %s element but ignores its fallback", async (tag) => {
    expect((await lint(lookup, section + `<${tag}>${curve}</${tag}>`)).warnings).toEqual([]);
    expect((await lint(lookup, section + `<${tag} id="b2"></${tag}>`)).warnings).toHaveLength(1);
  });

  it("keeps template contents separate from the live document", async () => {
    expect((await lint(lookup, section + `<template>${curve}</template>`)).warnings).toEqual([]);
    expect(
      (await lint("", section + curve + `<template><script>${lookup}</script></template>`))
        .warnings,
    ).toEqual([]);
  });
});
