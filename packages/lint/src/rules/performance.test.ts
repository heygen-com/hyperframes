import { describe, expect, it } from "vitest";
import { lintHyperframeHtml } from "../hyperframeLinter";

const scan = async (code: string, count = 0) => {
  const html = `<div data-composition-id="test" data-width="1920" data-height="1080"><svg>${'<path class="s" d="M0 0L10 10"/>'.repeat(count)}</svg></div>`;
  const result = await lintHyperframeHtml(html, {
    externalScripts: [
      {
        src: "animations.js",
        file: "animations.js",
        attrs: "",
        content: code,
        rootRelativePath: "animations.js",
      },
    ],
  });
  return result.findings.filter((f) => f.code.startsWith("perf_"));
};
describe("animation performance", () => {
  const sample = "function point(p,t){return p.getPointAtLength(p.getTotalLength()*t)}";
  const loop = "function rest(){for(let i=0;i<80;i++)point(path,i/80)}";
  const draw =
    'const paths = svg.querySelectorAll("path.s");paths.forEach(p=>tl.fromTo(p,{strokeDashoffset:1},{strokeDashoffset:0},t))';
  it("locates external frame helpers and flags both costs separately", async () => {
    const hits = await scan(
      [sample, loop, "master.render = function(){rest()}", draw].join("\n"),
      1000,
    );
    expect(hits).toHaveLength(2);
    expect(hits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "perf_svg_sampling",
          file: "animations.js",
          severity: "error",
          line: 1,
        }),
        expect.objectContaining({ code: "perf_svg_stroke_setup", line: 4, severity: "error" }),
      ]),
    );
  });
  it("accepts one-off sampling and small drawings", async () => {
    expect(await scan(sample + loop + "rest();" + draw, 12)).toEqual([]);
  });
  it("allows the cached stroke path", async () => {
    expect(
      await scan(
        sample +
          loop +
          "const samples=rest();requestAnimationFrame(()=>point(p,t));" +
          draw.replace("tl.fromTo(p,", "tl.fromTo(p.style,"),
        1000,
      ),
    ).toEqual([]);
  });
  it("flags layout reads interleaved with style writes and repeated DOM parsing", async () => {
    const hits = await scan(
      "function tick(){for(const el of items){el.style.width=w;total+=el.offsetWidth;host.innerHTML+=label}}requestAnimationFrame(tick)",
    );
    expect(hits.map((x) => x.code).sort()).toEqual(["perf_layout_loop", "perf_reparse_loop"]);
  });
  it("accepts separate reads and writes, inert text and one-off markup", async () => {
    expect(
      await scan(
        "requestAnimationFrame(()=>{for(const el of items)sum+=el.offsetWidth;for(const el of items)el.style.width=w;host.innerHTML+=label}); /* getPointAtLength */",
      ),
    ).toEqual([]);
  });
  it("detects full canvas CPU readback inside a per-frame loop", async () => {
    expect(
      await scan(
        "gsap.to(obj,{onUpdate(){for(const item of items)ctx.getImageData(0,0,canvas.width,canvas.height)}})",
      ),
    ).toMatchObject([{ code: "perf_canvas_readback", severity: "error" }]);
    expect(
      await scan("gsap.to(obj,{onUpdate(){for(const item of items)ctx.getImageData(x,y,1,1)}})"),
    ).toEqual([]);
  });

  it("allows cache misses and a first-match return in an active stroke loop", async () => {
    expect(
      await scan(
        sample +
          loop +
          `
   const memo=new WeakMap();
   function cached(a){const prev=memo.get(a);if(prev)return prev;const result=rest();memo.set(a,result);return result}
   master.render=function(){cached(action);for(const p of paths){if(p.active)return point(p,t)}}
  `,
      ),
    ).toEqual([]);
  });
  it("keeps repeated measurements in different helpers and script text separate", async () => {
    expect(
      await scan(sample + loop + "function draw(){rest();rest()} requestAnimationFrame(draw)"),
    ).toMatchObject([{ code: "perf_svg_sampling" }]);
    expect(
      await scan(
        'const demo="requestAnimationFrame(()=>{for(const p of list)p.getPointAtLength(x)})"',
      ),
    ).toEqual([]);
  });
  it("leaves a one-off canvas read and opacity-only updates alone", async () => {
    expect(
      await scan(
        "requestAnimationFrame(()=>{ctx.getImageData(0,0,canvas.width,canvas.height);for(const el of items){el.style.opacity=0;sum+=el.offsetWidth}})",
      ),
    ).toEqual([]);
  });
  it("skips invalid scripts without suppressing valid siblings", async () => {
    const { findings } = await lintHyperframeHtml(
      "<script>if( getPointAtLength(</script><script>requestAnimationFrame(()=>{for(const el of items)host.innerHTML+=el})</script>",
    );
    expect(findings.filter((f) => f.code.startsWith("perf_"))).toMatchObject([
      { code: "perf_reparse_loop", severity: "error" },
    ]);
  });
});
