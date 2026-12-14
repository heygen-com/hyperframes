import { describe, expect, it } from "vitest";
import { openComposition } from "./session.js";

const BOX = '[data-hf-id=\\"hf-box\\"]';
const page = (script: string) => `
<div data-hf-id="hf-stage" data-hf-root style="width: 1280px; height: 720px">
  <div data-hf-id="hf-box"></div>
  <script>var tl = gsap.timeline({ paused: true });
${script}
window.__timelines["t"] = tl;</script>
</div>`;

describe("ids of tweens a helper called twice makes", () => {
  it.each([
    [
      "a parameter position",
      `function show(p) { tl.to("${BOX}", { x: 100 }, p); }\nshow(1);\nshow(2);`,
    ],
    [
      "a literal position beside a plain tween",
      `function show() { tl.to("${BOX}", { x: 100 }, 2); }\nshow();\nshow();\ntl.to("${BOX}", { x: 100 }, 2);`,
    ],
  ])(
    "lists the editor's ids and refuses every edit of the shared call (%s)",
    async (_label, script) => {
      const comp = await openComposition(page(script));
      const ids = comp.getElement("hf-box")?.animationIds ?? [];
      expect(ids.length).toBeGreaterThanOrEqual(2);
      expect(comp.getAllAnimationIds()).toEqual(new Set(ids));
      for (const id of ids) expect(id.includes("\u0000") || id.includes("__raw:")).toBe(false);
      for (const id of ids.slice(0, 2)) {
        const r = comp.can({ type: "setGsapTween", animationId: id, properties: { duration: 7 } });
        expect(r).toMatchObject({ ok: false, code: "E_TARGET_SHARED" });
      }
    },
  );

  it("refuses the shared call's own write id, plain or private", async () => {
    const comp = await openComposition(
      page(`function show(p) { tl.to("${BOX}", { x: 100 }, p); }\nshow(1);\nshow(2);`),
    );
    const writeId = '[data-hf-id="hf-box"]-to-__raw:p-position';
    for (const id of [writeId, `\u0000${writeId}`]) {
      const r = comp.can({ type: "setGsapTween", animationId: id, properties: { duration: 7 } });
      expect(r.ok).toBe(false);
    }
  });
});
