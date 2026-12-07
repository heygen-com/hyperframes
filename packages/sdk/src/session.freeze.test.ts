import { describe, expect, it } from "vitest";
import { openComposition } from "./index.js";

const HTML = `<div data-hf-id="hf-stage" data-hf-root data-width="540" data-height="960" data-duration="6">
<video id="a" data-hf-id="hf-a" class="clip" src="a.mp4" data-start="0" data-duration="4" data-track-index="0" data-media-start="0"></video>
<video id="b" data-hf-id="hf-b" class="clip" src="b.mp4" data-start="4" data-duration="2" data-track-index="0"></video>
<p id="t" data-hf-id="hf-t" data-start="3" data-duration="2" data-track-index="2">title</p>
</div>`;

const timing = (html: string, id: string) => {
  const tag = html.match(new RegExp(`<[a-z]+[^>]*\\bid="${id}"[^>]*>`))?.[0] ?? "";
  const read = (name: string) => tag.match(new RegExp(`${name}="([^"]*)"`))?.[1];
  return [read("data-start"), read("data-duration"), read("data-track-index")];
};

describe("freezeFrame", () => {
  it("holds a still of the moment, then plays on, pushing the rest of the clip's track right", async () => {
    const comp = await openComposition(HTML);
    expect(comp.freezeFrame("hf-a", 2, "a-at-2.jpg", 1)).not.toBeNull();
    const html = comp.serialize();
    expect(timing(html, "a")).toEqual(["0", "2", "0"]);
    expect(timing(html, "a-freeze")).toEqual(["2", "1", "0"]);
    expect(html).toMatch(
      /<img[^>]*id="a-freeze"[^>]*src="a-at-2.jpg"|<img[^>]*src="a-at-2.jpg"[^>]*id="a-freeze"/,
    );
    expect(html).toContain('data-timeline-label="Freeze"');
    expect(timing(html, "a-split")).toEqual(["3", "2", "0"]);
    expect(timing(html, "b")).toEqual(["5", "2", "0"]);
    expect(timing(html, "t")).toEqual(["3", "2", "2"]);
    expect(html).toContain('data-duration="7"');
    comp.dispose();
  });

  it("undoes as one step, back to the exact source", async () => {
    const comp = await openComposition(HTML);
    const before = comp.serialize();
    comp.freezeFrame("hf-a", 2, "a-at-2.jpg", 1);
    comp.undo();
    expect(comp.serialize()).toBe(before);
    comp.dispose();
  });

  it("refuses a moment outside the clip", async () => {
    const comp = await openComposition(HTML);
    expect(comp.freezeFrame("hf-a", 5, "x.jpg", 1)).toBeNull();
    comp.dispose();
  });

  it("refuses a linked clip through the split's own refusal", async () => {
    const comp = await openComposition(HTML.replace('id="a" ', 'id="a" data-link="L1" '));
    const can = comp.can({
      type: "freezeFrame",
      target: "hf-a",
      at: 2,
      imageSrc: "x.jpg",
      hold: 1,
    });
    expect(can.ok ? "" : can.message).toMatch(/linked/);
    comp.dispose();
  });
});
