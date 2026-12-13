import { describe, expect, it } from "vitest";
import { type Action, actionOf } from "./effectLoop.js";
import type { Json } from "./json.js";
import { Refused } from "./refused.js";

const edit = { old: "<h1>Hi</h1>", new: "<h1>Hello</h1>" };

describe("actionOf", () => {
  const table: [string, Json, Action][] = [
    ["a captions-only answer is done", { captions: "low" }, { done: true, captions: "low" }],
    ["skip true", { skip: true }, { skip: "skipped" }],
    ["skip with a reason", { skip: "why" }, { skip: "why" }],
    ["a bare list of edits", [edit], { apply: { params: null, edits: [edit] } }],
    ["edits", { edits: [edit] }, { apply: { params: null, edits: [edit] } }],
    [
      "params",
      { params: { "--ink": "#fff" } },
      { apply: { params: { "--ink": "#fff" }, edits: [] } },
    ],
    ["an empty look", { look: [] }, { look: [] }],
    ["done", { done: true }, { done: true }],
    ["empty edits alone are done", { edits: [] }, { done: true }],
    ["empty params alone are done", { params: {} }, { done: true }],
    ["a look sent with empty params", { params: {}, look: [2] }, { look: [2] }],
    ["an action naming look", { action: "look", look: [1] }, { look: [1] }],
  ];
  it.each(table)("%s", (_name, given, expected) => {
    expect(actionOf(given)).toEqual(expected);
  });

  it("refuses an action that names itself instead of recursing forever", () => {
    expect(() => actionOf({ action: "action" })).toThrow(Refused);
  });
});
