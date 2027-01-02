import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { Window } from "happy-dom";
import { expect, it } from "vitest";

/** Runs the item's inline scripts with these variables; returns the page it built. */
function build(path: string, variables: Record<string, string>): Window["document"] {
  const html = readFileSync(new URL(`../../../../registry/${path}`, import.meta.url), "utf8");
  const window = new Window({
    settings: { disableJavaScriptEvaluation: true, disableJavaScriptFileLoading: true },
  });
  window.document.write(html.replace(/<\/?template>/g, ""));
  Object.assign(window, { __hyperframes: { getVariables: () => variables } });
  const tl: unknown = new Proxy(() => tl, { get: () => tl });
  const context = createContext({
    window,
    document: window.document,
    gsap: { timeline: () => tl, set: () => undefined },
  });
  for (const script of window.document.querySelectorAll("script:not([src])")) {
    runInContext(script.textContent, context);
  }
  return window.document;
}

function texts(document: Window["document"], selector: string): string[] {
  return [...document.querySelectorAll(selector)].map((element) => element.textContent);
}

/** A flag, a ZWJ family, a combining accent and a decomposed (NFD) Hangul syllable. */
const CLUSTERS = ["🇰🇷", "👨‍👩‍👧", "e\u0301", "한".normalize("NFD")];

it.each(["number-pop-in.html", "demo.html"])("number-pop-in (%s) pops whole characters", (file) => {
  const document = build(`components/number-pop-in/${file}`, {
    value: CLUSTERS.join(""),
    unit: "",
  });
  expect(texts(document, ".hf-transition-number-pop-in span")).toEqual(CLUSTERS);
});

it.each(["slot-machine-roll.html", "demo.html"])(
  "slot-machine-roll (%s) lands on whole characters",
  (file) => {
    const document = build(`components/slot-machine-roll/${file}`, { result: CLUSTERS.join("") });
    expect(texts(document, ".hf-catalog-slot-machine-roll span")).toEqual(
      CLUSTERS.map((character) => `0${character}`),
    );
  },
);

it("pan-stations shows the whole first character of a label", () => {
  const document = build("components/pan-stations/pan-stations.html", {
    labels: `${CLUSTERS.map((character) => `${character} label`).join(",")},ship`,
    stationCount: "5",
  });
  expect(texts(document, ".ps-glyph")).toEqual(
    [...CLUSTERS, "s"].map((character) => character.toUpperCase()),
  );
});
