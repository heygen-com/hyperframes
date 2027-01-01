import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as editReach from "./editReach.js";
import { pageAddresses } from "./editReach.js";
import { Refused } from "./refused.js";
import { addressesKnown, OffOrigin, originGuard, useTemplates } from "./sameOrigin.js";

const PAGE = `<!doctype html><html><head>
<link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet" />
<script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
</head><body><!-- https://host/in-a-comment.png --><div id="root"></div></body></html>`;
const AT = "http://127.0.0.1:4100/";

type Asked = Parameters<ReturnType<typeof originGuard>["allowed"]>[0];
interface By {
  type: string;
  url?: string;
  stack?: { callFrames: { url: string }[] };
}
const GSAP = "https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js";
const asked = (url: string, initiator?: By) =>
  ({ url: () => url, initiator: () => initiator, redirectChain: () => [] }) as unknown as Asked;

describe("the page asks Chrome only for its own origin and what it writes", () => {
  it.each([
    ["its own server", `${AT}assets/clip.mp4`],
    ["a data address", "data:image/png;base64,AAAA"],
    ["the script it writes", "https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"],
    ["the stylesheet it writes", "https://fonts.googleapis.com/css2?family=Inter"],
  ])("%s is answered", (_, url) => {
    const guard = originGuard(PAGE, AT);
    expect(guard.allowed(asked(url))).toBe(true);
    expect(guard.check).not.toThrow();
  });

  it("a font that written stylesheet loads is answered", () => {
    const guard = originGuard(PAGE, AT);
    const font = asked("https://fonts.gstatic.com/s/inter/v1/a.woff2", {
      type: "parser",
      url: "https://fonts.googleapis.com/css2?family=Inter",
    });
    expect(guard.allowed(font)).toBe(true);
  });

  it("a module that a written script loads is answered", () => {
    const guard = originGuard(PAGE, AT);
    const by = { type: "script", stack: { callFrames: [{ url: GSAP }] } };
    expect(guard.allowed(asked("https://cdn.jsdelivr.net/npm/three@0.184.0/+esm", by))).toBe(true);
  });

  it.each<[string, string, By | undefined]>([
    [
      "a written script called from the page's own",
      "https://host/a.png",
      { type: "script", stack: { callFrames: [{ url: GSAP }, { url: AT }] } },
    ],
    ["another host", "https://host/a.png", undefined],
    ["an address only in a comment", "https://host/in-a-comment.png", undefined],
    ["another port", "http://127.0.0.1:4101/a.png", undefined],
    ["a load from the page's own script", "https://host/a.png", { type: "script", url: AT }],
  ])("%s is refused, and the edit with it", (_, url, initiator) => {
    const guard = originGuard(PAGE, AT);
    expect(guard.allowed(asked(url, initiator))).toBe(false);
    expect(guard.check).toThrow(OffOrigin);
    expect(guard.failed(new Error("the page never became ready"))).toBeInstanceOf(Refused);
  });

  it("a failure with no other host asked stays as it was", () => {
    const guard = originGuard(PAGE, AT);
    const err = new Error("the page never became ready");
    expect(guard.failed(err)).toBe(err);
  });
});

describe("the addresses answered are the ones the pages had before any edit", () => {
  const edited = PAGE.replace("</body>", '<img src="https://host/edited.png"></body>');

  it("refuses an address the bundled page writes that the page before the edit did not", () => {
    const guard = originGuard(edited, AT, pageAddresses(PAGE));
    expect(guard.allowed(asked("https://host/edited.png"))).toBe(false);
    expect(guard.allowed(asked(GSAP))).toBe(true);
    expect(guard.check).toThrow(OffOrigin);
  });

  it("skips scanning the bundled HTML when known off-origin addresses are empty", () => {
    const spy = vi.spyOn(editReach, "pageAddresses");
    try {
      const guard = originGuard(edited, AT, new Set());
      expect(spy).not.toHaveBeenCalled();
      expect(guard.allowed(asked(`${AT}assets/clip.mp4`))).toBe(true);
      expect(guard.allowed(asked(GSAP))).toBe(false);
      expect(guard.check).toThrow(OffOrigin);
    } finally {
      spy.mockRestore();
    }
  });

  it("knows the project's own pages and the templates, not the effects saved from an answer", async () => {
    const project = mkdtempSync(join(tmpdir(), "hf-known-"));
    try {
      mkdirSync(join(project, "compositions"));
      writeFileSync(join(project, "index.html"), PAGE);
      writeFileSync(join(project, "compositions", "auto-p30.html"), edited);
      writeFileSync(
        join(project, "compositions", "auto-captions.html"),
        '<link rel="stylesheet" href="https://fonts.example.test/captions.css">',
      );
      expect(await addressesKnown(project)).toBeUndefined();
      useTemplates(project, async () => ['<img src="https://cdn.example.test/template.png">']);
      const known = (await addressesKnown(project)) ?? new Set<string>();
      expect([...known].sort()).toEqual(
        [
          GSAP,
          "https://cdn.example.test/template.png",
          "https://fonts.example.test/captions.css",
          "https://fonts.googleapis.com/css2?family=Inter",
        ].sort(),
      );
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe("the addresses a page holds as it plays", () => {
  it.each([
    ["its own server", `${AT}assets/clip.mp4`],
    ["its own server, at a time", `${AT}assets/clip.mp4#t=2`],
    ["a blob", `blob:${AT}1f2e`],
    ["the script it writes", GSAP],
    ["the script it writes, at a fragment", `${GSAP}#t=2`],
  ])("keeps %s", (_, href) => {
    expect(originGuard(PAGE, AT).has(href)).toBe(true);
  });

  it.each([
    ["another host", "https://host/x.png"],
    ["a script address", "javascript:go()"],
    ["no address at all", "http://["],
  ])("does not keep %s", (_, href) => {
    expect(originGuard(PAGE, AT).has(href)).toBe(false);
  });
});
