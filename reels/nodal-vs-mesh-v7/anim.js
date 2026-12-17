// NODAL vs MESH v4: 25 s voice-over; mesh first (aligned columns), then nodal; every term flies in from the part of the circuit it belongs to.
(function () {
  const { T, GEO, SHIFT, CAP } = window.__CFG;
  const L = T.L, M = T.M;
  const STAGES = [{ t0: 0, l1: "", l2: "" }];     // no banner text: the captions below replace it
  const V = CV({ title: "NODAL vs MESH", sub: "", titleSize: 80, banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: STAGES, titleY: 122 + SHIFT, sheen: [M[2].src[1] + 0.4, T.mland, T.nland, T.verdict] });
  const { RED, BLUE, PURPLE, BT, clamp, ez, seg, backOut, mix, txt, tw, glow, dot, ctx, TWO_PI, rrect } = V;
  const DUR = V.DUR, FLY = T.fly;
  const INK = "rgba(20,33,61,.86)", INKF = "rgba(20,33,61,.62)", MC = [PURPLE, BT, RED];
  const TOP = 325, BOT = 545, BX = [210, 420, 650, 860], WX = [300, 515, 755], WY = 435;
  const lerp = (a, b, k) => a + (b - a) * k;
  const win = (t, a, b, e = 0.25) => seg(t, a, a + e) * (1 - seg(t, b, b + e));   // trapezoid: on between a and b
  // ---------------------------------------------------------------- circuit geometry
  const resPts = (x, y0, y1) => { const n = 6, p = [[x, y0]]; for (let k = 0; k < n; k++) p.push([x + (k % 2 ? -15 : 15), y0 + (k + 0.5) * (y1 - y0) / n]); p.push([x, y1]); return p; };
  const PART = { R1: resPts(BX[0], 425, 495), R2: resPts(BX[1], 410, 480), R3: resPts(BX[2], 425, 495), R4: resPts(BX[3], 410, 480) };
  const SRC = { S1: [BX[0], 390], S3: [BX[2], 390] };
  const wire = (pts, a = 1) => glow(pts, INK, 5, a, 0);
  function hlPart(id, col, a, dx = 0) {
    if (a <= 0.003) return;
    if (id[0] === "R") glow(PART[id].map((p) => [p[0] + dx, p[1]]), col, 9, a, 16);
    else { const [x, y] = SRC[id]; glow([[x - 28 + dx, y - 7], [x + 28 + dx, y - 7]], col, 9, a, 16); glow([[x - 16 + dx, y + 8], [x + 16 + dx, y + 8]], col, 9, a, 16); }
  }
  // which parts light up while a term is being built: [id list, colour index list, lit, tf]
  const OWN = [["R1", "R2"], ["R2", "R3"], ["R3", "R4"]];
  const SHARED = [[0, 0, 1, 0], [1, 0, 1, 0], [1, 1, 2, 1], [2, 0, 1, 2]];        // [mesh, shared index, other mesh a, other mesh b] resolved below
  const SHR = [["R2", 0, 1, M[0].sh[0]], ["R3", 1, 2, M[1].sh[1]]];
  const SRCL = [["S1", 0, M[0].src], ["S3", 1, M[1].src], ["S3", 2, M[2].src]];
  const hold = (t, lit, tf) => win(t, lit, tf + FLY + 0.6, 0.25);
  function activity(t, k) {
    return Math.max(win(t, M[k].start, M[k].end, 0.3), win(t, T.mAll[k], T.mAll[k] + 0.9, 0.2) * 0.9);
  }
  function circuit(t) {
    const bl = [[150, TOP], [930, TOP]], bb = [[150, BOT], [930, BOT]];
    const nodal = win(t, T.nundim + 0.3, T.end - 0.4, 0.3);
    glow(bl, BT, 12, 0.3 * nodal * (0.55 + 0.45 * Math.sin(TWO_PI * t / 0.75)), 18);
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
    // node voltage
    const np = 1 + 0.3 * win(t, T.node, T.node + 0.6, 0.2) * (1 - backOut(clamp((t - T.node) / 0.5), 2));
    ctx.save(); ctx.translate(130, 290); ctx.scale(np, np); ctx.translate(-130, -290); txt("V", 130, 290, 42, BT, 1, { math: true }); ctx.restore();
    const lv = seg(t, T.nland, T.nland + 0.3) * (1 - seg(t, T.clear, T.clear + 0.5));
    if (lv > 0.003) txt("= 6 V", 162, 290, 42, RED, lv, { upright: true, bold: true, align: "left" });
    // ---- mesh windows: tint, clockwise loop run, i label
    for (let k = 0; k < 3; k++) {
      const act = activity(t, k), x0 = BX[k], x1 = BX[k + 1], col = MC[k];
      if (act > 0.003) {
        ctx.save(); ctx.globalAlpha = 0.13 * act; ctx.fillStyle = col; rrect(x0 + 8, TOP + 8, x1 - x0 - 16, BOT - TOP - 16, 22); ctx.fill(); ctx.restore();
        const per = [[x0, TOP], [x1, TOP], [x1, BOT], [x0, BOT], [x0, TOP]], seglen = per.slice(1).map((p, i) => Math.hypot(p[0] - per[i][0], p[1] - per[i][1])), Lp = seglen.reduce((s, v) => s + v, 0);
        const at = (u) => { let d = ((u % 1) + 1) % 1 * Lp; for (let i = 0; i < 4; i++) { if (d <= seglen[i]) { const f = d / seglen[i]; return [lerp(per[i][0], per[i + 1][0], f), lerp(per[i][1], per[i + 1][1], f)]; } d -= seglen[i]; } return per[0]; };
        const u = ((t - M[k].start) / 1.5) % 1, trail = []; for (let j = 0; j <= 24; j++) trail.push(at(u - 0.28 + 0.28 * j / 24));
        glow(trail, col, 9, 0.8 * act, 14); const [px, py] = at(u); dot(px, py, 13, "#FFFFFF", act, 14); dot(px, py, 8.5, col, act, 0);
      }
      const pts = []; for (let uu = 0; uu <= 1.0001; uu += 0.02) { const th = -0.6 * Math.PI + uu * 1.65 * Math.PI; pts.push([WX[k] + 30 * Math.cos(th), WY + 30 * Math.sin(th)]); }
      const e = pts[pts.length - 1], d = [e[0] - pts[pts.length - 3][0], e[1] - pts[pts.length - 3][1]], an = Math.atan2(d[1], d[0]);
      const ah = [[e[0] - 13 * Math.cos(an - 0.5), e[1] - 13 * Math.sin(an - 0.5)], e, [e[0] - 13 * Math.cos(an + 0.5), e[1] - 13 * Math.sin(an + 0.5)]];
      const c = mix("rgba(20,33,61,.55)", col, clamp(act * 1.4));
      const pop = 1 + 0.35 * win(t, T.mAll[k], T.mAll[k] + 0.5, 0.1) * (1 - backOut(clamp((t - T.mAll[k]) / 0.5), 2));
      ctx.save(); ctx.translate(WX[k], WY); ctx.scale(pop, pop); ctx.translate(-WX[k], -WY);
      glow(pts, c, 4, 1, 0); glow(ah, c, 4, 1, 0); txt(["i₁", "i₂", "i₃"][k], WX[k], WY + 2, 26, c, 1, { math: true }); ctx.restore();
    }
    // own resistors in their mesh colour; shared ones in both colours; sources
    OWN.forEach((ids, k) => { const h = hold(t, M[k].own[0], M[k].own[1]); ids.forEach((id) => hlPart(id, MC[k], 0.9 * h)); });
    SHR.forEach(([id, c1, c2, [lit, tf]]) => { const h = hold(t, lit, tf); hlPart(id, MC[c1], 0.95 * h, -5); hlPart(id, MC[c2], 0.95 * h, 5); });
    SRCL.forEach(([id, c, [lit, tf]]) => { hlPart(id, MC[c], 0.95 * hold(t, lit, tf)); });
    { const h = win(t, T.vlit, T.mland + 1.0, 0.3) * (0.75 + 0.25 * Math.sin(TWO_PI * t / 0.9)); hlPart("R2", MC[0], 0.95 * h, -5); hlPart("R2", MC[1], 0.95 * h, 5); }
    // ---- nodal: one arrow per branch for the current leaving the node, tagged I1..I4
    for (let k = 0; k < 4; k++) {
      const a = seg(t, T.arrow[k], T.arrow[k] + 0.3) * (1 - seg(t, T.end - 0.5, T.end)), pop = 1 + 0.35 * (1 - backOut(clamp((t - T.arrow[k]) / 0.45), 2.2));
      const hot = seg(t, T.nfly[k], T.nfly[k] + 0.15) * (1 - seg(t, T.nfly[k] + 0.6, T.nfly[k] + 0.9));
      const all = win(t, T.sumzero, T.sumzero + 1.0, 0.2), hh = Math.max(hot, all * 0.8);
      if (a < 0.003) continue;
      const x = BX[k], y0 = TOP + 12, y1 = TOP + 44, col = mix("#0072DC", "#FF0044", hh);
      ctx.save(); ctx.translate(x, (y0 + y1) / 2); ctx.scale(pop, pop); ctx.translate(-x, -(y0 + y1) / 2);
      glow([[x, y0], [x, y1 - 4]], col, 7, a, hh > 0.01 ? 14 : 0); glow([[x - 11, y1 - 14], [x, y1 + 2], [x + 11, y1 - 14]], col, 7, a, hh > 0.01 ? 14 : 0);
      ctx.restore();
      txt("I" + "₁₂₃₄"[k], x + 30, (y0 + y1) / 2 + 2, 28, col, a, { math: true });
    }
    // ambient current dots (3 A up the left branch, 1 A down the others)
    const P = [DUR / Math.round(DUR / 0.5), DUR / Math.round(DUR / 1.5), DUR / Math.round(DUR / 1.5), DUR / Math.round(DUR / 1.5)], dir = [1, -1, -1, -1], COL = [RED, BT, PURPLE, BT];
    BX.forEach((x, k) => { for (let j = 0; j < 3; j++) { const u = (((t / P[k]) + j / 3) % 1 + 1) % 1, y = dir[k] > 0 ? BOT - (BOT - TOP) * u : TOP + (BOT - TOP) * u; dot(x, y, 7.5, "#FFFFFF", 0.85, 8); dot(x, y, 4.5, COL[k], 0.95, 0); } });
    // branch currents beside the wires once both methods agree
    const ca = seg(t, T.same, T.same + 0.4) * (1 - seg(t, T.clear, T.clear + 0.5));
    if (ca > 0.003) [[252, 520, "3 A"], [462, 515, "1 A"], [692, 520, "1 A"], [902, 515, "1 A"]].forEach(([x, y, s], k) => { ctx.save(); ctx.globalAlpha = ca * 0.92; ctx.fillStyle = "rgba(255,255,255,.9)"; rrect(x - 36, y - 17, 72, 34, 17); ctx.fill(); ctx.restore(); txt(s, x, y + 1, 26, k === 0 ? RED : BT, ca, { upright: true, bold: true, noRec: true }); });
  }
  // ---------------------------------------------------------------- nodal equation pieces (fractions)
  const FS = 0.74, MM = {};
  const partW = (p, size) => (p.t !== undefined ? tw(p.t, size, MM) : Math.max(tw(p.f[0], size * FS, MM), tw(p.f[1], size * FS, MM)) + size * 0.3);
  const groupW = (parts, size) => parts.reduce((s, p) => s + partW(p, size), 0) + 12 * (parts.length - 1);
  function drawGroup(parts, cx, cy, size, col, a, sc = 1) {
    if (a <= 0.003) return;
    ctx.save(); ctx.translate(cx, cy); ctx.scale(sc, sc); ctx.translate(-cx, -cy);
    let x = cx - groupW(parts, size) / 2;
    parts.forEach((p) => {
      const w = partW(p, size);
      if (p.t !== undefined) txt(p.t, x + w / 2, cy, size, col, a, { noRec: true });
      else { const fs = size * FS; txt(p.f[0], x + w / 2, cy - fs * 0.62, fs, col, a, { noRec: true }); txt(p.f[1], x + w / 2, cy + fs * 0.62, fs, col, a, { noRec: true }); glow([[x + size * 0.05, cy], [x + w - size * 0.05, cy]], col, Math.max(3, size * 0.06), a, 0); }
      x += w + 12;
    });
    ctx.restore();
  }
  function row(t, groups, y, size, a) {
    const gap = 18, ws = groups.map((g) => groupW(g.parts, size)), total = ws.reduce((s, w) => s + w, 0) + gap * (groups.length - 1);
    let x = 540 - total / 2;
    groups.forEach((g, i) => {
      const cx = x + ws[i] / 2; x += ws[i] + gap;
      const p = clamp((t - g.tf) / FLY); if (p <= 0 || a <= 0.003) return;
      const e = ez(p), sx = g.rise ? cx : g.src[0], sy = g.rise ? y + g.rise : g.src[1], px = lerp(sx, cx, e), py = lerp(sy, y, e), al = seg(t, g.tf, g.tf + 0.15) * a;
      const fresh = clamp(1 - (t - g.tf - FLY) / 1.0);
      drawGroup(g.parts, px, py, size, mix(g.base || INK, g.col || RED, Math.min(1, fresh * 1.2)), al, 1.22 - 0.22 * e);
    });
  }
  const laneA = (t) => (t < T.end ? 1 - seg(t, T.end - 0.5, T.end) : 0);
  const bar = (x, y, w, f, col, a) => { ctx.save(); ctx.globalAlpha = 1; ctx.fillStyle = "rgba(20,33,61,.12)"; rrect(x, y, w, 10, 5); ctx.fill(); ctx.globalAlpha = a; if (f > 0.004) { ctx.fillStyle = col; ctx.shadowColor = col; ctx.shadowBlur = 10; rrect(x, y, Math.max(10, w * f), 10, 5); ctx.fill(); } ctx.restore(); };
  const flash = (t, tl) => { const f = clamp((t - tl) / 0.9); return f > 0 && f < 1 ? 1 - f : 0; };
  const outline = (z, col, al) => { if (al <= 0.003) return; ctx.save(); ctx.globalAlpha = al; ctx.strokeStyle = col; ctx.lineWidth = 8; ctx.shadowColor = col; ctx.shadowBlur = 24; rrect(z.x + 6, z.y + 6, z.w - 12, z.h - 12, 38); ctx.stroke(); ctx.restore(); };
  const nodeTop = (k) => [BX[k], TOP + 30];
  // ---- mesh rows in columns: the coefficient right-aligned, the unknown left-aligned, so i1 sits under i1, i2 under i2, = under =
  const VX = [175, 350, 525], EQX = 640, RHSX = 790, ROWY = [104, 188, 272];
  const ROWS = [
    { cells: [{ c: 0, co: "8", v: "i₁", s: 0, ev: M[0].own, n: "own 2+6" }, { c: 1, co: "− 6", v: "i₂", s: 1, ev: M[0].sh[0], n: "shared 6" }], rhs: { val: "12", ev: M[0].src, n: "source 12" }, k: 0 },
    { cells: [{ c: 0, co: "− 6", v: "i₁", s: 1, ev: M[1].sh[0], n: "shared 6" }, { c: 1, co: "+ 10", v: "i₂", s: 0, ev: M[1].own, n: "own 6+4" }, { c: 2, co: "− 4", v: "i₃", s: 1, ev: M[1].sh[1], n: "shared 4" }], rhs: { val: "−2", ev: M[1].src, n: "source −2" }, k: 1 },
    { cells: [{ c: 1, co: "− 4", v: "i₂", s: 1, ev: M[2].sh[0], n: "shared 4" }, { c: 2, co: "+ 10", v: "i₃", s: 0, ev: M[2].own, n: "own 4+6" }], rhs: { val: "2", ev: M[2].src, n: "source 2" }, k: 2 },
  ];
  function tokenFly(t, ev, final, src, size, col, drawFn, a) {
    const tf = ev[1], p = clamp((t - tf) / FLY); if (p <= 0 || a <= 0.003) return;
    const e = ez(p), dx = lerp(src[0] - final[0], 0, e), dy = lerp(src[1] - final[1], 0, e), sc = 1.22 - 0.22 * e, fresh = clamp(1 - (t - tf - FLY) / 1.0);
    ctx.save(); ctx.translate(final[0] + dx, final[1] + dy); ctx.scale(sc, sc); ctx.translate(-final[0], -final[1]);
    drawFn(mix(INK, col, Math.min(1, fresh * 1.2)), seg(t, tf, tf + 0.15) * a);
    ctx.restore();
  }
  function lanes(t) {
    const N = GEO.nod, Mz = GEO.mesh, a = laneA(t), gt = t < T.clear ? 1 : 0;
    txt("NODAL", 96, N.y + 44, 46, BT, 1, { bold: true, align: "left" }); txt("1 unknown: V", 300, N.y + 46, 30, INKF, 1, { align: "left" });
    txt("MESH", 96, Mz.y + 44, 46, PURPLE, 1, { bold: true, align: "left" }); txt("3 unknowns: i₁ i₂ i₃", 262, Mz.y + 46, 30, INKF, 1, { align: "left" });
    const mDone = M.map((m) => m.src[1] + FLY), mEq = gt * mDone.filter((x) => t >= x).length, nEq = t >= T.zero + FLY ? gt : 0;
    txt("EQUATIONS " + nEq + " / 1", N.x + N.w - 36, N.y + 44, 32, BT, 1, { upright: true, bold: true, align: "right" });
    txt("EQUATIONS " + mEq + " / 3", Mz.x + Mz.w - 36, Mz.y + 44, 32, PURPLE, 1, { upright: true, bold: true, align: "right" });
    // ================= veils: the nodal lane waits (dimmed) until the voice says "nodal"; the mesh lane steps back while nodal is built
    const vN = t < T.nundim ? 1 : (t < T.clear ? 1 - seg(t, T.nundim, T.nundim + 0.4) : seg(t, T.clear, T.clear + 0.6));
    const vM = win(t, T.dimMesh[0] + 0.1, T.dimMesh[1], 0.4);
    const veil = (z, al) => { if (al <= 0.003) return; ctx.save(); ctx.globalAlpha = al; ctx.fillStyle = "rgba(238,242,253,.86)"; rrect(z.x + 3, z.y + 3, z.w - 6, z.h - 6, 41); ctx.fill(); ctx.restore(); };
    // ================= nodal lane
    const f = (n, d) => ({ f: [n, d] }), ny = N.y + 112;
    row(t, [
      { parts: [f("V − 12", "2")], tf: T.nfly[0], src: nodeTop(0), col: RED },
      { parts: [{ t: "+" }, f("V", "6")], tf: T.nfly[1], src: nodeTop(1), col: RED },
      { parts: [{ t: "+" }, f("V − 2", "4")], tf: T.nfly[2], src: nodeTop(2), col: RED },
      { parts: [{ t: "+" }, f("V", "6")], tf: T.nfly[3], src: nodeTop(3), col: RED },
      { parts: [{ t: "= 0" }], tf: T.zero, src: [540, TOP], col: BT },
    ], ny, 46, a);
    row(t, [{ parts: [{ t: "→   13 V = 78" }], tf: T.step, rise: 26, col: BT, base: BT }], N.y + 180, 46, a);
    row(t, [{ parts: [{ t: "V = 6 V" }], tf: T.nres, rise: 10, col: RED, base: RED }], N.y + 242, 56, a);
    outline(N, RED, flash(t, T.nland) * a * 0.5);
    bar(100, N.y + N.h - 20, 840, clamp((t - L[3]) / (T.nland - L[3])), BT, a);
    veil(N, 0.7 * vN);      // drawn before the mesh content, so terms flying down to the mesh lane pass over it cleanly
    // ================= mesh lane
    ROWS.forEach((R, r) => {
      const y = Mz.y + ROWY[r], col = MC[R.k], size = 42;
      R.cells.forEach((cell) => {
        const vx = VX[cell.c], coW = tw(cell.co, size, MM), vW = tw(cell.v, size, MM), cx = vx - 10 - coW / 2, src = cell.s === 0 ? [WX[R.k], WY] : (cell.ev === M[0].sh[0] ? PART.R2[3] : PART.R3[3]);
        tokenFly(t, cell.ev, [vx - 10, y], src, size, col, (cc, al) => { txt(cell.co, vx - 10, y, size, cc, al, { align: "right", noRec: true }); txt(cell.v, vx, y, size, cc, al, { align: "left", noRec: true }); }, a);
      });
      const sx = R.k === 0 ? SRC.S1 : SRC.S3;
      tokenFly(t, R.rhs.ev, [RHSX, y], sx, size, col, (cc, al) => { txt("=", EQX, y, size, cc, al, { align: "left", noRec: true }); txt(R.rhs.val, RHSX, y, size, cc, al, { align: "right", noRec: true }); }, a);
      // notes stay on screen from the moment their term lands until the solve begins
      const nt = (txtn, x, ev) => { const al = seg(t, ev[1] + FLY, ev[1] + FLY + 0.2) * (1 - seg(t, T.w[0] - 0.2, T.w[0])) * a; if (al > 0.003) txt(txtn, x, y + 36, 26, col, al, { upright: true }); };
      R.cells.forEach((cell) => nt(cell.n, (2 * VX[cell.c] - 10 - tw(cell.co, size, MM) + tw(cell.v, size, MM)) / 2, cell.ev)); nt(R.rhs.n, (EQX + RHSX) / 2, R.rhs.ev);
    });
    // elimination steps replace each other in place (no cursor); then the three results fly in; then V
    const WY0 = Mz.y + 334, WK = ["eq. 3  →  i₃ = (2 + 4 i₂) / 10", "eq. 1  →  i₁ = (12 + 6 i₂) / 8", "into eq. 2  →  −9 + 3.9 i₂ = −1.2"];
    T.w.forEach((w0, k) => { const w1 = k < 2 ? T.w[k + 1] : T.wend, on = seg(t, w0, w0 + 0.3) * (1 - seg(t, w1 - 0.25, w1 + 0.05)) * a, dy = 14 * (1 - ez(clamp((t - w0) / 0.3))); if (on > 0.003) txt(WK[k], 96, WY0 + dy, 36, PURPLE, on, { align: "left" }); });
    const RES = [["i₁ = 3 A", 250], ["i₂ = 2 A", 540], ["i₃ = 1 A", 830]];
    RES.forEach(([s, x], k) => tokenFly(t, [0, T.res[k]], [x, WY0], [x, WY0 + 24], 40, PURPLE, (cc, al) => txt(s, x, WY0, 40, mix(cc, PURPLE, 0.6), al, { noRec: true }), a));
    row(t, [{ parts: [{ t: "V = 6 (i₁ − i₂)" }], tf: T.vtf[0], rise: 10, col: RED, base: INK }, { parts: [{ t: "= 6 V" }], tf: T.vtf[1], rise: 10, col: RED, base: RED }], Mz.y + 390, 48, a);
    outline(Mz, RED, flash(t, T.mland) * a * 0.5);
    bar(100, Mz.y + Mz.h - 20, 840, clamp((t - L[1]) / (T.mland - L[1])), PURPLE, a);
    veil(Mz, 0.62 * vM);
    // ================= hook pops: "3 EQUATIONS" / "1 EQUATION"
    const pop = (s, tp, z, col, te = tp + 1.6) => { const al = win(t, tp, te, 0.2); if (al <= 0.003) return; const sc = 1 + 0.4 * (1 - backOut(clamp((t - tp) / 0.5), 2.2)); ctx.save(); ctx.translate(540, z.y + z.h / 2); ctx.scale(sc, sc); ctx.translate(-540, -(z.y + z.h / 2)); txt(s, 540, z.y + z.h / 2 + 8, 64, col, al * gt, { upright: true, bold: true }); ctx.restore(); };
    // v7: "3 EQUATIONS" stays until "one", so both counts stand side by side
    pop("3 EQUATIONS", T.hook[0], Mz, PURPLE, T.hook[1] + 0.6); pop("1 EQUATION", T.hook[1], N, BT);
    // ================= end card
    const ea = seg(t, T.end, T.end + 0.4) * (1 - seg(t, T.clear, T.clear + 0.5));
    if (ea > 0.003) {
      const w = seg(t, T.verdict, T.verdict + 0.5), c1 = seg(t, T.card1, T.card1 + 0.35) * ea, c2 = seg(t, T.card2, T.card2 + 0.35) * ea;
      const tok = (x, y, k, col, al) => { const s = 1 + 0.16 * Math.sin(TWO_PI * (t / 1.5 + k * 0.33)); dot(x, y, 26 * s, "#FFFFFF", al, 14); dot(x, y, 18 * s, col, al, 0); };
      txt("NODES − 1  =  2 − 1", 96, N.y + 140, 44, INK, c1, { upright: true, align: "left" }); txt("1 EQUATION", 96, N.y + 218, 56, BT, c1, { upright: true, bold: true, align: "left" }); tok(880, N.y + 180, 0, BT, c1);
      txt("ONE PER WINDOW", 96, Mz.y + 160, 44, INK, c2, { upright: true, align: "left" }); txt("3 EQUATIONS", 96, Mz.y + 245, 56, PURPLE, c2 * (1 - 0.45 * w), { upright: true, bold: true, align: "left" });
      [770, 840, 910].forEach((x, k) => tok(x, Mz.y + 215, k, PURPLE, c2));
      const pk = w * ea;
      if (pk > 0.003) { outline(N, BT, 0.75 * pk); txt("1 < 3  →  NODAL HERE", 540, Mz.y + 372, 50, BT, pk, { upright: true, bold: true }); }
    }
  }
  // sheen: a soft diagonal highlight sweeping across the lanes every few seconds (keeps long explanations alive)
  function sweep(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    [GEO.circ, GEO.nod, GEO.mesh].forEach((z) => {
      ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip();
      const g = ctx.createLinearGradient(x - 150, 0, x + 150, 0); g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(255,255,255,.5)"); g.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = g; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore();
    });
  }
  // the question under the title for the first two seconds, then the tagline (same state at 0 and at DUR)
  function sub(t) {
    const q = t < T.qs + 0.5 ? 1 - seg(t, T.qs, T.qs + 0.5) : seg(t, T.back, DUR);   // v7: the question holds through line 1
    const p = t < 1 ? 1 + 0.2 * (1 - backOut(t / 0.42, 2.2)) : (t > DUR - 0.5 ? 1 + 0.2 * ez((t - (DUR - 0.5)) / 0.5) : 1);
    ctx.save(); ctx.translate(540, 200); ctx.scale(p, p); ctx.translate(-540, -200);
    txt("1 EQUATION OR 3?", 540, 200, 60, RED, clamp((q - 0.5) * 2), { bold: true });
    ctx.restore();
    txt("SAME CIRCUIT, SAME ANSWER", 540, 200, 38, PURPLE, clamp((0.5 - q) * 2), {});
  }
  // ---- captions synced to the voice (chunks and times from build.mjs): one line, always inside the pill, key words in brand colour
  const CAPS = window.__CFG.CAPS;
  const KEY = { "mesh": PURPLE, "mesh:": PURPLE, "nodal": BT, "nodal:": BT, "three": PURPLE, "three,": PURPLE, "one": BT, "one.": BT, "one,": BT, "six": RED, "volts.": RED, "zero.": BT, "three.": PURPLE };
  const CS = 50, PADX = 48;
  function captions(t) {
    let k = -1; for (let j = 0; j < CAPS.length; j++) if (t >= CAPS[j][1] && t < CAPS[j][2] + 0.04) k = j;
    if (k < 0) return;
    const [s, a, b] = CAPS[k], nextGap = k + 1 < CAPS.length ? CAPS[k + 1][1] - b : 9;
    const pillIn = (k > 0 && a - CAPS[k - 1][2] < 0.05) ? 1 : seg(t, a, a + 0.12);                 // the pill stays while chunks follow each other
    const pillOut = nextGap < 0.05 ? 1 : 1 - seg(t, b - 0.04, b + 0.04);
    const pa = pillIn * pillOut, ta = seg(t, a, a + 0.1) * pillOut, dy = 8 * (1 - ez(clamp((t - a) / 0.18)));
    const cx = CAP.x + CAP.w / 2, cy = CAP.y + CAP.h / 2;
    ctx.save(); ctx.globalAlpha = pa * 0.9; ctx.fillStyle = "rgba(255,255,255,.92)"; ctx.shadowColor = "rgba(20,33,61,.12)"; ctx.shadowBlur = 18; rrect(CAP.x, CAP.y, CAP.w, CAP.h, 40); ctx.fill(); ctx.restore();
    ctx.save(); ctx.globalAlpha = pa * 0.55; ctx.strokeStyle = RED; ctx.lineWidth = 3; rrect(CAP.x, CAP.y, CAP.w, CAP.h, 40); ctx.stroke(); ctx.restore();
    // fit: the whole chunk stays at least PADX inside the pill
    const words = s.split(" "); let size = CS, W;
    for (;;) { const sp = tw(" ", size, { bold: true }); W = words.reduce((w, x) => w + tw(x, size, { bold: true }), 0) + sp * (words.length - 1); if (W <= CAP.w - 2 * PADX || size <= 30) break; size -= 2; }
    const sp = tw(" ", size, { bold: true }); let x = cx - W / 2;
    words.forEach((wd) => { const col = (s === "One circuit." ? null : KEY[wd.toLowerCase()]) || INK; txt(wd, x, cy + 2 + dy, size, col, ta, { bold: true, align: "left" }); x += tw(wd, size, { bold: true }) + sp; });
  }
  V.run((t) => { ctx.save(); ctx.translate(0, SHIFT); sub(t); circuit(t); lanes(t); sweep(t); ctx.restore(); captions(t); });
})();
