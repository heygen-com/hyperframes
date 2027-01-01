import { expect, it } from "vitest";
import { compose } from "./compose.js";
import type { Json, JsonObject } from "./json.js";
import type { Effect } from "./library.js";
import { isNothing, mainMissing, mainOf, textNulled } from "./textNull.js";

// comment-drop's shape: its words are read by its script from DEFAULTS, none from a data-slot.
const commentDrop = {
  id: "comment-drop",
  name: "Comment drop",
  folder: "",
  meta: {
    duration_s: { min: 1, max: 4 },
    text_slots: ["keyword", "handle", "reply"],
    params: {
      keyword: { type: "string", default: "EDIT" },
      handle: { type: "string" },
      reply: { type: "string" },
    },
  },
  skill: "",
  template: `<!doctype html><html><head><style>#c{color:red}</style></head><body>
<div data-composition-id="main" data-width="1080" data-height="1920" data-duration="3">
<video data-footage-slot="main" src="clip.mp4" muted></video><div id="c2-handle"></div><div id="reply"></div><b data-slot="badge">TOP</b>
</div><script>const DEFAULTS = { keyword: "EDIT", handle: "your.handle", reply: "Sending you the link." };</script></body></html>`,
  slots: ["main"],
  needs: [],
  min: 1,
  usual: 2,
  max: 4,
} as unknown as Effect;
it("never shows null, the word null or undefined, nor the template's own words in its place", () => {
  const { params, slots } = textNulled(commentDrop, {
    params: {
      keyword: "EDIT",
      handle: null,
      reply: "null",
      reply_words: [
        { text: "I'll", t: 2.2 },
        { text: "undefined", t: 2.4 },
        { text: null, t: 2.6 },
      ],
    },
    slots: { keyword: "EDIT", handle: null, reply: "null" },
  });
  expect(params).toEqual({
    keyword: "EDIT",
    handle: "",
    reply: "",
    reply_words: [
      { text: "I'll", t: 2.2 },
      { text: "", t: 2.4 },
      { text: "", t: 2.6 },
    ],
  });
  expect(slots).toEqual({ keyword: "EDIT" });
  expect(JSON.stringify(params)).not.toMatch(/null|undefined|your\.handle|Sending you/);
});

it("empties a left-out word the template has none of its own for, in its element too", () => {
  const { params, slots } = textNulled(commentDrop, {
    params: { badge: null },
    slots: { badge: "null", reply: "Thanks" },
  });
  expect(params).toEqual({ badge: "" });
  expect(slots).toEqual({ badge: "", reply: "Thanks" });
  const page = compose(
    commentDrop,
    { path: "clip.mp4", seconds: 2, width: 1080, height: 1920, sourceIn: 0 },
    slots as Record<string, string>,
    params,
  ).html;
  expect(page).toContain('<b data-slot="badge"></b>');
  expect(page).not.toContain('"badge": null');
});

it("empties a left-out list the script walks as an empty list, never as text", () => {
  const stack = {
    ...commentDrop,
    meta: { text_slots: ["words"] },
    template: `<script>const DEFAULTS = { words: [{ text: "Oh", start: 0.2 }] };</script>`,
  } as unknown as Effect;
  expect(textNulled(stack, { params: { words: null }, slots: {} }).params).toEqual({ words: [] });
});

it("takes the effect out when its main words, its first text slot or the one it names, are left out", () => {
  const row = (params: JsonObject, slots: JsonObject = {}): Json => ({ params, slots });
  expect(mainOf(commentDrop)).toBe("keyword");
  expect(mainMissing(commentDrop, row({ keyword: null }), row({}))).toBe(true);
  expect(mainMissing(commentDrop, row({}, { keyword: "null" }), row({}))).toBe(true);
  expect(mainMissing(commentDrop, row({ keyword: "EDIT" }), row({ keyword: "" }))).toBe(true);
  expect(
    mainMissing(commentDrop, row({ keyword: "EDIT", handle: null }), row({ keyword: "EDIT" })),
  ).toBe(false);
  expect(mainMissing(commentDrop, row({ handle: "x" }), row({ handle: "x" }))).toBe(false);
  const named = { ...commentDrop, meta: { ...commentDrop.meta, main_text: "reply" } } as Effect;
  expect(mainMissing(named, row({ keyword: null, reply: "Thanks" }), row({}))).toBe(false);
  expect(isNothing(" Undefined ")).toBe(true);
  expect(isNothing("0")).toBe(false);
});
