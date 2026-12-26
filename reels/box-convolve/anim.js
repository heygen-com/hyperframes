// "CONVOLVE A BOX WITH ITSELF 3 TIMES": the box (flipped, it is the same) slides over the previous result; the overlap area traces the next one.
(function () {
  const { T, GEO, GAPS } = window.__CFG;
  const R = "#FF0044", B = "#0072DC", P = "#B026FF";
  const STAGES = [
    { t0: 0, l1: "FLIP A BOX, SLIDE IT, ADD THE OVERLAP", l2: "BOX ∗ BOX = TRIANGLE", c2: R },
    { t0: T.h1, l1: "SLIDE THE BOX ALONG THE TRIANGLE", l2: "TRIANGLE ∗ BOX = QUADRATIC", c2: B, size2: 38 },
    { t0: T.h2, l1: "ONE MORE TIME", l2: "QUADRATIC ∗ BOX = NEAR-BELL", c2: P, size2: 38 },
    { t0: T.fin, l1: "SAME VARIANCE, SAME SHAPE AS A GAUSSIAN", l2: "CENTRAL LIMIT THEOREM", c2: R, big: true, size2: 44 },
    { t0: 17.0, l1: "FLIP A BOX, SLIDE IT, ADD THE OVERLAP", l2: "BOX ∗ BOX = TRIANGLE", c2: R },
  ];
  const V = CV({ title: "CONVOLVE A BOX", sub: "WITH ITSELF, THREE TIMES", titleSize: 80, subSize: 40, banner: GEO.banner, stages: STAGES, sheen: [T.h1, T.h2, T.fin] });
  const { RED, BLUE, PURPLE, INK, BT, clamp, ez, seg, backOut, hexA, mix, txt, rrect, glow, dot, ctx, TWO_PI } = V;
  const DUR = V.DUR;
  const box = (t) => (Math.abs(t) < 0.5 ? 1 : Math.abs(t) === 0.5 ? 0.5 : 0);
  const F = [
    box,
    (t) => Math.max(0, 1 - Math.abs(t)),
    (t) => { const a = Math.abs(t); return a < 0.5 ? 0.75 - a * a : a < 1.5 ? ((1.5 - a) * (1.5 - a)) / 2 : 0; },
    (t) => { const a = Math.abs(t); return a < 1 ? 2 / 3 - a * a + (a * a * a) / 2 : a < 2 ? Math.pow(2 - a, 3) / 6 : 0; },
  ];
  const gauss = (n) => { const v = n / 12; return (t) => Math.exp((-t * t) / (2 * v)) / Math.sqrt(2 * Math.PI * v); };
  const COLS = [PURPLE, BT, RED, RED];
  // geometry: tau in [-2.6, 2.6], 160 px per unit, centre x = 540
  const UX = 160, CX = 540;
  const px = (u) => CX + u * UX;
  const P1 = { yb: 745, ky: 330 }, P2 = { yb: 1285, ky: 330 };
  // ---- the state at time t: stage index k (1..3, 4 = final summary), slide progress, overlay amounts
  const clampLin = (t, a, b) => clamp((t - a) / (b - a));
  function state(t) {
    const out = 1 - seg(t, T.reset, T.reset + 0.5) + seg(t, T.back, T.back + 0.5);       // everything but the initial state fades before the loop point
    let k, p;
    if (t < T.h1) { k = 1; p = clampLin(t, T.s1[0], T.s1[1]); }
    else if (t < T.h2) { k = 2; p = clampLin(t, T.s2[0], T.s2[1]); }
    else if (t < T.fin) { k = 3; p = clampLin(t, T.s3[0], T.s3[1]); }
    else { k = 4; p = 1; }
    if (t >= T.back) { k = 1; p = 0; }
    const gz = t < T.back ? 1 : 0;
    const g = [seg(t, T.g1, T.g1 + 0.5) * gz, seg(t, T.g2, T.g2 + 0.5) * gz, seg(t, T.g3, T.g3 + 0.5) * gz];
    return { k, p, out, g };
  }
  // the result of stage j (j = 1..3) is F[j] (n = j + 1 boxes); f in panel 1 during stage k is F[k - 1]
  function drawTop(t, S) {
    const P = GEO.top;
    ctx.save(); rrect(P.x + 6, P.y + 6, P.w - 12, P.h - 12, 38); ctx.clip();
    ctx.strokeStyle = "rgba(20,33,61,.5)"; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(px(-2.7), P1.yb); ctx.lineTo(px(2.7), P1.yb); ctx.stroke();
    ctx.restore();
    for (let u = -2; u <= 2; u++) txt(String(u).replace("-", "−"), px(u), P1.yb + 28, 24, "rgba(20,33,61,.55)", 1, { upright: true });
    txt("τ", px(2.55), P1.yb - 24, 30, "rgba(20,33,61,.62)", 1, { math: true });
    txt("FLIP, SLIDE, MULTIPLY, ADD", 96, 304, 26, "rgba(20,33,61,.62)", 1, { align: "left" });
    const k = Math.min(S.k, 3);
    const w = k / 2 + 0.5, s0 = -(w + 0.2), s1 = w + 0.2;
    const s = S.k === 4 ? s1 : s0 + (s1 - s0) * S.p;
    // the signal f (previous result), crossfading at the hand-over
    const fade = (kk) => (kk === 1 ? 1 : seg(t, [0, T.h1, T.h2][kk - 1], [0, T.h1, T.h2][kk - 1] + 0.5));
    const fcol = COLS[k - 1], fa = S.k === 4 ? 0.25 : 1;
    const fill = (f, col, a) => { ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = hexA(col, 0.22); ctx.strokeStyle = col; ctx.lineWidth = 6; ctx.lineJoin = "round"; ctx.beginPath(); ctx.moveTo(px(-2.7), P1.yb); for (let u = -2.7; u <= 2.7001; u += 0.01) ctx.lineTo(px(u), P1.yb - P1.ky * f(u)); ctx.lineTo(px(2.7), P1.yb); ctx.closePath(); ctx.fill(); ctx.stroke(); ctx.restore(); };
    if (k > 1 && S.k <= 3) fill(F[k - 2], COLS[k - 2], (1 - fade(k)) * S.out);
    fill(F[k - 1], fcol, (S.k <= 3 ? fade(k) : fa) * S.out);
    if (S.k <= 3) {
      // the sliding box b(t - tau) (flipped it is the same box) and the overlap area
      const f = F[k - 1];
      ctx.save(); ctx.globalAlpha = S.out;
      // overlap fill
      ctx.fillStyle = hexA(RED, 0.38); ctx.beginPath(); ctx.moveTo(px(s - 0.5), P1.yb);
      for (let u = s - 0.5; u <= s + 0.5001; u += 0.01) ctx.lineTo(px(u), P1.yb - P1.ky * f(u));
      ctx.lineTo(px(s + 0.5), P1.yb); ctx.closePath(); ctx.fill();
      // the box
      ctx.shadowColor = BT; ctx.shadowBlur = 10; ctx.strokeStyle = BT; ctx.lineWidth = 6; ctx.lineJoin = "round";
      ctx.fillStyle = hexA(BLUE, 0.10); rrect(px(s - 0.5), P1.yb - P1.ky, UX, P1.ky, 6); ctx.fill(); ctx.stroke(); ctx.restore();
      txt("b(t − τ)", px(s), P1.yb - P1.ky - 34, 28, BT, S.out, { math: true });
      // the cursor line down through both panels
      glow([[px(s), P1.yb - P1.ky - 8 + 8], [px(s), P2.yb]], hexA(RED, 0.5), 3, S.out, 0, [8, 8]);
    }
  }
  function drawBottom(t, S) {
    const P = GEO.bot;
    ctx.save(); rrect(P.x + 6, P.y + 6, P.w - 12, P.h - 12, 38); ctx.clip();
    ctx.strokeStyle = "rgba(20,33,61,.5)"; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(px(-2.7), P2.yb); ctx.lineTo(px(2.7), P2.yb); ctx.stroke();
    ctx.restore();
    for (let u = -2; u <= 2; u++) txt(String(u).replace("-", "−"), px(u), P2.yb + 28, 24, "rgba(20,33,61,.55)", 1, { upright: true });
    txt("t", px(2.55), P2.yb - 24, 30, "rgba(20,33,61,.62)", 1, { math: true });
    txt("OUTPUT  y(t) = ∫ f(τ) b(t − τ) dτ", 96, 844, 26, "rgba(20,33,61,.62)", 1, { align: "left" });
    const NAMES = ["", "TRIANGLE", "QUADRATIC", "NEAR-BELL"];
    const draw = (j, upto, a, bold) => { // result of stage j traced up to upto
      const f = F[j]; if (a <= 0.002) return;
      const pts = []; for (let u = -2.7; u <= upto + 1e-9; u += 0.01) pts.push([px(u), P2.yb - P2.ky * f(u)]);
      glow(pts, COLS[j], bold ? 16 : 10, bold ? 0.16 * a : 0.1 * a, 0); glow(pts, COLS[j], bold ? 8 : 5, a, bold ? 12 : 0);
    };
    const live = S.k <= 3;
    // earlier results stay as faint ghosts; the box itself too
    for (let j = 1; j <= 3; j++) if (j < S.k) draw(j, 2.7, (S.k === 4 ? 0.55 : 0.4) * S.out, false);
    if (S.k === 4) draw(3, 2.7, S.out, true);
    // hold phases: a marker travels the finished curve and the Gaussian, back and forth
    const kk = Math.min(S.k, 3), held = S.k === 4 || (S.p >= 1 && S.g[kk - 1] > 0);
    if (held) {
      const t0 = S.k === 4 ? T.fin : [T.g1, T.g2, T.g3][kk - 1], q = ((t - t0) / 1.5) % 2, ph = q < 1 ? q : 2 - q, u = -2.1 + 4.2 * ez(ph);
      const gg = gauss(kk + 1), a2 = (S.k === 4 ? 1 : S.g[kk - 1]) * S.out;
      dot(px(u), P2.yb - P2.ky * F[kk](u), 11, "#FFFFFF", a2, 10); dot(px(u), P2.yb - P2.ky * F[kk](u), 7, COLS[kk], a2, 0);
      dot(px(u), P2.yb - P2.ky * gg(u), 9, BT, a2, 8);
    }
    if (live) {
      const w = S.k / 2 + 0.5, s0 = -(w + 0.2), s1 = w + 0.2, s = s0 + (s1 - s0) * S.p;
      draw(S.k, s, S.out, true);
      const f = F[S.k]; dot(px(s), P2.yb - P2.ky * f(s), 12, "#FFFFFF", S.out, 12); dot(px(s), P2.yb - P2.ky * f(s), 7.5, COLS[S.k], S.out, 0);
    }
    // the Gaussian of the same variance (dashed), after each slide ends, and in the summary
    const gs = [S.g[0], S.g[1], S.g[2]];
    for (let j = 1; j <= 3; j++) {
      let a = (S.k === j ? gs[j - 1] : S.k > j && S.k <= 3 ? 0 : 0) * S.out; // the overlay of an earlier stage is gone after the hand-over
      if (S.k === 4 && j === 3) a = S.out;
      if (a > 0.002) { const g = gauss(j + 1), pts = []; for (let u = -2.7; u <= 2.7001; u += 0.02) pts.push([px(u), P2.yb - P2.ky * g(u)]); glow(pts, hexA(BT, 1), 5, a * 0.95, 8, [14, 10]); }
    }
    if (S.k === 4) { const a = S.out; txt("GAUSSIAN, SAME VARIANCE", 540, 1000, 26, BT, a * 0.0, { upright: true }); }
  }
  function drawChips(t, S) {
    const k = Math.min(S.k, 3), n = S.k === 4 ? 4 : k + (S.p >= 1 || S.g[k - 1] > 0 ? 1 : 1);
    const nn = S.k === 4 ? 4 : k + 1;
    const VARS = ["", "1/12", "1/6", "1/4", "1/3"];
    const gap = GAPS[nn - 1];
    const d = [["BOXES  n", String(nn), BT], ["VARIANCE  n / 12", VARS[nn], PURPLE], ["GAP TO GAUSS", gap.toFixed(3), RED]];
    GEO.chips.forEach((c, i) => { txt(d[i][0], c.x + c.w / 2, c.y + 32, 26, "rgba(20,33,61,.72)", 1); txt(d[i][1], c.x + c.w / 2, c.y + 80, 54, d[i][2], 1, { upright: true, bold: true }); });
  }
  V.run((t) => { const S = state(t); drawTop(t, S); drawBottom(t, S); drawChips(t, S); });
})();
