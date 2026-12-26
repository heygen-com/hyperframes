import { describe, expect, it, vi } from "vitest";
import { transitionLabelsForDocument } from "./transitionLabels";

const LABEL = "hf:transition:a:b:fade";

describe("transitionLabelsForDocument", () => {
  it("marks the clips of the composition whose timeline holds the label, when another one reuses their ids", () => {
    document.body.innerHTML = `
      <div data-composition-id="one"><div data-hf-id="a" data-start="0"></div><div data-hf-id="b" data-start="2"></div></div>
      <div data-composition-id="two"><div data-hf-id="a" data-start="0"></div><div data-hf-id="b" data-start="2"></div></div>`;
    const labels = transitionLabelsForDocument(document, { two: { labels: { [LABEL]: 2 } } });
    const owners = [...labels.keys()].map((clip) =>
      clip.parentElement?.getAttribute("data-composition-id"),
    );
    expect(owners).toEqual(["two", "two"]);
  });

  it.each([
    ["plain ids", 'id="a"', 'id="b"', 'id="a"', 'id="b"'],
    ["el- ids", 'id="el-a"', 'id="x"', 'id="el-a"', 'id="el-b"'],
  ])(
    "finds clips named by %s in their own composition when an earlier one reuses them",
    (_, a1, b1, a2, b2) => {
      document.body.innerHTML = `
      <div data-composition-id="one"><div ${a1} data-start="0"></div><div ${b1} data-start="2"></div></div>
      <div data-composition-id="two"><div ${a2} data-start="0"></div><div ${b2} data-start="2"></div></div>`;
      const labels = transitionLabelsForDocument(document, { two: { labels: { [LABEL]: 2 } } });
      const owners = [...labels.keys()].map((clip) =>
        clip.parentElement?.getAttribute("data-composition-id"),
      );
      expect(owners).toEqual(["two", "two"]);
    },
  );

  it("marks sub-composition hosts from the timeline of the composition around them", () => {
    document.body.innerHTML = `
      <div data-composition-id="main">
        <div data-composition-id="a" data-start="0"><div data-hf-id="x" data-start="0"></div></div>
        <div data-composition-id="b" data-start="2"></div>
      </div>`;
    expect(transitionLabelsForDocument(document, { main: { labels: { [LABEL]: 2 } } }).size).toBe(
      2,
    );
  });

  it("finds the clips anywhere when no element carries the timeline's composition id", () => {
    document.body.innerHTML = `<div data-hf-id="a" data-start="0"></div><div data-hf-id="b" data-start="2"></div>`;
    expect(transitionLabelsForDocument(document, { main: { labels: { [LABEL]: 2 } } }).size).toBe(
      2,
    );
  });

  it("does not search the page for a timeline without a transition label", () => {
    document.body.innerHTML = `<div data-composition-id="one"></div>`;
    const search = vi.spyOn(document, "querySelectorAll");
    transitionLabelsForDocument(document, { one: { labels: { intro: 0 } }, two: {} });
    expect(search).not.toHaveBeenCalled();
    search.mockRestore();
  });
});
