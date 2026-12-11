import { describe, expect, it } from "vitest";
import { compose } from "./compose.js";
import { applied } from "./editFit.js";
import { livePage } from "./fit.js";
import { savedPage } from "./layout.js";
import type { Effect } from "./library.js";
import { Refused } from "./refused.js";

const WORDS = '  const words = "Sample title".split(" ");';
const BOX = "  const box = { in: 1, at: 2 };";

const PAGE = `<!doctype html>
<html><head><style>h1{ color:#fff }</style></head><body>
<div id="root" data-composition-id="main" data-width="1080" data-height="1920" data-duration="3">
<video data-footage-slot="main" src="clip.mp4" muted></video>
<h1 id="title">Sample title</h1>
</div>
<script>
${WORDS}
${BOX}
  const tl = gsap.timeline({ paused: true });
  tl.to("#title", { y: 40 + words.length + box.at, duration: 1 });
  window.__timelines = window.__timelines || {};
  window.__timelines.main = tl;
</script>
</body></html>`;

const clip = { path: "clip.mp4", seconds: 2, width: 1080, height: 1920, sourceIn: 0 };
const finish = (html: string) => livePage(html, "auto-main", "auto/main", []);

const effectOf = (template: string): Effect => ({
  id: "main",
  name: "Main",
  folder: "",
  meta: { duration_s: { min: 1, max: 4 } },
  skill: "",
  template,
  slots: ["main"],
  needs: [],
  min: 1,
  usual: 2,
  max: 4,
});

const saved = (old: string, now: string) => {
  const made = compose({ ...effectOf(PAGE), template: PAGE.replace(old, () => now) }, clip).html;
  return () => savedPage(made, effectOf(PAGE), clip, finish);
};

const after = (lines: string) => [BOX, `${BOX}\n${lines}`] as const;

describe("a pattern is judged where a browser reads one", () => {
  // Each is kept without the fix: acorn reads a pattern where a browser divides, so what sits between the slashes
  // runs in the browser and is never judged as script.
  it.each([
    ["after a local named of", ...after("  const of = 2\n  of\n  /(tl.play())/g;")],
    ["after a keyword read off ?.", ...after("  box?.in\n  /(tl.play())/g;")],
    [
      "with comments between",
      ...after("  const of = 2\n  of // note\n  /* more */ /(tl.play())/g;"),
    ],
    ["a new pattern whose text reads as a call", ...after("  const rule = /(tl.play())/;")],
    [
      "a pattern changed so its text reads a member",
      WORDS,
      '  const words = "Sample title".split(/tl.paused/);',
    ],
  ])("%s", (_name, old, now) => {
    expect(PAGE.split(old)).toHaveLength(2);
    expect(() => applied(PAGE, [{ old, new: now }])).toThrow(Refused);
    expect(saved(old, now)).toThrow(Refused);
  });

  it.each([
    ["a pattern handed to a call", WORDS, '  const words = "Sample title".split(/\\s+/);'],
    ["a pattern after =", ...after('  const spaces = /^\\s+$/.test(words[0] ?? "");')],
    [
      "a pattern after a keyword",
      ...after('  const blank = (() => {\n    return /^$/.test(words[0] ?? "");\n  })();'),
    ],
  ])("keeps %s", (_name, old, now) => {
    expect(PAGE.split(old)).toHaveLength(2);
    expect(applied(PAGE, [{ old, new: now }])).toContain(now);
    expect(saved(old, now)()).toContain(now.split("\n").at(-1));
  });
});
