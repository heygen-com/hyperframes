import { describe, expect, it } from "vitest";
import { applied, brokenScripts } from "./editFit.js";
import { Refused } from "./refused.js";

describe("applied", () => {
  it("refuses an old that is in the page twice, and makes one that is there once", () => {
    const page = "<p>Step</p><p>Step</p><h1>Title</h1>";
    expect(() => applied(page, [{ old: "<p>Step</p>", new: "<p>One</p>" }])).toThrow(Refused);
    expect(() => applied(page, [{ old: "<p>Step</p>", new: "<p>One</p>" }])).toThrow(
      /more than once/,
    );
    expect(applied(page, [{ old: "Title", new: "Said" }])).toBe(
      "<p>Step</p><p>Step</p><h1>Said</h1>",
    );
  });
});

describe("brokenScripts", () => {
  const BROKEN = "const = ;";

  it("reports a broken classic script and passes a sound one", () => {
    expect(brokenScripts(`<div></div><script>${BROKEN}</script>`)).toHaveLength(1);
    expect(brokenScripts(`<script type="text/javascript">${BROKEN}</script>`)).toHaveLength(1);
    expect(brokenScripts("<script>const a = 1;</script>")).toEqual([]);
  });

  it.each([
    ['type="module"', `<script type="module">${BROKEN}</script>`],
    ["type='text/plain'", `<script type='text/plain'>${BROKEN}</script>`],
    ["unquoted type=module", `<script type=module>${BROKEN}</script>`],
  ])("leaves a script with %s to other rules", (_name, page) => {
    expect(brokenScripts(page)).toEqual([]);
  });

  it("reports a broken script whose only type is data-type, not a type attribute", () => {
    expect(brokenScripts(`<script data-type="module">${BROKEN}</script>`)).toHaveLength(1);
  });
});
