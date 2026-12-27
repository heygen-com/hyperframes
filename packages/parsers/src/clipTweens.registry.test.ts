import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseHTML } from "linkedom";
import { retimeClipTweensInScript } from "./gsapWriterAcorn.js";

const BLOCKS = new URL("../../../registry/blocks/", import.meta.url);
const films = readdirSync(BLOCKS, { recursive: true, encoding: "utf8" })
  .filter((path) => path.endsWith(".html"))
  .map((path) => ({ path, html: readFileSync(new URL(path, BLOCKS), "utf8") }))
  .filter(({ html }) => /gsap\.timeline/.test(html) && /data-start/.test(html));

/** Each clip of a film in a frame of its own, which is hidden from 0, shown with the clip and faded out after it. */
function* framedClips(html: string) {
  const count = parseHTML(html).document.querySelectorAll("[data-start][id]").length;
  for (let i = 0; i < count; i++) {
    const { document } = parseHTML(html);
    const clip = document.querySelectorAll("[data-start][id]")[i]!;
    const start = Math.round(Number(clip.getAttribute("data-start")) * 1000) / 1000;
    const frame = document.createElement("div");
    frame.id = "test-frame";
    clip.replaceWith(frame);
    frame.append(clip);
    const script = `const tl = gsap.timeline({ paused: true });
tl.set("#test-frame", { opacity: 0 }, 0);
tl.set("#test-frame", { opacity: 1 }, ${start});
tl.to("#test-frame", { opacity: 0, duration: 0.5 }, ${start + 2});`;
    if (!clip.matches("[data-composition-id]")) yield { script, document, id: clip.id, start };
  }
}

describe("a framed clip moved away and back, for every clip in the registry's blocks", () => {
  it("leaves the script as it was, through 0 as well", () => {
    let moves = 0;
    const changed: string[] = [];
    for (const { path, html } of films) {
      for (const { script, document, id, start } of framedClips(html)) {
        const move = (text: string, delta: number) =>
          retimeClipTweensInScript(
            text,
            [{ kind: "shift", targetSelector: `#${id}`, delta }],
            document,
          ).script;
        for (const delta of [3, -start]) {
          const away = move(script, delta);
          if (away !== script) moves++;
          const shown = Math.round((start + delta) * 1000) / 1000;
          expect(away).toContain(`tl.set("#test-frame", { opacity: 1 }, ${shown});`);
          if (move(away, -delta) !== script) changed.push(`${path} #${id} at ${start} by ${delta}`);
        }
      }
    }
    expect(changed).toEqual([]);
    expect(moves).toBeGreaterThan(100);
  });
});
