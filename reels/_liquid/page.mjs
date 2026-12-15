// Shared page builder for the canvas-drawn light Liquid Glass reels.
//   import { build } from "../_liquid/page.mjs"; build({ dir: import.meta.url, title, DUR, cfg, panels })
import fs from "node:fs";
import { C, BT, css, ORBS } from "./lib.mjs";
export { C, BT, glass } from "./lib.mjs";
const W = 1080, H = 1920;
export function build({ dir, title, DUR, cfg, panels, sched }) {
  const here = new URL("./", dir);
  const f = (p) => new URL(p, here);
  const common = fs.readFileSync(new URL("./cv_common.js", import.meta.url), "utf8");
  const anim = fs.readFileSync(f("./anim.js"), "utf8");
  fs.mkdirSync(f("./assets/"), { recursive: true });
  fs.writeFileSync(f("./assets/sched.json"), JSON.stringify(Object.assign({ dur: DUR }, sched)));
  const orbDivs = [["o4", -80, 1380, 620, "255,70,120,.55"], ["o5", -120, 700, 620, "0,136,255,.45"], ["o6", 640, 60, 600, "176,38,255,.38"]]
    .map(([id, x, y, s, c]) => `<div class="orb" id="${id}" style="left:${x}px;top:${y}px;width:${s}px;height:${s}px;background:radial-gradient(closest-side,rgba(${c}),rgba(${c.split(",").slice(0, 3).join(",")},0))"></div>`).join("\n");
  const page = (gsapSrc) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=${W}, height=${H}"><title>${title}</title>
<style>${css(W, H)}#cv{position:absolute;left:0;top:0;width:${W}px;height:${H}px}</style></head>
<body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${DUR}" data-width="${W}" data-height="${H}" data-fps="60">
<div id="orbs" data-layout-ignore>${ORBS(W, H).split("\n").map((l, i) => l.replace('class="orb"', `class="orb" id="o${i + 1}"`)).join("\n")}
${orbDivs}</div>
${panels}
<canvas id="cv" data-layout-allow-overflow data-layout-ignore></canvas>
<audio id="sfx" class="clip" src="assets/sfx.wav" data-start="0" data-duration="${DUR}" data-track-index="2" data-volume="1"></audio>
</div>
<script src="${gsapSrc}"></script>
<script>window.__CFG = ${JSON.stringify(Object.assign({ DUR, COL: C, BT }, cfg))};
${common}
${anim}</script></body></html>
`;
  fs.writeFileSync(f("./index.html"), page("https://cdnjs.cloudflare.com/ajax/libs/gsap/3.12.5/gsap.min.js"));
  fs.mkdirSync(f("./dist/"), { recursive: true });
  fs.writeFileSync(f("./dist/index.html"), page("vendor/gsap/gsap.min.js"));
  fs.cpSync(new URL("./vendor/gsap/", import.meta.url), f("./dist/vendor/gsap/"), { recursive: true });
  fs.cpSync(new URL("./fonts/", import.meta.url), f("./dist/assets/fonts/"), { recursive: true });
  fs.cpSync(new URL("./fonts/", import.meta.url), f("./assets/fonts/"), { recursive: true });
  if (fs.existsSync(f("./assets/sfx.wav"))) fs.copyFileSync(f("./assets/sfx.wav"), f("./dist/assets/sfx.wav"));
  fs.copyFileSync(f("./assets/sched.json"), f("./dist/assets/sched.json"));
  fs.writeFileSync(f("./.gitignore"), "out/\nsnapshots/\n");
  console.log("built index.html + dist/");
}
