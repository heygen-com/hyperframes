// Sunday question post (easy): 2 slides, 1080x1350, light Liquid Glass.   node build.mjs && node shoot.mjs
import fs from "node:fs";
import { C, BT, tx, it, box, glass, css, ORBS } from "../../reels/_liquid/lib.mjs";
const W = 1080, H = 1350;

// ------------------------------------------------ the maths, exactly (rational arithmetic)
const gcd = (a, b) => (b === 0n ? (a < 0n ? -a : a) : gcd(b, a % b));
const Q = (n, d = 1n) => { n = BigInt(n); d = BigInt(d); const g = gcd(n, d) || 1n; const s = d < 0n ? -1n : 1n; return [s * n / g, s * d / g]; };
const add = (x, y) => Q(x[0] * y[1] + y[0] * x[1], x[1] * y[1]);
const mul = (x, y) => Q(x[0] * y[0], x[1] * y[1]);
const div = (x, y) => Q(x[0] * y[1], x[1] * y[0]);
const eq = (x, y) => x[0] === y[0] && x[1] === y[1];
const G = Q(9), one = Q(1);
const closed = div(G, add(one, G));          // C/R = G/(1+G)
// Mason: P1 = G, L1 = -G, Delta = 1 + G, Delta1 = 1
const L1 = mul(Q(-1), G), Delta = add(one, mul(Q(-1), L1)), byMason = div(G, Delta);
// node equations: e = R - C, C = G e -> C = G (1 - C) -> C = G/(1+G)
const byNodes = div(G, add(one, G));
const OPT = { A: Q(9), B: Q(9, 10), C: Q(10, 9), D: Q(1, 10) };
const right = Object.keys(OPT).filter((k) => eq(OPT[k], closed));
if (right.join() !== "B" || !eq(closed, Q(9, 10)) || !eq(byMason, closed) || !eq(byNodes, closed) || !eq(Delta, Q(10))) throw new Error("maths mismatch");
// the traps: A = open loop G; C = inverse (1+G)/G; D = 1/(1+G)
if (!eq(div(add(one, G), G), OPT.C) || !eq(div(one, add(one, G)), OPT.D)) throw new Error("trap mismatch");
console.log("maths ok: C/R = 9/10; Mason P1=9 L1=-9 Delta=10; unique correct option B; traps 9, 10/9, 1/10");

const Y0 = 560;
const gb = (id, cx, cy, w, h, letter, col) =>
  glass(id, cx - w / 2, cy - h / 2, w, h, 18, "chip", `border:3px solid ${col};`) + box({ cx, cy, w, h, size: 44, color: col, html: tx(letter) });
