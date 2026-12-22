import { describe, expect, it } from "vitest";
import { soleTimelineId } from "./gsapParserAcorn.js";

const REGISTER = "window.__timelines[ID] = tl;";

describe("soleTimelineId", () => {
  it.each([
    ["a const", `const ID = "intro"; ${REGISTER}`],
    ["a var in a function", `(function () { var ID = "intro"; ${REGISTER} })();`],
    [
      "the usual setup line",
      `const ID = "intro"; window.__timelines = window.__timelines || {}; ${REGISTER}`,
    ],
    ["a const used in a function", `const ID = "intro"; function f() { ${REGISTER} }`],
    ["a chained assignment", `const ID = "intro"; window.tl = window.__timelines[ID] = tl;`],
    ["a key set only once", "window.__timelines.intro ??= tl;"],
  ])("reads %s", (_, script) => {
    expect(soleTimelineId(script)).toBe("intro");
  });

  it.each([
    ["a name bound only in another function", `function a() { const ID = "intro"; } ${REGISTER}`],
    ["a var another script can set again", `var ID = "intro"; ${REGISTER}`],
    ["a var in a block, which is global", `if (a) { var ID = "intro"; ${REGISTER} }`],
    ["a loop over the name", `(() => { let ID = "intro"; for (ID of all) ${REGISTER} })();`],
    ["a parameter", `const x = (ID) => { ${REGISTER} }; { const ID = "intro"; }`],
    ["text made of parts", `const ID = "intro" + n; ${REGISTER}`],
    ["two keys", `const ID = "intro"; ${REGISTER} window.__timelines[other] = b;`],
    ["the list by another name", `const ID = "intro", all = window.__timelines; ${REGISTER}`],
    ["the list read by text", `const ID = "intro", all = window["__timelines"]; ${REGISTER}`],
    ["the list taken apart", `const ID = "intro", { __timelines: all } = window; ${REGISTER}`],
    ["a key set by taking apart", `const ID = "intro"; [window.__timelines[M]] = [a]; ${REGISTER}`],
    ["a script with a mistake", `const ID = "intro"; ${REGISTER} (`],
    ["a script nested too deep", `const ID = "intro"; ${REGISTER} f(${"1+".repeat(20_000)}1);`],
  ])("is in doubt about %s", (_, script) => {
    expect(soleTimelineId(script)).toBeNull();
  });
});
