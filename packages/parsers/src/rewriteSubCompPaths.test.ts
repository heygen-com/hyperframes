import { describe, expect, it } from "vitest";
import {
  rewriteAssetPath,
  rewriteAssetPaths,
  rewriteCssAssetUrls,
  rewriteInlineStyleAssetUrls,
} from "./rewriteSubCompPaths.js";

describe("rewriteAssetPath", () => {
  it("probes a raw filename and emits URL spelling with its suffix preserved", () => {
    const probed: string[] = [];
    const output = rewriteAssetPath(
      "scenes%20?/scene.html",
      "clip%3F%2520%23.png?v=2#frame",
      (path) => {
        probed.push(path);
        return true;
      },
    );
    expect(probed).toEqual(["scenes%20?/clip?%20#.png"]);
    expect(output).toBe("scenes%2520%3F/clip%3F%2520%23.png?v=2#frame");
  });

  it("decodes traversal before rebasing and preserves URL suffixes", () => {
    expect(rewriteAssetPath("scenes%20?/scene.html", "%2e%2e/clip%3F%2520%23.png?v=2#frame")).toBe(
      "clip%3F%2520%23.png?v=2#frame",
    );
  });

  it("rewrites `../` against the sub-composition dir", () => {
    expect(rewriteAssetPath("compositions/scene.html", "../icon.svg")).toBe("icon.svg");
  });

  it("rewrites a backslash-separated `..\\` path like its slash form", () => {
    expect(rewriteAssetPath("compositions/scene.html", "..\\assets\\x.png")).toBe("assets/x.png");
  });

  it("keeps an encoded backslash in the name and a leading backslash absolute, as browsers do", () => {
    const exists = () => true;
    expect(rewriteAssetPath("compositions/scene.html", "a%5Cb.png", exists)).toBe(
      "compositions/a%5Cb.png",
    );
    expect(rewriteAssetPath("compositions/scene.html", "\\x.png", exists)).toBe("\\x.png");
  });

  it("leaves plain relative paths untouched", () => {
    expect(rewriteAssetPath("compositions/scene.html", "assets/logo.png")).toBe("assets/logo.png");
  });

  it("leaves absolute URLs and data URIs untouched", () => {
    expect(rewriteAssetPath("compositions/scene.html", "https://x/y")).toBe("https://x/y");
    expect(rewriteAssetPath("compositions/scene.html", "data:image/png;base64,AA")).toBe(
      "data:image/png;base64,AA",
    );
    expect(rewriteAssetPath("compositions/scene.html", "#hash")).toBe("#hash");
  });

  // Regression guard for a Windows-only bug: the rewriter used to import
  // `path` (native) and emit `:\fonts\brand.woff2` — native `join` used
  // backslashes, and `resolve("/", x).slice(1)` chopped the `D` off a
  // `D:\…` absolute path. URLs must be POSIX regardless of host OS.
  it("never emits backslashes on any platform", () => {
    const out = rewriteAssetPath("compositions/nested/scene.html", "../../fonts/brand.woff2");
    expect(out).toBe("fonts/brand.woff2");
    expect(out).not.toMatch(/\\/);
    expect(out).not.toMatch(/^:/);
  });

  it("CSS url(...) rewrites also stay POSIX under nesting", () => {
    const css = `@font-face { src: url("../../fonts/brand.woff2") format("woff2"); }`;
    const out = rewriteCssAssetUrls(css, "compositions/nested/scene.html");
    expect(out).toContain(`url("fonts/brand.woff2")`);
    expect(out).not.toMatch(/\\/);
    expect(out).not.toMatch(/:\\/);
  });

  it("rewrites a quoted CSS url whose file name holds parentheses or the other quote", () => {
    const css = [
      `.a { background: url("../img/photo (1).png"); }`,
      `.b { background: url("../img/don't.png"); }`,
      `.c { background: url('../img/say "hi".png'); }`,
    ].join("\n");
    const out = rewriteCssAssetUrls(css, "compositions/scene.html");
    expect(out).toContain(`url("img/photo%20%281%29.png")`);
    expect(out).toContain(`url("img/don%27t.png")`);
    expect(out).toContain(`url('img/say%20%22hi%22.png')`);
    expect(out).not.toContain("../img");
  });

  it("rewrites CSS urls inside inline style attributes", () => {
    const elements = [{ style: `background-image: url("../cover.png")` }];

    rewriteInlineStyleAssetUrls(
      elements,
      "compositions/scene.html",
      (el) => el.style,
      (el, value) => {
        el.style = value;
      },
    );

    expect(elements[0]?.style).toBe(`background-image: url("cover.png")`);
  });

  // A sub-composition referencing a SIBLING file (`_shared.css`, no `../`) means
  // a file in its own directory, but the inlined/preview document resolves it
  // against the project root — so it 404s. `assetExists` lets a caller that can
  // see the filesystem opt into browser semantics, while paths with no such
  // sibling (the registry's project-root `assets/logo.png` convention) stay put.
  describe("with an assetExists probe", () => {
    const exists = (p: string) =>
      [
        "design/styleframes/_shared.css",
        "design/styleframes/frame.png",
        "assets/logo.png",
      ].includes(p);

    it("resolves a sibling file against the sub-composition dir", () => {
      expect(rewriteAssetPath("design/styleframes/frame-01.html", "_shared.css", exists)).toBe(
        "design/styleframes/_shared.css",
      );
    });

    it("keeps a query string and hash on the rewritten path", () => {
      expect(rewriteAssetPath("design/styleframes/frame-01.html", "frame.png?v=2", exists)).toBe(
        "design/styleframes/frame.png?v=2",
      );
    });

    it("leaves project-root-relative paths alone when no sibling exists", () => {
      expect(rewriteAssetPath("blocks/hero.html", "assets/logo.png", exists)).toBe(
        "assets/logo.png",
      );
    });

    it("still resolves `../` without consulting the probe", () => {
      expect(rewriteAssetPath("compositions/scene.html", "../icon.svg", exists)).toBe("icon.svg");
    });

    // fails without the fix: only the decoded sibling was probed, so the URL kept pointing at the root
    it("finds a sibling whose own name holds the escape, as written", () => {
      const literal = (p: string) => p === "compositions/clips/My%20Video.mp4";
      expect(rewriteAssetPath("compositions/intro.html", "clips/My%20Video.mp4#t=1", literal)).toBe(
        "compositions/clips/My%2520Video.mp4#t=1",
      );
    });

    it("is a no-op without the probe (unchanged default)", () => {
      expect(rewriteAssetPath("design/styleframes/frame-01.html", "_shared.css")).toBe(
        "_shared.css",
      );
    });
  });
});