const svgDiagram = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="position:absolute;left:0;top:0" xmlns="http://www.w3.org/2000/svg">
<defs>
<marker id="ah" markerWidth="14" markerHeight="14" markerUnits="userSpaceOnUse" refX="12" refY="7" orient="auto"><path d="M0,0 L14,7 L0,14 Z" fill="${C.ink}" opacity=".75"/></marker>
<marker id="ahr" markerWidth="14" markerHeight="14" markerUnits="userSpaceOnUse" refX="12" refY="7" orient="auto"><path d="M0,0 L14,7 L0,14 Z" fill="${C.red}"/></marker>
</defs>
<g fill="none" stroke="${C.ink}" stroke-opacity=".7" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">
<path d="M130,${Y0} L284,${Y0}" marker-end="url(#ah)"/>
<path d="M336,${Y0} L452,${Y0}" marker-end="url(#ah)"/>
<path d="M628,${Y0} L950,${Y0}" marker-end="url(#ah)"/>
</g>
<g fill="none" stroke="${C.red}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="14 10">
<path d="M800,${Y0} L800,690 L310,690 L310,${Y0 + 30}" marker-end="url(#ahr)"/>
</g>
<g fill="${C.ink}"><circle cx="800" cy="${Y0}" r="7"/><circle cx="170" cy="${Y0}" r="7"/></g>
<g fill="rgba(255,255,255,.95)" stroke="${C.ink}" stroke-width="3.4"><circle cx="310" cy="${Y0}" r="26"/></g>
</svg>`;
const signs = [
  box({ cx: 266, cy: Y0 - 38, w: 40, h: 40, size: 40, color: C.ink, html: tx("+") }),
  box({ cx: 332, cy: Y0 + 52, w: 40, h: 40, size: 40, color: C.red, html: tx("-") }),
].join("");
const labelsRC =
  box({ cx: 100, cy: Y0, w: 60, h: 50, size: 44, color: C.ink, html: tx("R") }) +
  box({ cx: 985, cy: Y0, w: 60, h: 50, size: 44, color: C.ink, html: tx("C") });
const diagram = svgDiagram + gb("g", 540, Y0, 176, 100, "G", BT) + signs + labelsRC +
  box({ cx: 555, cy: 740, w: 300, h: 50, size: 34, color: C.red, html: tx(it("unity feedback")) });
const chips = glass("", 330, 800, 420, 84, 26, "chip") + box({ cx: 540, cy: 842, w: 420, h: 60, size: 44, color: C.ink, html: tx("G=9") });
const OPTS = [["A", "9"], ["B", "9/10"], ["C", "10/9"], ["D", "1/10"]];
const opts = OPTS.map(([k, v], i) => {
  const x = 60 + (i % 2) * 486, y = 930 + Math.floor(i / 2) * 128;
  return glass("", x, y, 474, 108, 34, "chip") + box({ cx: x + 110, cy: y + 54, w: 130, h: 80, size: 56, color: [C.red, BT, C.purple, C.red][i], html: tx(it(k + ")")) }) + box({ cx: x + 290, cy: y + 54, w: 260, h: 80, size: 62, color: C.ink, html: tx(v) });
}).join("");
const wm = box({ cx: 540, cy: 1292, w: 600, h: 40, size: 28, color: "rgba(20,33,61,.45)", html: tx(it("@MAE.Academy")) });
const slide1 = `
${glass("", 60, 52, 960, 110, 40, "chip")}
${box({ cx: 400, cy: 107, w: 620, h: 70, size: 50, color: C.red, html: tx("\\textbf{\\textit{SUNDAY QUESTION}}") })}
${glass("", 748, 76, 244, 62, 31, "chip", `border:2px solid ${C.purple};`)}
${box({ cx: 870, cy: 107, w: 240, h: 50, size: 36, color: C.purple, html: tx(it("EASY")) })}
${box({ cx: 540, cy: 262, w: 900, h: 130, size: 112, color: C.red, html: tx("\\textbf{\\textit{FIND C/R}}"), style: "text-shadow:0 4px 26px rgba(255,0,68,.25)" })}
${glass("", 60, 370, 960, 400, 44)}
${diagram}
${chips}
${opts}
${box({ cx: 540, cy: 1250, w: 960, h: 60, size: 38, color: BT, html: tx(it("Answer in the comments, then swipe")) })}
${wm}`;
const line = (id, cx, cy, size, tex, col = C.ink) => box({ id, cx, cy, w: 900, h: size * 1.5, size, color: col, html: tx(tex) });
const slide2 = `
${box({ cx: 540, cy: 140, w: 980, h: 130, size: 92, color: C.red, html: tx("\\textbf{\\textit{THE ANSWER IS B}}"), style: "text-shadow:0 4px 26px rgba(255,0,68,.25)" })}
${glass("", 330, 226, 420, 80, 40, "chip", `border:2px solid ${BT};`)}
${box({ cx: 540, cy: 266, w: 400, h: 66, size: 54, color: BT, html: tx("C/R=9/10") })}
${glass("", 60, 336, 960, 250, 44)}
${box({ cx: 540, cy: 378, w: 900, h: 44, size: 32, color: BT, html: tx(it("CLOSED-LOOP FORMULA")) })}
${line("", 540, 460, 52, "C/R=G/(1+GH)\\ ,\\ H=1")}
${line("", 540, 540, 56, "C/R=9/(1+9)=9/10", BT)}
${glass("", 60, 606, 960, 300, 44)}
${box({ cx: 540, cy: 648, w: 900, h: 44, size: 32, color: C.purple, html: tx(it("MASON'S RULE")) })}
${line("", 540, 722, 44, "P_1=G=9,\\ \\ L_1=-G=-9")}
${line("", 540, 796, 44, "\\Delta=1-L_1=10")}
${line("", 540, 866, 48, "C/R=9/10", C.purple)}
${glass("", 60, 960, 960, 250, 40, "chip", `border:3px solid ${C.red};`)}
${box({ cx: 190, cy: 1040, w: 200, h: 60, size: 40, color: C.red, html: tx("\\textbf{\\textit{TRAPS}}") })}
${box({ cx: 620, cy: 1040, w: 760, h: 50, size: 36, color: C.ink, html: tx("9\\ " + it("is the open loop")) })}
${box({ cx: 620, cy: 1100, w: 760, h: 50, size: 36, color: C.ink, html: tx("10/9\\ " + it("is inverted")) })}
${box({ cx: 620, cy: 1160, w: 760, h: 50, size: 36, color: C.ink, html: tx("1/10\\ " + it("forgets the numerator")) })}
${wm}`;
const page = (inner, name) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${name}</title><style>${css(W, H)}</style></head><body>
<div id="root">${ORBS(W, H)}${inner}</div></body></html>`;
fs.mkdirSync(new URL("./assets/", import.meta.url), { recursive: true });
fs.cpSync(new URL("../../reels/_liquid/fonts", import.meta.url), new URL("./assets/fonts", import.meta.url), { recursive: true });
fs.writeFileSync(new URL("./slide1.html", import.meta.url), page(slide1, "Sunday question"));
fs.writeFileSync(new URL("./slide2.html", import.meta.url), page(slide2, "Sunday answer"));
console.log("built slide1.html slide2.html");
