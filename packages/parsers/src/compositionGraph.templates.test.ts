import { describe, expect, it } from "vitest";
import { parseHTML } from "./linkedom.js";
import { queryIncludingTemplates } from "./subCompositionValidity.js";

const page = () =>
  parseHTML(
    `<html><body><template><i id="b"></i><template><i id="d"></i></template></template>` +
      `<i id="a"></i><svg><template><i id="c"></i></template></svg></body></html>`,
  ).document;

describe("queryIncludingTemplates", () => {
  it("finds each match once: the document's, then each template's, nested ones last", () => {
    expect(queryIncludingTemplates(page(), "i").map((el) => el.id)).toEqual(["a", "b", "c", "d"]);
  });

  it("returns live elements, so a change inside a nested template is in the saved page", () => {
    const document = page();
    for (const el of queryIncludingTemplates(document, "i")) el.setAttribute("data-seen", "");
    expect(document.toString().match(/data-seen/g)).toHaveLength(4);
  });
});
