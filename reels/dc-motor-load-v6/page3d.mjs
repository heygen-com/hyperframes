// Page builder for the 3D (three.js) reels: a WebGL canvas under the 2D overlay canvas; anim.js runs as an ES module.
import fs from "node:fs";
import { C, BT, css, ORBS } from "../_liquid/lib.mjs";
const W = 1080, H = 1920;
export function buildPage({ dir, title, DUR, cfg, sched }) {
  const here = new URL("./", dir), f = (p) => new URL(p, here);
  const common = fs.readFileSync(new URL("../_liquid/cv_common.js", import.meta.url), "utf8");
  const anim = fs.readFileSync(f("./anim.js"), "utf8");
  fs.mkdirSync(f("./assets/"), { recursive: true });
  fs.writeFileSync(f("./assets/sched.json"), JSON.stringify(Object.assign({ dur: DUR }, sched)));
  const orbDivs = [["o4", -80, 1380, 620, "255,70,120,.45"], ["o5", -120, 700, 620, "0,136,255,.40"], ["o6", 640, 60, 600, "176,38,255,.34"]]
    .map(([id, x, y, s, c]) => `<div class="orb" id="${id}" style="left:${x}px;top:${y}px;width:${s}px;height:${s}px;background:radial-gradient(closest-side,rgba(${c}),rgba(${c.split(",").slice(0, 3).join(",")},0))"></div>`).join("\n");
  // a cleaner field than the grid cards: soft pink -> lilac -> sky, no grid
  const field = `<style>#root{background-image:radial-gradient(1300px 1000px at 0% 0%,#FFD0E2 0%,rgba(255,208,226,0) 62%),radial-gradient(1200px 1000px at 100% 38%,#D9CCFF 0%,rgba(217,204,255,0) 60%),radial-gradient(1300px 900px at 20% 100%,#CDE6FF 0%,rgba(205,230,255,0) 62%),linear-gradient(#F7F5FF,#EEF3FF)!important}</style>`;
  const page = (gsapSrc) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=${W}, height=${H}"><title>${title}</title>
<style>${css(W, H)}#cv,#gl{position:absolute;left:0;top:0;width:${W}px;height:${H}px}#gl{-webkit-mask-image:linear-gradient(to bottom,transparent 0px,transparent 316px,#000 372px,#000 1000px,transparent 1060px);mask-image:linear-gradient(to bottom,transparent 0px,transparent 316px,#000 372px,#000 1000px,transparent 1060px)}</style>${field}
<script type="importmap">{"imports":{"three":"./assets/three/three.module.min.js","three/addons/":"./assets/three/addons/"}}</script></head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${DUR}" data-width="${W}" data-height="${H}" data-fps="60">
<div id="orbs" data-layout-ignore>${ORBS(W, H).split("\n").map((l, i) => l.replace('class="orb"', `class="orb" id="o${i + 1}"`)).join("\n")}
${orbDivs}</div>
<canvas id="gl" data-layout-allow-overflow data-layout-ignore></canvas>
<canvas id="cv" data-layout-allow-overflow data-layout-ignore></canvas>
<audio id="sfx" class="clip" src="assets/sfx.wav" data-start="0" data-duration="${DUR}" data-track-index="2" data-volume="1"></audio>
</div>
<script src="${gsapSrc}"></script>
<script>window.__CFG = ${JSON.stringify(Object.assign({ DUR, COL: C, BT }, cfg))};
${common}</script>
<script type="module">
${anim}</script></body></html>
`;
  fs.writeFileSync(f("./index.html"), page("https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/gsap.min.js"));
  fs.mkdirSync(f("./dist/"), { recursive: true });
  fs.writeFileSync(f("./dist/index.html"), page("vendor/gsap/gsap.min.js"));
  const L = (p) => new URL(p, import.meta.url);
  fs.cpSync(L("../_liquid/vendor/gsap/"), f("./dist/vendor/gsap/"), { recursive: true });
  fs.cpSync(L("../_liquid/fonts/"), f("./dist/assets/fonts/"), { recursive: true });
  fs.cpSync(L("../_liquid/fonts/"), f("./assets/fonts/"), { recursive: true });
  fs.cpSync(f("./assets/three/"), f("./dist/assets/three/"), { recursive: true });
  if (fs.existsSync(f("./assets/sfx.wav"))) fs.copyFileSync(f("./assets/sfx.wav"), f("./dist/assets/sfx.wav"));
  fs.copyFileSync(f("./assets/sched.json"), f("./dist/assets/sched.json"));
  fs.writeFileSync(f("./.gitignore"), "out/\nsnapshots/\n");
  console.log("built index.html + dist/");
}
