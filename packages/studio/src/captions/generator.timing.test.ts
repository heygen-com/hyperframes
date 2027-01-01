// @vitest-environment happy-dom
import { runInNewContext } from "node:vm";
import gsap from "gsap";
import { expect, it } from "vitest";
import { generateCaptionHtml } from "./generator";
import { buildCaptionModel } from "./parser";

it.each([0.1, 0.2, 0.3, 1])(
  "shows a %s s caption at its midpoint and clears it on time",
  (duration) => {
    const model = buildCaptionModel([{ text: "Go", start: 2, end: 2 + duration }], {
      width: 540,
      height: 960,
      duration: 4,
    });
    const template = document.createElement("template");
    template.innerHTML = generateCaptionHtml(model);
    const content = template.content.querySelector("template")!.content;
    const script = content.querySelector("script")!.textContent ?? "";
    const timeline = gsap.timeline({ paused: true });
    document.body.append(content);
    try {
      runInNewContext(script, { document, window: {}, gsap: { timeline: () => timeline } });
      const group = document.querySelector(".caption-group")!;
      // Seeking straight to the middle can mask simultaneous fade-in and fade-out tweens.
      timeline.seek(2);
      timeline.seek(2 + duration / 2);
      expect(getComputedStyle(group).opacity).toBe("1");
      timeline.seek(2 + duration);
      expect(getComputedStyle(group).opacity).toBe("0");
    } finally {
      timeline.kill();
      document.body.replaceChildren();
    }
  },
);
