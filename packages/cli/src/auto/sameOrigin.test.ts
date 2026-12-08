import { describe, expect, it } from "vitest";
import { Refused } from "./refused.js";
import { OffOrigin, originGuard } from "./sameOrigin.js";

const PAGE = `<!doctype html><html><head>
<link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet" />
<script src="https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"></script>
</head><body><!-- https://host/in-a-comment.png --><div id="root"></div></body></html>`;
const AT = "http://127.0.0.1:4100/";

type Asked = Parameters<ReturnType<typeof originGuard>["allowed"]>[0];
interface By {
  type: string;
  url?: string;
  stack?: { callFrames: { url: string }[] };
}
const GSAP = "https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js";
const asked = (url: string, initiator?: By) =>
  ({ url: () => url, initiator: () => initiator, redirectChain: () => [] }) as unknown as Asked;

describe("the page asks Chrome only for its own origin and what it writes", () => {
  it.each([
    ["its own server", `${AT}assets/clip.mp4`],
    ["a data address", "data:image/png;base64,AAAA"],
    ["the script it writes", "https://cdn.jsdelivr.net/npm/gsap@3.15.0/dist/gsap.min.js"],
    ["the stylesheet it writes", "https://fonts.googleapis.com/css2?family=Inter"],
  ])("%s is answered", (_, url) => {
    const guard = originGuard(PAGE, AT);
    expect(guard.allowed(asked(url))).toBe(true);
    expect(guard.check).not.toThrow();
  });

  it("a font that written stylesheet loads is answered", () => {
    const guard = originGuard(PAGE, AT);
    const font = asked("https://fonts.gstatic.com/s/inter/v1/a.woff2", {
      type: "parser",
      url: "https://fonts.googleapis.com/css2?family=Inter",
    });
    expect(guard.allowed(font)).toBe(true);
  });

  it("a module that a written script loads is answered", () => {
    const guard = originGuard(PAGE, AT);
    const by = { type: "script", stack: { callFrames: [{ url: GSAP }] } };
    expect(guard.allowed(asked("https://cdn.jsdelivr.net/npm/three@0.184.0/+esm", by))).toBe(true);
  });

  it.each<[string, string, By | undefined]>([
    [
      "a written script called from the page's own",
      "https://host/a.png",
      { type: "script", stack: { callFrames: [{ url: GSAP }, { url: AT }] } },
    ],
    ["another host", "https://host/a.png", undefined],
    ["an address only in a comment", "https://host/in-a-comment.png", undefined],
    ["another port", "http://127.0.0.1:4101/a.png", undefined],
    ["a load from the page's own script", "https://host/a.png", { type: "script", url: AT }],
  ])("%s is refused, and the edit with it", (_, url, initiator) => {
    const guard = originGuard(PAGE, AT);
    expect(guard.allowed(asked(url, initiator))).toBe(false);
    expect(guard.check).toThrow(OffOrigin);
    expect(guard.failed(new Error("the page never became ready"))).toBeInstanceOf(Refused);
  });

  it("a failure with no other host asked stays as it was", () => {
    const guard = originGuard(PAGE, AT);
    const err = new Error("the page never became ready");
    expect(guard.failed(err)).toBe(err);
  });
});
