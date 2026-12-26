// "SPOT THE MISTAKE": the diagram (live signal dots) and three reduction steps; step 1 has a flipped sign, the fix is revealed step by step.
(function () {
  const { T, GEO } = window.__CFG;
  const STAGES = [
    { t0: 0, l1: "REDUCING THE DIAGRAM ABOVE, STEP BY STEP", l2: "SPOT THE MISTAKE", c2: "#FF0044" },
    { t0: T.think, l1: "ALL THREE STEPS ARE ON SCREEN", l2: "WHICH ONE IS WRONG?", c2: "#B026FF", big: true },
    { t0: T.warn, l1: "THREE STEPS, THREE RESULTS", l2: "ONE STEP IS WRONG", c2: "#FF0044", big: true },
    { t0: T.fix1, l1: "STEP 1: NEGATIVE FEEDBACK GIVES 1 + GH", l2: "3 / (1 + 3) = 3/4", c2: "#0072DC" },
    { t0: T.fix2, l1: "STEP 2: IN SERIES, THE GAINS MULTIPLY", l2: "2 × 3/4 = 3/2", c2: "#B026FF" },
    { t0: T.fix3, l1: "STEP 3: UNITY FEEDBACK, T / (1 + T)", l2: "(3/2) / (5/2) = 3/5", c2: "#FF0044" },
    { t0: T.result, l1: "THE WHOLE DIAGRAM REDUCES TO", l2: "C / R = 3/5", c2: "#FF0044", big: true, size2: 64 },
    { t0: T.swapBack, l1: "REDUCING THE DIAGRAM ABOVE, STEP BY STEP", l2: "SPOT THE MISTAKE", c2: "#FF0044" },
  ];
  const V = CV({ title: "SPOT THE MISTAKE", sub: "ONE STEP OF THIS REDUCTION IS WRONG", titleSize: 76, subSize: 34, banner: GEO.banner, stages: STAGES, sheen: [T.think, T.warn, T.fix1, T.fix2, T.fix3, T.result] });
  const { RED, BLUE, PURPLE, INK, BT, clamp, ez, seg, backOut, hexA, mix, txt, rrect, glow, dot, expr, ctx, TWO_PI } = V;
  const DUR = V.DUR;
  const D = GEO.diagram;
  // ---- the diagram geometry: forward line y = 470, inner feedback (H1) at y = 610, outer unity feedback at y = 740
  const Y0 = 470, YI = 610, YO = 740, XR = 160, XS1 = 250, XG1 = [305, 415], XS2 = 500, XG2 = [555, 665], XB1 = 740, XB2 = 825, XC = 915;
  const sumNode = (x, y, a) => { ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = "rgba(255,255,255,.95)"; ctx.strokeStyle = INK; ctx.lineWidth = 4; ctx.beginPath(); ctx.arc(x, y, 27, 0, TWO_PI); ctx.fill(); ctx.stroke(); ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(x - 27 * 0.7, y - 27 * 0.7); ctx.lineTo(x + 27 * 0.7, y + 27 * 0.7); ctx.moveTo(x - 27 * 0.7, y + 27 * 0.7); ctx.lineTo(x + 27 * 0.7, y - 27 * 0.7); ctx.stroke(); ctx.restore(); };
  const block = (x0, x1, y, label, col, a = 1, hi = 0) => {
    ctx.save(); ctx.globalAlpha = a; ctx.shadowColor = "rgba(70,80,170,.30)"; ctx.shadowBlur = 16; ctx.shadowOffsetY = 6;
    rrect(x0, y - 46, x1 - x0, 92, 22); ctx.fillStyle = hi > 0 ? mix("#FFFFFF", col, 0.12 * hi) : "#FFFFFF"; ctx.fill(); ctx.shadowColor = "transparent";
    ctx.strokeStyle = col; ctx.lineWidth = 4; ctx.stroke(); ctx.restore();
    txt(label, (x0 + x1) / 2, y + 2, 44, col, a, { upright: true });
  };
  const arrow = (x0, y0, x1, y1, col = "rgba(20,33,61,.72)") => {
    glow([[x0, y0], [x1, y1]], col, 4, 1, 0);
    const an = Math.atan2(y1 - y0, x1 - x0); ctx.save(); ctx.fillStyle = col; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x1 - 16 * Math.cos(an - 0.45), y1 - 16 * Math.sin(an - 0.45)); ctx.lineTo(x1 - 16 * Math.cos(an + 0.45), y1 - 16 * Math.sin(an + 0.45)); ctx.closePath(); ctx.fill(); ctx.restore();
  };
  // path polylines (for the travelling signal dots): forward line, inner feedback, outer feedback
  const PF = [[XR + 18, Y0], [XC - 4, Y0]];
  const PI = [[XB1, Y0], [XB1, YI], [XS2, YI], [XS2, Y0 + 28]];
  const PO = [[XB2, Y0], [XB2, YO], [XS1, YO], [XS1, Y0 + 28]];
  const along = (P, u) => { let L = 0; const ls = []; for (let i = 0; i + 1 < P.length; i++) { const l = Math.hypot(P[i + 1][0] - P[i][0], P[i + 1][1] - P[i][1]); ls.push(l); L += l; } let d = u * L; for (let i = 0; i < ls.length; i++) { if (d <= ls[i]) { const f = d / ls[i]; return [P[i][0] + (P[i + 1][0] - P[i][0]) * f, P[i][1] + (P[i + 1][1] - P[i][1]) * f]; } d -= ls[i]; } return P[P.length - 1]; };
  const hiBox = (x0, y0, x1, y1, col, a) => { if (a <= 0.01) return; ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = 5; ctx.setLineDash([16, 11]); ctx.lineDashOffset = -(performance.now ? 0 : 0); rrect(x0, y0, x1 - x0, y1 - y0, 30); ctx.stroke(); ctx.restore(); };
  const wrong = (t) => 1 - seg(t, T.fix1, T.fix1 + 0.5) * (1 - seg(t, T.reset, T.reset + 0.8)); // 1 while the puzzle is shown, 0 once fixed
  const fixed = (k, t) => seg(t, [T.fix1, T.fix2, T.fix3][k], [T.fix1, T.fix2, T.fix3][k] + 0.5) * (1 - seg(t, T.reset, T.reset + 0.8));
  const warnA = (t) => seg(t, T.warn, T.warn + 0.4) * (1 - seg(t, T.fix1, T.fix1 + 0.5)) * 1;

  // the 3-2-1 countdown badge (top right of the diagram panel): the ring drains once per second
  function drawCountdown(t) {
    const ix = T.cd.findIndex((c, i) => t >= c && t < c + 1);
    const a = ix < 0 ? 0 : seg(t, T.cd[ix], T.cd[ix] + 0.15) * (1 - seg(t, T.cd[ix] + 0.85, T.cd[ix] + 1));
    if (a < 0.003) return;
    const cx = 940, cy = 350, f = clamp(t - T.cd[ix]), pop = 1 + 0.18 * (1 - backOut(clamp(f / 0.3), 2.2));
    dot(cx, cy, 44, "#FFFFFF", 0.92 * a, 12);
    ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = PURPLE; ctx.lineWidth = 7; ctx.lineCap = "round"; ctx.beginPath(); ctx.arc(cx, cy, 44, -Math.PI / 2, -Math.PI / 2 + TWO_PI * (1 - f)); ctx.stroke(); ctx.restore();
    txt(String(3 - ix), cx, cy + 3, 56 * pop, ix === 2 ? RED : PURPLE, a, { upright: true, bold: true, noRec: true });
  }
  function drawDiagram(t) {
    const wr = warnA(t), stepHi = [seg(t, T.fix1, T.fix1 + 0.3) * (1 - seg(t, T.fix2, T.fix2 + 0.3)), seg(t, T.fix2, T.fix2 + 0.3) * (1 - seg(t, T.fix3, T.fix3 + 0.3)), seg(t, T.fix3, T.fix3 + 0.3) * (1 - seg(t, T.result, T.result + 0.3))].map((v) => v * (1 - seg(t, T.reset, T.reset + 0.8)));
    // the wiring
    arrow(XR - 60, Y0, XS1 - 27, Y0); txt("R", XR - 68, Y0 - 34, 44, INK, 1, { math: true });
    arrow(XS1 + 27, Y0, XG1[0], Y0);
    arrow(XG1[1], Y0, XS2 - 27, Y0);
    arrow(XS2 + 27, Y0, XG2[0], Y0);
    glow([[XG2[1], Y0], [XB2, Y0]], "rgba(20,33,61,.72)", 4, 1, 0); arrow(XB2, Y0, XC + 4, Y0); txt("C", XC + 44, Y0 - 34, 44, INK, 1, { math: true });
    dot(XB1, Y0, 9, INK, 1); dot(XB2, Y0, 9, INK, 1);
    // feedback paths (arrow into the summing junctions from below)
    glow([[XB1, Y0], [XB1, YI]], "rgba(20,33,61,.72)", 4, 1, 0); arrow(XB1, YI, XS2 + 70, YI);
    glow([[XS2 + 70, YI], [XS2, YI]], "rgba(20,33,61,.72)", 4, 1, 0); arrow(XS2, YI, XS2, Y0 + 28);
    glow([[XB2, Y0], [XB2, YO]], "rgba(20,33,61,.72)", 4, 1, 0); arrow(XB2, YO, XS1, YO); arrow(XS1, YO, XS1, Y0 + 28);
    // blocks and junctions
    sumNode(XS1, Y0, 1); sumNode(XS2, Y0, 1);
    block(XG1[0], XG1[1], Y0, "2", PURPLE, 1, stepHi[1]);
    block(XG2[0], XG2[1], Y0, "3", BT, 1, stepHi[0]);
    block(XS2 + 70, XB1 - 20, YI, "1", BT, 1, stepHi[0]);
    block(XS1 + 55, XB2 - 55, YO, "1", RED, 1, stepHi[2]);
    // block names and signs
    txt("G", XG1[0] + 10, Y0 - 72, 32, PURPLE, 1, { math: true, align: "left" }); txt("1", XG1[0] + 29, Y0 - 65, 22, PURPLE, 1, { upright: true, align: "left" });
    txt("G", XG2[0] + 10, Y0 - 72, 32, BT, 1, { math: true, align: "left" }); txt("2", XG2[0] + 29, Y0 - 65, 22, BT, 1, { upright: true, align: "left" });
    txt("H", XS2 + 82, YI - 72, 32, BT, 1, { math: true, align: "left" }); txt("1", XS2 + 101, YI - 65, 22, BT, 1, { upright: true, align: "left" });
    txt("+", XS1 - 44, Y0 - 24, 34, INK, 1, { upright: true, noRec: true }); txt("−", XS1 + 22, Y0 + 52, 40, INK, 1, { upright: true, noRec: true });
    txt("+", XS2 - 44, Y0 - 24, 34, INK, 1, { upright: true, noRec: true }); txt("−", XS2 + 22, Y0 + 52, 40, INK, 1, { upright: true, noRec: true });
    // the highlighted part of the diagram: red while one step is wrong (the inner loop), then blue / purple / red as each step is fixed
    hiBox(XS2 - 68, Y0 - 100, XB1 + 28, YI + 62, RED, wr);
    hiBox(XS2 - 68, Y0 - 100, XB1 + 28, YI + 62, BT, stepHi[0]);
    hiBox(XS1 - 68, Y0 - 100, XB1 + 28, YI + 62, PURPLE, stepHi[1]);
    hiBox(XS1 - 68, Y0 - 100, XC - 50, YO + 62, RED, stepHi[2]);
    // live signal: dots run along the forward path and both feedback paths (period 3 s, 6 laps in the loop)
    const ph = ((t / 3) % 1 + 1) % 1;
    for (const [P, col, off] of [[PF, PURPLE, 0], [PI, BT, 0.1], [PO, RED, 0.2]])
      for (let k = 0; k < 3; k++) { const u = (ph + off + k / 3) % 1; const [x, y] = along(P, u); dot(x, y, 9, col, 0.95, 12); }
    txt("CLOSED LOOP  C / R", 540, 330, 30, "rgba(20,33,61,.62)", 1);
  }

  // ---- the three reduction rows
  const LAB = ["STEP 1 · INNER LOOP", "STEP 2 · IN SERIES", "STEP 3 · OUTER LOOP"];
  const RW = (t) => { const out = 1 - seg(t, T.reset, T.reset + 0.8); return [1, seg(t, T.row2, T.row2 + 0.45) * out, seg(t, T.row3, T.row3 + 0.45) * out]; };
  const WRONG = [
    [{ f: ["3", "1 − 3"] }, "=", "−", { f: ["3", "2"] }],
    ["2", "×", "(", "−", { f: ["3", "2"] }, ")", "=", "−3"],
    [{ f: ["T", "1 + T"] }, "|", "T = −3", "=", { f: ["−3", "−2"] }, "=", { f: ["3", "2"] }],
  ];
  const RIGHT = [
    [{ f: ["3", "1 + 3"] }, "=", { f: ["3", "4"] }],
    ["2", "×", { f: ["3", "4"] }, "=", { f: ["3", "2"] }],
    [{ f: ["T", "1 + T"] }, "|", "T = 3/2", "=", { f: ["3/2", "5/2"] }, "=", { f: ["3", "5"] }],
  ];
  function drawRows(t) {
    const rw = RW(t);
    GEO.rows.forEach((r, i) => {
      const a0 = rw[i], pop = i === 0 ? 1 : backOut(clamp((t - [0, T.row2, T.row3][i]) / 0.65), 1.9);
      const sc = 0.92 + 0.08 * pop, dy = 38 * (1 - pop);
      const fx = i === 0 ? fixed(0, t) : fixed(i, t);
      ctx.save(); ctx.translate(540, r.y + r.h / 2 + dy); ctx.scale(sc, sc); ctx.translate(-540, -(r.y + r.h / 2));
      ctx.globalAlpha = 1;
      // badge and label
      const colStep = [BT, PURPLE, RED][i];
      dot(r.x + 70, r.y + 54, 30, colStep, 0.16 * a0, 0); ctx.save(); ctx.globalAlpha = a0; ctx.strokeStyle = colStep; ctx.lineWidth = 4; ctx.beginPath(); ctx.arc(r.x + 70, r.y + 54, 30, 0, TWO_PI); ctx.stroke(); ctx.restore();
      txt(String(i + 1), r.x + 70, r.y + 56, 36, colStep, a0, { upright: true, bold: true, noRec: true });
      txt(LAB[i].slice(9), r.x + 118, r.y + 54, 26, "rgba(20,33,61,.7)", a0, { align: "left", upright: true });
      // expression: the wrong version fades out as the right one fades in (never both)
      const sw = fx;
      const exprY = r.y + 124;
      const wa = a0 * clamp(1 - sw / 0.5), ra = a0 * clamp((sw - 0.5) / 0.5);
      // the T-row layout: the "|" token is a thin divider before the definition of T
      const drawE = (items, a, col) => {
        const parts = []; let cur = [];
        for (const it of items) { if (it === "|") { parts.push(cur); cur = []; } else cur.push(it); }
        parts.push(cur);
        if (parts.length === 1) { expr(parts[0], 540, exprY, 58, col, a, { opColor: "rgba(20,33,61,.8)" }); return; }
        const [head, defn, ...tail] = [parts[0], parts[1].slice(0, 1), ...[]];
        const first = parts[0], rest = parts[1];
        // rest = ["T = ...", "=", frac, "=", frac]
        txt(rest[0], 836, r.y + 54, 28, "rgba(20,33,61,.72)", a * 1, { upright: true, noRec: true });
        expr(first.concat(rest.slice(1)), 540, exprY, 58, col, a, { opColor: "rgba(20,33,61,.8)" });
      };
      drawE(WRONG[i], wa, i === 0 || true ? mix("#14213D", "#FF0044", 0.0) : INK);
      drawE(RIGHT[i], ra, [BT, PURPLE, RED][i]);
      // the wrong first step: red ring and the tag "ONE STEP IS WRONG"
      if (i === 0) {
        const w = warnA(t), pulse = 0.5 + 0.5 * Math.sin((TWO_PI * (t - T.warn)) / 1.5);
        if (w > 0.01) {
          ctx.save(); ctx.globalAlpha = w; ctx.strokeStyle = RED; ctx.lineWidth = 7 + 2 * pulse; ctx.shadowColor = RED; ctx.shadowBlur = 16 + 10 * pulse;
          rrect(r.x + 6, r.y + 6, r.w - 12, r.h - 12, 32); ctx.stroke(); ctx.restore();
          const tw0 = V.tw("ONE STEP IS WRONG", 24, { upright: true, bold: true }) + 44;
          ctx.save(); ctx.globalAlpha = w; ctx.fillStyle = RED; rrect(r.x + r.w - 26 - tw0, r.y + 32, tw0, 44, 22); ctx.fill(); ctx.restore();
          txt("ONE STEP IS WRONG", r.x + r.w - 26 - tw0 / 2, r.y + 55, 24, "#FFFFFF", w, { upright: true, bold: true, noRec: true });
        }
      }
      // a purple tick once a row is fixed
      if (fx > 0.01) { txt("✓", r.x + r.w - 56, r.y + 56, 40, colStep, fx, { upright: true, noRec: true }); }
      ctx.restore();
    });
  }
  V.run((t) => { drawDiagram(t); drawRows(t); drawCountdown(t); });
})();
