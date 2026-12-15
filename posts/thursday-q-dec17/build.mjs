// Thursday question post (hard): 2 slides, 1080x1350, light Liquid Glass.   node build.mjs && node shoot.mjs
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
const G = [Q(2), Q(3), Q(4)], Hh = [Q(1, 2), Q(1, 3), Q(1, 4)], one = Q(1), neg = Q(-1);
// each block closes on itself: G/(1+GH)
const cl = G.map((g, i) => div(g, add(one, mul(g, Hh[i]))));
const byBlocks = mul(mul(cl[0], cl[1]), cl[2]);
// Mason: P1 = G1G2G3, three non-touching loops Li = -GiHi, Delta = 1 - sum L + sum LiLj - L1L2L3, Delta1 = 1
const L = G.map((g, i) => mul(neg, mul(g, Hh[i])));
const P1 = mul(mul(G[0], G[1]), G[2]);
const sumL = add(add(L[0], L[1]), L[2]);
const pairs = add(add(mul(L[0], L[1]), mul(L[0], L[2])), mul(L[1], L[2]));
const trip = mul(mul(L[0], L[1]), L[2]);
const Delta = add(add(add(one, mul(neg, sumL)), pairs), mul(neg, trip));
const byMason = div(P1, Delta);
// node-equation solve: x1 = G1 (R - H1 x1) ... each stage: y_i = G_i/(1+G_iH_i) y_{i-1}
let yv = one; for (let i = 0; i < 3; i++) yv = div(mul(G[i], yv), add(one, mul(G[i], Hh[i])));
const OPT = { A: Q(3), B: Q(24, 7), C: Q(8), D: Q(6) };
const right = Object.keys(OPT).filter((k) => eq(OPT[k], byBlocks));
const trap7 = add(add(one, Q(3)), Q(3)), trap4 = add(one, Q(3));
if (!(eq(cl[0], Q(1)) && eq(cl[1], Q(3, 2)) && eq(cl[2], Q(2)) && eq(byBlocks, Q(3)) && eq(P1, Q(24)) && eq(L[0], neg) && eq(L[1], neg) && eq(L[2], neg) && eq(Delta, Q(8)) && eq(byMason, Q(3)) && eq(yv, Q(3)) && right.join() === "A" && eq(div(P1, trap7), OPT.B) && eq(div(P1, trap4), OPT.D))) throw new Error("maths mismatch");
console.log("maths ok: closures 1, 3/2, 2 -> 3; Mason P1=24, L=-1 x3, Delta=1+3+3+1=8 -> 3; unique answer A; traps 24/7 (no triple term), 6 (1+sumL only), 8 (Delta)");

const Y0 = 560;
const gb = (id, cx, cy, w, h, letter, col, size = 40) =>
  glass(id, cx - w / 2, cy - h / 2, w, h, 18, "chip", `border:3px solid ${col};`) + box({ cx, cy, w, h, size, color: col, html: tx(letter) });
