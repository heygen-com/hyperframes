// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHTML } from "linkedom";
import { compileForRender } from "./htmlCompiler.js";

const FONT_RULE = `@font-face { font-family: "Brand"; src: url("https://fonts.example.com/brand.woff2"); }`;
const sheets = vi.hoisted(() => new Map<string, string>());
const requested = vi.hoisted(() => [] as string[]);

vi.mock("../utils/urlDownloader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/urlDownloader.js")>()),
  downloadToTemp: async (url: string) => {
    requested.push(url);
    throw new Error("offline test");
  },
  fetchPublicHttpsText: async (url: string) => {
    requested.push(url);
    const css = sheets.get(url);
    if (css === undefined) throw new Error("offline test");
    return css;
  },
}));

describe("compileForRender and the text of a remote font stylesheet link", () => {
  let projectDir: string;

  beforeEach(() => {
    requested.length = 0;
    sheets.clear();
    projectDir = mkdtempSync(join(tmpdir(), "hf-remote-font-links-"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 400 })),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(projectDir, { recursive: true, force: true });
  });

  async function compiled(head: string, body: string) {
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head>${head}</head>` +
        `<body><div id="root" data-composition-id="root" data-width="320" data-height="180" data-duration="1">` +
        `${body}</div></body></html>`,
    );
    const { html } = await compileForRender(
      projectDir,
      join(projectDir, "index.html"),
      join(projectDir, ".dl"),
    );
    return { html, document: parseHTML(html).document };
  }

  it("leaves link text inside a script, an attribute and a comment as written, and fetches none of them", async () => {
    const inScript = "https://in-script.example.com/a.css";
    const inAttribute = "https://in-attribute.example.com/b.css";
    const inComment = "https://in-comment.example.com/c.css";
    for (const url of [inScript, inAttribute, inComment]) sheets.set(url, FONT_RULE);
    const scriptLink = `<link rel="stylesheet" href="${inScript}">`;
    const attributeLink = `<link rel='stylesheet' href='${inAttribute}'>`;
    const commentLink = `<link rel="stylesheet" href="${inComment}">`;

    const { html, document } = await compiled(
      "",
      `<script>window.__shadowMarkup = \`${scriptLink}<p>shadow</p>\`;</script>` +
        `<iframe srcdoc="${attributeLink}<p>frame</p>"></iframe>` +
        `<!-- ${commentLink} -->`,
    );

    expect(requested).toEqual([]);
    const scripts = [...document.querySelectorAll("script")].map((s) => s.textContent ?? "");
    expect(scripts.some((text) => text.includes(scriptLink))).toBe(true);
    expect(document.querySelector("iframe")?.getAttribute("srcdoc")).toBe(
      `${attributeLink}<p>frame</p>`,
    );
    expect(html).toContain(`<!-- ${commentLink} -->`);
    expect(html).not.toContain("@font-face");
  });

  it("inlines a link whose attribute names are written in capitals", async () => {
    const linked = "https://fonts.example.com/capitals.css";
    sheets.set(linked, FONT_RULE);

    const { document } = await compiled(
      `<LINK REL="STYLESHEET" HREF="${linked}">`,
      `<h1 style="font-family: Brand">hello</h1>`,
    );

    expect(requested).toContain(linked);
    const styles = [...document.querySelectorAll("style")].map((s) => s.textContent ?? "");
    expect(styles.some((text) => text.includes('font-family: "Brand"'))).toBe(true);
  });

  it.each([
    "noscript",
    "iframe",
    "noembed",
    "noframes",
    "svg",
    "math",
    "template",
    "textarea",
    "xmp",
    "plaintext",
  ])("leaves a link written inside <%s> alone and does not fetch it", async (container) => {
    const inside = `https://inside-${container}.example.com/a.css`;
    sheets.set(inside, FONT_RULE);

    const { html } = await compiled(
      "",
      `<${container}><link rel="stylesheet" href="${inside}"></${container}>`,
    );

    expect(requested).toEqual([]);
    expect(html).toContain(`href="${inside}"`);
    expect(html).not.toContain("@font-face");
  });

  it.each(["preload", "icon", "alternate stylesheet"])(
    'leaves a link with rel="%s" alone and does not fetch it',
    async (rel) => {
      const other = "https://other.example.com/a.css";
      sheets.set(other, FONT_RULE);

      const { html } = await compiled(`<link rel="${rel}" as="style" href="${other}">`, "");

      expect(requested).toEqual([]);
      expect(html).not.toContain("@font-face");
    },
  );

  it("puts a linked sheet's font rules in a style element where the link was, whatever the rules hold", async () => {
    const linked = "https://fonts.example.com/brand.css";
    const oddText = '`${window.__fromSheet = 1}` " onload="window.__fromSheet = 1" --> \' </style';
    sheets.set(
      linked,
      `@font-face { font-family: "Brand"; src: url("x.woff2"); note: "${oddText}"; }`,
    );

    const { document } = await compiled(
      `<link rel="stylesheet" href="${linked}"><title>t</title>`,
      `<script>window.__marker = \`kept\`;</script><h1 style="font-family: Brand">hello</h1>`,
    );

    expect(requested).toContain(linked);
    expect(document.querySelector(`link[href="${linked}"]`)).toBeNull();
    const styles = [...document.querySelectorAll("style")].map((s) => s.textContent ?? "");
    const inlined = styles.filter((text) => text.includes("window.__fromSheet"));
    expect(inlined).toHaveLength(1);
    expect(inlined[0]).toContain("`${window.__fromSheet = 1}`");
    const outsideStyles = [...document.querySelectorAll("*")].filter(
      (el) =>
        el.tagName !== "STYLE" &&
        ([...el.attributes].some((a) => a.value.includes("__fromSheet")) ||
          (el.tagName === "SCRIPT" && (el.textContent ?? "").includes("__fromSheet"))),
    );
    expect(outsideStyles).toEqual([]);
    expect(document.querySelector("[onload]")).toBeNull();
  });
});
