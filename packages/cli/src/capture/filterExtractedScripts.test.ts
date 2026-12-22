import { describe, expect, it } from "vitest";
import { filterExtractedScripts } from "./filterExtractedScripts.js";

describe("filterExtractedScripts", () => {
  it("removes framework scripts while preserving surrounding markup", () => {
    const result = filterExtractedScripts(
      "<main><h1>Welcome</h1><script>self.__next_f.push([])</script></main>",
      '<style>body{color:red}</style><script src="/_next/static/chunks/main.js"></script>',
    );

    expect(result.bodyHtml).toContain("<main><h1>Welcome</h1></main>");
    expect(result.headHtml).toContain("<style>body{color:red}</style>");
    expect(result.bodyHtml).not.toContain("__next_f");
    expect(result.headHtml).not.toContain("/_next/static/chunks/main.js");
  });

  it("keeps a page whose drawing holds tags and comments in its title and style", () => {
    const drawing =
      "<svg><title><!-- tool --><tspan>Logo</tspan></title><style><!-- .a{} --></style><path d='M0 0'/></svg>";
    const kept = `<p title='a > b'>${drawing}</p><script>play("</p>")</script>`;
    const { bodyHtml } = filterExtractedScripts(
      `${kept}<script id="__NEXT_DATA__">{}</script><p>after</p>`,
      "",
    );
    expect(bodyHtml).toBe(`${kept}<p>after</p>`);
  });

  it("removes a framework script inside a template too", () => {
    const { bodyHtml } = filterExtractedScripts(
      "<template><b>x</b><script>self.__next_f=1</script></template>",
      "",
    );
    expect(bodyHtml).toBe("<template><b>x</b></template>");
  });

  it("reads a page nested thousands of elements deep", () => {
    const deep = `${"<div>".repeat(5000)}text${"</div>".repeat(5000)}`;
    const { bodyHtml } = filterExtractedScripts(
      `${deep}<script id="__NEXT_DATA__">{}</script>`,
      "",
    );
    expect(bodyHtml).toBe(deep);
  });
});
