// Tuesday question post (medium): 2 slides, 1080x1350, light Liquid Glass.   node build.mjs && node shoot.mjs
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
const G1 = Q(3), H1 = Q(1), G2 = Q(4), H2 = Q(1, 2), one = Q(1);
// block reduction: inner loop G1/(1+G1 H1), then G2/(1+G2 H2), cascaded
const inner = div(G1, add(one, mul(G1, H1)));
const outer = div(G2, add(one, mul(G2, H2)));
const byBlocks = mul(inner, outer);
// Mason: P1 = G1 G2, L1 = -G1 H1, L2 = -G2 H2 (non-touching), Delta = 1 - (L1+L2) + L1 L2, Delta1 = 1
const P1 = mul(G1, G2), L1 = mul(Q(-1), mul(G1, H1)), L2 = mul(Q(-1), mul(G2, H2));
const Delta = add(add(one, mul(Q(-1), add(L1, L2))), mul(L1, L2));
const byMason = div(P1, Delta);
// node equations solved directly: x1 = R - H1 y, y = G1 x1, z = y - H2 C, C = G2 z  (R = 1)
// y = G1 (1 - H1 y) -> y = G1/(1+G1H1); C = G2 (y - H2 C) -> C = G2 y /(1+G2H2)
const y = div(G1, add(one, mul(G1, H1)));
const byNodes = div(mul(G2, y), add(one, mul(G2, H2)));
const trap = div(P1, add(add(one, Q(-1n * (L1[0] + L2[0]), 1n)), Q(0)));
if (!(eq(inner, Q(3, 4)) && eq(outer, Q(4, 3)) && eq(byBlocks, one) && eq(P1, Q(12)) && eq(L1, Q(-3)) && eq(L2, Q(-2)) && eq(Delta, Q(12)) && eq(byMason, one) && eq(byNodes, one))) throw new Error("maths mismatch");
// the trap: forgetting L1 L2 gives Delta = 1 + 3 + 2 = 6 and C/R = 12/6 = 2 (option A)
const DeltaTrap = add(add(one, Q(3)), Q(2));
if (!eq(DeltaTrap, Q(6)) || !eq(div(P1, DeltaTrap), Q(2))) throw new Error("trap mismatch");
// the four options: only C = 1 is right
const OPT = { A: Q(2), B: Q(3, 4), C: Q(1), D: Q(12) };
const right = Object.keys(OPT).filter((k) => eq(OPT[k], byBlocks));
if (right.join() !== "C") throw new Error("the options must have exactly one correct answer, C");
console.log("maths ok: inner 3/4, outer 4/3, product 1; Mason P1=12 L1=-3 L2=-2 Delta=12 -> 1; node solve 1; trap Delta=6 -> 2 (A); answer C");

// ------------------------------------------------ slide 1
const pill = (id, x, y, w, h, r, cls = "chip") => glass(id, x, y, w, h, r, cls);
const gb = (id, cx, cy, w, h, letter, col) =>
  glass(id, cx - w / 2, cy - h / 2, w, h, 18, "chip", `border:3px solid ${col};`) + box({ cx, cy, w, h, size: 44, color: col, html: tx(letter) });
