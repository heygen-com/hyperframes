// "NODAL vs MESH" v2: every equation term (italic KaTeX-style) flies in from the part of the circuit it belongs to.
(function () {
  const { T, GEO } = window.__CFG;
  const STAGES = [
    { t0: 0, l1: "TWO METHODS, ONE CIRCUIT", l2: "WHO FINISHES FIRST?", c2: "#FF0044", size2: 40 },
    { t0: T.zero, l1: "NODAL: THE CURRENTS SUM TO ZERO", l2: "THEN SOLVE FOR V", c2: "#0072DC", size2: 38 },
    { t0: T.nland, l1: "NODAL LANDS FIRST", l2: "V = 6 V", c2: "#0072DC", size2: 44 },
    { t0: T.mesh[2], l1: "MESH 3: OWN, SHARED, SOURCE", l2: "THE LAST OF 3 EQUATIONS", c2: "#FF0044", size2: 38 },
    { t0: T.mend[2], l1: "NOW SOLVE THE 3 × 3 SYSTEM", l2: "ELIMINATE, SUBSTITUTE", c2: "#B026FF", size2: 38 },
    { t0: T.mland, l1: "MESH ARRIVES AT THE SAME ANSWER", l2: "V = 6 V", c2: "#B026FF", size2: 44 },
    { t0: T.end, l1: "COUNT BEFORE YOU SOLVE", l2: "NODES − 1  vs  WINDOWS", c2: "#FF0044", size2: 38 },
    { t0: T.verdict, l1: "PICK THE SMALLER SET", l2: "HERE: 1 BEATS 3", c2: "#0072DC", size2: 44 },
    { t0: T.clear, l1: "TWO METHODS, ONE CIRCUIT", l2: "WHO FINISHES FIRST?", c2: "#FF0044", size2: 40 },
  ];
  const V = CV({ title: "NODAL vs MESH", sub: "", titleSize: 80, banner: GEO.banner, stages: STAGES, sheen: [T.nland, T.mland, T.end] });
  const { RED, BLUE, PURPLE, BT, clamp, ez, seg, backOut, hexA, mix, txt, tw, glow, dot, ctx, TWO_PI, rrect } = V;
  const DUR = V.DUR;
  const INK = "rgba(20,33,61,.86)", INKF = "rgba(20,33,61,.62)", MC = [PURPLE, BT, RED];
  const TOP = 325, BOT = 545, BX = [210, 420, 650, 860], WX = [300, 515, 755], WY = 435;
  const lerp = (a, b, k) => a + (b - a) * k;
  // ---------------------------------------------------------------- circuit geometry
  const resPts = (x, y0, y1) => { const n = 6, p = [[x, y0]]; for (let k = 0; k < n; k++) p.push([x + (k % 2 ? -15 : 15), y0 + (k + 0.5) * (y1 - y0) / n]); p.push([x, y1]); return p; };
  const PART = { R1: resPts(BX[0], 425, 495), R2: resPts(BX[1], 410, 480), R3: resPts(BX[2], 425, 495), R4: resPts(BX[3], 410, 480) };
  const SRC = { S1: [BX[0], 390], S3: [BX[2], 390] };
  const platePts = (x, y) => [[x - 24, y - 7], [x + 24, y - 7], [x + 24, y + 8], [x - 24, y + 8]];
  const wire = (pts, a = 1) => glow(pts, INK, 5, a, 0);
  function hlPart(id, col, a, dx = 0) {
    if (a <= 0.003) return;
    if (id[0] === "R") glow(PART[id].map((p) => [p[0] + dx, p[1]]), col, 9, a, 16);
    else { const [x, y] = SRC[id]; glow([[x - 28 + dx, y - 7], [x + 28 + dx, y - 7]], col, 9, a, 16); glow([[x - 16 + dx, y + 8], [x + 16 + dx, y + 8]], col, 9, a, 16); }
  }
  function circuit(t) {
    const gt = t < T.back ? 1 : 0;
    const bl = [[150, TOP], [930, TOP]], bb = [[150, BOT], [930, BOT]];
    const nodal = seg(t, 0, 0.3) * (1 - seg(t, T.nland, T.nland + 0.4)) * gt;
    glow(bl, BT, 12, 0.32 * nodal * (0.55 + 0.45 * Math.sin(TWO_PI * t / 0.75)), 18);
    wire(bl); wire(bb);
    wire([[150, BOT], [150, 556]]); wire([[126, 556], [174, 556]]); wire([[134, 567], [166, 567]]); wire([[144, 578], [156, 578]]);
    txt("0 V", 205, 568, 24, INKF, 1, { upright: true });
    const plate = (x, y) => { glow([[x - 24, y - 7], [x + 24, y - 7]], INK, 6, 1, 0); glow([[x - 13, y + 8], [x + 13, y + 8]], INK, 6, 1, 0); txt("+", x + 36, y - 12, 26, RED, 1, { upright: true, noRec: true }); };
    wire([[BX[0], TOP], [BX[0], 378]]); plate(BX[0], 390); wire([[BX[0], 400], [BX[0], 425]]); glow(PART.R1, INK, 5, 1, 0); wire([[BX[0], 495], [BX[0], BOT]]);
    wire([[BX[1], TOP], [BX[1], 410]]); glow(PART.R2, INK, 5, 1, 0); wire([[BX[1], 480], [BX[1], BOT]]);
    wire([[BX[2], TOP], [BX[2], 378]]); plate(BX[2], 390); wire([[BX[2], 400], [BX[2], 425]]); glow(PART.R3, INK, 5, 1, 0); wire([[BX[2], 495], [BX[2], BOT]]);
    wire([[BX[3], TOP], [BX[3], 410]]); glow(PART.R4, INK, 5, 1, 0); wire([[BX[3], 480], [BX[3], BOT]]);
    BX.forEach((x) => { dot(x, TOP, 9, "#14213D", 1); dot(x, BOT, 9, "#14213D", 1); });
    const lab = (s, x, y, col = INK, size = 30) => txt(s, x, y, size, col, 1, { upright: true });
    lab("12 V", 133, 390, RED); lab("2 Ω", 140, 460); lab("6 Ω", 372, 445); lab("2 V", 588, 390, RED); lab("4 Ω", 592, 460); lab("6 Ω", 922, 445);
    const lv = seg(t, T.nland, T.nland + 0.3) * (1 - seg(t, T.clear, T.clear + 0.5));
    txt("V", 118, 290, 42, BT, 1, { math: true, align: "left" });
    if (lv > 0.003) txt("= 6 V", 152, 290, 42, RED, lv, { upright: true, bold: true, align: "left" });
    // ---- nodal: one arrow per branch for the current leaving the node, tagged I1..I4
    for (let k = 0; k < 4; k++) {
      const a = seg(t, T.arrow[k], T.arrow[k] + 0.3) * (t < T.end ? 1 : 0) * (1 - seg(t, T.end - 0.5, T.end)), pop = 1 + 0.35 * (1 - backOut(clamp((t - T.arrow[k]) / 0.45), 2.2));
      const hot = seg(t, T.nfly[k], T.nfly[k] + 0.15) * (1 - seg(t, T.nfly[k] + 0.6, T.nfly[k] + 0.9));
      if (a < 0.003) continue;
      const x = BX[k], y0 = TOP + 12, y1 = TOP + 44, col = mix("#0072DC", "#FF0044", hot);
      ctx.save(); ctx.translate(x, (y0 + y1) / 2); ctx.scale(pop, pop); ctx.translate(-x, -(y0 + y1) / 2);
      glow([[x, y0], [x, y1 - 4]], col, 7, a, hot > 0.01 ? 14 : 0); glow([[x - 11, y1 - 14], [x, y1 + 2], [x + 11, y1 - 14]], col, 7, a, hot > 0.01 ? 14 : 0);
      ctx.restore();
      txt("I" + "₁₂₃₄"[k], x + 30, (y0 + y1) / 2 + 2, 28, col, a, { math: true });
    }
    // ---- mesh: window tint, clockwise loop run, i label, lit parts
    const OWN = [["R1", "R2"], ["R2", "R3"], ["R3", "R4"]];
    for (let k = 0; k < 3; k++) {
      const a0 = T.mesh[k], a1 = T.mend[k], act = seg(t, a0, a0 + 0.3) * (1 - seg(t, a1, a1 + 0.3)) * gt;
      if (act > 0.003) {
        const x0 = BX[k], x1 = BX[k + 1], col = MC[k];
        ctx.save(); ctx.globalAlpha = 0.13 * act; ctx.fillStyle = col; rrect(x0 + 8, TOP + 8, x1 - x0 - 16, BOT - TOP - 16, 22); ctx.fill(); ctx.restore();
        const per = [[x0, TOP], [x1, TOP], [x1, BOT], [x0, BOT], [x0, TOP]], seglen = per.slice(1).map((p, i) => Math.hypot(p[0] - per[i][0], p[1] - per[i][1])), L = seglen.reduce((s, v) => s + v, 0);
        const at = (u) => { let d = ((u % 1) + 1) % 1 * L; for (let i = 0; i < 4; i++) { if (d <= seglen[i]) { const f = d / seglen[i]; return [lerp(per[i][0], per[i + 1][0], f), lerp(per[i][1], per[i + 1][1], f)]; } d -= seglen[i]; } return per[0]; };
        const u = ((t - a0) / 1.5) % 1, trail = []; for (let j = 0; j <= 24; j++) trail.push(at(u - 0.28 + 0.28 * j / 24));
        glow(trail, col, 9, 0.8 * act, 14); const [px, py] = at(u); dot(px, py, 13, "#FFFFFF", act, 14); dot(px, py, 8.5, col, act, 0);
        // the parts of this mesh while its equation is being built (own resistors lit in its colour)
        T[["m1", "m2", "m3"][k]].forEach((tf, j) => { const own = j === 0, h = seg(t, tf, tf + 0.25) * (1 - seg(t, tf + 0.9, tf + 1.15)) * act; if (own) OWN[k].forEach((id) => hlPart(id, col, 0.9 * h)); });
      }
      // mesh label: clockwise arrow circle, coloured while active
      const pts = []; for (let uu = 0; uu <= 1.0001; uu += 0.02) { const th = -0.6 * Math.PI + uu * 1.65 * Math.PI; pts.push([WX[k] + 30 * Math.cos(th), WY + 30 * Math.sin(th)]); }
      const e = pts[pts.length - 1], d = [e[0] - pts[pts.length - 3][0], e[1] - pts[pts.length - 3][1]], an = Math.atan2(d[1], d[0]);
      const ah = [[e[0] - 13 * Math.cos(an - 0.5), e[1] - 13 * Math.sin(an - 0.5)], e, [e[0] - 13 * Math.cos(an + 0.5), e[1] - 13 * Math.sin(an + 0.5)]];
      const col = act > 0.5 ? MC[k] : "rgba(20,33,61,.55)";
      glow(pts, col, 4, 1, 0); glow(ah, col, 4, 1, 0); txt(["i₁", "i₂", "i₃"][k], WX[k], WY + 2, 26, col, 1, { math: true });
    }
    // shared resistors: lit in both meshes' colours when their term arrives
    const SH = [[T.m1[1], "R2", 0, 1], [T.m2[1], "R2", 1, 0], [T.m2[2], "R3", 1, 2], [T.m3[1], "R3", 2, 1]];
    SH.forEach(([tf, id, c1, c2]) => { const h = seg(t, tf, tf + 0.25) * (1 - seg(t, tf + 0.9, tf + 1.15)) * gt; hlPart(id, MC[c1], 0.95 * h, -5); hlPart(id, MC[c2], 0.95 * h, 5); });
    // sources: lit when their term arrives
    [[T.m1[2], "S1", 0], [T.m2[3], "S3", 1], [T.m3[2], "S3", 2]].forEach(([tf, id, c]) => { const h = seg(t, tf, tf + 0.25) * (1 - seg(t, tf + 0.9, tf + 1.15)) * gt; hlPart(id, MC[c], 0.95 * h); });
    // ambient current dots (3 A up the left branch, 1 A down the others)
    const P = [24 / 48, 1.5, 1.5, 1.5], dir = [1, -1, -1, -1], COL = [RED, BT, PURPLE, BT];
    BX.forEach((x, k) => { for (let j = 0; j < 3; j++) { const u = (((t / P[k]) + j / 3) % 1 + 1) % 1, y = dir[k] > 0 ? BOT - (BOT - TOP) * u : TOP + (BOT - TOP) * u; dot(x, y, 7.5, "#FFFFFF", 0.85, 8); dot(x, y, 4.5, COL[k], 0.95, 0); } });
    // branch currents beside the wires, once both methods agree
    const ca = seg(t, T.mland, T.mland + 0.4) * (1 - seg(t, T.clear, T.clear + 0.5));
    if (ca > 0.003) [[252, 520, "3 A"], [462, 515, "1 A"], [692, 520, "1 A"], [902, 515, "1 A"]].forEach(([x, y, s], k) => { ctx.save(); ctx.globalAlpha = ca * 0.92; ctx.fillStyle = "rgba(255,255,255,.9)"; rrect(x - 36, y - 17, 72, 34, 17); ctx.fill(); ctx.restore(); txt(s, x, y + 1, 26, k === 0 ? RED : BT, ca, { upright: true, bold: true, noRec: true }); });
  }
  // ---------------------------------------------------------------- equation pieces (italic math, each from its own part of the circuit)
  const FS = 0.74, M = {};
  const partW = (p, size) => (p.t !== undefined ? tw(p.t, size, M) : Math.max(tw(p.f[0], size * FS, M), tw(p.f[1], size * FS, M)) + size * 0.3);
  const groupW = (parts, size) => parts.reduce((s, p) => s + partW(p, size), 0) + 12 * (parts.length - 1);
  function drawGroup(parts, cx, cy, size, col, a, sc = 1) {
    if (a <= 0.003) return;
    ctx.save(); ctx.translate(cx, cy); ctx.scale(sc, sc); ctx.translate(-cx, -cy);
    let x = cx - groupW(parts, size) / 2;
    parts.forEach((p) => {
      const w = partW(p, size);
      if (p.t !== undefined) txt(p.t, x + w / 2, cy, size, col, a, Object.assign({ noRec: true }, M));
      else { const fs = size * FS; txt(p.f[0], x + w / 2, cy - fs * 0.62, fs, col, a, Object.assign({ noRec: true }, M)); txt(p.f[1], x + w / 2, cy + fs * 0.62, fs, col, a, Object.assign({ noRec: true }, M)); glow([[x + size * 0.05, cy], [x + w - size * 0.05, cy]], col, Math.max(3, size * 0.06), a, 0); }
      x += w + 12;
    });
    ctx.restore();
    V.rec && 0;
  }
  // a row of groups; each group lands in its fixed slot, flying in from `src`
  function row(t, groups, y, size, x0, centered, a, fly = T.fly) {
    const gap = 18, ws = groups.map((g) => groupW(g.parts, size)), total = ws.reduce((s, w) => s + w, 0) + gap * (groups.length - 1);
    let x = centered ? 540 - total / 2 : x0;
    groups.forEach((g, i) => {
      const cx = x + ws[i] / 2; x += ws[i] + gap;
      const p = clamp((t - g.tf) / fly); if (p <= 0 || a <= 0.003) return;
      const e = ez(p), px = lerp(g.src[0], cx, e), py = lerp(g.src[1], y, e), al = seg(t, g.tf, g.tf + 0.15) * a;
      const fresh = clamp(1 - (t - g.tf - fly) / 1.0);
      drawGroup(g.parts, px, py, size, mix(g.base || INK, g.col || RED, fresh > 0 ? Math.min(1, fresh * 1.2) * (p >= 1 ? 1 : 1) : 0), al, 1.22 - 0.22 * e);
    });
  }
  const laneA = (t) => (t < T.end ? 1 - seg(t, T.endfade, T.endfade + 0.5) : 0);
  const bar = (x, y, w, f, col, a) => { ctx.save(); ctx.globalAlpha = 1; ctx.fillStyle = "rgba(20,33,61,.12)"; rrect(x, y, w, 10, 5); ctx.fill(); ctx.globalAlpha = a; if (f > 0.004) { ctx.fillStyle = col; ctx.shadowColor = col; ctx.shadowBlur = 10; rrect(x, y, Math.max(10, w * f), 10, 5); ctx.fill(); } ctx.restore(); };
  const flash = (t, tl) => { const f = clamp((t - tl) / 0.9); return f > 0 && f < 1 ? 1 - f : 0; };
  const nodeTop = (k) => [BX[k], TOP + 30];
  function lanes(t) {
    const N = GEO.nod, Mz = GEO.mesh, a = laneA(t), gt = t < T.clear ? 1 : 0;
    txt("NODAL", 96, N.y + 44, 46, BT, 1, { bold: true, align: "left" }); txt("1 unknown: V", 300, N.y + 46, 30, INKF, 1, { align: "left" });
    txt("MESH", 96, Mz.y + 44, 46, PURPLE, 1, { bold: true, align: "left" }); txt("3 unknowns: i₁ i₂ i₃", 262, Mz.y + 46, 30, INKF, 1, { align: "left" });
    const nEq = t >= T.zero + T.fly ? gt : 0, mRow = [T.m1[2] + T.fly, T.m2[3] + T.fly, T.m3[2] + T.fly], mEq = gt * mRow.filter((x) => t >= x).length;
    txt("EQUATIONS " + nEq + " / 1", N.x + N.w - 36, N.y + 44, 32, BT, 1, { upright: true, bold: true, align: "right" });
    txt("EQUATIONS " + mEq + " / 3", Mz.x + Mz.w - 36, Mz.y + 44, 32, PURPLE, 1, { upright: true, bold: true, align: "right" });
    // ---- nodal lane: each term comes off its own arrow
    const ny = N.y + 122, f = (n, d) => ({ f: [n, d] });
    row(t, [
      { parts: [f("V − 12", "2")], tf: T.nfly[0], src: nodeTop(0), col: RED },
      { parts: [{ t: "+" }, f("V", "6")], tf: T.nfly[1], src: nodeTop(1), col: RED },
      { parts: [{ t: "+" }, f("V − 2", "4")], tf: T.nfly[2], src: nodeTop(2), col: RED },
      { parts: [{ t: "+" }, f("V", "6")], tf: T.nfly[3], src: nodeTop(3), col: RED },
      { parts: [{ t: "= 0" }], tf: T.zero, src: [540, TOP], col: BT },
    ], ny, 46, 0, true, a);
    row(t, [{ parts: [{ t: "→   13 V − 78 = 0" }], tf: T.step, src: [540, ny + 10], col: BT, base: BT }], N.y + 200, 46, 0, true, a);
    row(t, [{ parts: [{ t: "V = 6 V" }], tf: T.res, src: [540, N.y + 200], col: RED, base: RED }], N.y + 258, 56, 0, true, a);
    const nf = flash(t, T.nland) * a; if (nf > 0.003) { ctx.save(); ctx.globalAlpha = nf * 0.5; ctx.strokeStyle = RED; ctx.lineWidth = 8; ctx.shadowColor = RED; ctx.shadowBlur = 24; rrect(N.x + 6, N.y + 6, N.w - 12, N.h - 12, 38); ctx.stroke(); ctx.restore(); }
    bar(100, N.y + N.h - 20, 840, clamp(t / T.nland), BT, a);
    // ---- mesh lane
    const my = [Mz.y + 108, Mz.y + 172, Mz.y + 236], X0 = 96, ann = (s, k, tf) => txt(s, Mz.x + Mz.w - 36, my[k], 26, MC[k], seg(t, tf, tf + 0.3) * (1 - seg(t, tf + 0.9, tf + 1.2)) * a, { upright: true, align: "right" });
    const mk = (parts, tf, src, k) => ({ parts, tf, src, col: MC[k] });
    const cSrc = (k) => [WX[k], WY], rs = (id) => PART[id][3], ss = (id) => SRC[id];
    row(t, [mk([{ t: "8 i₁" }], T.m1[0], cSrc(0), 0), mk([{ t: "− 6 i₂" }], T.m1[1], rs("R2"), 0), mk([{ t: "= 12" }], T.m1[2], ss("S1"), 0)], my[0], 44, X0, false, a);
    ann("own: 2 + 6 = 8", 0, T.m1[0]); ann("shared with mesh 2: 6", 0, T.m1[1]); ann("source: 12", 0, T.m1[2]);
    row(t, [mk([{ t: "− 6 i₁" }], T.m2[1], rs("R2"), 1), mk([{ t: "+ 10 i₂" }], T.m2[0], cSrc(1), 1), mk([{ t: "− 4 i₃" }], T.m2[2], rs("R3"), 1), mk([{ t: "= −2" }], T.m2[3], ss("S3"), 1)], my[1], 44, X0, false, a);
    ann("own: 6 + 4 = 10", 1, T.m2[0]); ann("shared with mesh 1: 6", 1, T.m2[1]); ann("shared with mesh 3: 4", 1, T.m2[2]); ann("source: −2", 1, T.m2[3]);
    row(t, [mk([{ t: "− 4 i₂" }], T.m3[1], rs("R3"), 2), mk([{ t: "+ 10 i₃" }], T.m3[0], cSrc(2), 2), mk([{ t: "= 2" }], T.m3[2], ss("S3"), 2)], my[2], 44, X0, false, a);
    ann("own: 4 + 6 = 10", 2, T.m3[0]); ann("shared with mesh 2: 4", 2, T.m3[1]); ann("source: 2", 2, T.m3[2]);
    // elimination steps: each replaces the previous one (fade + slide up), no cursor
    const WK = ["eq. 3  →  i₃ = (2 + 4 i₂) / 10", "eq. 1  →  i₁ = (12 + 6 i₂) / 8", "into eq. 2  →  −9 + 3.9 i₂ = −1.2", "i₂ = 2 A", "i₃ = 1 A ,   i₁ = 3 A"], wy = Mz.y + 312;
    T.w.forEach((w0, k) => { const w1 = k < 4 ? T.w[k + 1] : T.mres, on = seg(t, w0, w0 + 0.35) * (1 - seg(t, w1 - 0.3, w1)) * a, dy = 16 * (1 - ez(clamp((t - w0) / 0.35))); if (on > 0.003) txt(WK[k], X0, wy + dy, 40, PURPLE, on, { align: "left" }); });
    row(t, [{ parts: [{ t: "V = 6 (i₁ − i₂) = 6 V" }], tf: T.mres, src: [X0 + 260, wy], col: RED, base: RED }], Mz.y + 380, 56, 0, true, a);
    const mf = flash(t, T.mland) * a; if (mf > 0.003) { ctx.save(); ctx.globalAlpha = mf * 0.5; ctx.strokeStyle = RED; ctx.lineWidth = 8; ctx.shadowColor = RED; ctx.shadowBlur = 24; rrect(Mz.x + 6, Mz.y + 6, Mz.w - 12, Mz.h - 12, 38); ctx.stroke(); ctx.restore(); }
    bar(100, Mz.y + Mz.h - 20, 840, clamp(t / T.mland), PURPLE, a);
    // ---- end card
    const ea = seg(t, T.end, T.end + 0.5) * (1 - seg(t, T.clear, T.clear + 0.5));
    if (ea > 0.003) {
      const win = seg(t, T.verdict, T.verdict + 0.5);
      const tok = (x, y, k, col) => { const s = 1 + 0.16 * Math.sin(TWO_PI * (t / 1.5 + k * 0.33)); dot(x, y, 26 * s, "#FFFFFF", ea, 14); dot(x, y, 18 * s, col, ea, 0); };
      txt("NODES − 1  =  2 − 1", 96, N.y + 140, 44, INK, ea, { upright: true, align: "left" });
      txt("1 EQUATION", 96, N.y + 218, 56, BT, ea, { upright: true, bold: true, align: "left" });
      tok(880, N.y + 180, 0, BT);
      txt("ONE PER WINDOW", 96, Mz.y + 160, 44, INK, ea, { upright: true, align: "left" });
      txt("3 EQUATIONS", 96, Mz.y + 245, 56, PURPLE, ea * (1 - 0.45 * win), { upright: true, bold: true, align: "left" });
      [770, 840, 910].forEach((x, k) => tok(x, Mz.y + 215, k, PURPLE));
      const pk = win * ea;
      if (pk > 0.003) { ctx.save(); ctx.globalAlpha = pk * 0.75; ctx.strokeStyle = BT; ctx.lineWidth = 8; ctx.shadowColor = BT; ctx.shadowBlur = 26; rrect(N.x + 6, N.y + 6, N.w - 12, N.h - 12, 38); ctx.stroke(); ctx.restore(); txt("1 < 3  →  NODAL HERE", 540, Mz.y + 372, 50, BT, pk, { upright: true, bold: true }); }
    }
  }
  // the question under the title for the first two seconds, then the tagline (same state at 0 and at DUR)
  function sub(t) {
    const q = t < 2.25 ? 1 - seg(t, 1.75, 2.25) : seg(t, T.back, DUR);
    const p = t < 1 ? 1 + 0.2 * (1 - backOut(t / 0.42, 2.2)) : 1 + 0.2 * ez((t - (DUR - 0.5)) / 0.5) * (t > DUR - 0.5 ? 1 : 0);
    ctx.save(); ctx.translate(540, 200); ctx.scale(p, p); ctx.translate(-540, -200);
    txt("1 EQUATION OR 3?", 540, 200, 52, RED, q, { bold: true, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
    txt("SAME CIRCUIT, SAME ANSWER", 540, 200, 38, PURPLE, 1 - q, {});
  }
  V.run((t) => { sub(t); circuit(t); lanes(t); });
})();
