// "SLIDE ζ FROM 0 TO 2": a slider drives the poles on the s-plane and the step response (redrawn every frame), with the three readouts.
(function () {
  const { T, GEO, KEYS, WN } = window.__CFG;
  const R = "#FF0044", B = "#0072DC", P = "#B026FF";
  const STAGES = [
    { t0: 0, l1: "ωn = 2 STAYS FIXED", l2: "ζ = 0: IT RINGS FOREVER", c2: R },
    { t0: 1.0, l1: "SLIDING ζ UP: THE POLES RIDE |s| = 2", l2: "THE RINGING FADES", c2: B },
    { t0: T.m1, l1: "ζ = 0.707", l2: "ONLY 4.3% OVERSHOOT", c2: B, big: true, size2: 48 },
    { t0: 5.5, l1: "ζ → 1: THE POLES MEET", l2: "OVERSHOOT KEEPS SHRINKING", c2: P, size2: 40 },
    { t0: T.m2, l1: "ζ = 1: CRITICALLY DAMPED", l2: "FASTEST WITH NO OVERSHOOT", c2: P, size2: 40 },
    { t0: 9.0, l1: "ζ > 1: THE POLES SPLIT ON THE REAL AXIS", l2: "ONE POLE GETS SLOW", c2: R, size2: 42 },
    { t0: T.m3, l1: "ζ = 2: OVERDAMPED", l2: "SLOW, AND NO OVERSHOOT", c2: R },
    { t0: 13.0, l1: "NOW SLIDE BACK DOWN", l2: "WATCH THE OVERSHOOT RETURN", c2: B },
    { t0: T.quiz, l1: "QUIZ: AT WHAT ζ DOES", l2: "OVERSHOOT FIRST HIT ZERO?", c2: R, big: true, size2: 44 },
    { t0: T.reset, l1: "ωn = 2 STAYS FIXED", l2: "ζ = 0: IT RINGS FOREVER", c2: R },
  ];
  const V = CV({ title: "SLIDE ζ FROM 0 TO 2", sub: "THE POLES MOVE, THE STEP RESPONSE FOLLOWS", titleSize: 78, subSize: 34, banner: GEO.banner, stages: STAGES, sheen: [1.0, T.m1, 5.5, T.m2, 9.0, T.m3, 13.0, T.quiz] });
  const { RED, BLUE, PURPLE, INK, BT, clamp, ez, seg, backOut, hexA, mix, txt, tw, rrect, glow, dot, ctx, TWO_PI } = V;
  const DUR = V.DUR;
  const zeta = (t) => { const x = ((t % DUR) + DUR) % DUR; for (let i = 1; i < KEYS.length; i++) if (x <= KEYS[i][0]) { const [a, va] = KEYS[i - 1], [b, vb] = KEYS[i]; return b === a ? vb : va + (vb - va) * ez((x - a) / (b - a)); } return KEYS[KEYS.length - 1][1]; };
  const resp = (z, t) => {
    if (Math.abs(z - 1) < 1e-3) return 1 - (1 + WN * t) * Math.exp(-WN * t);
    if (z < 1) { const s = z * WN, wd = WN * Math.sqrt(1 - z * z); return 1 - Math.exp(-s * t) * (Math.cos(wd * t) + (s / wd) * Math.sin(wd * t)); }
    const r = Math.sqrt(z * z - 1), p1 = WN * (z - r), p2 = WN * (z + r);
    return 1 - (p2 * Math.exp(-p1 * t) - p1 * Math.exp(-p2 * t)) / (p2 - p1);
  };
  const os = (z) => (z <= 0 ? 100 : z >= 1 ? 0 : 100 * Math.exp((-Math.PI * z) / Math.sqrt(1 - z * z)));
  const poles = (z) => (z < 1 ? [[-z * WN, WN * Math.sqrt(1 - z * z)], [-z * WN, -WN * Math.sqrt(1 - z * z)]] : (() => { const r = Math.sqrt(Math.max(0, z * z - 1)); return [[-WN * (z - r), 0], [-WN * (z + r), 0]]; })());
  const Ts = (z) => (z <= 0 ? Infinity : 4 / (z <= 1 ? z * WN : WN * (z - Math.sqrt(z * z - 1))));
  const fmt = (x, d = 2) => x.toFixed(d);

  // ---- the s-plane
  const K = 92, OX = 858, OY = 500;
  function drawPlane(t, z) {
    const P = GEO.plane;
    ctx.save(); rrect(P.x + 6, P.y + 6, P.w - 12, P.h - 12, 38); ctx.clip();
    ctx.strokeStyle = "rgba(20,33,61,.11)"; ctx.lineWidth = 2;
    for (let r = -7; r <= 0; r++) { ctx.beginPath(); ctx.moveTo(OX + r * K, OY - 2.2 * K); ctx.lineTo(OX + r * K, OY + 2.2 * K); ctx.stroke(); }
    for (let i = -2; i <= 2; i++) { ctx.beginPath(); ctx.moveTo(OX - 7.7 * K, OY - i * K); ctx.lineTo(OX + 0.7 * K, OY - i * K); ctx.stroke(); }
    ctx.strokeStyle = "rgba(20,33,61,.62)"; ctx.lineWidth = 3.2;
    ctx.beginPath(); ctx.moveTo(OX - 7.7 * K, OY); ctx.lineTo(OX + 0.7 * K, OY); ctx.moveTo(OX, OY + 2.2 * K); ctx.lineTo(OX, OY - 2.2 * K); ctx.stroke();
    // the locus: the circle |s| = wn (left half) and the real axis
    ctx.setLineDash([10, 10]); ctx.strokeStyle = "rgba(176,38,255,.55)"; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.arc(OX, OY, WN * K, Math.PI / 2, (3 * Math.PI) / 2); ctx.stroke(); ctx.restore();
    txt("σ", OX + 0.52 * K, OY + 26, 32, "rgba(20,33,61,.7)", 1, { math: true });
    txt("jω", OX + 38, OY - 2.05 * K, 30, "rgba(20,33,61,.7)", 1, { math: true, align: "left" });
    for (const r of [-2, -4, -6]) txt(String(r).replace("-", "−"), OX + r * K, OY + 36, 22, "rgba(20,33,61,.55)", 1, { upright: true });
    txt("s-PLANE · ωn = 2", 96, 304, 26, "rgba(20,33,61,.62)", 1, { align: "left" });
    // the damping ray, the poles (crosses with a ping ring every 3 s)
    const ps = poles(z);
    const [pr, pi] = ps[0];
    if (z < 1 && z > 0.001) glow([[OX, OY], [OX + pr * K, OY - pi * K]], hexA(RED, 0.6), 3, 1, 0, [8, 8]);
    const cyc = ((t / 3) % 1 + 1) % 1, ring = clamp(cyc / 0.35);
    ps.forEach(([a, b]) => {
      const x = OX + a * K, y = OY - b * K;
      if (ring > 0 && ring < 1) { ctx.save(); ctx.globalAlpha = 0.55 * (1 - ring); ctx.strokeStyle = RED; ctx.lineWidth = 4; ctx.beginPath(); ctx.arc(x, y, 14 + 32 * ring, 0, TWO_PI); ctx.stroke(); ctx.restore(); }
      ctx.save(); ctx.strokeStyle = RED; ctx.lineWidth = 7; ctx.lineCap = "round"; ctx.shadowColor = RED; ctx.shadowBlur = 10;
      ctx.beginPath(); ctx.moveTo(x - 14, y - 14); ctx.lineTo(x + 14, y + 14); ctx.moveTo(x - 14, y + 14); ctx.lineTo(x + 14, y - 14); ctx.stroke(); ctx.restore();
    });
  }
  // ---- the step response
  const X0 = 150, X1 = 990, YB = 1150, KY = 150, TMAX = 8;
  const tx = (t) => X0 + (t / TMAX) * (X1 - X0), ty = (y) => YB - y * KY;
  function drawStep(t, z) {
    const P = GEO.step;
    ctx.save(); rrect(P.x + 6, P.y + 6, P.w - 12, P.h - 12, 38); ctx.clip();
    // 2 % band
    ctx.fillStyle = "rgba(0,114,220,.12)"; ctx.fillRect(X0, ty(1.02), X1 - X0, ty(0.98) - ty(1.02));
    ctx.strokeStyle = "rgba(20,33,61,.5)"; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(X0, YB); ctx.lineTo(X1, YB); ctx.moveTo(X0, YB); ctx.lineTo(X0, ty(2.05)); ctx.stroke();
    ctx.setLineDash([12, 10]); ctx.strokeStyle = "rgba(20,33,61,.38)"; ctx.beginPath(); ctx.moveTo(X0, ty(1)); ctx.lineTo(X1, ty(1)); ctx.stroke();
    ctx.restore();
    txt("1", X0 - 18, ty(1), 28, "rgba(20,33,61,.7)", 1, { align: "right" });
    txt("2", X0 - 18, ty(2), 28, "rgba(20,33,61,.7)", 1, { align: "right" });
    for (let s = 2; s <= 8; s += 2) txt(String(s), tx(s), YB + 26, 24, "rgba(20,33,61,.55)", 1, { upright: true });
    txt("t (s)", X1 - 40, YB + 26, 26, "rgba(20,33,61,.62)", 1, { align: "right" });
    txt("STEP RESPONSE  y(t)", 96, 764, 26, "rgba(20,33,61,.62)", 1, { align: "left" });
    // Ts marker (for zeta > 0 and Ts < 8 s)
    const ts = Ts(z);
    if (ts < TMAX - 0.2) { glow([[tx(ts), ty(1.25)], [tx(ts), YB]], hexA(BLUE, 0.7), 3, 1, 0, [8, 8]); txt("Ts", tx(ts), ty(1.25) - 18, 26, BT, 1, { math: true }); }
    // the curve: faint full curve plus a bright head that sweeps (period 3 s, 30 % drawn at t = 0)
    const N = 260, pts = [];
    for (let i = 0; i <= N; i++) { const tt = (i / N) * TMAX; pts.push([tx(tt), ty(resp(z, tt))]); }
    const ph = (t / 3 + 0.3) % 1, nh = Math.max(2, Math.round(N * clamp(ph / 0.85)));
    const col = z < 1 ? mix(BT, "#FF0044", clamp(1 - z) * 0.9) : mix("#B026FF", "#0072DC", clamp(z - 1));
    glow(pts, col, 16, 0.14, 0); glow(pts, col, 5, 0.38, 0);
    glow(pts.slice(0, nh + 1), col, 8, 1, 12);
    const [hx, hy] = pts[nh]; dot(hx, hy, 12, "#FFFFFF", 1, 12); dot(hx, hy, 7.5, col, 1, 0);
    // the peak (zeta < 1)
    if (z > 0 && z < 1) { const tp = Math.PI / (WN * Math.sqrt(1 - z * z)); if (tp < TMAX) { const x = tx(tp), y = ty(1 + os(z) / 100); dot(x, y, 9, RED, 1, 10); } }
  }
  // ---- the readouts
  function drawChips(t, z) {
    const d = [[ "DAMPING  ζ", fmt(z), BT ], [ "OVERSHOOT", z <= 0 ? "100 %" : z >= 1 ? "0 %" : fmt(os(z), 1) + " %", RED ], [ "SETTLING  Ts", Number.isFinite(Ts(z)) && Ts(z) < 99 ? fmt(Ts(z), 1) + " s" : "∞", PURPLE ]];
    GEO.chips.forEach((c, i) => { txt(d[i][0], c.x + c.w / 2, c.y + 32, 26, "rgba(20,33,61,.72)", 1); txt(d[i][1], c.x + c.w / 2, c.y + 80, 54, d[i][2], 1, { upright: true, bold: true }); });
  }
  // ---- the slider
  const SX0 = 175, SX1 = 905, SY = 1385, sx = (z) => SX0 + (z / 2) * (SX1 - SX0);
  function drawSlider(t, z) {
    glow([[SX0, SY], [SX1, SY]], "rgba(20,33,61,.22)", 12, 1, 0);
    glow([[SX0, SY], [sx(z), SY]], hexA(RED, 0.9), 8, 1, 8);
    const marks = [[0, "0", "UNDAMPED"], [0.707, "0.707", "4.3% OS"], [1, "1", "CRITICAL"], [2, "2", "OVERDAMPED"]];
    marks.forEach(([m, a, b]) => {
      const hit = clamp(1 - Math.abs(z - m) / 0.09);
      dot(sx(m), SY, 11 + 5 * hit, "#FFFFFF", 1, 0); ctx.save(); ctx.strokeStyle = hexA(RED, 0.5 + 0.5 * hit); ctx.lineWidth = 4; ctx.beginPath(); ctx.arc(sx(m), SY, 11 + 5 * hit, 0, TWO_PI); ctx.stroke(); ctx.restore();
      txt(a, sx(m), SY + 48, 26, mix("#14213D", "#FF0044", hit), 1, { upright: true, bold: hit > 0.5 });
      txt(b, sx(m), SY + 74, 19, "rgba(20,33,61,.66)", 1, { upright: true });
    });
    // the knob
    ctx.save(); ctx.shadowColor = "rgba(70,80,170,.5)"; ctx.shadowBlur = 16; ctx.shadowOffsetY = 5; ctx.fillStyle = "#FFFFFF"; ctx.beginPath(); ctx.arc(sx(z), SY, 24, 0, TWO_PI); ctx.fill(); ctx.restore();
    ctx.save(); ctx.strokeStyle = RED; ctx.lineWidth = 6; ctx.beginPath(); ctx.arc(sx(z), SY, 24, 0, TWO_PI); ctx.stroke(); ctx.restore();
    dot(sx(z), SY, 8, RED, 1, 0);
  }
  V.run((t) => { const z = zeta(t); drawPlane(t, z); drawStep(t, z); drawChips(t, z); drawSlider(t, z); });
})();