describe("rebasing charge", () => {
  it("reports what each rebased reference adds, for every rewrite path", () => {
    const added: number[] = [];
    const charge = (bytes: number) => added.push(bytes);
    rewriteAssetPath("scenes/a/scene.html", "../logo.png", undefined, charge);
    rewriteCssAssetUrls(
      "a { background: url(../bg.png) }",
      "scenes/a/scene.html",
      undefined,
      charge,
    );
    const el = { srcset: "../x.png 1x, ../y.png 2x", style: "background: url(../s.png)" };
    rewriteAssetPaths(
      [el],
      "scenes/a/scene.html",
      (e, attr) => (attr === "srcset" ? e.srcset : null),
      () => {},
      undefined,
      charge,
    );
    rewriteInlineStyleAssetUrls(
      [el],
      "scenes/a/scene.html",
      (e) => e.style,
      () => {},
      undefined,
      charge,
    );
    expect(added).toEqual([4, 4, 4, 4, 4]);
  });

  it("rewrites poster, xlink:href, and data-color-grading LUT paths", () => {
    const attrs = new Map<string, string>([
      ["poster", "../thumbs/cover.jpg"],
      ["xlink:href", "../icons/logo.png"],
      ["data-color-grading", JSON.stringify({ lut: { src: "../luts/warm.cube", intensity: 0.7 } })],
    ]);
    const stringLut = new Map<string, string>([
      ["data-color-grading", JSON.stringify({ lut: "local.cube" })],
    ]);
    const untouched = new Map<string, string>([
      ["xlink:href", "#grad"],
      ["data-color-grading", JSON.stringify({ lut: "$sceneLut" })],
    ]);
    const exists = (p: string) => p === "compositions/local.cube";
    rewriteAssetPaths(
      [attrs, stringLut, untouched],
      "compositions/scene.html",
      (el, attr) => el.get(attr),
      (el, attr, value) => {
        el.set(attr, value);
      },
      exists,
    );

    expect(attrs.get("poster")).toBe("thumbs/cover.jpg");
    expect(attrs.get("xlink:href")).toBe("icons/logo.png");
    expect(JSON.parse(attrs.get("data-color-grading")!)).toEqual({
      lut: { src: "luts/warm.cube", intensity: 0.7 },
    });
    expect(JSON.parse(stringLut.get("data-color-grading")!)).toEqual({
      lut: "compositions/local.cube",
    });
    expect(untouched.get("xlink:href")).toBe("#grad");
    expect(untouched.get("data-color-grading")).toBe(JSON.stringify({ lut: "$sceneLut" }));
  });
});
