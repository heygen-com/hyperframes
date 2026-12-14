// Shared pieces of the light Liquid Glass identity (red / blue / purple on a pale pastel field).
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const here = new URL("./", import.meta.url);
const katexMod = require("./vendor/katex/katex.min.cjs");
export const katex = katexMod.renderToString ? katexMod : katexMod.default;
export const C = { red: "#FF0044", blue: "#0088FF", purple: "#B026FF", ink: "#14213D" };
export const BT = "#0072DC"; // blue for reading text on pale glass (3:1 or better)
export const tx = (s) => katex.renderToString(s, { throwOnError: true, output: "html", strict: "error" });
export const it = (s) => `\\textit{${s}}`;
export const box = ({ id, cx, cy, w, h, size, color, html, cls = "", style = "" }) =>
  `<div ${id ? `id="${id}"` : ""} class="t ${cls}" style="left:${cx - w / 2}px;top:${cy - h / 2}px;width:${w}px;height:${h}px;font-size:${size}px;color:${color};${style}">${html}</div>`;
export const glass = (id, x, y, w, h, r, cls = "", extra = "") =>
  `<div ${id ? `id="${id}"` : ""} class="glass ${cls}" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px;border-radius:${r}px;${extra}"><i class="tint"></i><i class="sp"></i><i class="sh"></i></div>`;
export function css(W, H, fontsUrl = "assets/fonts") {
  let k = fs.readFileSync(new URL("./vendor/katex/katex.min.css", here), "utf8");
  k = k.replace(/url\(fonts\/([^)]+?)\.woff2\) format\("woff2"\),url\(fonts\/[^)]+?\.woff\) format\("woff"\),url\(fonts\/[^)]+?\.ttf\) format\("truetype"\)/g, `url(${fontsUrl}/$1.woff2) format("woff2")`);
  return `${k}
.katex{font-size:1em !important;text-rendering:geometricPrecision}
*{margin:0;padding:0;box-sizing:border-box}
html,body{background:#F3F5FC;width:${W}px;height:${H}px;overflow:hidden}
#root{position:absolute;left:0;top:0;width:${W}px;height:${H}px;overflow:hidden;background-color:#F3F5FC;
  background-image:linear-gradient(rgba(110,130,190,.10) 2px,transparent 2px),linear-gradient(90deg,rgba(110,130,190,.10) 2px,transparent 2px),
    radial-gradient(${W}px ${W}px at 0% 0%,#FFC6DC 0%,rgba(255,198,220,0) 62%),
    radial-gradient(${W * 0.9}px ${H * 0.57}px at 100% 38%,#B9DCFF 0%,rgba(185,220,255,0) 64%),
    radial-gradient(${W}px ${H * 0.52}px at 0% 100%,#D6C7FF 0%,rgba(214,199,255,0) 64%);
  background-size:60px 60px,60px 60px,100% 100%,100% 100%,100% 100%}
.t{position:absolute;display:flex;align-items:center;justify-content:center;white-space:nowrap;line-height:1}
.orb{position:absolute;border-radius:50%}
.glass{position:absolute;overflow:hidden;
  background:linear-gradient(135deg,rgba(255,255,255,.66) 0%,rgba(255,255,255,.30) 48%,rgba(255,255,255,.44) 100%);
  -webkit-backdrop-filter:blur(26px) saturate(1.7);backdrop-filter:blur(26px) saturate(1.7);
  border:1.5px solid rgba(255,255,255,.78);
  box-shadow:0 34px 60px -26px rgba(70,80,170,.36),0 10px 22px -10px rgba(70,80,170,.22),inset 0 2px 0 rgba(255,255,255,.95),inset 0 -2px 0 rgba(255,255,255,.35),inset 0 0 46px rgba(255,255,255,.28)}
.glass>i{position:absolute;display:block;pointer-events:none}
.glass>i.tint{left:0;top:0;right:0;bottom:0;background:rgba(255,255,255,0)}
.glass>i.sp{left:0;top:0;right:0;bottom:0;background:radial-gradient(120% 70% at 12% -8%,rgba(255,255,255,.75),rgba(255,255,255,0) 58%),radial-gradient(90% 60% at 100% 112%,rgba(255,255,255,.35),rgba(255,255,255,0) 60%)}
.glass>i.sh{left:0;top:-12%;width:30%;height:124%;background:linear-gradient(100deg,rgba(255,255,255,0),rgba(255,255,255,.7) 50%,rgba(255,255,255,0));transform:translateX(-300%) skewX(-18deg)}
.chip,.strip{box-shadow:0 18px 30px -16px rgba(70,80,170,.34),0 6px 12px -6px rgba(70,80,170,.2),inset 0 2px 0 rgba(255,255,255,.95),inset 0 -2px 0 rgba(255,255,255,.35),inset 0 0 30px rgba(255,255,255,.3)}
.chip,.strip{-webkit-backdrop-filter:none;backdrop-filter:none;background:linear-gradient(135deg,rgba(255,255,255,.84) 0%,rgba(255,255,255,.56) 52%,rgba(255,255,255,.72) 100%)}
`;
}
export const ORBS = (W, H) => `<div class="orb" style="left:${-0.2 * W}px;top:${0.04 * H}px;width:${0.7 * W}px;height:${0.7 * W}px;background:radial-gradient(closest-side,rgba(255,150,196,.95),rgba(255,150,196,0))"></div>
<div class="orb" style="left:${0.55 * W}px;top:${0.3 * H}px;width:${0.75 * W}px;height:${0.75 * W}px;background:radial-gradient(closest-side,rgba(120,190,255,.95),rgba(120,190,255,0))"></div>
<div class="orb" style="left:${-0.24 * W}px;top:${0.66 * H}px;width:${0.75 * W}px;height:${0.75 * W}px;background:radial-gradient(closest-side,rgba(190,165,255,.95),rgba(190,165,255,0))"></div>`;
