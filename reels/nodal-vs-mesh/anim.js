// "NODAL vs MESH": one circuit (2 nodes, 4 parallel branches), two racing lanes writing their equations, then the end card.
(function () {
  const { T, GEO } = window.__CFG;
  const STAGES = [
    { t0: 0, l1: "ONE CIRCUIT, TWO METHODS", l2: "1 EQUATION OR 3?", c2: "#FF0044", big: true },
    { t0: T.nland, l1: "NODAL LANDS FIRST", l2: "V = 6 V", c2: "#0072DC", big: true },
    { t0: T.mland, l1: "MESH GRINDS TO THE SAME ANSWER", l2: "V = 6 (i₁ − i₂) = 6 V", c2: "#B026FF", size2: 40 },
    { t0: T.end, l1: "COUNT BEFORE YOU SOLVE", l2: "NODES − 1  vs  WINDOWS", c2: "#FF0044", size2: 40 },
    { t0: T.verdict, l1: "PICK THE SMALLER SET", l2: "HERE: 1 BEATS 3", c2: "#0072DC", big: true },
    { t0: 19.0, l1: "ONE CIRCUIT, TWO METHODS", l2: "1 EQUATION OR 3?", c2: "#FF0044", big: true },
  ];
  const V = CV({ title: "NODAL vs MESH", sub: "SAME CIRCUIT, SAME ANSWER", titleSize: 80, subSize: 38, banner: GEO.banner, stages: STAGES, sheen: [T.nland, T.mland, T.end] });
  const { RED, BLUE, PURPLE, BT, clamp, ez, seg, backOut, hexA, txt, glow, dot, expr, ctx, TWO_PI, rrect } = V;
  const INK = "rgba(20,33,61,.84)", INKF = "rgba(20,33,61,.62)";
  const TOP = 340, BOT = 610, BX = [210, 420, 650, 860];
  // ---------------------------------------------------------------- circuit
  const wire = (pts, a = 1) => glow(pts, INK, 5, a, 0);
  function resistor(x, y0, y1, a) { const n = 6, p = [[x, y0]]; for (let k = 0; k < n; k++) p.push([x + (k % 2 ? -15 : 15), y0 + (k + 0.5) * (y1 - y0) / n]); p.push([x, y1]); glow(p, INK, 5, a, 0); }
  function battery(x, yc, a) { glow([[x - 24, yc - 7], [x + 24, yc - 7]], INK, 6, a, 0); glow([[x - 13, yc + 8], [x + 13, yc + 8]], INK, 6, a, 0); txt("+", x + 38, yc - 12, 28, RED, a, { upright: true, noRec: true }); }
  const lab = (s, x, y, col = INK, size = 32) => txt(s, x, y, size, col, 1, { upright: true });
  function circuit(t) {
    const bl = [[150, TOP], [930, TOP]], bb = [[150, BOT], [930, BOT]];
    // active glows
    const nodal = seg(t, 0, 0.3) * (1 - seg(t, T.nland, T.nland + 0.4)) * (t < T.end ? 1 : 0);
    const pulse = 0.55 + 0.45 * Math.sin(TWO_PI * t / 0.625);
    glow(bl, BT, 12, 0.35 * nodal * pulse, 18);
    wire(bl); wire(bb);
    // ground
    wire([[150, BOT], [150, 628]]); wire([[126, 628], [174, 628]]); wire([[134, 640], [166, 640]]); wire([[144, 652], [156, 652]]);
    lab("0 V", 205, 642, INKF, 26);
    // branches
    wire([[BX[0], TOP], [BX[0], 408]]); battery(BX[0], 420, 1); wire([[BX[0], 432], [BX[0], 490]]); resistor(BX[0], 490, 560, 1); wire([[BX[0], 560], [BX[0], BOT]]);
    wire([[BX[1], TOP], [BX[1], 450]]); resistor(BX[1], 450, 520, 1); wire([[BX[1], 520], [BX[1], BOT]]);
    wire([[BX[2], TOP], [BX[2], 408]]); battery(BX[2], 420, 1); wire([[BX[2], 432], [BX[2], 490]]); resistor(BX[2], 490, 560, 1); wire([[BX[2], 560], [BX[2], BOT]]);
    wire([[BX[3], TOP], [BX[3], 450]]); resistor(BX[3], 450, 520, 1); wire([[BX[3], 520], [BX[3], BOT]]);
    BX.forEach((x) => { dot(x, TOP, 9, "#14213D", 1); dot(x, BOT, 9, "#14213D", 1); });
    lab("12 V", 133, 420, RED); lab("2 Ω", 140, 525); lab("6 Ω", 372, 485); lab("2 V", 588, 420, RED); lab("4 Ω", 592, 525); lab("6 Ω", 922, 485);
    // node label
    const lv = seg(t, T.nland, T.nland + 0.3) * (1 - seg(t, T.clear, T.clear + 0.5));
    txt("V", 120, 306, 44, BT, 1, { math: true, align: "left" });
    if (lv > 0.003) txt("= 6 V", 154, 306, 44, RED, lv, { upright: true, bold: true, align: "left" });
    // mesh windows: clockwise arrows, lit while their equation is being written
    const WX = [300, 515, 755], WY = 475;
    for (let k = 0; k < 3; k++) {
      const [a0, a1] = T.m[k], act = seg(t, a0, a0 + 0.25) * (1 - seg(t, a1, a1 + 0.25)) * (t < T.end ? 1 : 0);
      const pts = []; for (let u = 0; u <= 1.0001; u += 0.02) { const th = -0.6 * Math.PI + u * 1.65 * Math.PI; pts.push([WX[k] + 34 * Math.cos(th), WY + 34 * Math.sin(th)]); }
      const e = pts[pts.length - 1], d = [pts[pts.length - 1][0] - pts[pts.length - 3][0], pts[pts.length - 1][1] - pts[pts.length - 3][1]], an = Math.atan2(d[1], d[0]);
      const ah = [[e[0] - 14 * Math.cos(an - 0.5), e[1] - 14 * Math.sin(an - 0.5)], e, [e[0] - 14 * Math.cos(an + 0.5), e[1] - 14 * Math.sin(an + 0.5)]];
      if (act > 0.003) { glow(pts, PURPLE, 12, 0.35 * act, 18); }
      const col = act > 0.5 ? PURPLE : "rgba(20,33,61,.55)";
      glow(pts, col, 4, 1, 0); glow(ah, col, 4, 1, 0);
      txt(["i₁", "i₂", "i₃"][k], WX[k], WY + 2, 28, col, 1, { math: true, noRec: false });
    }
    // live currents: B1 up (3 A, period 20/24 s), B2..B4 down (1 A, period 2.5 s); dots on the wires
    const P = [20 / 48, 1.25, 1.25, 1.25], dir = [1, -1, -1, -1], COL = [RED, BT, PURPLE, BT];
    BX.forEach((x, k) => { for (let j = 0; j < 4; j++) { const u = (((t / P[k]) + j / 4) % 1 + 1) % 1, y = dir[k] > 0 ? BOT - (BOT - TOP) * u : TOP + (BOT - TOP) * u; dot(x, y, 9, "#FFFFFF", 0.92, 10); dot(x, y, 5.5, COL[k], 1, 0); } });
    // branch currents, once both methods agree
    const ca = seg(t, T.mland, T.mland + 0.4) * (1 - seg(t, T.clear, T.clear + 0.5));
    if (ca > 0.003) ["3 A", "1 A", "1 A", "1 A"].forEach((s, k) => { const x = BX[k] + (k === 0 ? 62 : -60) * 0 + (k === 0 ? 0 : 0); ctx.save(); ctx.globalAlpha = ca * 0.9; ctx.fillStyle = "rgba(255,255,255,.88)"; rrect(x - 40, 573, 80, 32, 16); ctx.fill(); ctx.restore(); txt(s, x, 590, 26, k === 0 ? RED : BT, ca, { upright: true, bold: true, noRec: true }); });
  }
  // ---------------------------------------------------------------- lanes
  const laneA = (t) => (t < T.end ? 1 - seg(t, T.endfade, T.endfade + 0.5) : 0);
  function wipe(items, y, size, col, t0, t1, a, opt) {
    const p = clamp((t - 0) / 1); void p;
  }
  function line(t, items, y, size, col, t0, t1, a, o = {}) {
    const prog = clamp((t - t0) / (t1 - t0)); if (prog <= 0 || a <= 0.003) return;
    const total = expr(items, 540, y, size, col, 0, o) + 0; const x0 = 540 - total / 2 - 12, w = total + 24;
    ctx.save(); ctx.beginPath(); ctx.rect(x0, y - size * 1.5, w * prog, size * 3); ctx.clip(); expr(items, 540, y, size, col, a, o); ctx.restore();
    if (prog < 1) glow([[x0 + w * prog, y - size * 0.8], [x0 + w * prog, y + size * 0.8]], col, 5, a, 14);
  }
  const bar = (x, y, w, f, col, a) => { ctx.save(); ctx.globalAlpha = 1; ctx.fillStyle = "rgba(20,33,61,.12)"; rrect(x, y, w, 10, 5); ctx.fill(); ctx.globalAlpha = a; if (f > 0.004) { ctx.fillStyle = col; ctx.shadowColor = col; ctx.shadowBlur = 10; rrect(x, y, Math.max(10, w * f), 10, 5); ctx.fill(); } ctx.restore(); };
  const landFlash = (t, tl, y) => { const f = clamp((t - tl) / 0.9); return f > 0 && f < 1 ? (1 - f) : 0; };
  function lanes(t) {
    const N = GEO.nod, M = GEO.mesh, a = laneA(t);
    // headers (always on)
    txt("NODAL", 96, N.y + 44, 46, BT, 1, { bold: true, align: "left" }); txt("1 unknown: V", 300, N.y + 46, 30, INKF, 1, { align: "left" });
    txt("MESH", 96, M.y + 44, 46, PURPLE, 1, { bold: true, align: "left" }); txt("3 unknowns: i₁ i₂ i₃", 262, M.y + 46, 30, INKF, 1, { align: "left" });
    // counters
    const nEq = t >= T.n1[1] && t < T.clear ? 1 : 0, mEq = t < T.clear ? (t >= T.m[0][1]) + (t >= T.m[1][1]) + (t >= T.m[2][1]) : 0;
    const cnt = (s, x, y, col, up) => txt(s, x, y, 32, col, 1, { upright: true, bold: true, align: "right" });
    cnt("EQUATIONS " + nEq + " / 1", N.x + N.w - 36, N.y + 44, BT); cnt("EQUATIONS " + mEq + " / 3", M.x + M.w - 36, M.y + 44, PURPLE);
    // ---- nodal lane
    line(t, [{ f: ["V − 12", "2"] }, "+", { f: ["V", "6"] }, "+", { f: ["V − 2", "4"] }, "+", { f: ["V", "6"] }, "=", "0"], N.y + 118, 46, INK, T.n1[0], T.n1[1], a);
    line(t, ["× 12  :", "13 V − 78 = 0"], N.y + 194, 46, BT, T.n2[0], T.n2[1], a);
    line(t, ["V = 6 V"], N.y + 264, 56, RED, T.n3[0], T.n3[1], a, {});
    const nf = landFlash(t, T.nland, 0) * a; if (nf > 0.003) { ctx.save(); ctx.globalAlpha = nf * 0.5; ctx.strokeStyle = RED; ctx.lineWidth = 8; ctx.shadowColor = RED; ctx.shadowBlur = 24; rrect(N.x + 6, N.y + 6, N.w - 12, N.h - 12, 38); ctx.stroke(); ctx.restore(); }
    bar(100, N.y + N.h - 26, 840, clamp(t / T.nland), BT, a);
    // ---- mesh lane
    line(t, ["8 i₁ − 6 i₂ = 12"], M.y + 100, 44, INK, T.m[0][0], T.m[0][1], a);
    line(t, ["−6 i₁ + 10 i₂ − 4 i₃ = −2"], M.y + 165, 44, INK, T.m[1][0], T.m[1][1], a);
    line(t, ["−4 i₂ + 10 i₃ = 2"], M.y + 230, 44, INK, T.m[2][0], T.m[2][1], a);
    const WK = ["eq. 3:  i₃ = (2 + 4 i₂) / 10", "eq. 1:  i₁ = (12 + 6 i₂) / 8", "into eq. 2:  −9 + 3.9 i₂ = −1.2", "i₂ = 2 A", "i₃ = 1 A ,  i₁ = 3 A"];
    T.w.forEach((w0, k) => { const w1 = k < 4 ? T.w[k + 1] : T.m3[0], on = seg(t, w0, w0 + 0.01) * (1 - seg(t, w1 - 0.01, w1)); if (t >= w0 && t < w1) line(t, [WK[k]], M.y + 305, 42, PURPLE, w0, w0 + T.wlen, a); });
    line(t, ["V = 6 (i₁ − i₂) = 6 V"], M.y + 380, 56, RED, T.m3[0], T.m3[1], a);
    const mf = landFlash(t, T.mland, 0) * a; if (mf > 0.003) { ctx.save(); ctx.globalAlpha = mf * 0.5; ctx.strokeStyle = RED; ctx.lineWidth = 8; ctx.shadowColor = RED; ctx.shadowBlur = 24; rrect(M.x + 6, M.y + 6, M.w - 12, M.h - 12, 38); ctx.stroke(); ctx.restore(); }
    bar(100, M.y + M.h - 26, 840, clamp(t / T.mland), PURPLE, a);
    // ---- end card (inside the lanes)
    const ea = seg(t, T.end, T.end + 0.5) * (1 - seg(t, T.clear, T.clear + 0.5));
    if (ea > 0.003) {
      const win = seg(t, T.verdict, T.verdict + 0.5);
      const tok = (x, y, k, col) => { const s = 1 + 0.16 * Math.sin(TWO_PI * (t / 1.25 + k * 0.33)); dot(x, y, 26 * s, "#FFFFFF", ea, 14); dot(x, y, 18 * s, col, ea, 0); };
      txt("NODES − 1  =  2 − 1", 96, N.y + 150, 44, INK, ea, { upright: true, align: "left" });
      txt("1 EQUATION", 96, N.y + 230, 56, BT, ea, { upright: true, bold: true, align: "left" });
      tok(880, N.y + 200, 0, BT);
      txt("ONE PER WINDOW", 96, M.y + 170, 44, INK, ea, { upright: true, align: "left" });
      txt("3 EQUATIONS", 96, M.y + 255, 56, PURPLE, ea * (1 - 0.45 * win), { upright: true, bold: true, align: "left" });
      [770, 840, 910].forEach((x, k) => tok(x, M.y + 225, k, PURPLE));
      const pk = win * ea;
      if (pk > 0.003) { const s = 1 + 0.04 * Math.sin(TWO_PI * t / 1.25); ctx.save(); ctx.globalAlpha = pk * 0.75; ctx.strokeStyle = BT; ctx.lineWidth = 8; ctx.shadowColor = BT; ctx.shadowBlur = 26; rrect(N.x + 6, N.y + 6, N.w - 12, N.h - 12, 38); ctx.stroke(); ctx.restore(); txt("1 < 3  →  NODAL HERE", 540, M.y + 400, 50, BT, pk, { upright: true, bold: true }); }
    }
  }
  V.run((t) => { circuit(t); lanes(t); });
})();
