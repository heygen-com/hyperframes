// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const script = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "contrast-audit.browser.js"),
  "utf8",
);
const computedStyle = window.getComputedStyle.bind(window);

function element(id: string): HTMLElement {
  const found = document.getElementById(id);
  if (!found) throw new Error("Missing fixture element: " + id);
  return found;
}

function placeAt(id: string, left: number, top: number): void {
  vi.spyOn(element(id), "getBoundingClientRect").mockReturnValue({
    x: left,
    y: top,
    left,
    top,
    right: left + 600,
    bottom: top + 80,
    width: 600,
    height: 80,
    toJSON() {
      return {};
    },
  });
}

function installStack(ids: string[]): void {
  const stack = () => ids.map(element);
  Object.defineProperty(document, "elementsFromPoint", {
    configurable: true,
    value: vi.fn(stack),
  });
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: vi.fn(() => stack()[0] ?? null),
  });
}

function auditedSelectors(): string[] {
  window.eval(script);
  const out = window.eval("window.__contrastAuditPrepare()") as Array<{ selector: string }>;
  return out.map((entry) => entry.selector);
}

beforeEach(() => {
  // A caption drawn as two stacked copies: a black outline layer under a white fill.
  document.body.innerHTML = `
    <div id="root" data-composition-id="main">
      <span id="caption">
        <i id="outline" style="font-size: 64px; color: rgb(0, 0, 0); -webkit-text-stroke: 16px rgb(0, 0, 0)">현빈·원빈 수천억</i>
        <i id="fill" style="font-size: 64px; color: rgb(255, 255, 255)">현빈·원빈 수천억</i>
      </span>
    </div>
  `;
  placeAt("outline", 200, 700);
  placeAt("fill", 200, 700);
  const emptyPseudo = document.createElement("span").style;
  emptyPseudo.content = "none";
  // Happy DOM does not calculate pseudo-element styles.
  vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) =>
    pseudo ? emptyPseudo : computedStyle(el),
  );
  installStack(["fill", "outline", "caption", "root"]);
});

afterEach(() => {
  window.eval("window.__contrastAuditRestoreIfPending?.()");
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  Reflect.deleteProperty(document, "elementFromPoint");
  Reflect.deleteProperty(document, "elementsFromPoint");
  for (const name of [
    "__contrastAuditPrepare",
    "__contrastAuditRestoreIfPending",
    "__contrastAuditRestores",
  ])
    Reflect.deleteProperty(window, name);
});

describe("contrast audit of a caption drawn as stacked copies", () => {
  it("measures the fill copy and not the outline copy beneath it", () => {
    const audited = auditedSelectors();
    expect(audited).toContain("#fill");
    expect(audited).not.toContain("#outline");
  });

  it("still measures both when the same text sits at a clearly different spot", () => {
    placeAt("fill", 500, 740);
    const audited = auditedSelectors();
    expect(audited).toContain("#fill");
    expect(audited).toContain("#outline");
  });

  it("still measures the text beneath a translucent copy", () => {
    element("fill").style.color = "rgba(255, 255, 255, 0.5)";
    expect(auditedSelectors()).toContain("#outline");
  });

  it("still measures the text beneath a copy that is fading in", () => {
    element("fill").style.opacity = "0.4";
    expect(auditedSelectors()).toContain("#outline");
  });

  it("still measures text covered by different text", () => {
    element("fill").textContent = "다른 문장";
    expect(auditedSelectors()).toContain("#outline");
  });
});
