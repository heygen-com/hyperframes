// BLOCK DIAGRAM REDUCTION: six blocks, two loops, four moves. Every move highlights the part it reduces (colour = the rule: blue parallel,
// red feedback, purple series), then the parts slide together and become one block; the lower panel shows the rule and the result.
(function () {
  const { T, SEC, GEO, CAP, CAPS } = window.__CFG;
  const V = CV({ title: "", sub: "", titleSize: 54, titleY: 285, banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1482, sheen: [T.u1, T.u2, T.u3, T.u4, T.six] });
  const { RED, BLUE, PURPLE, BT, clamp, ez, seg, lerp, txt, tw, dot, ctx, rrect } = V;
  const DUR = V.DUR;
  const INK = "rgba(20,33,61,.9)", INKF = "rgba(20,33,61,.72)", LINE = "#14213D";
  const win = (t, a, b, e = 0.25) => seg(t, a, a + e) * (1 - seg(t, b, b + e));
  // ---- geometry (canvas coordinates; the diagram panel is x 40-1040, y 255-1035; the diagram fills it: about 36 % of the frame height)
  const Y = 600, Y3 = 360, Y4 = 840, YH1 = 715, YH2 = 950;
  const X = { R: 62, s1: 135, G1: 230, s2: 340, G2: 445, P: 535, S: 585, G3: 680, s3: 790, Q: 880, C: 985 };
  const INN = { x: 440, w: 260, h: 130 }, PAR = { x: 710, w: 220, h: 130 }, BIG = { x: 495, w: 400, h: 130 }, TT = { x: 530, w: 340, h: 140 };
  const BW = 100, BH = 84;
  // ---- text helpers (the alpha is always explicit: txt sets its own globalAlpha)
  const B = { bold: true };
  function frac(n, d, cx, cy, size, col, a, nr) {
    const w = Math.max(tw(n, size, B), tw(d, size, B)) + 14, o = nr ? { bold: true, noRec: true } : B;
    txt(n, cx, cy - size * 0.62, size, col, a, o); txt(d, cx, cy + size * 0.64, size, col, a, o);
    ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = Math.max(3, size * 0.07); ctx.lineCap = "round"; ctx.beginPath(); ctx.moveTo(cx - w / 2, cy); ctx.lineTo(cx + w / 2, cy); ctx.stroke(); ctx.restore();
    return w;
  }
  // items: "text" | { f: [num, den] }; one expression centred at (cx, cy), shrunk so that it fits maxW
  function ex(items, cx, cy, size, col, a, maxW = 880) {
    const wid = (s) => items.reduce((w, it) => w + (typeof it === "string" ? tw(it, s, B) : Math.max(tw(it.f[0], s, B), tw(it.f[1], s, B)) + 14), 0);
    while (wid(size) > maxW && size > 34) size -= 2;
    let x = cx - wid(size) / 2; const x0 = x;
    items.forEach((it) => {
      if (typeof it === "string") { txt(it, x, cy, size, col, a, { bold: true, align: "left", noRec: true }); x += tw(it, size, B); }
      else { const w = frac(it.f[0], it.f[1], x + (Math.max(tw(it.f[0], size, B), tw(it.f[1], size, B)) + 14) / 2, cy, size, col, a); x += w; }
    });
    V.rec(items.map((i) => (typeof i === "string" ? i : i.f.join("/"))).join(" "), cx, cy, x - x0, size * 2.2);
  }
  // ---- drawing primitives
  const WIRES = [];      // [pts, colour, alpha] of the frame (the signal pulses ride on them)
  function wire(pts, col, a, arrow, dots, fade) {
    if (a <= 0.003) return;
    ctx.save(); ctx.globalAlpha = a * 0.9; ctx.strokeStyle = LINE; ctx.lineWidth = 4.5; ctx.lineJoin = "round"; ctx.lineCap = "round";
    ctx.beginPath(); pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke();
    if (arrow) { const [x1, y1] = pts[pts.length - 2], [x2, y2] = pts[pts.length - 1], an = Math.atan2(y2 - y1, x2 - x1); ctx.fillStyle = LINE; ctx.beginPath(); ctx.moveTo(x2, y2); ctx.lineTo(x2 - 15 * Math.cos(an - 0.45), y2 - 15 * Math.sin(an - 0.45)); ctx.lineTo(x2 - 15 * Math.cos(an + 0.45), y2 - 15 * Math.sin(an + 0.45)); ctx.closePath(); ctx.fill(); }
    ctx.restore();
    if (dots) WIRES.push([pts, dots, a, fade]);
  }
  // signal pulses: 90 px apart, 360 px/s (4 spacings per second, so the seam closes); glowing, so they read as signals racing along the arrows
  const SPD = 360, GAP = 90;
  function flow(t) {
    WIRES.forEach(([pts, col, a, fade]) => {
      const seglen = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1])), L = seglen.reduce((s, v) => s + v, 0);
      for (let d = (t * SPD) % GAP; d < L; d += GAP) {
        let r = d, k = 0; while (k < seglen.length - 1 && r > seglen[k]) { r -= seglen[k]; k++; }
        const f = r / seglen[k], x = lerp(pts[k][0], pts[k + 1][0], f), y = lerp(pts[k][1], pts[k + 1][1], f), edge = Math.min(1, Math.min(d, L - d) / 14);
        const fm = fade ? fade(x) : 1; dot(x, y, 9, col, a * 0.95 * edge * fm, 22 * fm);
        dot(x, y, 4, "#FFFFFF", a * 0.8 * edge * fm, 0);
      }
    });
    WIRES.length = 0;
  }
  function box(cx, cy, w, h, col, a, sc, draw, gl = 0) {
    if (a <= 0.003) return;
    ctx.save(); ctx.translate(cx, cy); ctx.scale(sc, sc);
    ctx.globalAlpha = a; ctx.fillStyle = "rgba(255,255,255,.93)"; ctx.strokeStyle = col; ctx.lineWidth = 4.5 + 3 * gl;
    ctx.shadowColor = gl > 0.01 ? col : "rgba(20,33,61,.22)"; ctx.shadowBlur = 16 + 52 * gl;
    rrect(-w / 2, -h / 2, w, h, 22); ctx.fill(); ctx.shadowBlur = 0; ctx.stroke(); ctx.restore();
    ctx.save(); ctx.translate(cx, cy); ctx.scale(sc, sc); draw(a); ctx.restore();
  }
  const lab = (s, col = INK, size = 54) => (a) => txt(s, 0, 2, size, col, a, { bold: true, noRec: true });
  function junction(cx, cy, a, signs) {
    if (a <= 0.003) return;
    ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = "rgba(255,255,255,.93)"; ctx.strokeStyle = LINE; ctx.lineWidth = 4.5; ctx.beginPath(); ctx.arc(cx, cy, 24, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
    ctx.lineWidth = 5.5; ctx.beginPath(); ctx.moveTo(cx - 13, cy); ctx.lineTo(cx + 13, cy); ctx.moveTo(cx, cy - 13); ctx.lineTo(cx, cy + 13); ctx.stroke(); ctx.restore();   // a "+" inside: a summing junction
    signs.forEach(([s, dx, dy]) => txt(s, cx + dx, cy + dy, 48, "#14213D", a, { upright: true, bold: true, noRec: true }));
  }
  // the dashed highlight around the part that is about to be reduced
  function hl(x, y, w, h, col, a) {
    if (a <= 0.003) return;
    ctx.save(); ctx.globalAlpha = a * 0.1; ctx.fillStyle = col; rrect(x, y, w, h, 26); ctx.fill(); ctx.restore();
    ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = 5; ctx.setLineDash([16, 11]); ctx.lineDashOffset = -(window.__t || 0) * 54; ctx.shadowColor = col; ctx.shadowBlur = 10; rrect(x, y, w, h, 26); ctx.stroke(); ctx.restore();
  }
  // shock ring where two or more blocks have just snapped into one
  function ring(B, t, t0, col) {
    const e = seg(t, t0, t0 + 0.45); if (e <= 0 || e >= 1) return;
    const k = 14 + 190 * ez(e), kv = 14 + 90 * ez(e);
    ctx.save(); ctx.globalAlpha = 0.85 * (1 - e) * (1 - e); ctx.strokeStyle = col; ctx.lineWidth = 9 * (1 - e) + 2; ctx.shadowColor = col; ctx.shadowBlur = 24; rrect(B.x - B.w / 2 - k, Y - B.h / 2 - kv, B.w + 2 * k, B.h + 2 * kv, 36 + 30 * e); ctx.stroke(); ctx.restore();
  }
  // glow of a block that has just been made: bright when the parts meet (u + 0.7 s), decaying over 1.1 s
  const lit = (t, u) => ez(seg(t, u + 0.55, u + 0.72)) * (1 - ez(seg(t, u + 0.72, u + 1.9)));
  // ================= the diagram in a state: u = progress of the four moves (0..1 each, eased); A = overall alpha; x = {gl: glow of T, pop: extra scale of T}
  function dia(t, u, A, x = {}) {
    if (A <= 0.003) return;
    const [u1, u2, u3, u4] = u;
    const oPar = (1 - u1) * A, par = u1 * (1 - u3) * A, oInn = (1 - u2) * A, inn = u2 * (1 - u3) * A, g1 = (1 - u3) * A, mid = u4 > 0 && u4 < 1;
    // 4th merge, sequenced (no two texts visible together): H2 + junction + its wires fade (0-0.20 s), the fraction text fades (0.20-0.30), the pill outline morphs to the T size on its own (0.30-0.42), the T text fades in (0.35-0.47; 0.05 s after the fraction is gone)
    const sq = x.s4 || 0, hf = mid ? 1 - seg(sq, 0, 0.2) : 1 - u4, fr = 1 - seg(sq, 0.2, 0.3), pm = ez(seg(sq, 0.3, 0.42)), ta = seg(sq, 0.35, 0.47);
    const big = mid ? A : u3 * (1 - u4) * A, bigW = mid ? hf * A : big, s1 = hf * A, tt = mid ? 0 : u4 * A, uH = mid ? 0 : u4, nw = mid ? (1 - hf) * A : 0;
    const pL = lerp(BIG.x, TT.x, pm), pW = lerp(BIG.w, TT.w, pm), pH = lerp(BIG.h, TT.h, pm);
    const MAIN = RED, FB = PURPLE;
    // --- wires (drawn first; the blocks cover them)
    wire([[82, Y], [111, Y]], 0, s1, true, MAIN);
    wire([[159, Y], [180, Y]], 0, g1, true, MAIN);
    wire([[159, Y], [295, Y]], 0, bigW, true, MAIN);
    wire([[280, Y], [316, Y]], 0, oInn, true, MAIN);
    wire([[280, Y], [310, Y]], 0, inn, true, MAIN);
    wire([[364, Y], [395, Y]], 0, oInn, true, MAIN);
    wire([[495, Y], [585, Y]], 0, oPar, false, MAIN);
    wire([[495, Y], [600, Y]], 0, u1 * oInn, true, MAIN);
    wire([[570, Y], [600, Y]], 0, inn, true, MAIN);
    wire([[585, Y], [585, Y3], [630, Y3]], 0, oPar, true, MAIN);
    wire([[585, Y], [585, Y4], [630, Y4]], 0, oPar, true, MAIN);
    wire([[730, Y3], [790, Y3], [790, Y - 24]], 0, oPar, true, MAIN);
    wire([[730, Y4], [790, Y4], [790, Y + 24]], 0, oPar, true, MAIN);
    wire([[814, Y], [880, Y]], 0, oPar, false, MAIN);
    wire([[820, Y], [880, Y]], 0, par, false, MAIN);
    wire([[695, Y], [880, Y]], 0, bigW, false, MAIN);
    wire([[880, Y], [950, Y]], 0, s1, true, MAIN);
    wire([[82, Y], [360, Y]], 0, tt, true, 0);
    wire([[700, Y], [950, Y]], 0, tt, true, 0);
    wire([[82, Y], [pL - pW / 2, Y]], 0, nw, true, MAIN);
    wire([[pL + pW / 2, Y], [950, Y]], 0, nw, true, MAIN);
    // feedback loops (negative): H1 round G2, H2 round everything
    wire([[535, Y], [535, YH1], [490, YH1]], 0, oInn, false, FB);
    wire([[390, YH1], [340, YH1], [340, Y + 24]], 0, oInn, true, FB);
    wire([[880, Y], [880, YH2], [590, YH2]], 0, s1, false, FB);
    wire([[490, YH2], [135, YH2], [135, Y + 24]], 0, s1, true, FB);
    flow(t);
    dot(X.P, Y, 9, LINE, oInn, 0); dot(X.S, Y, 9, LINE, oPar, 0); dot(X.Q, Y, 9, LINE, s1, 0);
    // --- junctions
    junction(X.s1, Y, s1, [["+", -24, -42, INK], ["−", 30, 42, INK]]);
    junction(X.s2, Y, oInn, [["+", -24, -42, INK], ["−", 30, 42, INK]]);
    junction(X.s3, Y, oPar, [["+", 28, -36, INK], ["+", 28, 44, INK]]);
    // --- blocks; the parts that merge slide toward their new block while they fade
    const pop = (u) => 1 + 0.07 * Math.sin(Math.PI * clamp(u * 1.4));
    const sl = (a, b, u) => lerp(a, b, ez(u));
    const g = [lit(t, T.u1), lit(t, T.u2), lit(t, T.u3), lit(t, T.u4)];
    box(sl(680, PAR.x, u1), sl(Y3, Y, u1), BW, BH, LINE, oPar, 1 - 0.15 * u1, lab("G₃"));
    box(sl(680, PAR.x, u1), sl(Y4, Y, u1), BW, BH, LINE, oPar, 1 - 0.15 * u1, lab("G₄"));
    box(sl(445, INN.x, u2), Y, BW, BH, LINE, oInn, 1 - 0.15 * u2, lab("G₂"));
    box(sl(440, INN.x, u2), sl(YH1, Y, u2), BW, BH, LINE, oInn, 1 - 0.15 * u2, lab("H₁", PURPLE));
    box(sl(230, BIG.x, u3), Y, BW, BH, LINE, g1, 1 - 0.15 * u3, lab("G₁"));
    box(sl(540, TT.x, uH), sl(YH2, Y, uH), BW, BH, LINE, s1, 1 - 0.15 * uH, lab("H₂", PURPLE));
    // merged blocks (drawn with their content)
    box(sl(PAR.x, BIG.x, u3), Y, PAR.w, PAR.h, BLUE, par, pop(u1) * (1 - 0.15 * u3), (a) => txt("G₃ + G₄", 0, 2, 46, BLUE, a, { bold: true, noRec: true }), g[0]);
    box(sl(INN.x, BIG.x, u3), Y, INN.w, INN.h, RED, inn, pop(u2) * (1 - 0.15 * u3), (a) => frac("G₂", "1 + G₂H₁", 0, 0, 44, RED, a, true), g[1]);
    if (!mid) box(BIG.x, Y, BIG.w, BIG.h, PURPLE, big, pop(u3), (a) => frac("G₁G₂(G₃+G₄)", "1 + G₂H₁", 0, 0, 44, PURPLE, a, true), g[2]);
    else {
      box(pL, Y, pW, pH, PURPLE, A * (1 - pm), 1, (a) => frac("G₁G₂(G₃+G₄)", "1 + G₂H₁", 0, 0, 44, PURPLE, fr * a, true), g[2]);
      box(pL, Y, pW, pH, RED, A * pm, 1, () => {}, g[3]);
      if (ta > 0.003) { ctx.save(); ctx.translate(pL, Y); txt("T = C/R", 0, 2, 66, RED, ta * A, { bold: true, noRec: true }); ctx.restore(); }
    }
    const tsc = (x.pop || 1) * pop(u4);
    box(TT.x, Y, TT.w, TT.h, RED, tt, tsc, () => {}, Math.max(g[3], x.gl || 0));
    // the pulses run straight through the finished block, the label stays readable on top of them
    if (tt > 0.003) { WIRES.push([[[82, Y], [950, Y]], MAIN, tt, (px) => (px > TT.x - TT.w / 2 - 20 && px < TT.x + TT.w / 2 + 20 ? 0 : 1)]); flow(t); ctx.save(); ctx.translate(TT.x, Y); ctx.scale(tsc, tsc); txt("T = C/R", 0, 2, 66, RED, tt, { bold: true, noRec: true }); ctx.restore(); }
  }
  // ---- lower panel
  function secA(t, name) {
    let a = 0;
    for (let i = 0; i < SEC.length; i++) {
      if (SEC[i][1] !== name) continue;
      const s = SEC[i][0], e = i + 1 < SEC.length ? SEC[i + 1][0] : DUR + 1;
      const fin = s <= 0 ? 1 : seg(t, s + 0.02, s + 0.3), fout = e > DUR ? 1 : 1 - seg(t, e - 0.28, e);
      if (t >= s - 0.3 && t <= e + 0.3) a = Math.max(a, fin * fout * (t >= s ? 1 : 0));
    }
    return a;
  }
  const NUM = "G₁G₂(G₃+G₄)", DEN = "1 + G₂H₁ + G₁G₂(G₃+G₄)H₂";
  function panel(t) {
    const P = GEO.p, cx = 540; let a;
    a = secA(t, "ans");
    if (a > 0.003) {
      const e = seg(t, T.tf, T.tf + 0.4) * (1 - seg(t, DUR - 0.8, DUR - 0.5));      // the full equation only at the very end
      txt("6 BLOCKS → 1 BLOCK", cx, lerp(P.y + 165, P.y + 58, ez(e)), 64, RED, a, { upright: true, bold: true });
      if (e > 0.003) ex(["T = ", { f: [NUM, DEN] }], cx, P.y + 218, 50, INK, a * e, 900);
    }
    a = secA(t, "c1");
    if (a > 0.003) {
      txt("MOVE 1 · PARALLEL", cx, P.y + 50, 54, BLUE, a, { upright: true, bold: true });
      txt("same input, outputs add", cx, P.y + 135, 44, INK, a * seg(t, T.par, T.par + 0.3), { upright: true, bold: true });
      ex(["G₃ + G₄"], cx, P.y + 245, 92, BLUE, a * seg(t, T.g34, T.g34 + 0.3));
    }
    a = secA(t, "c2");
    if (a > 0.003) {
      txt("MOVE 2 · FEEDBACK LOOP", cx, P.y + 50, 54, RED, a, { upright: true, bold: true });
      ex([{ f: ["G", "1 + GH"] }], cx - 270, P.y + 215, 54, INK, a * seg(t, T.gh, T.gh + 0.3), 400);
      txt("→", cx, P.y + 215, 60, RED, a * seg(t, T.u2 - 0.1, T.u2 + 0.3), { upright: true, bold: true });
      ex([{ f: ["G₂", "1 + G₂H₁"] }], cx + 270, P.y + 215, 54, RED, a * seg(t, T.u2 - 0.1, T.u2 + 0.3), 400);
    }
    a = secA(t, "c3");
    if (a > 0.003) {
      txt("MOVE 3 · SERIES", cx, P.y + 50, 54, PURPLE, a, { upright: true, bold: true });
      ex(["G₁ · ", { f: ["G₂", "1 + G₂H₁"] }, " · (G₃ + G₄)"], cx, P.y + 205, 54, INK, a * seg(t, T.ser, T.ser + 0.3), 900);
    }
    a = secA(t, "c4");
    if (a > 0.003) {
      txt("MOVE 4 · OUTER LOOP", cx, P.y + 50, 54, RED, a, { upright: true, bold: true });
      ex(["T = ", { f: ["G", "1 + G H₂"] }], cx, P.y + 205, 62, RED, a * seg(t, T.outer + 0.2, T.outer + 0.5), 900);
    }
  }
  // ---- the hook: 0 = the full diagram, 1 = one block T. Contraction 0.26 s ending on the word ONE (the snap), hold, quick rewind.
  const hook = (t) => { const up = Math.pow(clamp((t - T.h0) / 0.26), 2.2), r = clamp((t - T.HR0) / (T.HR1 - T.HR0)); return up * (1 - (1 - Math.pow(1 - r, 3))); };
  // ---- sequence of the four moves
  const mg = (t, t0) => ez((t - t0) / T.MD);
  function diagram(t) {
    window.__t = t;       // dash march: 54 px/s over a 27 px period, so it closes with the loop
    const s4 = t - (T.u4 + 0.28), u = [mg(t, T.u1), mg(t, T.u2), mg(t, T.u3), s4 <= 0 ? 0 : s4 >= 0.5 ? 1 : 0.5];
    const tf = seg(t, DUR - 0.8, DUR - 0.5), ff = seg(t, DUR - 0.5, DUR - 0.15);
    const bx = (t0, t1) => win(t, t0, t1, 0.3);
    hl(555, 290, 295, 620, BLUE, bx(T.par - 0.1, T.u1 + 0.35) * (1 - tf));
    hl(292, 528, 285, 254, RED, bx(T.fb - 0.1, T.u2 + 0.35) * (1 - tf));
    hl(160, 530, 675, 140, PURPLE, bx(T.ser - 0.1, T.u3 + 0.35) * (1 - tf));
    hl(100, 290, 820, 715, RED, bx(T.outer - 0.1, T.u4 + 0.55) * (1 - tf));
    const hk = hook(t);
    ring(TT, t, T.snap, RED); ring(TT, t, T.snap + 0.06, PURPLE);       // rings sit behind the blocks, so they never cross a label
    ring(PAR, t, T.u1 + 0.7, BLUE); ring(INN, t, T.u2 + 0.7, RED); ring(BIG, t, T.u3 + 0.7, PURPLE); ring(TT, t, T.u4 + 0.7, RED);
    if (hk > 0.003) {
      const sc = 1 - 0.58 * hk;
      ctx.save(); ctx.translate(TT.x, Y); ctx.scale(sc, sc); ctx.translate(-TT.x, -Y); dia(t, [0, 0, 0, 0], 1 - hk); ctx.restore();
      const hold = t < T.HR0 ? 0.35 + 0.65 * (1 - ez(seg(t, T.snap, T.snap + 0.7))) : 0.35;
      dia(t, [1, 1, 1, 1], hk, { gl: hold * hk, pop: 1 + 0.16 * Math.sin(Math.PI * clamp((t - T.snap) / 0.4)) });
    } else dia(t, u, 1 - tf, { s4 });
    dia(t, [0, 0, 0, 0], ff);
    txt("R", X.R, Y, 58, INK, 1, B); txt("C", X.C, Y, 58, INK, 1, B);
    // rewind: a quick glass streak back across the diagram panel
    const r = seg(t, T.HR0, T.HR1 + 0.1);
    if (r > 0 && r < 1) { const x0 = 1100 - 1250 * ez(r); ctx.save(); rrect(GEO.d.x, GEO.d.y, GEO.d.w, GEO.d.h, 44); ctx.clip(); const gr = ctx.createLinearGradient(x0 - 200, 0, x0 + 200, 0); gr.addColorStop(0, "rgba(255,255,255,0)"); gr.addColorStop(0.5, "rgba(176,38,255,.28)"); gr.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = gr; ctx.fillRect(GEO.d.x, GEO.d.y, GEO.d.w, GEO.d.h); ctx.restore(); }
  }
  // ---- captions (same pill as the other reels)
  const KEY = { "parallel": BLUE, "add:": BLUE, "G3": BLUE, "G4": BLUE, "series": PURPLE, "multiply.": PURPLE, "feedback": RED, "loop": RED, "outer": RED, "ONE": RED, "block.": RED, "H1": PURPLE, "H2": PURPLE };
  const CS = 48, PADX = 44;
  function captions(t) {
    let k = -1; for (let j = 0; j < CAPS.length; j++) if (t >= CAPS[j][1] && t < (j + 1 < CAPS.length && CAPS[j + 1][1] - CAPS[j][2] < 0.6 ? CAPS[j + 1][1] : CAPS[j][2] + 0.04)) k = j;
    if (k < 0) return;
    const [s, a, b] = CAPS[k], nextGap = k + 1 < CAPS.length ? CAPS[k + 1][1] - b : 9;
    const pillIn = (k > 0 && a - CAPS[k - 1][2] < 0.6) ? 1 : seg(t, a, a + 0.12), pillOut = nextGap < 0.6 ? 1 : 1 - seg(t, b - 0.04, b + 0.04);
    const pa = pillIn * pillOut, ta = seg(t, a, a + 0.1) * (nextGap < 0.6 ? 1 : pillOut), dy = 8 * (1 - ez(clamp((t - a) / 0.18)));
    const cx = CAP.x + CAP.w / 2, cy = CAP.y + CAP.h / 2;
    ctx.save(); ctx.globalAlpha = pa * 0.9; ctx.fillStyle = "rgba(255,255,255,.94)"; ctx.shadowColor = "rgba(20,33,61,.12)"; ctx.shadowBlur = 18; rrect(CAP.x, CAP.y, CAP.w, CAP.h, 36); ctx.fill(); ctx.restore();
    ctx.save(); ctx.globalAlpha = pa * 0.55; ctx.strokeStyle = RED; ctx.lineWidth = 3; rrect(CAP.x, CAP.y, CAP.w, CAP.h, 36); ctx.stroke(); ctx.restore();
    const words = s.split(" "); let size = CS, W;
    for (;;) { const sp = tw(" ", size, B); W = words.reduce((w, x) => w + tw(x, size, B), 0) + sp * (words.length - 1); if (W <= CAP.w - 2 * PADX || size <= 34) break; size -= 2; }
    const sp = tw(" ", size, B); let x = cx - W / 2;
    words.forEach((wd) => { const col = KEY[wd] || KEY[wd.toLowerCase()] || INK; txt(wd, x, cy + 2 + dy, size, col, ta, { bold: true, align: "left" }); x += tw(wd, size, B) + sp; });
  }
  // soft glass sweep over both panels (keeps the long explanation alive); its period divides DUR
  function sweep(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    [GEO.d, GEO.p].forEach((z) => {
      ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip();
      const g = ctx.createLinearGradient(x - 150, 0, x + 150, 0); g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(255,255,255,.5)"); g.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = g; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore();
    });
  }
  V.run((t) => { diagram(t); panel(t); sweep(t); captions(t); });
})();
