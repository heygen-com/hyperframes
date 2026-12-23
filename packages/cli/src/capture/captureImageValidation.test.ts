import {
  CODE_LOADING_ATTRS,
  COMPOSITION_ROOT_ATTRS,
  SOURCE_HOST_ATTRS,
} from "../../../core/src/compositionSource";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { parseFragment, serialize } from "parse5";
import { captureImageExtension, passiveInlineSvg } from "./captureImageValidation.js";

function svg(content: string): Buffer {
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">${content}</svg>`,
  );
}

describe("captured image validation", () => {
  it("validates embedded raster bytes and rejects false MIME claims", async () => {
    const png = await sharp({
      create: { width: 2, height: 2, channels: 4, background: "red" },
    })
      .png()
      .toBuffer();
    expect(
      await captureImageExtension(
        svg(`<image href="data:image/png;base64,${png.toString("base64")}"/>`),
      ),
    ).toBe(".svg");
    expect(
      await captureImageExtension(svg('<image href="data:image/png;base64,QUFBQUFBQUFB"/>')),
    ).toBeNull();
    expect(
      await captureImageExtension(
        svg(`<image href="data:image/jpeg;base64,${png.toString("base64")}"/>`),
      ),
    ).toBeNull();
  });

  it("limits the aggregate decoded pixel count of embedded rasters", async () => {
    const png = await sharp({
      create: { width: 5000, height: 5000, channels: 3, background: "red" },
    })
      .png()
      .toBuffer();
    const encoded = png.toString("base64");
    expect(
      await captureImageExtension(
        svg(
          `<image href="data:image/png;base64,${encoded}"/><image href="data:image/PNG;base64,${encoded}"/>`,
        ),
      ),
    ).toBeNull();
  });
  it("recognizes actual PNG bytes without needing a trusted URL or content type", async () => {
    const bytes = await sharp({
      create: { width: 2, height: 2, channels: 4, background: "red" },
    })
      .png()
      .toBuffer();
    expect(await captureImageExtension(bytes)).toBe(".png");
    expect(await captureImageExtension(bytes.subarray(0, 40))).toBeNull();
    expect(await captureImageExtension(Buffer.alloc(6000, 65))).toBeNull();
  });

  it("preserves theme CSS, custom properties, and local gradient references", async () => {
    const bytes = svg(
      '<style>:root{--paint:red} @media(prefers-color-scheme:dark){:root{--paint:white}} path{fill:var(--paint)}</style><defs><linearGradient id="g"><stop stop-color="red"/></linearGradient></defs><path d="M0 0h24v24z" fill="url(#g)"/>',
    );
    const original = Buffer.from(bytes);
    expect(await captureImageExtension(bytes)).toBe(".svg");
    expect(bytes).toEqual(original);
  });

  it("keeps a local reference written as href or xlink:href", async () => {
    const mark = '<defs><path id="mark" d="M0 0h24v24z"/></defs>';
    const xlink = '<g xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="#mark"/></g>';
    expect(await captureImageExtension(svg(`${mark}<use href="#mark"/>`))).toBe(".svg");
    expect(await captureImageExtension(svg(mark + xlink))).toBe(".svg");
  });

  it.each([
    "<script>alert(1)</script>",
    '<rect width="24" height="24" onload="alert(1)"/>',
    "<foreignObject><div>active HTML</div></foreignObject>",
    '<image href="https://private.example/image.png"/>',
    '<style>@import "https://private.example/style.css";</style>',
    "<style>path{fill:url(https://private.example/image.svg)}</style>",
    "<style>path{fill:u\\72l(https://private.example/image.svg)}</style>",
    '<set attributeName="href" to="https://private.example/image.svg"/>',
    '<g xmlns:xl="http://www.w3.org/1999/xlink"><image xl:href="https://private.example/image.png"/></g>',
    '<g xmlns:xl="http://www.w3.org/1999/xlink"><use xl:href="#mark"/></g>',
    '<image xmlns:m="urn:media" m:src="https://private.example/image.png"/>',
  ])("rejects active or externally loading SVG: %s", async (content) => {
    expect(await captureImageExtension(svg(content))).toBeNull();
  });
  const hiddenTags = {
    "a comment a page closes early": svg("<!----!><img src=x onerror=run()>--><path d='M0 0'/>"),
    "a character-data section under title": svg(
      "<title><![CDATA[<p><img src=x onerror=run()>]]></title>",
    ),
    "a character-data section under desc": svg(
      "<desc><![CDATA[<p><img src=x onerror=run()>]]></desc>",
    ),
    "content after the root": Buffer.concat([svg("<path d='M0 0'/>"), Buffer.from("<img src=x>")]),
    "a second root": Buffer.concat([svg("<path d='M0 0'/>"), svg("<path d='M0 0'/>")]),
  };

  for (const [name, bytes] of Object.entries(hiddenTags)) {
    it(`refuses a file whose page reading has more than its own drawing: ${name}`, async () => {
      const asPage = serialize(parseFragment(bytes.toString("utf8")));
      expect(asPage.includes("<img") || asPage.split("<svg").length > 2).toBe(true);
      expect(passiveInlineSvg(bytes.toString("utf8"))).toBe(false);
      expect(await captureImageExtension(bytes)).toBeNull();
    });
  }

  it.each([...new Set([...CODE_LOADING_ATTRS, ...SOURCE_HOST_ATTRS, ...COMPOSITION_ROOT_ATTRS])])(
    "refuses a drawing that carries the composition attribute %s, in any case and on any element",
    async (name) => {
      for (const spelling of [name, name.toUpperCase()]) {
        const inner = svg(`<g ${spelling}="assets/page.html"><path d="M0 0"/></g>`);
        const root = Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" ${spelling}="assets/page.html"><path d="M0 0"/></svg>`,
        );
        for (const file of [inner, root]) {
          expect(await captureImageExtension(file)).toBeNull();
          expect(passiveInlineSvg(file.toString("utf8"))).toBe(false);
        }
      }
    },
  );

  it("keeps a drawing with ordinary data attributes", async () => {
    const file = svg('<g data-name="Layer 1" data-hf-id="hf-1"><path d="M0 0"/></g>');
    expect(await captureImageExtension(file)).toBe(".svg");
    expect(passiveInlineSvg(file.toString("utf8"))).toBe(true);
  });

  it("keeps ordinary comments, a prolog and character data in a style sheet", async () => {
    const drawing =
      "<!-- Generator: a drawing tool 1.0 --><title>Mark &amp; name</title>" +
      "<style><![CDATA[path{fill:red}]]></style><path d='M0 0h24v24z'/>";
    const file = Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>\n<!-- exported -->\n${svg(drawing)}\n`,
    );
    expect(await captureImageExtension(file)).toBe(".svg");
    expect(passiveInlineSvg(svg(drawing).toString("utf8"))).toBe(true);
    expect(passiveInlineSvg(`<!-- exported -->${svg(drawing)}`)).toBe(false);
  });
});