const Y0 = 560; // the main row of the diagram
const svgDiagram = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="position:absolute;left:0;top:0" xmlns="http://www.w3.org/2000/svg">
<defs>
<marker id="ah" markerWidth="14" markerHeight="14" markerUnits="userSpaceOnUse" refX="12" refY="7" orient="auto"><path d="M0,0 L14,7 L0,14 Z" fill="${C.ink}" opacity=".75"/></marker>
<marker id="ahr" markerWidth="14" markerHeight="14" markerUnits="userSpaceOnUse" refX="12" refY="7" orient="auto"><path d="M0,0 L14,7 L0,14 Z" fill="${C.red}"/></marker>
</defs>
<g fill="none" stroke="${C.ink}" stroke-opacity=".7" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">
<path d="M130,${Y0} L209,${Y0}" marker-end="url(#ah)"/>
<path d="M259,${Y0} L316,${Y0}" marker-end="url(#ah)"/>
<path d="M452,${Y0} L584,${Y0}" marker-end="url(#ah)"/>
<path d="M634,${Y0} L694,${Y0}" marker-end="url(#ah)"/>
<path d="M832,${Y0} L950,${Y0}" marker-end="url(#ah)"/>
</g>
<g fill="none" stroke="${C.red}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="14 10">
<path d="M520,${Y0} L520,690 L440,690"/>
<path d="M316,690 L234,690 L234,${Y0 + 30}" marker-end="url(#ahr)"/>
<path d="M890,${Y0} L890,690 L820,690"/>
<path d="M680,690 L610,690 L610,${Y0 + 30}" marker-end="url(#ahr)"/>
</g>
<g fill="${C.ink}"><circle cx="150" cy="${Y0}" r="7"/><circle cx="520" cy="${Y0}" r="7"/><circle cx="890" cy="${Y0}" r="7"/></g>
<g fill="rgba(255,255,255,.95)" stroke="${C.ink}" stroke-width="3.4"><circle cx="234" cy="${Y0}" r="26"/><circle cx="610" cy="${Y0}" r="26"/></g>
</svg>`;
const signs = [
  box({ cx: 190, cy: Y0 - 38, w: 40, h: 40, size: 40, color: C.ink, html: tx("+") }),
  box({ cx: 256, cy: Y0 + 52, w: 40, h: 40, size: 40, color: C.red, html: tx("-") }),
  box({ cx: 566, cy: Y0 - 38, w: 40, h: 40, size: 40, color: C.ink, html: tx("+") }),
  box({ cx: 632, cy: Y0 + 52, w: 40, h: 40, size: 40, color: C.red, html: tx("-") }),
].join("");
const labelsRC =
  box({ cx: 100, cy: Y0, w: 60, h: 50, size: 44, color: C.ink, html: tx("R") }) +
  box({ cx: 985, cy: Y0, w: 60, h: 50, size: 44, color: C.ink, html: tx("C") });
const diagram =
  svgDiagram + gb("g1", 384, Y0, 136, 90, "G_1", BT) + gb("g2", 763, Y0, 136, 90, "G_2", BT) + gb("h1", 378, 690, 124, 80, "H_1", C.red) + gb("h2", 750, 690, 124, 80, "H_2", C.red) + signs + labelsRC;
const vals = ["G_1=3", "H_1=1", "G_2=4", "H_2=0.5"];
const chips = vals.map((v, i) => { const x = 60 + i * 246; return glass("", x, 800, 222, 84, 26, "chip") + box({ cx: x + 111, cy: 842, w: 222, h: 60, size: 38, color: C.ink, html: tx(v) }); }).join("");
const OPTS = [["A", "2"], ["B", "3/4"], ["C", "1"], ["D", "12"]];
const opts = OPTS.map(([k, v], i) => {
  const x = 60 + (i % 2) * 486, y = 930 + Math.floor(i / 2) * 128;
  return glass("", x, y, 474, 108, 34, "chip") + box({ cx: x + 110, cy: y + 54, w: 130, h: 80, size: 56, color: [C.red, BT, C.purple, C.red][i], html: tx(it(k + ")")) }) + box({ cx: x + 290, cy: y + 54, w: 260, h: 80, size: 62, color: C.ink, html: tx(v) });
}).join("");
const wm = box({ cx: 540, cy: 1292, w: 600, h: 40, size: 28, color: "rgba(20,33,61,.45)", html: tx(it("@MAE.Academy")) });
const slide1 = `
${glass("", 60, 52, 960, 110, 40, "chip")}
${box({ cx: 400, cy: 107, w: 620, h: 70, size: 50, color: C.red, html: tx("\\textbf{\\textit{TUESDAY QUESTION}}") })}
${glass("", 748, 76, 244, 62, 31, "chip", `border:2px solid ${C.purple};`)}
${box({ cx: 870, cy: 107, w: 240, h: 50, size: 36, color: C.purple, html: tx(it("MEDIUM")) })}
${box({ cx: 540, cy: 262, w: 900, h: 130, size: 112, color: C.red, html: tx("\\textbf{\\textit{FIND C/R}}"), style: "text-shadow:0 4px 26px rgba(255,0,68,.25)" })}
${glass("", 60, 370, 960, 400, 44)}
${diagram}
${chips}
${opts}
${box({ cx: 540, cy: 1250, w: 960, h: 60, size: 38, color: BT, html: tx(it("Answer in the comments, then swipe")) })}
${wm}`;

// ------------------------------------------------ slide 2
const line = (id, cx, cy, size, tex, col = C.ink) => box({ id, cx, cy, w: 900, h: size * 1.5, size, color: col, html: tx(tex) });
const slide2 = `
${box({ cx: 540, cy: 140, w: 980, h: 130, size: 92, color: C.red, html: tx("\\textbf{\\textit{THE ANSWER IS C}}"), style: "text-shadow:0 4px 26px rgba(255,0,68,.25)" })}
${glass("", 350, 226, 380, 80, 40, "chip", `border:2px solid ${BT};`)}
${box({ cx: 540, cy: 266, w: 360, h: 66, size: 54, color: BT, html: tx("C/R=1") })}
${glass("", 60, 336, 960, 296, 44)}
${box({ cx: 540, cy: 378, w: 900, h: 44, size: 32, color: BT, html: tx(it("BLOCK REDUCTION: TWO LOOPS IN SERIES")) })}
${line("", 540, 448, 46, "G_1/(1+G_1H_1)=3/(1+3)=3/4")}
${line("", 540, 522, 46, "G_2/(1+G_2H_2)=4/(1+2)=4/3")}
${line("", 540, 596, 50, "C/R=(3/4)(4/3)=1", BT)}
${glass("", 60, 654, 960, 380, 44)}
${box({ cx: 540, cy: 696, w: 900, h: 44, size: 32, color: C.purple, html: tx(it("MASON'S RULE: THE LOOPS DO NOT TOUCH")) })}
${line("", 540, 766, 44, "P_1=G_1G_2=12")}
${line("", 540, 840, 42, "L_1=-G_1H_1=-3,\\ \\ L_2=-G_2H_2=-2")}
${line("", 540, 914, 44, "\\Delta=1+3+2+6=12")}
${line("", 540, 988, 48, "C/R=P_1\\Delta_1/\\Delta=12\\cdot 1/12=1", C.purple)}
${glass("", 60, 1056, 960, 150, 40, "chip", `border:3px solid ${C.red};`)}
${box({ cx: 190, cy: 1131, w: 200, h: 60, size: 40, color: C.red, html: tx("\\textbf{\\textit{TRAP}}") })}
${box({ cx: 620, cy: 1131, w: 760, h: 110, size: 34, color: C.ink, html: tx(it("Forget") + "\\ L_1L_2\\ " + it("and") + "\\ \\Delta=6,\\ " + it("giving") + "\\ 2\\ " + it("(option A).")) })}
${wm}`;

const page = (inner, name) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${name}</title><style>${css(W, H)}</style></head><body>
<div id="root">${ORBS(W, H)}${inner}</div></body></html>`;
fs.mkdirSync(new URL("./assets/", import.meta.url), { recursive: true });
fs.cpSync(new URL("../../reels/_liquid/fonts", import.meta.url), new URL("./assets/fonts", import.meta.url), { recursive: true });
fs.writeFileSync(new URL("./slide1.html", import.meta.url), page(slide1, "Tuesday question"));
fs.writeFileSync(new URL("./slide2.html", import.meta.url), page(slide2, "Tuesday answer"));
console.log("built slide1.html slide2.html");
