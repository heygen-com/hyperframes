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
  "a comment": "<!-- note: <b> -->",
  "a script": "<script>let a = 1;</script>",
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

function commit(line: string, change: Change, live: (element: HTMLElement) => void = () => {}) {
  const numbered = patchElementInHtml(film(line), { id: "t" }, [
    { type: "attribute", property: "data-seen", value: "1" },
  ]).html;
  document.body.innerHTML = new DOMParser().parseFromString(numbered, "text/html").body.innerHTML;
  const element = document.getElementById("t")!;
  live(element);
  const fields = collectDomEditTextFields(element);
  const next = change(fields);
  const plan = planDomTextCommit(fields, next, next[0]?.value ?? "");
  setMarkupAround(element, plan.change)?.();
  const saved = patchElementInHtml(numbered, { id: "t" }, plan.operations);
  return {
    html: lineIn(saved.html),
    matched: saved.matched,
    file: lineIn(saved.html),
    words: element.textContent,
    sealed: plan.nextContent,
    preview: lineIn(`<h2>${element.innerHTML}</h2>`),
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

  const splitIntoWords = (element: HTMLElement) => {
    const words = element.textContent!.split(" ").map((word) => {
      const span = document.createElement("span");
      span.className = "w";
      span.textContent = word;
      return span;
    });
    element.replaceChildren(...words.flatMap((span, at) => (at ? [" ", span] : [span])));
  };
  const words = (html: string) =>
    new DOMParser().parseFromString(html, "text/html").body.textContent!.trim();

  it("keeps the words of a line a script split", () => {
    const { file } = commit("Hello big world", (fields) => fields.slice(1), splitIntoWords);
    expect(words(file)).toBe("big world");
  });

  it("keeps every word when a layer is added to a line a script split", () => {
    const added = (fields: DomEditTextField[]) => [...fields, buildDefaultDomEditTextField()];
    const { file } = commit("Hello <em>big</em> world", added, splitIntoWords);
    expect(words(file)).toBe("Hello big worldNew text");
  });

  it("moves nothing when a script put its own element in front", () => {
    const cursor = (element: HTMLElement) =>
      element.insertAdjacentHTML(
        "afterbegin",
        '<i class="cursor"></i><span class="cursor"></span>',
      );
    const line = `Hello <em>big</em> ${LISTED} world`;
    const textOf = (fields: DomEditTextField[], value: string) =>
      fields.find((field) => field.value === value)!.key;
    const loose: Change = (fields) =>
      buildNextDomTextFields(fields, "New ", textOf(fields, "Hello "));
    expect(commit(line, loose, cursor).file).toBe(line.replace("Hello ", "New "));
    const word: Change = (fields) =>
      buildNextDomTextFields(fields, "green", textOf(fields, "blue"));
    expect(commit(line, word, cursor).file).toBe(line.replace(">blue<", ">green<"));
  });

  it("keeps what stands beside two layers with the same key", () => {
    const layer = (text: string) => `<span data-hf-text-key="child:1:span">${text}</span>`;
    const line = `Hello <em>big</em>${layer("blue")}<b>and</b>${layer("red")} end`;
    const { file } = commit(line, CHANGES["the loose text"]![0]);
    expect(file).toBe(line.replace("Hello ", "New "));
  });

  const change =
    (from: string, to: string): Change =>
    (fields) =>
      buildNextDomTextFields(fields, to, fields.find((field) => field.value === from)!.key);

  it("changes the word that was meant when two carry the same number", () => {
    const twin = (text: string) => `<span data-hf-id="hf-a">${text}</span>`;
    for (const beside of ["", "Hello "]) {
      const { html } = commit(`${beside}${twin("one")}${twin("two")}`, change("two", "NEW"));
      expect(words(html)).toBe(`${beside}oneNEW`);
    }
  });

  it("refuses to change a word when the preview lost its twin with the same number", () => {
    const line = 'Hi <span data-hf-id="hf-a">one</span> <span data-hf-id="hf-a">two</span> end';
    const lostOne = commit(line, change("two", "NEW"), (element) =>
      element.querySelector("span")!.remove(),
    );
    expect(lostOne.matched).toBe(false);
    expect(words(lostOne.file)).toBe("Hi one two end");

    const lostOneCopiedTwo = commit(line, change("two", "NEW"), (element) => {
      const [one, two] = element.querySelectorAll("span");
      one!.replaceWith(two!.cloneNode(true), two!.cloneNode(true));
    });
    expect(lostOneCopiedTwo.matched).toBe(false);
  });

  it("keeps two breaks with the same number, and refuses when the preview lacks one", () => {
    const line = `Hello <br data-hf-id="hf-a">x<br data-hf-id="hf-a"> ${LISTED}`;
    expect(commit(line, change("Hello ", "New ")).file).toBe(
      line.replace("Hello", "New").replace(/ data-hf-id="[^"]*"/g, ""),
    );
    const lacksOne = commit(line, change("Hello ", "New "), (element) =>
      element.querySelector("br")!.remove(),
    );
    expect(lacksOne.matched).toBe(false);
  });

  const copyBlue = (element: HTMLElement) =>
    element.querySelector("span")!.after(element.querySelector("span")!.cloneNode(true));

  it("keeps the line when a script copied a word, and never writes the copy into a neighbour", () => {
    const line = `Hello ${LISTED} <span>red</span> world`;
    expect(commit(line, change("Hello ", "New "), copyBlue).file).toBe(
      line.replace("Hello ", "New "),
    );
    const onCopy: Change = (fields) =>
      fields.map((field, at) => (at === 2 ? { ...field, value: "NEW" } : field));
    expect(commit(line, onCopy, copyBlue)).toMatchObject({ matched: false, file: asWritten(line) });
  });

  it("leaves a keyed layer alone when a script copied it in the preview", () => {
    const line = 'Hello <span data-hf-text-key="title">blue</span> world';
    expect(commit(line, change("Hello ", "New "), copyBlue).file).toBe(
      line.replace("Hello ", "New "),
    );
  });

  it("changes the film's own word beside a script's copy of it", () => {
    const line = `Hello ${LISTED} world`;
    expect(commit(line, change("blue", "green"), copyBlue).file).toBe(
      line.replace(">blue<", ">green<"),
    );
  });

  it("refuses rather than drop the second half of a word an edit split", () => {
    const split = (element: HTMLElement) => {
      const half = element.querySelector("span")!.cloneNode(true) as HTMLElement;
      half.textContent = "sky";
      element.querySelector("span")!.after(half);
    };
    expect(commit(`Hello ${LISTED} world`, change("Hello ", "New "), split).matched).toBe(false);
  });

  it("keeps a break whose number is no plain word", () => {
    const line = `Hello <br data-hf-id="a.b">${LISTED}`;
    const { html } = commit(line, change("Hello ", "New "));
    expect(html).toContain("<br>");
  });

  it("keeps block words through edits one after another", () => {
    let element!: HTMLElement;
    commit('<p class="t">Title</p><div class="s">Sub</div>', change("Title", "One"), (el) => {
      element = el;
    });
    expect(element.innerHTML.replace(/ data-hf-[a-z-]+="[^"]*"/g, "")).toBe(
      '<p class="t">One</p><div class="s">Sub</div>',
    );
    expect(collectDomEditTextFields(element).map(({ tagName }) => tagName)).toEqual(["p", "div"]);
  });

  it("puts a comment back between the words it stood between", () => {
    const line = "<span>a</span> <!--n--> <span>b</span> <span>c</span> d";
    const { file } = commit(line, change(" d", " e"), (element) =>
      Array.from(element.childNodes)
        .find((node) => node.nodeType === 8)!
        .remove(),
    );
    expect(file.replace(/\s/g, "")).toBe(line.replace(" d", " e").replace(/\s/g, ""));
  });

  it.each(["<svg><path></path></svg>", "<style>i{}</style>", "<!--made-->", "<iframe></iframe>"])(
    "still saves when a script put %s into the line",
    (made) => {
      const line = `Hello <em>big</em> ${LISTED} world`;
      const { file } = commit(line, change("Hello ", "New "), (element) =>
        element.insertAdjacentHTML("afterbegin", made),
      );
      expect(file).toBe(line.replace("Hello ", "New "));
    },
  );

  it.each(["<!-- note -->", "<style>i{}</style>", "<script>let a = 1;</script>"])(
    "keeps %s in the file when the preview does not have it",
    (unseen) => {
      const line = `Hello ${unseen}${LISTED} world${unseen}`;
      const { file } = commit(line, change("Hello ", "New "), (element) => {
        for (const node of Array.from(element.childNodes))
          if (node.nodeType === 8 || /^(STYLE|SCRIPT)$/.test(node.nodeName)) node.remove();
      });
      expect(file).toBe(line.replace("Hello ", "New "));
    },
  );

  it("keeps the other comment when the preview lost one", () => {
    const { file } = commit(
      `<!--one-->Hello <!--two-->${LISTED}`,
      change("Hello ", "New "),
      (element) => element.firstChild!.remove(),
    );
    expect(file).toBe(`<!--one-->New <!--two-->${LISTED}`);
  });

  it("writes a word a script made into no other word", () => {
    const { file } = commit("Hello <span>blue</span>", change("Hello", "New"), splitIntoWords);
    expect(words(file)).toBe("New blue");
  });

  it("shows a changed line with the look the file keeps", () => {
    const glow = '<span class="hl" style="text-shadow: 0 0 2px red; color: red">blue</span>';
    for (const change of [CHANGES["the loose text"]![0], CHANGES["the listed word"]![0]]) {
      const { preview, sealed } = commit(`Hello ${glow} world`, change);
      expect(preview).toContain("text-shadow: 0 0 2px red");
      expect(sealed).toContain("text-shadow: 0 0 2px red");
    }
  });

  it("removes the only listed word without writing the rest twice", () => {
    const { file } = commit(`Hello ${LISTED}`, (fields) => fields.slice(0, 1));
    expect(file).toBe("Hello ");
  });

  it.each([
    ["twice", (id: string) => [id, id]],
    ["that is not there", () => ["hf-none"]],
    ["by a name every object has", () => ["constructor"]],
  ])("writes nothing when a save names a child %s", (_case, names) => {
    const source = '<h2 id="t">a <em data-hf-id="hf-em">b</em></h2>';
    const value = names("hf-em")
      .map((name) => `<span data-hf-keep="${name}"></span>`)
      .join("");
    const saved = patchElementInHtml(source, { id: "t" }, [
      { type: "rich-text", property: "", value: `${value}c` },
    ]);
    expect(saved).toMatchObject({ matched: false, html: source });
  });
});
