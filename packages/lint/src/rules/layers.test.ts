import { describe, expect, it } from "vitest";
import { lintHyperframeHtml } from "../hyperframeLinter.js";

const CODE = "three_d_layer_far_larger_than_stage";

function html(body: string, style = ""): string {
  return `<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080">
    ${body}
  </div>
  <style>${style}</style>
  <script>window.__timelines = window.__timelines || {}; window.__timelines["main"] = gsap.timeline({ paused: true });</script>
</body></html>`;
}

const floor = (w: number, h: number) =>
  `#floor{position:absolute;width:${w}px;height:${h}px;transform:translateZ(-1800px) rotateX(90deg)}`;

async function hits(source: string) {
  return (await lintHyperframeHtml(source)).findings.filter((f) => f.code === CODE);
}

describe("three_d_layer_far_larger_than_stage", () => {
  it("warns on an 11000x5200 rotateX floor in a 1920x1080 composition", async () => {
    const found = await hits(html('<div id="floor"></div>', floor(11000, 5200)));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "warning", selector: "#floor" });
    expect(found[0]!.message).toContain("11000x5200px");
    expect(found[0]!.message).toContain("28x the 1920x1080 stage");
  });

  it("is quiet for the same floor at stage size", async () => {
    expect(await hits(html('<div id="floor"></div>', floor(1920, 1080)))).toEqual([]);
  });

  it("is quiet for a large element without a 3D transform", async () => {
    const css = "#bg{width:11000px;height:5200px;transform:translateX(-50%) rotate(10deg)}";
    expect(await hits(html('<div id="bg"></div>', css))).toEqual([]);
  });

  it("warns on an inline style", async () => {
    const tag = '<div id="wall" style="width:9000px;height:9000px;transform:rotateY(40deg)"></div>';
    const found = await hits(html(tag));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ elementId: "wall" });
  });

  it("does not report a keyframe step as if it were an element", async () => {
    const css =
      "@keyframes grow{from{width:100px;height:100px;transform:rotateX(0deg)}" +
      "to{width:11000px;height:5200px;transform:rotateX(90deg)}}";
    expect(await hits(html('<div id="floor" style="animation:grow 2s"></div>', css))).toEqual([]);
  });
});

describe("tilted_element_cut_by_flat_sibling", () => {
  const cuts = async (source: string) =>
    (await lintHyperframeHtml(source)).findings.filter(
      (f) => f.code === "tilted_element_cut_by_flat_sibling",
    );
  const css = (changes: Record<string, string> = {}) =>
    Object.entries({
      ".group": "position:absolute;inset:0;transform-style:preserve-3d",
      ".wall": "position:absolute;inset:0;background:#0a0a0a",
      ".label": "position:absolute;left:100px;width:400px;transform:rotateY(12deg)",
      ...changes,
    })
      .map(([selector, body]) => `${selector}{${body}}`)
      .join("");
  const group =
    '<div class="group"><div class="wall"></div><div class="label" id="label">Sale</div></div>';

  it("names both elements when the label turns through the wall", async () => {
    const found = await cuts(html(group, css()));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ severity: "warning", elementId: "label" });
    expect(found[0]!.message).toContain(".wall");
  });

  it("sees a tilt that a tween makes", async () => {
    const page = html(group, css({ ".label": "position:absolute;left:100px" })).replace(
      "</script>",
      ' window.__timelines["main"].to("#label", { rotationX: 20, duration: 1 }, 0);</script>',
    );
    expect(await cuts(page)).toHaveLength(1);
    expect(await cuts(page.replace("rotationX: 20", "rotationX: 20, z: 200"))).toEqual([]);
  });

  it.each([
    [
      "the wall outside the group",
      '<div class="wall"></div><div class="group"><div class="label">Sale</div></div>',
      {},
    ],
    [
      "a label moved in front of the wall",
      group,
      { ".label": "transform:translateZ(200px) rotateY(12deg)" },
    ],
    [
      "a wall moved behind the label",
      group,
      { ".wall": "position:absolute;inset:0;background:#0a0a0a;transform:translateZ(-200px)" },
    ],
    ["the back of a flip card", group, { ".label": "transform:rotateY(180deg)" }],
    [
      "a see-through wall",
      group,
      { ".wall": "position:absolute;inset:0;background:rgba(0,0,0,.4)" },
    ],
    [
      "a wall that covers only a part",
      group,
      { ".wall": "position:absolute;width:40px;height:40px;background:#0a0a0a" },
    ],
    [
      "a group that clips, which makes it flat",
      group,
      { ".group": "transform-style:preserve-3d;overflow:hidden" },
    ],
    ["a group without shared depth", group, { ".group": "position:absolute;inset:0" }],
  ])("is quiet for %s", async (_, body, changes) => {
    expect(await cuts(html(body, css(changes)))).toEqual([]);
  });
});
