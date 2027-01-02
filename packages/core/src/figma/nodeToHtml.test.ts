// @vitest-environment node
import { describe, expect, it } from "vitest";
import { nodeToHtml } from "./nodeToHtml";
import type { FigmaNodeDocument } from "./client";

const BOX = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });

const SOLID_BLUE = { type: "SOLID", color: { r: 0, g: 0.4, b: 1, a: 1 } };

function frame(children: FigmaNodeDocument[]): FigmaNodeDocument {
  return {
    id: "1:1",
    name: "Hero Card",
    type: "FRAME",
    absoluteBoundingBox: BOX(100, 200, 800, 600),
    fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 } }],
    children,
  };
}

describe("nodeToHtml", () => {
  it("renders the root frame at exact size with a stable id", () => {
    const out = nodeToHtml(frame([]), { resolved: [], unresolved: [] });
    expect(out.html).toContain('id="hero-card"');
    expect(out.html).toContain('data-figma-id="1:1"');
    expect(out.html).toContain("width: 800px");
    expect(out.html).toContain("height: 600px");
    expect(out.html).toContain("position: relative");
    expect(out.html).toContain("background-color: #FFFFFF");
  });

  it("absolutely positions children relative to the root frame", () => {
    const out = nodeToHtml(
      frame([
        {
          id: "1:2",
          name: "Badge",
          type: "RECTANGLE",
          absoluteBoundingBox: BOX(140, 260, 120, 40),
          fills: [SOLID_BLUE],
          cornerRadius: 8,
          opacity: 0.9,
        },
      ]),
      { resolved: [], unresolved: [] },
    );
    expect(out.html).toContain("left: 40px");
    expect(out.html).toContain("top: 60px");
    expect(out.html).toContain("width: 120px");
    expect(out.html).toContain("border-radius: 8px");
    expect(out.html).toContain("opacity: 0.9");
    expect(out.html).toContain("background-color: #0066FF");
  });

  it("keeps corners that have their own radius", () => {
    const corners = (over: Partial<FigmaNodeDocument>) =>
      nodeToHtml(
        frame([
          {
            id: "1:2",
            name: "Card Header",
            type: "RECTANGLE",
            absoluteBoundingBox: BOX(140, 260, 120, 40),
            fills: [SOLID_BLUE],
            ...over,
          },
        ]),
        { resolved: [], unresolved: [] },
      ).html;
    expect(corners({ rectangleCornerRadii: [24, 16, 0, 4.5] })).toContain(
      "border-radius: 24px 16px 0px 4.5px",
    );
    expect(corners({ cornerRadius: 8, rectangleCornerRadii: [8, 8, 8, 8] })).toContain(
      'border-radius: 8px"',
    );
    expect(corners({ rectangleCornerRadii: [0, 0, 0, 0] })).not.toContain("border-radius");
  });

  it("positions nested children relative to their PARENT, not the root", () => {
    const out = nodeToHtml(
      frame([
        {
          id: "1:2",
          name: "Group",
          type: "FRAME",
          absoluteBoundingBox: BOX(600, 400, 300, 200),
          children: [
            {
              id: "1:3",
              name: "Inner",
              type: "RECTANGLE",
              absoluteBoundingBox: BOX(620, 440, 100, 40),
              fills: [SOLID_BLUE],
            },
          ],
        },
      ]),
      { resolved: [], unresolved: [] },
    );
    // Group at canvas (600,400) inside root (100,200) → left 500, top 200.
    expect(out.html).toContain("left: 500px");
    expect(out.html).toContain("top: 200px");
    // Inner at canvas (620,440) inside Group (600,400) → left 20, top 40 —
    // NOT root-relative 520/240, which double-offsets when CSS resolves
    // absolute position against the positioned parent.
    expect(out.html).toContain("left: 20px");
    expect(out.html).toContain("top: 40px");
    expect(out.html).not.toContain("left: 520px");
  });

  it("prefixes digit-leading slugs so ids stay CSS-selector-safe", () => {
    const out = nodeToHtml(
      frame([
        {
          id: "1:2",
          name: "3D Object - Headphones",
          type: "RECTANGLE",
          absoluteBoundingBox: BOX(120, 220, 100, 40),
          fills: [SOLID_BLUE],
        },
      ]),
      { resolved: [], unresolved: [] },
    );
    // "#3d-object-headphones" would throw in querySelector/GSAP targeting
    expect(out.html).toContain('id="n3d-object-headphones"');
    expect(out.html).not.toContain('id="3d-object-headphones"');
  });

  it("emits text-box-trim for vertically trimmed text (box height < line-height)", () => {
    const out = nodeToHtml(
      frame([
        {
          id: "1:2",
          name: "Headline",
          type: "TEXT",
          absoluteBoundingBox: BOX(140, 260, 304, 51),
          fills: [SOLID_BLUE],
          characters: "Unlocked",
          style: { fontFamily: "Inter", fontWeight: 700, fontSize: 70, lineHeightPx: 66.5 },
        },
      ]),
      { resolved: [], unresolved: [] },
    );
    // figma's trimmed bounds (51px box for a 66.5px line) place cap height at
    // the box top; browsers overflow the glyphs below without text-box-trim
    expect(out.html).toContain("text-box-trim: trim-both");
    expect(out.html).toContain("text-box-edge: cap alphabetic");
  });

  it("does not trim text whose box matches its line-height", () => {
    const out = nodeToHtml(
      frame([
        {
          id: "1:2",
          name: "Body",
          type: "TEXT",
          absoluteBoundingBox: BOX(140, 260, 304, 39),
          fills: [SOLID_BLUE],
          characters: "Subtitle",
          style: { fontFamily: "Inter", fontWeight: 400, fontSize: 32, lineHeightPx: 38.4 },
        },
      ]),
      { resolved: [], unresolved: [] },
    );
    expect(out.html).not.toContain("text-box-trim");
  });

  it("emits var() with literal fallback for resolved bindings", () => {
    const out = nodeToHtml(
      frame([
        {
          id: "1:2",
          name: "Badge",
          type: "RECTANGLE",
          absoluteBoundingBox: BOX(100, 200, 10, 10),
          fills: [SOLID_BLUE],
        },
      ]),
      {
        resolved: [
          {
            nodeId: "1:2",
            property: "fills",
            figmaId: "VariableID:1:1",
            compositionVariableId: "figma:Blue/500",
          },
        ],
        unresolved: [],
      },
    );
    expect(out.html).toContain("background-color: var(--figma-blue-500, #0066FF)");
  });

  it("bakes literals and flags unresolved bindings — never a dangling var()", () => {
    const out = nodeToHtml(
      frame([
        {
          id: "1:2",
          name: "Badge",
          type: "RECTANGLE",
          absoluteBoundingBox: BOX(100, 200, 10, 10),
          fills: [SOLID_BLUE],
        },
      ]),
      {
        resolved: [],
        unresolved: [{ nodeId: "1:2", property: "fills", figmaId: "VariableID:9:9" }],
      },
    );
    expect(out.html).toContain("background-color: #0066FF");
    expect(out.html).not.toContain("var(");
    expect(out.html).toContain('data-figma-unresolved="fills"');
  });

  it("renders text with font styles and escaped content", () => {
    const out = nodeToHtml(
      frame([
        {
          id: "1:3",
          name: "Title",
          type: "TEXT",
          absoluteBoundingBox: BOX(100, 200, 300, 50),
          characters: "Ship <fast> & true",
          style: {
            fontFamily: "Inter",
            fontWeight: 700,
            fontSize: 32,
            lineHeightPx: 40,
            letterSpacing: -0.5,
          },
          fills: [{ type: "SOLID", color: { r: 0, g: 0, b: 0, a: 1 } }],
        },
      ]),
      { resolved: [], unresolved: [] },
    );
    expect(out.html).toContain("Ship &lt;fast&gt; &amp; true");
    expect(out.html).toContain("font-family: 'Inter'");
    expect(out.html).toContain("font-weight: 700");
    expect(out.html).toContain("font-size: 32px");
    expect(out.html).toContain("line-height: 40px");
    expect(out.html).toContain("color: #000000");
  });

  it("routes vectors to the rasterize list with an img placeholder", () => {
    const out = nodeToHtml(
      frame([
        {
          id: "1:4",
          name: "Logo Mark",
          type: "VECTOR",
          absoluteBoundingBox: BOX(120, 220, 64, 64),
        },
      ]),
      { resolved: [], unresolved: [] },
    );
    expect(out.rasterize).toEqual([{ nodeId: "1:4", name: "Logo Mark", slug: "logo-mark" }]);
    expect(out.html).toContain('data-figma-rasterize="1:4"');
    expect(out.html).toContain("<img");
  });

  it("routes IMAGE fills to the rasterize list regardless of node.type", () => {
    const out = nodeToHtml(
      frame([
        {
          id: "1:8",
          name: "Sneaker Photo",
          type: "RECTANGLE",
          absoluteBoundingBox: BOX(120, 220, 200, 200),
          fills: [{ type: "IMAGE", imageRef: "abc123" }],
        },
      ]),
      { resolved: [], unresolved: [] },
    );
    expect(out.rasterize).toEqual([
      { nodeId: "1:8", name: "Sneaker Photo", slug: "sneaker-photo" },
    ]);
    expect(out.html).toContain('data-figma-rasterize="1:8"');
    expect(out.html).toContain("<img");
  });

  it("does not double-paint a rasterized node's own fill/corner-radius onto its img", () => {
    const out = nodeToHtml(
      frame([
        {
          id: "1:9",
          name: "Blob",
          type: "VECTOR",
          absoluteBoundingBox: BOX(120, 220, 64, 64),
          fills: [SOLID_BLUE],
          cornerRadius: 12,
          opacity: 0.5,
        },
      ]),
      { resolved: [], unresolved: [] },
    );
    expect(out.html).not.toContain("background-color: #0066FF");
    expect(out.html).not.toContain("border-radius: 12px");
    // opacity is compositing, not shape — still applies on top of the export
    expect(out.html).toContain("opacity: 0.5");
  });

  it("skips invisible nodes and invisible fills (respects visible:false)", () => {
    const out = nodeToHtml(
      frame([
        {
          id: "1:5",
          name: "Hidden",
          type: "RECTANGLE",
          visible: false,
          absoluteBoundingBox: BOX(0, 0, 5, 5),
          fills: [SOLID_BLUE],
        },
        {
          id: "1:6",
          name: "NoFill",
          type: "RECTANGLE",
          absoluteBoundingBox: BOX(100, 200, 5, 5),
          fills: [{ ...SOLID_BLUE, visible: false }],
        },
      ]),
      { resolved: [], unresolved: [] },
    );
    expect(out.html).not.toContain("1:5");
    expect(out.html).toContain('data-figma-id="1:6"');
    expect(out.html).not.toContain("background-color: #0066FF");
  });

  it("maps linear gradients and drop shadows", () => {
    const out = nodeToHtml(
      frame([
        {
          id: "1:7",
          name: "Grad",
          type: "RECTANGLE",
          absoluteBoundingBox: BOX(100, 200, 10, 10),
          fills: [
            {
              type: "GRADIENT_LINEAR",
              gradientStops: [
                { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
                { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
              ],
            },
          ],
          effects: [
            {
              type: "DROP_SHADOW",
              color: { r: 0, g: 0, b: 0, a: 0.25 },
              offset: { x: 0, y: 4 },
              radius: 12,
            },
          ],
        },
      ]),
      { resolved: [], unresolved: [] },
    );
    expect(out.html).toContain("linear-gradient(180deg, #FF0000 0%, #0000FF 100%)");
    expect(out.html).toContain("box-shadow: 0px 4px 12px rgba(0, 0, 0, 0.25)");
  });
});

describe("nodeToHtml paint opacity and shadows", () => {
  const BLACK = { r: 0, g: 0, b: 0, a: 1 };
  const shape = (over: Partial<FigmaNodeDocument>): FigmaNodeDocument => ({
    id: "3:1",
    name: "Scrim",
    type: "RECTANGLE",
    absoluteBoundingBox: BOX(0, 0, 10, 10),
    ...over,
  });

  it("keeps a photo under a translucent fill in one exported image", () => {
    const tint = { type: "SOLID", opacity: 0.5, color: BLACK };
    const photo = { type: "IMAGE", imageRef: "photo" };
    const node = shape({ fills: [tint, photo] });
    const { html, rasterize } = nodeToHtml(frame([node]), { resolved: [], unresolved: [] });

    expect(rasterize).toEqual([{ nodeId: "3:1", name: "Scrim", slug: "scrim" }]);
    expect(html).toContain('<img id="scrim" data-figma-id="3:1" data-figma-rasterize="3:1"');
    expect(html).not.toContain("background-color: rgba(0, 0, 0, 0.5)");
  });

  it.each([{ visible: false }, { opacity: 0 }])(
    "keeps the solid fill editable when the photo is hidden by %j",
    (hidden) => {
      const photo = { type: "IMAGE", imageRef: "photo", ...hidden };
      const node = shape({ fills: [SOLID_BLUE, photo] });
      const { html, rasterize } = nodeToHtml(frame([node]), { resolved: [], unresolved: [] });

      expect(rasterize).toEqual([]);
      expect(html).toContain('<div id="scrim"');
      expect(html).toContain("background-color: #0066FF");
    },
  );

  it("keeps a bound solid editable after a disabled photo", () => {
    const node = shape({ fills: [{ type: "IMAGE", visible: false }, SOLID_BLUE] });
    const { html, rasterize } = nodeToHtml(frame([node]), {
      resolved: [
        {
          nodeId: "3:1",
          property: "fills",
          figmaId: "VariableID:1:1",
          compositionVariableId: "figma:Blue/500",
        },
      ],
      unresolved: [],
    });

    expect(rasterize).toEqual([]);
    expect(html).toContain("background-color: var(--figma-blue-500, #0066FF)");
  });

  it("still exports a stack led by an enabled transparent image", () => {
    const photo = { type: "IMAGE", imageRef: "photo", opacity: 0 };
    const tint = { type: "SOLID", opacity: 0.5, color: BLACK };
    const node = shape({ fills: [photo, tint, SOLID_BLUE] });
    const { rasterize } = nodeToHtml(frame([node]), { resolved: [], unresolved: [] });

    expect(rasterize).toEqual([{ nodeId: "3:1", name: "Scrim", slug: "scrim" }]);
  });

  it("keeps the opacity of a solid paint", () => {
    const node = shape({ fills: [{ type: "SOLID", opacity: 0.5, color: BLACK }] });
    const { html } = nodeToHtml(frame([node]), { resolved: [], unresolved: [] });
    expect(html).toContain("background-color: rgba(0, 0, 0, 0.5)");
  });

  it("multiplies a gradient paint's opacity into each stop", () => {
    const gradientStops = [
      { color: BLACK, position: 0 },
      { color: { ...BLACK, a: 0.5 }, position: 1 },
    ];
    const node = shape({ fills: [{ type: "GRADIENT_LINEAR", opacity: 0.4, gradientStops }] });
    const { html } = nodeToHtml(frame([node]), { resolved: [], unresolved: [] });
    expect(html).toContain(
      "linear-gradient(180deg, rgba(0, 0, 0, 0.4) 0%, rgba(0, 0, 0, 0.2) 100%)",
    );
  });

  it("bakes and flags a token-bound paint that is translucent", () => {
    const node = shape({ fills: [{ type: "SOLID", opacity: 0.1, color: BLACK }] });
    const { html } = nodeToHtml(frame([node]), {
      resolved: [
        { nodeId: "3:1", property: "fills", figmaId: "V:1", compositionVariableId: "figma:Ink" },
      ],
      unresolved: [],
    });
    expect(html).toContain("background-color: rgba(0, 0, 0, 0.1)");
    expect(html).toContain('data-figma-unresolved="fills"');
    expect(html).not.toContain("var(");
  });

  const shadow = (y: number, radius: number) => ({
    type: "DROP_SHADOW",
    color: { ...BLACK, a: 0.25 },
    offset: { x: 0, y },
    radius,
  });

  it("draws every stacked drop shadow in one declaration", () => {
    const node = shape({
      effects: [shadow(1, 2), { ...shadow(9, 9), visible: false }, shadow(8, 24)],
    });
    const { html } = nodeToHtml(frame([node]), { resolved: [], unresolved: [] });
    expect(html).toContain(
      "box-shadow: 0px 1px 2px rgba(0, 0, 0, 0.25), 0px 8px 24px rgba(0, 0, 0, 0.25)",
    );
    expect(html.match(/box-shadow/g)).toHaveLength(1);
  });

  const card = { type: "FRAME", fills: [SOLID_BLUE], clipsContent: true };
  it.each<[string, Partial<FigmaNodeDocument>, string]>([
    ["a rectangle", {}, "box-shadow: 0px 10px 15px -3px rgba"],
    ["a filled frame that clips", card, "box-shadow: 0px 10px 15px -3px rgba"],
    [
      "no frame that shows overflow",
      { ...card, clipsContent: false },
      "box-shadow: 0px 10px 15px rgba",
    ],
    ["no frame without a fill", { ...card, fills: [] }, "box-shadow: 0px 10px 15px rgba"],
    ["no text", { type: "TEXT", characters: "Hi" }, "text-shadow: 0px 10px 15px rgba"],
  ])("draws a shadow's spread on %s, as figma does", (_layer, over, expected) => {
    const node = shape({ effects: [{ ...shadow(10, 15), spread: -3 }], ...over });
    const { html } = nodeToHtml(frame([node]), { resolved: [], unresolved: [] });
    expect(html).toContain(expected);
  });

  it("puts a text layer's shadow on its letters", () => {
    const node = shape({ type: "TEXT", characters: "Hi", effects: [shadow(2, 4)] });
    const { html } = nodeToHtml(frame([node]), { resolved: [], unresolved: [] });
    expect(html).toContain("text-shadow: 0px 2px 4px rgba(0, 0, 0, 0.25)");
    expect(html).not.toContain("box-shadow");
  });
});

describe("nodeToHtml text layout", () => {
  const textStyle = (characters: string, style: Record<string, unknown>): string => {
    const text: FigmaNodeDocument = {
      id: "4:1",
      name: "Headline",
      type: "TEXT",
      absoluteBoundingBox: BOX(100, 200, 400, 120),
      characters,
      style: { fontSize: 40, lineHeightPx: 48, ...style },
    };
    const { html } = nodeToHtml(frame([text]), { resolved: [], unresolved: [] });
    return html.slice(html.indexOf('id="headline"'));
  };

  it("keeps the line breaks and repeated spaces typed in figma", () => {
    const html = textStyle("Ship it\nin  one afternoon", {});
    expect(html).toContain("white-space: pre-wrap");
    expect(html).toContain(">Ship it\nin  one afternoon</div>");
  });

  it("turns a Shift+Enter break into a line break", () => {
    expect(textStyle("Ship it\u2028today", {})).toContain(">Ship it\ntoday</div>");
  });

  it.each([
    ["LEFT", "left"],
    ["CENTER", "center"],
    ["RIGHT", "right"],
    ["JUSTIFIED", "justify"],
  ])("aligns %s text to %s", (textAlignHorizontal, css) => {
    expect(textStyle("Ship it", { textAlignHorizontal })).toContain(`text-align: ${css}`);
  });

  it.each([
    ["CENTER", "center"],
    ["BOTTOM", "end"],
  ])("places %s text at the %s of a taller box", (textAlignVertical, css) => {
    expect(textStyle("Ship it", { textAlignVertical })).toContain(`align-content: ${css}`);
  });

  it("leaves TOP text at the top of its box", () => {
    expect(textStyle("Ship it", { textAlignVertical: "TOP" })).not.toContain("align-content");
  });

  it("ignores an alignment figma does not document", () => {
    const html = textStyle("Ship it", { textAlignHorizontal: "center; color: red" });
    expect(html).not.toContain("text-align");
    expect(html).not.toContain("color: red");
  });
});

describe("nodeToHtml review fixes", () => {
  it("routes TEXT color through the binding-aware path (var() when resolved)", () => {
    const text: FigmaNodeDocument = {
      id: "2:1",
      name: "Title",
      type: "TEXT",
      absoluteBoundingBox: BOX(0, 0, 100, 20),
      fills: [SOLID_BLUE],
      characters: "Hi",
    };
    const { html } = nodeToHtml(frame([text]), {
      resolved: [
        { nodeId: "2:1", property: "fills", figmaId: "V:1", compositionVariableId: "figma:Ink" },
      ],
      unresolved: [],
    });
    expect(html).toContain("color: var(--figma-ink,");
  });

  it("renders ELLIPSE with border-radius 50%", () => {
    const ellipse: FigmaNodeDocument = {
      id: "2:2",
      name: "Dot",
      type: "ELLIPSE",
      absoluteBoundingBox: BOX(0, 0, 10, 10),
      fills: [SOLID_BLUE],
    };
    const { html } = nodeToHtml(frame([ellipse]), { resolved: [], unresolved: [] });
    expect(html).toContain("border-radius: 50%");
  });

  it("emits overflow hidden for clipsContent frames", () => {
    const clipped = { ...frame([]), clipsContent: true };
    const { html } = nodeToHtml(clipped, { resolved: [], unresolved: [] });
    expect(html).toContain("overflow: hidden");
  });

  it("neutralizes a hostile fontFamily instead of breaking out of the style attribute", () => {
    const text: FigmaNodeDocument = {
      id: "2:3",
      name: "Evil",
      type: "TEXT",
      absoluteBoundingBox: BOX(0, 0, 100, 20),
      style: { fontFamily: `Mal"; onerror="alert(1)` },
      characters: "x",
    };
    const { html } = nodeToHtml(frame([text]), { resolved: [], unresolved: [] });
    expect(html).not.toContain('onerror="');
    expect(html).not.toMatch(/style="[^"]*" onerror/);
  });
});

describe("nodeToHtml strokes", () => {
  const NONE = { resolved: [], unresolved: [] };
  const BLUE = "#0066FF";
  const stroked = (over: Partial<FigmaNodeDocument>): FigmaNodeDocument => ({
    id: "4:1",
    name: "Button",
    type: "RECTANGLE",
    absoluteBoundingBox: BOX(0, 0, 200, 60),
    strokes: [SOLID_BLUE],
    strokeWeight: 2,
    strokeAlign: "INSIDE",
    ...over,
  });
  const styleOf = (over: Partial<FigmaNodeDocument>) =>
    nodeToHtml(stroked(over), NONE).html.match(/style="([^"]*)"/)?.[1];

  it.each([
    ["INSIDE", `outline: 2px solid ${BLUE}; outline-offset: -2px`],
    ["CENTER", `outline: 2px solid ${BLUE}; outline-offset: -1px`],
    ["OUTSIDE", `outline: 2px solid ${BLUE}`],
  ])("draws a stroke aligned %s without moving the layout", (strokeAlign, css) => {
    const style = styleOf({ strokeAlign });
    expect(style?.endsWith(css)).toBe(true);
    expect(style).not.toContain("border:");
  });

  it("keeps a stroke dashed and its paint translucent", () => {
    const strokes = [{ ...SOLID_BLUE, opacity: 0.5 }];
    expect(styleOf({ strokes, strokeDashes: [4, 4] })).toContain(
      "outline: 2px dashed rgba(0, 102, 255, 0.5)",
    );
  });

  it("draws only the stroked sides, together with the drop shadow", () => {
    const style = styleOf({
      individualStrokeWeights: { top: 0, right: 0, bottom: 1, left: 3 },
      effects: [
        {
          type: "DROP_SHADOW",
          color: { r: 0, g: 0, b: 0, a: 1 },
          offset: { x: 0, y: 4 },
          radius: 8,
        },
      ],
    });
    expect(style).toContain(
      `box-shadow: inset 0px -1px 0px ${BLUE}, inset 3px 0px 0px ${BLUE}, 0px 4px 8px #000000`,
    );
    expect(style).not.toContain("outline");
  });

  it.each([
    { strokes: [] },
    { strokes: [{ ...SOLID_BLUE, visible: false }] },
    { strokeWeight: 0 },
    { type: "TEXT", characters: "Hi" },
    { type: "VECTOR" },
  ])("adds no stroke for %j", (over) => {
    expect(styleOf(over)).not.toMatch(/outline|box-shadow/);
  });

  it("keeps a token-bound stroke linked, and flags one it has to bake", () => {
    const bindings = {
      resolved: [
        { nodeId: "4:1", property: "strokes", figmaId: "V:1", compositionVariableId: "figma:Line" },
      ],
      unresolved: [],
    };
    expect(nodeToHtml(stroked({}), bindings).html).toContain(
      `outline: 2px solid var(--figma-line, ${BLUE})`,
    );
    const baked = nodeToHtml(stroked({ strokes: [{ ...SOLID_BLUE, opacity: 0.5 }] }), bindings);
    expect(baked.html).toContain('data-figma-unresolved="strokes"');
    expect(baked.html).not.toContain("var(");
  });

  const card = (over: Partial<FigmaNodeDocument>) =>
    nodeToHtml(
      stroked({
        type: "FRAME",
        name: "Card",
        clipsContent: true,
        cornerRadius: 8,
        children: [
          {
            id: "4:2",
            name: "Photo",
            type: "RECTANGLE",
            absoluteBoundingBox: BOX(0, 0, 200, 60),
          },
        ],
        ...over,
      }),
      NONE,
    ).html;
  const OVERLAY = "position: absolute; inset: 0; border-radius: inherit; pointer-events: none";

  it.each([
    [{ strokeAlign: "INSIDE" }, undefined, `outline: 2px solid ${BLUE}; outline-offset: -2px`],
    [
      { strokeAlign: "CENTER" },
      `outline: 2px solid ${BLUE}; outline-offset: -1px`,
      `outline: 2px solid ${BLUE}; outline-offset: -1px`,
    ],
    [
      { strokeAlign: "CENTER", strokes: [{ ...SOLID_BLUE, opacity: 0.5 }] },
      "outline: 1px solid rgba(0, 102, 255, 0.5)",
      "outline: 2px solid rgba(0, 102, 255, 0.5); outline-offset: -1px",
    ],
    [{ strokeAlign: "OUTSIDE" }, `outline: 2px solid ${BLUE}`, undefined],
    [
      {
        strokeAlign: "CENTER",
        individualStrokeWeights: { top: 0, right: 0, bottom: 2, left: 0 },
      },
      `box-shadow: 0px 1px 0px ${BLUE}`,
      `box-shadow: inset 0px -1px 0px ${BLUE}`,
    ],
  ])("draws the stroke of a clipping frame over its children for %j", (over, own, overlay) => {
    const html = card(over);
    const frameStyle = html.match(/style="([^"]*)"/)?.[1];
    expect(frameStyle?.match(/(?:outline|box-shadow).*/)?.[0]).toBe(own);
    const last = html.match(
      /id="photo".*\n<div data-figma-stroke="" style="([^"]*)"><\/div>\n<\/div>$/,
    );
    expect(last?.[1]).toBe(overlay && `${OVERLAY}; ${overlay}`);
  });

  it.each([{ clipsContent: false }, { children: [] }, { strokes: [] }])(
    "adds no layer over the children for %j",
    (over) => {
      expect(card(over)).not.toContain("data-figma-stroke");
    },
  );
});
