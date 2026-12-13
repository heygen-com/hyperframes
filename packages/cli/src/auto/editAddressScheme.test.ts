import { describe, expect, it } from "vitest";
import { applied } from "./editFit.js";
import { pageAddresses, reachAdded } from "./editReach.js";
import { valuesUnsafe } from "./paramSafe.js";
import { Refused } from "./refused.js";

const PAGE = `<!doctype html>
<html><head><style>.pic { background: #000; }</style></head><body>
<div id="root" data-composition-id="card" data-start="0" data-duration="4">
  <img class="pic" src="assets/pic.jpg" alt="" /><a class="more" href="#top">more</a>
</div>
<script>
  const DEFAULTS = { image: "assets/pic.jpg" };
  document.querySelector(".pic").setAttribute("src", DEFAULTS.image);
</script>
</body></html>`;

const [TAB, NEWLINE, CONTROL] = ["\t", "\n", "\u0001"];

// Each names another host once the page is served over a scheme other than http:, where it is not relative.
const NAMING_A_HOST: [string, string][] = [
  ["no slashes", "http:other-host.example/x.png"],
  ["one slash", "http:/other-host.example/x.png"],
  ["an upper-case scheme", "HTTP:other-host.example/x.png"],
  ["a tab inside the scheme", `ht${TAB}tp:other-host.example/x.png`],
  ["a newline before the colon", `http${NEWLINE}:other-host.example/x.png`],
  ["https with no slashes", "https:other-host.example/x.png"],
];

const OWN = ["assets/a.png", "./a.png", "/a.png", "?q=1", "#id", "../assets/a.png"];

const edit = (old: string, now: string) => () => applied(PAGE, [{ old, new: now }]);

describe("an address with a scheme names its own host whatever scheme the page is served over", () => {
  it.each(NAMING_A_HOST)("refuses %s in markup", (_, address) => {
    expect(edit('src="assets/pic.jpg"', `src="${address}"`)).toThrow(Refused);
  });

  it.each(NAMING_A_HOST)("refuses %s after a control character in markup", (_, address) => {
    expect(edit('src="assets/pic.jpg"', `src=" ${CONTROL}${address}"`)).toThrow(Refused);
  });

  it.each(NAMING_A_HOST.filter(([why]) => !why.includes("newline")))(
    "refuses %s in a CSS url()",
    (_, address) => {
      expect(edit("background: #000;", `background: url(${address});`)).toThrow(Refused);
    },
  );

  it.each(NAMING_A_HOST)("refuses %s in a script's string", (_, address) => {
    const now = PAGE.replace('image: "assets/pic.jpg"', `image: ${JSON.stringify(address)}`);
    expect(reachAdded(PAGE, now)).not.toBeNull();
  });

  it.each(NAMING_A_HOST)("refuses %s as a value the template writes", (_, address) => {
    const why = valuesUnsafe({ image: "assets/pic.jpg" }, { image: address });
    expect(why.join(" ")).toMatch(/off the page's own origin/);
  });

  it.each(NAMING_A_HOST)(
    "counts %s among the addresses a page writes off its origin",
    (_, address) => {
      const written = pageAddresses(PAGE.replace('src="assets/pic.jpg"', `src="${address}"`));
      expect(
        [...written].some(
          (href) =>
            href.startsWith("http://other-host.example/") ||
            href.startsWith("https://other-host.example/"),
        ),
      ).toBe(true);
    },
  );

  it.each(OWN)("keeps %s, which stays on the page's own origin", (address) => {
    expect(edit('src="assets/pic.jpg"', `src="${address}"`)()).toContain(address);
    expect(valuesUnsafe({ image: "assets/pic.jpg" }, { image: address })).toEqual([]);
  });
});
