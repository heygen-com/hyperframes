import { readFileSync } from "node:fs";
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
          "const samples=rest();gsap.to(s,{onUpdate(){point(p,t)}});" +
          draw.replace("tl.fromTo(p,", "tl.fromTo(p.style,"),
        1000,
      ),
    ).toEqual([]);
  });
  it("flags layout reads interleaved with style writes and repeated DOM parsing", async () => {
    const hits = await scan(
      "function tick(){for(const el of items){el.style.width=w;total+=el.offsetWidth;host.innerHTML+=label}requestAnimationFrame(tick)}requestAnimationFrame(tick)",
    );
    expect(hits.map((x) => x.code).sort()).toEqual(["perf_layout_loop", "perf_reparse_loop"]);
  });
  it("accepts separate reads and writes, inert text and one-off markup", async () => {
    expect(
      await scan(
        "gsap.to(s,{onUpdate(){for(const el of items)sum+=el.offsetWidth;for(const el of items)el.style.width=w;host.innerHTML+=label}}); /* getPointAtLength */",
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
      await scan(
        sample +
          loop +
          "function draw(){rest();rest();requestAnimationFrame(draw)} requestAnimationFrame(draw)",
      ),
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
        "gsap.to(s,{onUpdate(){ctx.getImageData(0,0,canvas.width,canvas.height);for(const el of items){el.style.opacity=0;sum+=el.offsetWidth}}})",
      ),
    ).toEqual([]);
  });
  it("skips invalid scripts without suppressing valid siblings", async () => {
    const { findings } = await lintHyperframeHtml(
      "<script>if( getPointAtLength(</script><script>gsap.to(s,{onUpdate(){for(const el of items)host.innerHTML+=el}})</script>",
    );
    expect(findings.filter((f) => f.code.startsWith("perf_"))).toMatchObject([
      { code: "perf_reparse_loop", severity: "error" },
    ]);
  });

  const update = (body: string) => `gsap.to(s,{p:1,onUpdate(){${body}}});`;
  const SAMPLING = [{ code: "perf_svg_sampling", severity: "error" }];

  it("accepts the registry component that samples only its active tip", async () => {
    const html = readFileSync(
      new URL(
        "../../../../registry/components/stitched-text-draw/stitched-text-draw.html",
        import.meta.url,
      ),
      "utf8",
    );
    expect(html).toContain("getPointAtLength");
    const { findings } = await lintHyperframeHtml(html);
    expect(findings.filter((f) => f.code.startsWith("perf_"))).toEqual([]);
  });
  it.each([
    ["forEach", "pens.forEach(pen=>{const pt=pen.path.getPointAtLength(pen.len*s.p);use(pt)})"],
    ["for of", "for(const pen of pens)use(pen.path.getPointAtLength(s.p))"],
    ["an index", "for(let i=0;i<n;i++)use(paths[i].getPointAtLength(s.p))"],
    ["a helper", "for(const pen of pens)point(pen,s.p)"],
    ["a helper given an index", "for(let i=0;i<n;i++)tip(i)"],
  ])("accepts one tip sample per path, by %s", async (_, body) => {
    const tip = "function tip(i){const p=paths[i];return p.getPointAtLength(s.p)}";
    expect(await scan(sample + tip + update(body))).toEqual([]);
  });
  it.each([
    ["for", "for(let i=0;i<80;i++)use(path.getPointAtLength(i))"],
    ["while", "let i=0;while(i<80){use(path.getPointAtLength(i));i++}"],
    ["map", "steps.map(i=>path.getPointAtLength(i))"],
    ["every path", "for(const p of paths)for(let i=0;i<80;i++)use(p.getPointAtLength(i))"],
    ["a helper for every path", "for(const p of paths)trace(p)"],
  ])("flags many samples along one path, by %s", async (_, body) => {
    const trace = "function trace(p){for(let i=0;i<80;i++)point(p,i/80)}";
    expect(await scan(sample + trace + update(body))).toMatchObject(SAMPLING);
  });

  const fill = "for(let i=0;i<100;i++)pts.push(path.getPointAtLength(i))";
  it.each([
    ["an if", `let pts=null;${update(`if(!pts){pts=[];${fill}}dot.x=pts[0].x`)}`],
    ["a null check", `let pts=null;${update(`if(pts===null){pts=[];${fill}}`)}`],
    ["an empty array", `const pts=[];${update(`if(!pts.length)${fill}`)}`],
    ["||", `let pts;${update("pts=pts||rest()")}`],
    ["??=", `let pts;${update("pts??=rest()")}`],
    [
      "an early return",
      `let pts;function get(){if(pts)return pts;pts=[];${fill}}${update("get()")}`,
    ],
    ["a builder", `let pts;function build(){pts=[];${fill}}${update("if(!pts)build()")}`],
    ["a property", update("paths.forEach(p=>{if(!p.pts)p.pts=trace(p)})")],
    [
      "a Map entry",
      `const cache=new Map();${update("if(!cache.has(path))cache.set(path,trace(path))")}`,
    ],
    ["an object entry", `const cache={};${update("if(!(k in cache))cache[k]=trace(path)")}`],
    ["a stale flag", `let pts,stale=true;${update(`if(stale){pts=[];${fill};stale=false}`)}`],
    [
      "a layout read",
      `let W;${update("for(const el of items){el.style.width=w;if(!W)W=stage.clientWidth}")}`,
    ],
  ])("accepts work done once on the first frame, by %s", async (_, code) => {
    const trace = "function trace(p){for(let i=0;i<80;i++)point(p,i/80)}";
    expect(await scan(sample + loop + trace + code)).toEqual([]);
  });
  it.each([
    [
      "stores under another key",
      `const cache=new Map();${update("if(!cache.has(path))cache.set(other,rest())")}`,
    ],
    ["fills another object", `const cache={};${update("if(!(k in cache))other[k]=rest()")}`],
    [
      "recreates its Map",
      update("const cache=new Map();if(!cache.has(path))cache.set(path,rest())"),
    ],
    ["checks an unrelated flag", update(`if(!paused){const pts=[];${fill}}`)],
    ["leaves its flag set", `let pts,on=true;${update(`if(on){pts=[];${fill}}`)}`],
    ["forgets its points every frame", update(`let pts;if(!pts){pts=[];${fill}}`)],
  ])("still flags a guard that %s", async (_, code) => {
    expect(await scan(sample + loop + code)).toMatchObject(SAMPLING);
  });

  const work = "for(let i=0;i<80;i++)use(path.getPointAtLength(i));";
  it.each([
    ["one callback", `requestAnimationFrame(()=>{${work}})`],
    ["a named callback", `function setup(){${work}}requestAnimationFrame(setup)`],
    ["after two frames", `requestAnimationFrame(()=>requestAnimationFrame(()=>{${work}}))`],
  ])("accepts requestAnimationFrame used once, by %s", async (_, code) => {
    expect(await scan(code)).toEqual([]);
  });
  it.each([
    ["by name", `function tick(){${work}requestAnimationFrame(tick)}tick()`],
    ["from inside", `requestAnimationFrame(function step(){${work}requestAnimationFrame(step)})`],
    ["through an arrow", `const tick=()=>{${work}requestAnimationFrame(()=>tick())};tick()`],
    [
      "through a guarded helper",
      `let id;function next(){if(!id)id=requestAnimationFrame(tick)}function tick(){id=0;${work}next()}next()`,
    ],
  ])("flags a requestAnimationFrame loop that restarts %s", async (_, code) => {
    expect(await scan(code)).toMatchObject(SAMPLING);
  });
  it.each(["if(built)return;built=1;", "if(!built){built=1;"])(
    "reads a generated timeline behind %s without slowing down",
    async (guard) => {
      const tweens = Array.from({ length: 3000 }, (_, i) => `tl.to(el${i},{x:0,opacity:1},${i});`);
      const end = guard.endsWith("{built=1;") ? "}}" : "}";
      const build = `let built;function build(){${guard}${tweens.join("")}${end}build();`;
      expect(await scan(build + update("path.getPointAtLength(s.p)"))).toEqual([]);
    },
    3000,
  );
  it("skips code nested too deeply to walk and still reports its siblings", async () => {
    const slow = update("for(const el of items)host.innerHTML+=el");
    // The parser gives up first on far deeper code, so only this band reaches the walk.
    for (const terms of [2000, 3000, 5000]) {
      const chain = Array.from({ length: terms }, (_, i) => `a${i}`).join("+");
      const { findings } = await lintHyperframeHtml(
        `<script>const z=host.innerHTML+${chain};</script><script>${slow}</script>`,
      );
      expect(findings.filter((f) => f.code.startsWith("perf_"))).toMatchObject([
        { code: "perf_reparse_loop" },
      ]);
    }
  });
  it("accepts transform writes beside layout reads, as the fix recommends", async () => {
    const body = (style: string) =>
      update(`for(const el of items){el.style.${style}=v;w+=stage.clientWidth}`);
    expect(await scan(body("transform"))).toEqual([]);
    expect(await scan(body("width"))).toMatchObject([{ code: "perf_layout_loop" }]);
  });
});
