import { describe, expect, it, vi } from "vitest";
import * as linkedom from "@hyperframes/parsers/linkedom";
import { lintHyperframeHtml } from "./hyperframeLinter";
import { shaderDomainOffsets } from "./shaderDomains";
import { getInlineScriptSyntaxError, readAttr, readDecodedAttr, stripJsComments } from "./utils";

describe("lint hotpath fast-paths and bounded caches", () => {
  it("avoids extra linkedom parseHTML passes when no script mutates media src and no <template> exists", async () => {
    const parseSpy = vi.spyOn(linkedom, "parseHTML");
    const html = `<!doctype html><html><head><script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script><style>.card { opacity: 1; }</style></head><body>
      <div data-composition-id="main" data-root="true" data-start="0" data-duration="4" data-width="1920" data-height="1080">
        <div id="card" class="card">Hello</div>
        <video id="clip" src="clip.mp4" data-start="0" data-duration="4" muted></video>
      </div>
      <script>
        const tl = gsap.timeline({ paused: true });
        tl.to("#card", { x: 100, duration: 1 }, 0);
        window.__timelines = { main: tl };
      </script>
    </body></html>`;

    const result = await lintHyperframeHtml(html);
    expect(result.errorCount).toBe(0);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    parseSpy.mockRestore();
  });

  it("still detects media src mutation, multiple scene templates, timers, rAF, non-determinism, and shader pow", async () => {
    const html = `<!doctype html><html><body>
      <template id="a"><div data-composition-id="a"></div></template>
      <template id="b"><div data-composition-id="b"></div></template>
      <video id="vid" src="a.mp4" data-start="0" data-duration="2"></video>
      <script>
        const el = document.getElementById("vid");
        el.src = "b.mp4";
        el.play();
        requestAnimationFrame(() => {});
        setTimeout(() => {}, 10);
        const r = Math.random();
        const frag = "void main() { float v = pow(1.0 - dot(n, l), 2.0); }";
      </script>
    </body></html>`;

    const result = await lintHyperframeHtml(html);
    const codes = new Set(result.findings.map((finding) => finding.code));
    expect(codes.has("multiple_scene_templates")).toBe(true);
    expect(codes.has("media_runtime_src_mutation")).toBe(true);
    expect(codes.has("imperative_media_control")).toBe(true);
    expect(codes.has("requestanimationframe_in_composition")).toBe(true);
    expect(codes.has("timer_in_composition")).toBe(true);
    expect(codes.has("non_deterministic_code")).toBe(true);
    expect(codes.has("shader_unbounded_cosine_pow")).toBe(true);
  });

  it("preserves exact readAttr/readDecodedAttr, stripJsComments, syntax error, and shaderDomainOffsets behavior", () => {
    const tag = `<div DATA-ROOT data-json="{&quot;a&quot;:1}" id="hero">`;
    expect(readDecodedAttr(tag, "data-root")).toBe("");
    expect(readAttr(tag, "data-root")).toBeNull();
    expect(readDecodedAttr(tag, "data-json")).toBe('{"a":1}');
    expect(readAttr(tag, "data-json")).toBe("{&quot;a&quot;:1}");
    expect(readAttr(tag, "missing-attr")).toBeNull();

    const plain = "const x = 1 + 2;";
    expect(stripJsComments(plain)).toBe(plain);
    const commented = "const x = 1; // comment\nconst y = 2;";
    expect(stripJsComments(commented)).toBe(stripJsComments(commented));
    expect(stripJsComments(commented)).not.toContain("comment");

    expect(getInlineScriptSyntaxError("const a = 1;")).toBeNull();
    expect(getInlineScriptSyntaxError("const a = ;")).not.toBeNull();

    expect(shaderDomainOffsets("const x = 1;")).toEqual([]);
    expect(
      shaderDomainOffsets('const s = "void main(){ \\u0070ow(1.0 - dot(a, b), 2.0); }";'),
    ).toHaveLength(1);
  });
});
