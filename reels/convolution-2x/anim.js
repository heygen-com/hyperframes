// SAME INPUT, KERNEL TWICE AS FAST: one pulse x(t) = 1 on (0, 2) into h = e^-t (left, slow) and h = e^-2t (right, fast). Flip, slide, multiply, sum: y = x * h.
// 0-2.55 s hook: both slide at once (outputs draw themselves); 2.55-2.95 rewind; then flip, slow slide, peaks 0.86 vs 0.49, tails 1 s vs 0.5 s. The end resets to frame 0.
(function () {
  const { T, GEO, CAP, CAPS } = window.__CFG;
  const V = CV({ title: "SAME INPUT. 2× FASTER KERNEL.", sub: "", titleSize: 44, titleY: 285, banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1482, sheen: [T.k2, T.p2, T.p3, T.p4] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, lerp, txt, tw, ctx, rrect } = V;
  const DUR = V.DUR;
  const INK = "rgba(20,33,61,.92)", INKF = "rgba(20,33,61,.72)", LINE = "#14213D";
  const U = { upright: true, bold: true };
  const PANEL = [{ z: GEO.L, a: 1, col: BLUE, name: "SLOW KERNEL" }, { z: GEO.R, a: 2, col: RED, name: "FAST KERNEL" }];
  const TB = 665, HS = 150, OB = 1040, OS = 250, XS = 66, XL = -0.8, XR = 6.3;
  const X = (px, tau) => px + 58 + XS * tau;
  const yf = (a, t) => (t <= 0 ? 0 : t <= 2 ? (1 - Math.exp(-a * t)) / a : ((1 - Math.exp(-2 * a)) / a) * Math.exp(-a * (t - 2)));
  const PK = (a) => (1 - Math.exp(-2 * a)) / a;
  // ---- state
  function sOf(t) {
    if (t < T.R0) return 0.3 + 2.3 * t;
    if (t < T.R1) return (0.3 + 2.3 * T.R0) * (1 - ez(seg(t, T.R0, T.R1)));
    if (t < T.S0) return 0;
    if (t < T.S1) return 2 * seg(t, T.S0, T.S1);
    if (t < T.S2) return lerp(2, 3, seg(t, T.S1, T.S2));
    if (t < T.S3) return lerp(3, 6, seg(t, T.S2, T.S3));
    return 6;
  }
  function fOf(t) {
    if (t < T.R0) return -1;
    if (t < T.R1) return -1 + 2 * ez(seg(t, T.R0, T.R1));
    if (t < T.F0) return 1;
    if (t < T.F1) return 1 - 2 * ez(seg(t, T.F0, T.F1));
    return -1;
  }
  const win = (t, a, b, e = 0.2) => seg(t, a, a + e) * (1 - seg(t, b, b + e));
  function expTxt(a, cx, y, size, col, al) {                        // h(t) = e^{-a t} with a raised exponent
    const p1 = "h(t) = e", p2 = a === 1 ? "−t" : "−2t", s2 = Math.round(size * 0.62), w1 = tw(p1, size, U), w2 = tw(p2, s2, U), x0 = cx - (w1 + w2) / 2;
    txt(p1, x0, y, size, col, al, { upright: true, bold: true, align: "left" }); txt(p2, x0 + w1 + 2, y - size * 0.34, s2, col, al, { upright: true, bold: true, align: "left" });
  }
  function drawPanel(P, t, s, f, al) {
    const { z, a, col, name } = P, px = z.x, cx = z.x + z.w / 2;
    txt(name, cx, 385, 42, col, al, { upright: true, bold: true, align: "center" });
    const fa = seg(t, T.p1, T.p1 + 0.3) * al; if (fa > 0.003) expTxt(a, cx, 440, 44, INK, fa);
    // axes
    ctx.save(); ctx.globalAlpha = al * 0.5; ctx.strokeStyle = LINE; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(X(px, XL), TB); ctx.lineTo(X(px, XR), TB); ctx.moveTo(X(px, XL), OB); ctx.lineTo(X(px, XR), OB); ctx.moveTo(X(px, 0), OB); ctx.lineTo(X(px, 0), OB - 262); ctx.stroke(); ctx.restore();
    [0, 2].forEach((v) => txt(String(v), X(px, v), TB + 34, 34, INKF, al, { upright: true, bold: true, align: "center" }));
    txt("INPUT · KERNEL", cx, 484, 34, INK, al, { upright: true, bold: true, align: "center" });
    txt("OUTPUT", cx, 745, 34, INK, al, { upright: true, bold: true, align: "center" });
    // input pulse
    const pa = al * (1 + 0.6 * win(t, T.p1, T.p1 + 1.2, 0.2));
    ctx.save(); ctx.globalAlpha = al * 0.16; ctx.fillStyle = PURPLE; ctx.fillRect(X(px, 0), TB - HS, 2 * XS, HS); ctx.globalAlpha = Math.min(1, pa); ctx.strokeStyle = PURPLE; ctx.lineWidth = 5.5; ctx.shadowColor = PURPLE; ctx.shadowBlur = 12 + 14 * win(t, T.p1, T.p1 + 1.2, 0.2); ctx.beginPath(); ctx.moveTo(X(px, 0), TB); ctx.lineTo(X(px, 0), TB - HS); ctx.lineTo(X(px, 2), TB - HS); ctx.lineTo(X(px, 2), TB); ctx.stroke(); ctx.restore();
    // overlap area (x * h) under the flipped kernel, only once flipped
    const ov = -f; const e = Math.min(2, s);
    if (ov > 0.02 && s > 0) {
      ctx.save(); ctx.globalAlpha = al * 0.42 * ov; ctx.fillStyle = col; ctx.beginPath(); ctx.moveTo(X(px, 0), TB);
      for (let k = 0; k <= 40; k++) { const tau = (e * k) / 40; ctx.lineTo(X(px, tau), TB - HS * Math.exp(-a * (s - tau))); }
      ctx.lineTo(X(px, e), TB); ctx.closePath(); ctx.fill(); ctx.restore();
    }
    // the (flipped) kernel
    ctx.save(); ctx.globalAlpha = al; ctx.strokeStyle = col; ctx.lineWidth = 7; ctx.lineJoin = "round"; ctx.lineCap = "round"; ctx.shadowColor = col; ctx.shadowBlur = 14; ctx.beginPath(); let on = false;
    const base = f > 0 ? 0 : s;                                                   // unflipped kernel sits at the origin; flipped one hangs off s
    for (let k = 0; k <= 140; k++) { const u = (5 / a) * (k / 140), tau = base + f * u; if (tau < XL || tau > XR) { on = false; continue; } const xx = X(px, tau), yy = TB - HS * Math.exp(-a * u); if (!on) { ctx.moveTo(xx, yy); on = true; } else ctx.lineTo(xx, yy); }
    ctx.stroke(); ctx.restore();
    // ghost of the full output, the output so far
    const g = 0.22 * seg(t, T.p3 - 0.3, T.p3 + 0.3) * al;
    if (g > 0.003) { ctx.save(); ctx.globalAlpha = g; ctx.strokeStyle = col; ctx.lineWidth = 5; ctx.setLineDash([10, 12]); ctx.beginPath(); for (let k = 0; k <= 120; k++) { const tau = (XR * k) / 120, xx = X(px, tau), yy = OB - OS * yf(a, tau); k ? ctx.lineTo(xx, yy) : ctx.moveTo(xx, yy); } ctx.stroke(); ctx.restore(); }
    if (ov > 0.02 && s > 0) {
      ctx.save(); ctx.globalAlpha = al * Math.min(1, ov * 1.2); ctx.strokeStyle = col; ctx.lineWidth = 8; ctx.lineJoin = "round"; ctx.shadowColor = col; ctx.shadowBlur = 16; ctx.beginPath();
      const n = Math.max(2, Math.ceil(s * 30)); for (let k = 0; k <= n; k++) { const tau = Math.min(s, XR) * (k / n), xx = X(px, tau), yy = OB - OS * yf(a, tau); k ? ctx.lineTo(xx, yy) : ctx.moveTo(xx, yy); } ctx.stroke();
      ctx.fillStyle = col; ctx.beginPath(); ctx.arc(X(px, Math.min(s, XR)), OB - OS * yf(a, s), 11, 0, 7); ctx.fill(); ctx.restore();
      // a dotted guide from the overlap to the output point
      ctx.save(); ctx.globalAlpha = al * 0.35 * ov; ctx.strokeStyle = col; ctx.lineWidth = 3; ctx.setLineDash([6, 9]); ctx.beginPath(); ctx.moveTo(X(px, Math.min(s, XR)), TB + 4); ctx.lineTo(X(px, Math.min(s, XR)), OB - OS * yf(a, s)); ctx.stroke(); ctx.restore();
    }
    // peak line + number
    const pk = win(t, T.p3, DUR + 1, 0.25) * al;
    if (pk > 0.003 && t > T.p3) {
      const yp = OB - OS * PK(a);
      ctx.save(); ctx.globalAlpha = pk * 0.8; ctx.strokeStyle = col; ctx.lineWidth = 4; ctx.setLineDash([12, 10]); ctx.beginPath(); ctx.moveTo(X(px, 2), yp); ctx.lineTo(X(px, XR), yp); ctx.stroke(); ctx.restore();
      ctx.save(); ctx.globalAlpha = pk; ctx.fillStyle = col; ctx.beginPath(); ctx.arc(X(px, 2), yp, 11, 0, 7); ctx.fill(); ctx.restore();
      txt(PK(a).toFixed(2), X(px, XR), yp - 32, 46, col, pk, { upright: true, bold: true, align: "right" });
    }
    // tail time constant: 1/e after 1/a seconds
    const tc = seg(t, T.p4 + 0.5, T.p4 + 0.9) * al;
    if (tc > 0.003) {
      const x0 = X(px, 2), x1 = X(px, 2 + 1 / a), yb = OB + 24;
      ctx.save(); ctx.globalAlpha = tc; ctx.strokeStyle = col; ctx.lineWidth = 5; ctx.beginPath(); ctx.moveTo(x0, yb - 10); ctx.lineTo(x0, yb); ctx.lineTo(x1, yb); ctx.lineTo(x1, yb - 10); ctx.stroke();
      ctx.globalAlpha = tc * 0.7; ctx.setLineDash([6, 9]); ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(x1, yb - 10); ctx.lineTo(x1, OB - OS * yf(a, 2 + 1 / a)); ctx.stroke(); ctx.restore();
      txt((1 / a).toFixed(1) + " s", (x0 + x1) / 2 + (a === 1 ? 0 : 20), yb + 44, 44, col, tc, { upright: true, bold: true, align: "center" });
    }
  }
  function info(t) {
    const Z = GEO.I, cx = Z.x + Z.w / 2, outro = 1 - seg(t, DUR - 0.8, DUR - 0.5), ff = seg(t, DUR - 0.5, DUR - 0.15) * (t > DUR - 0.5 ? 1 : 0);
    const P = (s, y, size, col, a0, a1, x = cx) => { const al = (win(t, a0, a1, 0.15) * (a0 < 0.5 ? 1 : 1) + 0) * outro; if (al > 0.003) txt(s, x, Z.y + y, size, col, Math.min(1, al), { upright: true, bold: true, align: "center" }); };
    const idle = (1 - seg(t, T.p1 - 0.1, T.p1 + 0.1)) * outro + ff;
    if (idle > 0.003) { txt("SAME INPUT", cx, Z.y + 56, 56, PURPLE, Math.min(1, idle), { upright: true, bold: true, align: "center" }); txt("KERNEL TWICE AS FAST", cx, Z.y + 122, 46, INK, Math.min(1, idle), { upright: true, bold: true, align: "center" }); }
    P("x(t) = 1 for 0 < t < 2", 56, 52, PURPLE, T.p1 - 0.05, T.p2 - 0.05); P("same pulse into both", 122, 44, INK, T.p1 - 0.05, T.p2 - 0.05);
    P("y(t) = ∫ x(τ) h(t − τ) dτ", 56, 52, INK, T.p2 - 0.05, T.p3 - 0.05); P("flip · slide · multiply · sum", 122, 44, INKF, T.p2 - 0.05, T.p3 - 0.05);
    P("slow: peak 0.86", 56, 50, BLUE, T.p3 - 0.05, T.p4 - 0.05, cx - 250); P("fast: peak 0.49", 56, 50, RED, T.p3 - 0.05, T.p4 - 0.05, cx + 250); P("peak = (1 − e^(−2a)) / a", 122, 44, INK, T.p3 - 0.05, T.p4 - 0.05);
    P("slow: tail 1.0 s", 56, 50, BLUE, T.p4 - 0.05, T.p5 - 0.05, cx - 250); P("fast: tail 0.5 s", 56, 50, RED, T.p4 - 0.05, T.p5 - 0.05, cx + 250); P("tail = e^(−a·t), time constant 1/a", 122, 44, INK, T.p4 - 0.05, T.p5 - 0.05);
    P("FASTER KERNEL", 56, 56, BLUE, T.p5 - 0.05, DUR + 1); P("= SHORTER MEMORY", 122, 52, RED, T.p5 - 0.05, DUR + 1);
  }
  function rings(t) {
    const ring = (z, col, t0) => { const e = seg(t, t0, t0 + 0.5); if (e <= 0 || e >= 1) return; ctx.save(); ctx.globalAlpha = 0.8 * (1 - e) * (1 - e); ctx.strokeStyle = col; ctx.lineWidth = 9 * (1 - e) + 2; ctx.shadowColor = col; ctx.shadowBlur = 24; rrect(z.x - 14 * ez(e), z.y - 14 * ez(e), z.w + 28 * ez(e), z.h + 28 * ez(e), 44 + 12 * e); ctx.stroke(); ctx.restore(); };
    ring(GEO.L, PURPLE, T.p1); ring(GEO.R, PURPLE, T.p1); ring(GEO.L, BLUE, T.p3); ring(GEO.R, RED, T.p3); ring(GEO.L, BLUE, T.p4 + 0.5); ring(GEO.R, RED, T.p4 + 0.5); ring(GEO.L, PURPLE, T.p5); ring(GEO.R, PURPLE, T.p5);
  }
  const KEY = { input: PURPLE, kernel: BLUE, twice: RED, fast: RED, slow: BLUE, forgets: RED, memory: PURPLE, overlap: PURPLE, peak: RED, remembers: BLUE, pulse: PURPLE, fades: RED };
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
    for (;;) { const sp = tw(" ", size, U); W = words.reduce((w, x) => w + tw(x, size, U), 0) + sp * (words.length - 1); if (W <= CAP.w - 2 * PADX || size <= 34) break; size -= 2; }
    const sp = tw(" ", size, U); let x = cx - W / 2;
    words.forEach((wd) => { const col = KEY[wd.replace(/[.,:…]/g, "").toLowerCase()] || INK; txt(wd, x, cy + 2 + dy, size, col, ta, { upright: true, bold: true, align: "left" }); x += tw(wd, size, U) + sp; });
  }
  function sweep(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    ["L", "R", "I"].forEach((n) => { const z = GEO[n]; ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip(); const g = ctx.createLinearGradient(x - 150, 0, x + 150, 0); g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(255,255,255,.5)"); g.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = g; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore(); });
    const r = seg(t, T.R0, T.R1 + 0.1);
    if (r > 0 && r < 1) { const x1 = 1200 - 1350 * ez(r); ctx.save(); const g = ctx.createLinearGradient(x1 - 200, 0, x1 + 200, 0); g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(176,38,255,.26)"); g.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = g; ctx.fillRect(0, 335, 1080, 815); ctx.restore(); }
  }
  function render(t, al) { const s = sOf(t), f = fOf(t); PANEL.forEach((P) => drawPanel(P, t, s, f, al)); }
  V.run((t) => {
    window.__t = t;
    const tf = seg(t, DUR - 0.8, DUR - 0.5), ff = seg(t, DUR - 0.5, DUR - 0.15);
    render(t, 1 - tf);
    if (ff > 0.003) render(0, ff);
    rings(t); info(t); sweep(t); captions(t);
  });
})();
