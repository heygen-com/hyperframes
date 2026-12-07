import { describe, expect, it } from "vitest";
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

  it("finds the clips anywhere when no element carries the timeline's composition id", () => {
    document.body.innerHTML = `<div data-hf-id="a" data-start="0"></div><div data-hf-id="b" data-start="2"></div>`;
    expect(transitionLabelsForDocument(document, { main: { labels: { [LABEL]: 2 } } }).size).toBe(
      2,
    );
  });
});