const A = [145, 420, 695]; // sum junction x of each stage
const paths = A.map((a, i) => {
  const nxt = i < 2 ? A[i + 1] - 27 : 940, bx = a + 170, hx = a + 90;
  return `<path d="M${i === 0 ? 82 : A[i - 1] + 170 + 0},${Y0} L${a - 27},${Y0}" marker-end="url(#ah)"/><path d="M${a + 27},${Y0} L${a + 42},${Y0}" /><path d="M${a + 138},${Y0} L${bx},${Y0}"/><path d="M${bx},${Y0} L${nxt},${Y0}" marker-end="url(#ah)"/>`;
}).join("");
const fb = A.map((a) => `<path d="M${a + 170},${Y0} L${a + 170},700 L${a + 138},700"/><path d="M${a + 42},700 L${a},700 L${a},${Y0 + 30}" marker-end="url(#ahr)"/>`).join("");
const svgDiagram = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="position:absolute;left:0;top:0" xmlns="http://www.w3.org/2000/svg">
<defs>
<marker id="ah" markerWidth="14" markerHeight="14" markerUnits="userSpaceOnUse" refX="12" refY="7" orient="auto"><path d="M0,0 L14,7 L0,14 Z" fill="${C.ink}" opacity=".75"/></marker>
<marker id="ahr" markerWidth="14" markerHeight="14" markerUnits="userSpaceOnUse" refX="12" refY="7" orient="auto"><path d="M0,0 L14,7 L0,14 Z" fill="${C.red}"/></marker>
</defs>
<g fill="none" stroke="${C.ink}" stroke-opacity=".7" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">${paths}</g>
<g fill="none" stroke="${C.red}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="14 10">${fb}</g>
<g fill="${C.ink}">${A.map((a) => `<circle cx="${a + 170}" cy="${Y0}" r="7"/>`).join("")}<circle cx="82" cy="${Y0}" r="7"/></g>
<g fill="rgba(255,255,255,.95)" stroke="${C.ink}" stroke-width="3.4">${A.map((a) => `<circle cx="${a}" cy="${Y0}" r="26"/>`).join("")}</g>
</svg>`;
const signs = A.map((a) => box({ cx: a - 34, cy: Y0 - 38, w: 40, h: 40, size: 40, color: C.ink, html: tx("+") }) + box({ cx: a + 24, cy: Y0 + 52, w: 40, h: 40, size: 40, color: C.red, html: tx("-") })).join("");
const labelsRC =
  box({ cx: 82, cy: Y0 + 48, w: 60, h: 50, size: 44, color: C.ink, html: tx("R") }) +
  box({ cx: 978, cy: Y0, w: 60, h: 50, size: 44, color: C.ink, html: tx("C") });
const diagram = svgDiagram + A.map((a, i) => gb("", a + 90, Y0, 96, 84, `G_${i + 1}`, BT) + gb("", a + 90, 700, 96, 70, `H_${i + 1}`, C.red)).join("") + signs + labelsRC;
const vals = ["G_1=2,\\ H_1=0.5", "G_2=3,\\ H_2=1/3", "G_3=4,\\ H_3=0.25"];
const chips = vals.map((v, i) => { const x = 60 + i * 330; return glass("", x, 800, 300, 84, 26, "chip") + box({ cx: x + 150, cy: 842, w: 300, h: 60, size: 32, color: C.ink, html: tx(v) }); }).join("");
const OPTS = [["A", "3"], ["B", "24/7"], ["C", "8"], ["D", "6"]];
const opts = OPTS.map(([k, v], i) => {
  const x = 60 + (i % 2) * 486, y = 930 + Math.floor(i / 2) * 128;
  return glass("", x, y, 474, 108, 34, "chip") + box({ cx: x + 110, cy: y + 54, w: 130, h: 80, size: 56, color: [C.red, BT, C.purple, C.red][i], html: tx(it(k + ")")) }) + box({ cx: x + 290, cy: y + 54, w: 260, h: 80, size: 62, color: C.ink, html: tx(v) });
}).join("");
const wm = box({ cx: 540, cy: 1292, w: 600, h: 40, size: 28, color: "rgba(20,33,61,.45)", html: tx(it("@MAE.Academy")) });
const slide1 = `
${glass("", 60, 52, 960, 110, 40, "chip")}
${box({ cx: 385, cy: 107, w: 600, h: 70, size: 42, color: C.red, html: tx("\\textbf{\\textit{THURSDAY QUESTION}}") })}
${glass("", 688, 76, 304, 62, 31, "chip", `border:2px solid ${C.purple};`)}
${box({ cx: 840, cy: 107, w: 296, h: 50, size: 27, color: C.purple, html: tx(it("NEEDS THINKING")) })}
${box({ cx: 540, cy: 262, w: 900, h: 130, size: 112, color: C.red, html: tx("\\textbf{\\textit{FIND C/R}}"), style: "text-shadow:0 4px 26px rgba(255,0,68,.25)" })}
${glass("", 60, 370, 960, 400, 44)}
${diagram}
${chips}
${opts}
${box({ cx: 540, cy: 1250, w: 960, h: 60, size: 38, color: BT, html: tx(it("Answer in the comments, then swipe")) })}
${wm}`;
const line = (id, cx, cy, size, tex, col = C.ink) => box({ id, cx, cy, w: 900, h: size * 1.5, size, color: col, html: tx(tex) });
const slide2 = `
${box({ cx: 540, cy: 140, w: 980, h: 130, size: 92, color: C.red, html: tx("\\textbf{\\textit{THE ANSWER IS A}}"), style: "text-shadow:0 4px 26px rgba(255,0,68,.25)" })}
${glass("", 380, 226, 320, 80, 40, "chip", `border:2px solid ${BT};`)}
${box({ cx: 540, cy: 266, w: 300, h: 66, size: 54, color: BT, html: tx("C/R=3") })}
${glass("", 60, 336, 960, 296, 44)}
${box({ cx: 540, cy: 378, w: 900, h: 44, size: 32, color: BT, html: tx(it("BLOCK REDUCTION: THREE LOOPS IN SERIES")) })}
${line("", 540, 448, 44, "2/(1+2\\cdot 0.5)=1,\\ \\ 3/(1+3\\cdot\\tfrac13)=3/2")}
${line("", 540, 522, 44, "4/(1+4\\cdot 0.25)=2")}
${line("", 540, 596, 50, "C/R=1\\cdot 3/2\\cdot 2=3", BT)}
${glass("", 60, 654, 960, 300, 44)}
${box({ cx: 540, cy: 696, w: 900, h: 44, size: 32, color: C.purple, html: tx(it("MASON'S RULE: THREE NON-TOUCHING LOOPS")) })}
${line("", 540, 766, 42, "P_1=2\\cdot 3\\cdot 4=24,\\ \\ L_1=L_2=L_3=-1")}
${line("", 540, 840, 44, "\\Delta=1+3+3+1=8")}
${line("", 540, 914, 48, "C/R=24\\cdot 1/8=3", C.purple)}
${glass("", 60, 974, 960, 250, 40, "chip", `border:3px solid ${C.red};`)}
${box({ cx: 190, cy: 1020, w: 200, h: 60, size: 40, color: C.red, html: tx("\\textbf{\\textit{TRAPS}}") })}
${box({ cx: 620, cy: 1060, w: 860, h: 50, size: 32, color: C.ink, html: tx("24/7\\ " + it("drops the triple term:") + "\\ \\Delta=7") })}
${box({ cx: 620, cy: 1120, w: 860, h: 50, size: 32, color: C.ink, html: tx("6\\ " + it("uses only") + "\\ 1+\\Sigma L=4") })}
${box({ cx: 620, cy: 1180, w: 860, h: 50, size: 32, color: C.ink, html: tx("8\\ " + it("is") + "\\ \\Delta\\ " + it("itself")) })}
${wm}`;
const page = (inner, name) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${name}</title><style>${css(W, H)}</style></head><body>
<div id="root">${ORBS(W, H)}${inner}</div></body></html>`;
fs.mkdirSync(new URL("./assets/", import.meta.url), { recursive: true });
fs.cpSync(new URL("../../reels/_liquid/fonts", import.meta.url), new URL("./assets/fonts", import.meta.url), { recursive: true });
fs.writeFileSync(new URL("./slide1.html", import.meta.url), page(slide1, "Thursday question"));
fs.writeFileSync(new URL("./slide2.html", import.meta.url), page(slide2, "Thursday answer"));
console.log("built slide1.html slide2.html");
