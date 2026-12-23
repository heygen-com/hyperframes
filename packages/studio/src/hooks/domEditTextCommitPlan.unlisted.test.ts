// @vitest-environment jsdom
import { setMarkupAround } from "@hyperframes/core/rich-text-sanitize";
import { patchElementInHtml } from "@hyperframes/studio-server/source-mutation";
import { describe, expect, it } from "vitest";
import {
  buildDefaultDomEditTextField,
  collectDomEditTextFields,
} from "../components/editor/domEditingLayers";
import type { DomEditTextField } from "../components/editor/domEditingTypes";
import { buildNextDomTextFields, planDomTextCommit } from "./domEditTextCommitPlan";

const UNLISTED = {
  "an em": '<em class="big" data-x="1">big</em>',
  "a b": "<b>big</b>",
  "an i": '<i style="opacity: 0.5">big</i>',
  "a superscript": "<sup>2</sup>",
  "a word in a word": '<b class="line"><i class="w" id="w">warm</i> and</b>',
  "a line break": '<br class="mobile">',
  "an empty icon": '<i class="icon"></i>',
  "a picture": '<img src="a.png" alt="">',
  "a drawing": '<svg viewBox="0 0 1 1"><path d="M0 0"></path></svg>',
  "a link": '<a href="https://example.com">link</a>',
  "a comment-like text": "<em>&lt;b&gt; &amp;</em>",
};
const LISTED = '<span class="hl" aria-label="colour" style="color: red">blue</span>';

type Change = (fields: DomEditTextField[]) => DomEditTextField[];
const CHANGES: Record<string, [Change, (line: string) => string]> = {
  "the loose text": [
    (fields) => buildNextDomTextFields(fields, "New ", fields[0]!.key),
    (line) => line.replace("Hello ", "New "),
  ],
  "the listed word": [
    (fields) => buildNextDomTextFields(fields, "green", fields.at(-2)!.key),
    (line) => line.replace(">blue<", ">green<"),
  ],
  "removing the loose text": [(fields) => fields.slice(1), (line) => line.replace("Hello ", "")],
  "removing the listed word": [
    (fields) => fields.filter((field) => field.value !== "blue"),
    (line) => line.replace(LISTED, ""),
  ],
};

const film = (line: string) =>
  `<!DOCTYPE html><html><head></head><body><h2 id="t">${line}</h2></body></html>`;
const lineIn = (html: string) =>
  /<h2[^>]*>([\s\S]*)<\/h2>/.exec(html)![1]!.replace(/ data-hf-id="[^"]*"/g, "");

const asWritten = (line: string) =>
  lineIn(
    patchElementInHtml(film(line), { id: "t" }, [
      { type: "attribute", property: "data-seen", value: "1" },
    ]).html,
  );

function commit(line: string, change: Change) {
  const numbered = patchElementInHtml(film(line), { id: "t" }, [
    { type: "attribute", property: "data-seen", value: "1" },
  ]).html;
  document.body.innerHTML = new DOMParser().parseFromString(numbered, "text/html").body.innerHTML;
  const element = document.getElementById("t")!;
  const fields = collectDomEditTextFields(element);
  const next = change(fields);
  const plan = planDomTextCommit(fields, next, next[0]?.value ?? "");
  setMarkupAround(element, plan.nextContent)();
  const saved = patchElementInHtml(numbered, { id: "t" }, plan.operations);
  return {
    file: lineIn(saved.html),
    words: element.textContent,
    children: element.children.length,
  };
}

describe("what the design panel does not list stays as it is", () => {
  const cases = Object.entries(UNLISTED).flatMap(([kind, markup]) =>
    Object.entries(CHANGES).map(([name, change]) => [name, kind, markup, ...change] as const),
  );

  it.each(cases)("%s beside %s", (_name, _kind, markup, change, expected) => {
    const line = `Hello ${markup} ${LISTED} world ${markup}`;
    const shown = document.createElement("h2");
    shown.innerHTML = expected(line);

    const { file, words, children } = commit(line, change);

    expect(file).toBe(expected(asWritten(line)));
    expect(words).toBe(shown.textContent);
    expect(children).toBe(shown.children.length);
  });

  it("puts an added layer between its neighbours and changes nothing else", () => {
    const line = `Hello <em>big</em> ${LISTED} <br>world`;
    const { file } = commit(line, (fields) => [
      ...fields.slice(0, 2),
      buildDefaultDomEditTextField(),
      ...fields.slice(2),
    ]);
    expect(file).toMatch(
      /^Hello <em>big<\/em> <span class="hl"[^>]*>blue<\/span><span[^>]*>New text<\/span> <br>world$/,
    );
  });

  it("puts a child back once, and only a child of this text", () => {
    const saved = patchElementInHtml(film("a <em>b</em>"), { id: "t" }, [
      {
        type: "rich-text",
        property: "",
        value:
          '<span data-hf-keep="0"></span><span data-hf-keep="0"></span><span data-hf-keep="9">x</span>c',
      },
    ]);
    expect(saved.html).not.toContain("data-hf-keep");
    expect(lineIn(saved.html)).toBe("<em>b</em>c");
  });
});
