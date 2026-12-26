// DC MOTOR: same motor, same 12 V; left = friction only, right = loaded. Real 3D (projected faces, painter's algorithm), slow camera orbit, live readouts from the simulation in build.mjs.
(function () {
  const { T, GEO, CAP, CAPS, SIM, HZ, nums } = window.__CFG;
  const V = CV({ title: "SAME MOTOR. ADD A LOAD.", sub: "", titleSize: 54, titleY: 285, banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1482, handleAlpha: 1, handleSize: 34, sheen: [T.slow, T.cur, T.tq] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, lerp, tw, txt: vtxt, ctx, rrect } = V;
  const DUR = V.DUR, INK = "rgba(20,33,61,.92)", U = { upright: true, bold: true }, PX = { L: GEO.L.x, R: GEO.R.x };
  const smp = (a, t) => { const x = t * HZ, i = Math.min(a.length - 2, Math.floor(x)), f = x - i; return a[i] * (1 - f) + a[i + 1] * f; };
  const W0 = SIM.W[0][0];                                          // unloaded steady speed (rad/s) = full scale of the speed bar
  // ================= 3D
  const LDIR = (() => { const v = [-0.35, 0.85, 0.45], m = Math.hypot(...v); return v.map((x) => x / m); })();
  const rgb = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  function camera(t) { return { psi: -0.78 + 0.2 * Math.sin((2 * Math.PI * t) / DUR), phi: 0.3 + 0.05 * Math.cos((4 * Math.PI * t) / DUR) }; }
  function drawScene(faces, cam, cx, cy, S) {
    const cp = Math.cos(cam.psi), sp = Math.sin(cam.psi), cf = Math.cos(cam.phi), sf = Math.sin(cam.phi), F = 1100;
    const rot = (p) => { const x1 = cp * p[0] + sp * p[2], z1 = -sp * p[0] + cp * p[2]; return [x1, cf * p[1] - sf * z1, sf * p[1] + cf * z1]; };
    const out = [];
    for (const f of faces) {
      const n = rot(f.n); if (n[2] <= 0.001 && !f.two) continue;
      let d = 0; const pts = f.pts.map((p) => { const r = rot(p); d += r[2]; const k = F / (F - r[2]); return [cx + S * r[0] * k, cy - S * r[1] * k]; });
      const lam = Math.max(0, f.n[0] * LDIR[0] + f.n[1] * LDIR[1] + f.n[2] * LDIR[2]), sh = 0.6 + 0.4 * lam + (f.spec ? 0.12 * Math.pow(lam, 8) : 0);
      pts.forEach((p) => { window.__bb = window.__bb || [1e9, -1e9]; window.__bb[0] = Math.min(window.__bb[0], p[1]); window.__bb[1] = Math.max(window.__bb[1], p[1]); });
      out.push({ pts, d: d / f.pts.length, c: f.c.map((v) => Math.min(255, v * sh)) });
    }
    out.sort((a, b) => a.d - b.d);
    for (const o of out) { const col = `rgb(${o.c[0] | 0},${o.c[1] | 0},${o.c[2] | 0})`; ctx.beginPath(); o.pts.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); ctx.closePath(); ctx.fillStyle = col; ctx.strokeStyle = col; ctx.lineWidth = 1.2; ctx.fill(); ctx.stroke(); }
  }
  function cyl(F, x0, x1, r, oy, oz, rot, N, colFn, caps, spec) {
    for (let i = 0; i < N; i++) {
      const a0 = rot + (i * 2 * Math.PI) / N, a1 = a0 + (2 * Math.PI) / N, am = (a0 + a1) / 2, P = (x, a) => [x, oy + r * Math.cos(a), oz + r * Math.sin(a)];
      F.push({ pts: [P(x0, a0), P(x1, a0), P(x1, a1), P(x0, a1)], n: [0, Math.cos(am), Math.sin(am)], c: colFn(i), spec });
    }
    if (caps) { const ring = (x) => Array.from({ length: N }, (_, i) => [x, oy + r * Math.cos(rot + (i * 2 * Math.PI) / N), oz + r * Math.sin(rot + (i * 2 * Math.PI) / N)]); F.push({ pts: ring(x1), n: [1, 0, 0], c: colFn(0).map((v) => v * 1.04) }); F.push({ pts: ring(x0).reverse(), n: [-1, 0, 0], c: colFn(0).map((v) => v * 0.9) }); }
  }
  function box(F, x0, x1, y0, y1, z0, z1, c) {
    const P = (x, y, z) => [x, y, z];
    [[[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1], [1, 0, 0]], [[x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [x0, y0, z0], [-1, 0, 0]], [[x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [0, 1, 0]],
      [[x0, y0, z1], [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [0, -1, 0]], [[x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [x0, y0, z1], [0, 0, 1]], [[x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [0, 0, -1]]]
      .forEach((q) => F.push({ pts: q.slice(0, 4), n: q[4], c }));
  }
  const C = { body: rgb("#dfe6f5"), rear: rgb("#7fb6ff"), bell: rgb("#c79bff"), shaft: rgb("#cfd4df"), red: rgb("#ff4d78"), blue: rgb("#3a9bff"), base: rgb("#cfd6e6"), pad: rgb("#56627e"), wR: rgb("#ff2a5f"), wB: rgb("#2a90ff") };
  function motorFaces(rot, load, gl) {
    const F = [];
    box(F, -130, 110, -76, -66, -64, 64, C.base);
    cyl(F, -110, 40, 54, 0, 0, 0.3, 90, () => C.body, true, true);
    cyl(F, -124, -110, 47, 0, 0, 0.3, 72, () => C.rear, true);
    cyl(F, 40, 58, 58, 0, 0, 0.3, 90, () => C.bell, true);
    cyl(F, -160, -124, 4.5, 20, 0, 0, 10, () => C.wR, true); cyl(F, -160, -124, 4.5, -20, 0, 0, 10, () => C.wB, true);
    cyl(F, 58, 135, 9, 0, 0, rot, 14, () => C.shaft, false, true);
    // flywheel: 24 wedge sides, 12 coloured wedges on the front face, rim on the sides
    const N = 24, R = 64, X0 = 98, X1 = 114;
    for (let i = 0; i < N; i++) {
      const a0 = rot + (i * 2 * Math.PI) / N, a1 = a0 + (2 * Math.PI) / N, am = (a0 + a1) / 2, col = (Math.floor(i / 2) % 2 ? C.blue : C.red), P = (x, r, a) => [x, r * Math.cos(a), r * Math.sin(a)];
      F.push({ pts: [P(X1, 0, a0), P(X1, R, a0), P(X1, R, a1)], n: [1, 0, 0], c: col }); F.push({ pts: [P(X1, 0, a0), P(X1, R, a1), P(X1, R * 0.999, a1)], n: [1, 0, 0], c: col });
      F.push({ pts: [P(X0, R, a0), P(X1, R, a0), P(X1, R, a1), P(X0, R, a1)], n: [0, Math.cos(am), Math.sin(am)], c: col.map((v) => v * 0.78) });
      F.push({ pts: [P(X0, 0, a0), P(X0, R, a1), P(X0, R, a0)], n: [-1, 0, 0], c: col.map((v) => v * 0.7) });
    }
    cyl(F, 114, 118, 13, 0, 0, rot, 14, () => C.shaft, true);
    if (load !== null) {                                       // brake: two pads clamp the rim, a bridge behind; pads blush red as they press
      const g = 15 * (1 - gl), top = R + g, col = C.pad.map((v, k) => v + (C.wR[k] - v) * 0.55 * load);
      box(F, 96, 116, top, top + 26, -22, 22, col); box(F, 96, 116, -top - 26, -top, -22, 22, col); box(F, 96, 116, -top - 26, top + 26, -36, -26, C.pad);
    }
    return F;
  }
  function shadow(cx, cy) { ctx.save(); const g = ctx.createRadialGradient(cx, cy, 10, cx, cy, 175); g.addColorStop(0, "rgba(20,33,61,.20)"); g.addColorStop(1, "rgba(20,33,61,0)"); ctx.translate(0, 0); ctx.fillStyle = g; ctx.beginPath(); ctx.ellipse(cx, cy, 190, 46, 0, 0, 7); ctx.fill(); ctx.restore(); }
  // ================= panels
  const ROWS = [["SPEED", 800, BLUE], ["CURRENT", 890, RED], ["BACK-EMF  E", 980, PURPLE], ["LOAD TORQUE", 1070, BLUE]];
  const fmt = { rpm: (w) => Math.round((w * 60) / (2 * Math.PI)) + " rpm", A: (i) => i.toFixed(1) + " A", E: (e) => e.toFixed(1) + " V", T: (T) => (T <= 0.02 + 1e-9 ? "0.02" : T.toFixed(2)) };
  const hl = (t, a, b) => seg(t, a - 0.1, a + 0.1) * (1 - seg(t, b - 0.1, b + 0.1));
  const HLW = { 0: [[T.slow, T.emf]], 1: [], 2: [[T.emf, T.cur]], 3: [[T.cur, T.tq], [T.tq, T.dem]] };      // row highlight windows
  function rowHl(r, t) { if (r === 0) return hl(t, T.slow, T.emf); if (r === 1) return Math.max(hl(t, 1.5, 3.2), hl(t, T.cur, T.less), hl(t, T.tq, DUR + 1)); if (r === 2) return Math.max(hl(t, T.emf, T.cur), hl(t, T.less, T.tq)); return hl(t, T.tq, DUR + 1); }
  function panel(side, t, K) {
    const px = PX[side === 0 ? "L" : "R"], cx = px + 248, w = smp(SIM.W[side], t), I = smp(SIM.I[side], t), E = smp(SIM.E[side], t), TL = smp(SIM.TL[side], t), rot = smp(SIM.VA[side], t);
    const cam = camera(t), lf = side === 1 ? clamp((TL - 0.02) / (0.8 - 0.02)) : null;
    shadow(cx - 10, 690);
    drawScene(motorFaces(rot, lf, lf === null ? null : Math.max(lf, t < T.rel0 ? 0.85 * ez((t - T.appr) / 0.5) : 0)), cam, cx - 30, 548, 1.42);
    txt(side === 0 ? "NO LOAD" : "ADD A LOAD", cx, 380, 46, side === 0 ? BLUE : RED, K, U);
    const vals = [fmt.rpm(w), fmt.A(I), fmt.E(E), fmt.T(Math.max(TL, 0.02))], frac = [w / W0, I / 8, E / 12, TL / 0.8];
    ROWS.forEach(([lab, y, col], r) => {
      const h = rowHl(r, t);
      if (h > 0.003) { ctx.save(); ctx.globalAlpha = h * K * 0.9; ctx.strokeStyle = RED; ctx.lineWidth = 5; ctx.fillStyle = "rgba(255,0,68,.07)"; rrect(px + 12, y - 30, 472, 72, 20); ctx.fill(); ctx.stroke(); ctx.restore(); }
      txt(lab, px + 30, y - 4, 34, "#14213D", K, { upright: true, bold: true, align: "left" });
      txt(vals[r], px + 466, y - 2, r === 1 ? 60 : 48, r === 1 ? RED : "#14213D", K, { upright: true, bold: true, align: "right" });
      ctx.save(); ctx.globalAlpha = 0.9; ctx.fillStyle = "rgba(20,33,61,.10)"; rrect(px + 30, y + 22, 436, 14, 7); ctx.fill(); ctx.fillStyle = col; rrect(px + 30, y + 22, Math.max(14, 436 * clamp(frac[r])), 14, 7); ctx.fill(); ctx.restore();
    });
    txt(side === 0 || lf < 0.5 ? "N·m  ·  friction only" : "N·m  ·  load + friction", px + 248, 1134, 38, "#14213D", K, U);
  }
  const txt = (s, x, y, size, color, a, o) => vtxt(s, x, y, size, color, a, o);
  // ================= info panel
  const Z = GEO.I, cx = Z.x + Z.w / 2;
  const IS = [[-1, "Same motor  ·  same 12 V", "k = 0.1 V·s/rad  ·  R = 0.5 Ω", "#14213D", "#14213D"], [T.emf - 0.1, "E = k · ω", "11.9 V  →  8.0 V", PURPLE, "#14213D"], [T.cur, "I = (V − E) / R", "(12 − 8.0) / 0.5 = 8.0 A", RED, "#14213D"],
    [T.less, "E ↓   →   I ↑", "0.2 A  →  8.0 A   (×40)", RED, "#14213D"], [T.tq, "T = k · I   (steady state)", "0.1 × 8.0 = 0.80 N·m", BLUE, "#14213D"], [T.dem, "I = T / k", "0.80 / 0.1 = 8.0 A", RED, "#14213D"], [T.rel0 + 0.05, "Load off   →   I ↓", "0.02 / 0.1 = 0.2 A", BLUE, "#14213D"]];
  function info(t, K) {
    for (let i = 0; i < IS.length; i++) {
      const s = IS[i], nx = i + 1 < IS.length ? IS[i + 1][0] : 1e9, a = i === 0 ? 1 : seg(t, s[0], s[0] + 0.16) * (t < nx - 0.1 ? 1 : 1 - seg(t, nx - 0.1, nx));
      if (t >= s[0] && t < nx || (i === 0 && t < nx)) { const al = a * K; if (al > 0.003) { txt(s[1], cx, Z.y + 50, 56, s[3], al, U); txt(s[2], cx, Z.y + 126, 50, s[4], al, U); } }
    }
  }
  // ================= captions (as in the other reels)
  const KEY = { "load.": RED, "load": RED, "jump.": RED, "Same": PURPLE, "motor.": PURPLE, "12": BLUE, "slower": PURPLE, "back-EMF": PURPLE, "back-EMF,": PURPLE, "current": RED, "current:": RED, "Torque": BLUE, "more": RED, "k": BLUE };
  const CS = 48, PADX = 44;
  function captions(t) {
    let k = -1; for (let j = 0; j < CAPS.length; j++) if (t >= CAPS[j][1] && t < (j + 1 < CAPS.length && CAPS[j + 1][1] - CAPS[j][2] < 0.6 ? CAPS[j + 1][1] : CAPS[j][2] + 0.04)) k = j;
    if (k < 0) return;
    const [s, a, b] = CAPS[k], nextGap = k + 1 < CAPS.length ? CAPS[k + 1][1] - b : 9;
    const pillIn = (k > 0 && a - CAPS[k - 1][2] < 0.6) ? 1 : seg(t, a, a + 0.12), pillOut = nextGap < 0.6 ? 1 : 1 - seg(t, b - 0.04, b + 0.04);
    const pa = pillIn * pillOut, ta = seg(t, a, a + 0.1) * (nextGap < 0.6 ? 1 : pillOut), dy = 8 * (1 - ez(clamp((t - a) / 0.18)));
    const ccx = CAP.x + CAP.w / 2, ccy = CAP.y + CAP.h / 2;
    ctx.save(); ctx.globalAlpha = pa * 0.9; ctx.fillStyle = "rgba(255,255,255,.94)"; ctx.shadowColor = "rgba(20,33,61,.12)"; ctx.shadowBlur = 18; rrect(CAP.x, CAP.y, CAP.w, CAP.h, 36); ctx.fill(); ctx.restore();
    ctx.save(); ctx.globalAlpha = pa * 0.55; ctx.strokeStyle = RED; ctx.lineWidth = 3; rrect(CAP.x, CAP.y, CAP.w, CAP.h, 36); ctx.stroke(); ctx.restore();
    const words = s.split(" "); let size = CS, Wd;
    for (;;) { const sp = tw(" ", size, U); Wd = words.reduce((w, x) => w + tw(x, size, U), 0) + sp * (words.length - 1); if (Wd <= CAP.w - 2 * PADX || size <= 34) break; size -= 2; }
    const sp = tw(" ", size, U); let x = ccx - Wd / 2;
    words.forEach((wd) => { const col = KEY[wd] || INK; txt(wd, x, ccy + 2 + dy, size, col, ta, { upright: true, bold: true, align: "left" }); x += tw(wd, size, U) + sp; });
  }
  function sweep(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    ["L", "R", "I"].forEach((n) => { const z = GEO[n]; ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip(); const g = ctx.createLinearGradient(x - 150, 0, x + 150, 0); g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(255,255,255,.4)"); g.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = g; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore(); });
  }
  V.run((t) => {
    if (t >= DUR) t -= DUR;                                              // t = DUR is frame 0 (the state is periodic)
    const K = 1 - seg(t, DUR - 0.06, DUR);                               // all text fades in the last 60 ms; frame 0 text is fully on
    panel(0, t, K); panel(1, t, K); sweep(t); info(t, K);
    captions(t);
  });
})();
