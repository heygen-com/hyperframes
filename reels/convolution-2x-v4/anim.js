// v3. SAME INPUT, KERNEL TWICE AS FAST: why is the fast output only 0.49? One pulse x(t) = 1 on (0, 2) into h = e^-at, a = 1 (left, slow) and a = 2 (right, fast); y = x * h.
// 0-1.9 s both outputs draw themselves; at 1.85 s the payoff (peak lines 0.86 / 0.49) lands and STAYS; 3.95 s the kernels reset and the explanation runs (flip, slide, numbers, tails); the end holds the payoff, a 150 ms cross-dissolve closes the loop.
(function () {
  const { T, GEO, CAP, CAPS } = window.__CFG;
  const V = CV({ title: "SAME INPUT. 2× FASTER KERNEL.", sub: "", titleSize: 44, titleY: 282, banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1482, handleAlpha: 0.85, handleSize: 40, sheen: [T.PK, T.pB, T.pC, T.pD] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, lerp, tw, ctx, rrect } = V;
  let MODE = "all";                                  // "g" = graphics only, "t" = text only (the loop seam dissolves graphics, never text)
  const txt = (...q) => (MODE === "g" ? 0 : V.txt(...q));
  const DUR = V.DUR, XF = 0.15;
  const INK = "rgba(20,33,61,.92)", INKF = "rgba(20,33,61,.8)", LINE = "#14213D", BD = "#0066CC", RD = "#E00038";
  const U = { upright: true, bold: true };
  const PANEL = [{ z: GEO.L, a: 1, col: BLUE, dk: BD, name: "SLOW KERNEL" }, { z: GEO.R, a: 2, col: RED, dk: RD, name: "FAST KERNEL" }];
  const TB = 725, HS = 130, OB = 1060, OS = 230, XS = 66, XL = -0.8, XR = 6.3;
  const X = (px, tau) => px + 58 + XS * tau;
  const yf = (a, t) => (t <= 0 ? 0 : t <= 2 ? (1 - Math.exp(-a * t)) / a : ((1 - Math.exp(-2 * a)) / a) * Math.exp(-a * (t - 2)));
  const PK = (a) => (1 - Math.exp(-2 * a)) / a;
  // ---- typesetting: tokens are strings, {sup}, {frac:[num, den]}, {int:[lower, upper]}; real fractions, real superscripts (>= 0.66 size)
  const SUPK = 0.72, LIMK = 0.7;
  function tsW(tk, size) {
    return tk.reduce((w, it) => w + (typeof it === "string" ? tw(it, size, U) : it.sup !== undefined ? tw(it.sup, size * SUPK, U) + 2 : it.frac ? Math.max(tsW(it.frac[0], size * 0.86), tsW(it.frac[1], size * 0.86)) + size * 0.3 : tw("∫", size * 1.3, U) + 6 + Math.max(tw(it.int[0], size * LIMK, U) - tw("∫", size * 1.3, U) * 0.28, tw(it.int[1], size * LIMK, U)) + 8), 0);
  }
  function tsDraw(tk, x, cy, size, col, al) {
    tk.forEach((it) => {
      if (typeof it === "string") { txt(it, x, cy, size, col, al, { upright: true, bold: true, align: "left", noRec: true }); x += tw(it, size, U); }
      else if (it.sup !== undefined) { txt(it.sup, x + 1, cy - size * 0.4, size * SUPK, col, al, { upright: true, bold: true, align: "left", noRec: true }); x += tw(it.sup, size * SUPK, U) + 2; }
      else if (it.frac) {
        const fs = size * 0.86, w = Math.max(tsW(it.frac[0], fs), tsW(it.frac[1], fs)) + size * 0.3, wn = tsW(it.frac[0], fs), wd = tsW(it.frac[1], fs);
        tsDraw(it.frac[0], x + (w - wn) / 2, cy - fs * 0.62, fs, col, al); tsDraw(it.frac[1], x + (w - wd) / 2, cy + fs * 0.66, fs, col, al);
        if (MODE !== "g") { ctx.save(); ctx.globalAlpha = al; ctx.strokeStyle = col; ctx.lineWidth = Math.max(3, size * 0.07); ctx.lineCap = "round"; ctx.beginPath(); ctx.moveTo(x + size * 0.05, cy + 2); ctx.lineTo(x + w - size * 0.05, cy + 2); ctx.stroke(); ctx.restore(); } x += w;
      } else {
        const wi = tw("∫", size * 1.3, U); txt("∫", x, cy + size * 0.04, size * 1.3, col, al, { upright: true, bold: true, align: "left", noRec: true });
        txt(it.int[1], x + wi * 1.0 + 6, cy - size * 0.58, size * LIMK, col, al, { upright: true, bold: true, align: "left", noRec: true }); txt(it.int[0], x + wi * 0.72 + 6, cy + size * 0.66, size * LIMK, col, al, { upright: true, bold: true, align: "left", noRec: true });
        x += wi + 6 + Math.max(tw(it.int[0], size * LIMK, U) - wi * 0.28, tw(it.int[1], size * LIMK, U)) + 8;
      }
    });
  }
  function ts(tk, cx, cy, size, col, al, align = "center") { if (MODE === "g") return; const w = tsW(tk, size), x = align === "center" ? cx - w / 2 : align === "right" ? cx - w : cx; tsDraw(tk, x, cy, size, col, al); V.rec(tk.map((i) => (typeof i === "string" ? i : i.sup !== undefined ? "^" + i.sup : i.frac ? "/" : "∫")).join(""), x + w / 2, cy, w, size * 1.5); }
  // ---- state
  const sHook = (t) => Math.min(6.5, 0.3 + 3.2 * t);
  function sOf(t) {
    if (t < T.G0) return sHook(t);
    if (t < T.S0) return 0;
    if (t < T.S1) return 2 * seg(t, T.S0, T.S1);
    if (t < T.S2) return lerp(2, 3, seg(t, T.S1, T.S2));
    if (t < T.S3) return lerp(3, 6, seg(t, T.S2, T.S3));
    return 6;
  }
  function fOf(t) { if (t < T.G0) return -1; if (t < T.F0) return 1; if (t < T.F1) return 1 - 2 * ez(seg(t, T.F0, T.F1)); return -1; }
  function kA(t) { return t < T.G0 ? 1 - seg(t, T.G0 - 0.25, T.G0) : seg(t, T.G0 + 0.05, T.G0 + 0.35); }       // kernel (and its overlap area) opacity
  const blk = (t, a0, a1) => seg(t, a0 + 0.08, a0 + 0.2) * (1 - seg(t, a1 - 0.08, a1));                          // old text out (80 ms) before the new text comes in
  function polyline(f, n, px, col, wd, a, dash, blur) {
    ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = wd; ctx.lineJoin = "round"; ctx.lineCap = "round"; if (dash) ctx.setLineDash(dash); if (blur) { ctx.shadowColor = col; ctx.shadowBlur = blur; }
    ctx.beginPath(); for (let k = 0; k <= n; k++) { const [x, y] = f(k / n); k ? ctx.lineTo(x, y) : ctx.moveTo(x, y); } ctx.stroke(); ctx.restore();
  }
  function drawPanel(P, t, s, f, al) {
    const { z, a, col, dk, name } = P, px = z.x, cx = z.x + z.w / 2, GM = MODE !== "t";
    txt(name, cx, 385, 42, col, al, { upright: true, bold: true, align: "center" });
    const fa = seg(t, 3.0, 3.25) * al; if (fa > 0.003) { ts(["h(t) = e", { sup: "−at" }], cx, 446, 58, INK, fa); txt("a = " + a, cx, 502, 44, dk, fa, { upright: true, bold: true, align: "center" }); }
    if (GM) { ctx.save(); ctx.globalAlpha = al * 0.55; ctx.strokeStyle = LINE; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(X(px, XL), TB); ctx.lineTo(X(px, XR), TB); ctx.moveTo(X(px, XL), OB); ctx.lineTo(X(px, XR), OB); ctx.moveTo(X(px, 0), OB); ctx.lineTo(X(px, 0), OB - 225); ctx.stroke(); ctx.restore(); }
    [0, 2].forEach((v) => txt(String(v), X(px, v), TB + 38, 42, INK, al, { upright: true, bold: true, align: "center" }));
    txt("INPUT x(t) = 1", cx, 548, 40, INK, al, { upright: true, bold: true, align: "center" });
    txt("OUTPUT y(t)", px + 76, 806, 36, INK, al, { upright: true, bold: true, align: "left" });
    if (GM) { ctx.save(); ctx.globalAlpha = al * 0.16; ctx.fillStyle = PURPLE; ctx.fillRect(X(px, 0), TB - HS, 2 * XS, HS); ctx.globalAlpha = al; ctx.strokeStyle = PURPLE; ctx.lineWidth = 5.5; ctx.shadowColor = PURPLE; ctx.shadowBlur = 12; ctx.beginPath(); ctx.moveTo(X(px, 0), TB); ctx.lineTo(X(px, 0), TB - HS); ctx.lineTo(X(px, 2), TB - HS); ctx.lineTo(X(px, 2), TB); ctx.stroke(); ctx.restore(); }
    const ka = kA(t) * al, ov = -f, e = Math.min(2, s);
    if (GM && ov > 0.02 && s > 0 && ka > 0.003) {
      ctx.save(); ctx.globalAlpha = ka * 0.42 * ov; ctx.fillStyle = col; ctx.beginPath(); ctx.moveTo(X(px, 0), TB);
      for (let k = 0; k <= 40; k++) { const tau = (e * k) / 40; ctx.lineTo(X(px, tau), TB - HS * Math.exp(-a * (s - tau))); }
      ctx.lineTo(X(px, e), TB); ctx.closePath(); ctx.fill(); ctx.restore();
    }
    if (GM && ka > 0.003) {
      ctx.save(); ctx.globalAlpha = ka; ctx.strokeStyle = col; ctx.lineWidth = 7; ctx.lineJoin = "round"; ctx.lineCap = "round"; ctx.shadowColor = col; ctx.shadowBlur = 14; ctx.beginPath(); let on = false;
      const base = f > 0 ? 0 : s;
      for (let k = 0; k <= 140; k++) { const u = (5 / a) * (k / 140), tau = base + f * u; if (tau < XL || tau > XR) { on = false; continue; } const xx = X(px, tau), yy = TB - HS * Math.exp(-a * u); if (!on) { ctx.moveTo(xx, yy); on = true; } else ctx.lineTo(xx, yy); }
      ctx.stroke(); ctx.restore();
    }
    const full = (aa, dash) => polyline((q) => [X(px, XR * q), OB - OS * yf(a, XR * q)], 120, px, col, 8, aa, dash, dash ? 0 : 16);
    if (GM) {
      if (t < T.G0 + 0.25) { const fin = t < T.G0 ? 1 : 1 - seg(t, T.G0, T.G0 + 0.25); if (t >= T.G0 || s >= XR) full(al * fin); }
      if (t < T.G0 && s < XR) { const n = Math.max(2, Math.ceil(s * 30)); polyline((q) => { const tau = s * q; return [X(px, tau), OB - OS * yf(a, tau)]; }, n, px, col, 8, al, null, 16); }
      if (t >= T.G0 && ov > 0.02 && s > 0) { const n = Math.max(2, Math.ceil(s * 30)); polyline((q) => { const tau = Math.min(s, XR) * q; return [X(px, tau), OB - OS * yf(a, tau)]; }, n, px, col, 8, al * Math.min(1, ov * 1.2), null, 16); }
      if (t >= T.G0 && ov > 0.02 && s > 0) { ctx.save(); ctx.globalAlpha = al * Math.min(1, ov * 1.2); ctx.fillStyle = col; ctx.beginPath(); ctx.arc(X(px, Math.min(s, XR)), OB - OS * yf(a, s), 11, 0, 7); ctx.fill(); ctx.restore(); }
      else if (t < T.G0 && s < XR) { ctx.save(); ctx.globalAlpha = al; ctx.fillStyle = col; ctx.beginPath(); ctx.arc(X(px, s), OB - OS * yf(a, s), 11, 0, 7); ctx.fill(); ctx.restore(); }
      const g = 0.28 * seg(t, T.G0, T.G0 + 0.25) * al;
      if (g > 0.003) polyline((q) => [X(px, XR * q), OB - OS * yf(a, XR * q)], 120, px, col, 5, g, [10, 12], 0);
    }
    const pk = seg(t, T.PK, T.PK + 0.15) * al;
    if (pk > 0.003) {
      const yp = OB - OS * PK(a), pp = 1 + 0.35 * Math.sin(Math.PI * clamp((t - T.dPeak) / 0.6)) * (t > T.dPeak ? 1 : 0), march = -22 * (t % 1);
      if (GM) {
        ctx.save(); ctx.globalAlpha = pk * 0.9; ctx.strokeStyle = col; ctx.lineWidth = 4.5; ctx.setLineDash([12, 10]); ctx.lineDashOffset = march; ctx.beginPath(); ctx.moveTo(X(px, 2), yp); ctx.lineTo(X(px, XR), yp); ctx.stroke(); ctx.restore();
        ctx.save(); ctx.globalAlpha = pk; ctx.fillStyle = col; ctx.beginPath(); ctx.arc(X(px, 2), yp, 11 * (1 + 0.25 * Math.sin(2 * Math.PI * (t % 1))), 0, 7); ctx.fill(); ctx.restore();
      }
      if (MODE !== "g") { ctx.save(); ctx.translate(X(px, XR), yp - 36); ctx.scale(pp, pp); V.txt(PK(a).toFixed(2), 0, 0, 48, dk, pk, { upright: true, bold: true, align: "right", noRec: true }); ctx.restore(); V.rec(PK(a).toFixed(2), X(px, XR) - 48, yp - 36, 96, 48); }
    }
    const tc = seg(t, T.dFade, T.dFade + 0.35) * al;
    if (tc > 0.003) {
      const x0 = X(px, 2), x1 = X(px, 2 + 1 / a), yb = OB + 26;
      if (GM) { ctx.save(); ctx.globalAlpha = tc; ctx.strokeStyle = dk; ctx.lineWidth = 5; ctx.beginPath(); ctx.moveTo(x0, yb - 10); ctx.lineTo(x0, yb); ctx.lineTo(x1, yb); ctx.lineTo(x1, yb - 10); ctx.stroke();
        ctx.globalAlpha = tc * 0.75; ctx.setLineDash([6, 9]); ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(x1, yb - 10); ctx.lineTo(x1, OB - OS * yf(a, 2 + 1 / a)); ctx.stroke(); ctx.restore(); }
      txt("τ = " + (1 / a).toFixed(1) + " s", (x0 + x1) / 2 + (a === 1 ? 20 : 40), yb + 46, 44, dk, tc, { upright: true, bold: true, align: "center" });
    }
  }
  // ---- info panel (text swaps: the old block is gone 80 ms before the next fades in)
  const NUM = (a) => a === 1 ? [{ frac: [["1 − e", { sup: "−2" }], ["1"]] }, " = 0.86"] : [{ frac: [["1 − e", { sup: "−4" }], ["2"]] }, " = 0.49"];
  const TAIL = (a) => a === 1 ? ["y = 0.86 e", { sup: "−(t−2)" }] : ["y = 0.49 e", { sup: "−2(t−2)" }];
  function info(t, K) {
    const Z = GEO.I, cx = Z.x + Z.w / 2, big = { upright: true, bold: true, align: "center" };
    const B = (k, a0, a1) => blk(t, a0, a1) * K;
    let al = B(0, -1, T.pB - 0.0); if (al > 0.003) { txt("slow 0.86", cx - 250, Z.y + 56, 58, BD, al, big); txt("fast 0.49", cx + 250, Z.y + 56, 58, RD, al, big); txt("PEAK OF THE OUTPUT", cx, Z.y + 126, 44, PURPLE, al, big); }
    al = B(1, T.pB, T.pC); if (al > 0.003) { ts(["y(t) = ", { int: ["0", "t"] }, " x(τ) h(t − τ) dτ"], cx, Z.y + 56, 56, INK, al); txt("flip · slide · multiply · sum", cx, Z.y + 140, 44, INKF, al, big); }
    al = B(2, T.pC, T.dFade); if (al > 0.003) { ts(NUM(1), cx - 252, Z.y + 86, 58, BD, al); ts(NUM(2), cx + 252, Z.y + 86, 58, RD, al); }
    al = B(3, T.dFade, T.pE); if (al > 0.003) { ts(TAIL(1), cx - 252, Z.y + 86, 54, BD, al); ts(TAIL(2), cx + 252, Z.y + 86, 54, RD, al); }
    al = blk(t, T.pE, DUR + 1) * K; if (al > 0.003) { txt("FASTER KERNEL", cx, Z.y + 56, 58, BD, al, big); txt("= SHORTER MEMORY", cx, Z.y + 126, 54, RD, al, big); }
  }
  function rings(t, K) {
    if (MODE === "t") return;
    const ring = (z, col, t0) => { const e = seg(t, t0, t0 + 0.5); if (e <= 0 || e >= 1) return; ctx.save(); ctx.globalAlpha = 0.8 * (1 - e) * (1 - e) * K; ctx.strokeStyle = col; ctx.lineWidth = 9 * (1 - e) + 2; ctx.shadowColor = col; ctx.shadowBlur = 24; rrect(z.x - 14 * ez(e), z.y - 14 * ez(e), z.w + 28 * ez(e), z.h + 28 * ez(e), 44 + 12 * e); ctx.stroke(); ctx.restore(); };
    ring(GEO.L, BLUE, T.PK); ring(GEO.R, RED, T.PK); ring(GEO.L, BLUE, T.pC); ring(GEO.R, RED, T.pC); ring(GEO.L, BLUE, T.dPeak); ring(GEO.R, RED, T.dPeak); ring(GEO.L, BLUE, T.dFade); ring(GEO.R, RED, T.dFade); ring(GEO.L, PURPLE, T.pE); ring(GEO.R, PURPLE, T.pE);
  }
  const KEY = { input: PURPLE, kernel: BLUE, twice: RED, fast: RED, slow: BLUE, forgets: RED, memory: PURPLE, overlap: PURPLE, peaks: RED, remembers: BLUE, output: PURPLE, half: RED, fades: RED, "0.49": RD, "0.86": BD };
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
    words.forEach((wd) => { const col = KEY[wd.replace(/[.,:…?]+$/g, "").toLowerCase()] || INK; txt(wd, x, cy + 2 + dy, size, col, ta, { upright: true, bold: true, align: "left" }); x += tw(wd, size, U) + sp; });
  }
  function sweep(t) {
    if (MODE === "t") return;
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    ["L", "R", "I"].forEach((n) => { const z = GEO[n]; ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip(); const g = ctx.createLinearGradient(x - 150, 0, x + 150, 0); g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(255,255,255,.5)"); g.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = g; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore(); });
  }
  function render(t, al) { const s = sOf(t), f = fOf(t); PANEL.forEach((P) => drawPanel(P, t, s, f, al)); info(t, al); rings(t, al); }
  V.run((t) => {
    window.__t = t; if (t >= DUR) t -= DUR;                              // t = DUR is frame 0
    const x = seg(t, DUR - 0.15, DUR), tk = 1 - seg(t, DUR - 0.06, DUR);   // graphics: 150 ms cross-dissolve; text: the old text fades out in the last 60 ms, nothing new on top; frame 0 text is fully on
    MODE = "g"; render(t, 1 - x); if (x > 0.003) render(0, x); sweep(t);
    MODE = "t"; render(t, tk); captions(t); MODE = "all";
  });
})();
