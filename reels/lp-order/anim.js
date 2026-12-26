// LOW-PASS ORDER 1 vs 4 (12 s, no voice). Butterworth fc = 100 Hz. Input: 25 Hz signal + 400/600/800 Hz noise (0.2 each). Knob = order 1 -> 4 over 0.3-7 s, rule at 8 s, back 10-11.7 s.
// Output = exact steady state (|H|, arg H per tone; verified against RK4 of the filter in build.mjs). Between orders the two curves cross-fade over a short stretch around the midpoints. Scroll 40 ms in 12 s (all tone periods divide 40 ms).
(function () {
  const { T, GEO } = window.__CFG;
  const V = CV({ title: "", sub: "", banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1474, handleAlpha: 0.85, handleSize: 44, sheen: [T.ans, T.ret0] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, backOut, mix, tw, ctx, rrect } = V;
  const DUR = V.DUR, U = { upright: true, bold: true };
  const txt = (s, x, y, sz, c, a = 1, o = {}) => V.txt(s, x, y, sz, c, a, o);
  const INK = "rgba(20,33,61,.92)", LINE = "#14213D";
  //XXX-BEGIN
  const H = (n, f) => { const w = 2 * Math.PI * f; let re = 1, im = 0; const WC_ = 2 * Math.PI * 100; for (let k = 1; k <= n; k++) { const a = Math.PI * (2 * k + n - 1) / (2 * n), pr = WC_ * Math.cos(a), pi = WC_ * Math.sin(a), dr = -pr, di = w - pi, m = dr * dr + di * di; const q = [(re * dr + im * di) / m, (im * dr - re * di) / m]; re = q[0]; im = q[1]; } const s = Math.pow(WC_, n); return [re * s, im * s]; };
  //XXX-END
  const TONES = [[25, 1.0, 0.0], [400, 0.2, 0.9], [600, 0.2, 2.1], [800, 0.2, 4.0]];
  const HC = {}; for (let n = 1; n <= 4; n++) HC[n] = TONES.map(([f, a, ph]) => { const h = H(n, f); return [f, a * Math.hypot(h[0], h[1]), ph + Math.atan2(h[1], h[0])]; });
  const yss = (n, t) => HC[n].reduce((s, [f, a, ph]) => s + a * Math.sin(2 * Math.PI * f * t + ph), 0);
  const xin = (t) => TONES.reduce((s, [f, a, ph]) => s + a * Math.sin(2 * Math.PI * f * t + ph), 0);
  const pOf = (t) => (t < T.ret0 ? seg(t, T.s0, T.s1) : t < T.ret1 ? 1 - seg(t, T.ret0, T.ret1) : 0);
  const stage = (p) => { const v = 1 + 3 * p, lo = Math.min(3, Math.floor(v)), f = ez(clamp((v - lo - 0.4) / 0.2)); return { lo, f, n: f > 0.5 ? lo + 1 : lo }; };
  const col = (p) => mix(BLUE, RED, clamp(p));
  const PX0 = 215, PX1 = 975, WIN = 40, ZY = 1195, PYS = 110, SCR = 40 / DUR;                   // ms
  const X = (ms, t0) => PX0 + (PX1 - PX0) * (ms - t0) / WIN, Y = (v) => ZY - PYS * v;
  const clipPlot = (draw) => { ctx.save(); ctx.beginPath(); ctx.rect(PX0 - 6, 1000, PX1 + 40 - PX0 + 6, 375); ctx.clip(); draw(); ctx.restore(); };
  function hook(t) {
    const p = t < 0.5 ? 1 + 0.08 * (1 - backOut(t / 0.45, 2.2)) : 1 + 0.08 * seg(t, DUR - 0.45, DUR);
    ctx.save(); ctx.translate(540, 390); ctx.scale(p, p); ctx.translate(-540, -390);
    txt("Same cutoff.", 540, 324, 100, INK, 1, { ...U, scale: p });
    txt("Different noise.", 540, 456, 100, RED, 1, { ...U, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
  }
  function box(cx, cy, w, h, s, c, a, hot) {
    ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = "rgba(255,255,255,.93)"; ctx.strokeStyle = c; ctx.lineWidth = 5 + 3 * hot; ctx.shadowColor = c; ctx.shadowBlur = 12 + 18 * hot; rrect(cx - w / 2, cy - h / 2, w, h, 22); ctx.fill(); ctx.shadowBlur = 0; ctx.stroke(); ctx.restore();
    txt(s, cx, cy + 2, 46, c, a, U);
  }
  function blocks(t, p, S) {                                                                    // ONE Butterworth block of order n (not n separate LP stages)
    const hot = 0.5 + 0.5 * Math.sin(2 * Math.PI * t * 1.2), c = col(p), n = S.f > 0.5 ? S.lo + 1 : S.lo, cy = 692;
    const arr = (x0, x1, y = cy) => { V.glow([[x0, y], [x1, y]], LINE, 6, 1, 0, null); V.glow([[x1 - 12, y - 10], [x1, y], [x1 - 12, y + 10]], LINE, 6, 1, 0, null); };
    txt("in", 82, cy, 48, INK, 1, U); txt("out", 1008, cy, 48, INK, 1, { ...U, align: "right" });
    arr(140, 205); arr(835, 895);
    ctx.save(); ctx.fillStyle = "rgba(255,255,255,.93)"; ctx.strokeStyle = c; ctx.lineWidth = 5 + 3 * hot; ctx.shadowColor = c; ctx.shadowBlur = 12 + 18 * hot; rrect(205, cy - 82, 630, 164, 22); ctx.fill(); ctx.shadowBlur = 0; ctx.stroke(); ctx.restore();
    txt("Butterworth LP", 520, cy - 33, 46, c, 1, U); txt("order " + n + " · −" + 20 * n + " dB/dec", 520, cy + 33, 44, INK, 1, U);
  }
  function plot(t, p, S) {
    const c = col(p), t0 = SCR * t;
    V.glow([[PX0 - 10, Y(1.6)], [PX0 - 10, Y(-1.6)]], "rgba(20,33,61,.55)", 4, 1, 0, null);
    [[1, "1"], [0, "0"], [-1, "−1"]].forEach(([v, s]) => txt(s, PX0 - 28, Y(v), 46, INK, 1, { ...U, align: "right" }));
    clipPlot(() => {
      V.glow([[PX0 - 6, Y(0)], [PX1 + 30, Y(0)]], "rgba(20,33,61,.3)", 3, 1, 0, null);
      const a = [], b = [];
      for (let i = 0; i <= 700; i++) { const ms = t0 + WIN * i / 700, ts = ms / 1000; a.push([X(ms, t0), Y(xin(ts))]); b.push([X(ms, t0), Y((1 - S.f) * yss(S.lo, ts) + S.f * yss(S.lo + 1, ts))]); }
      V.glow(a, BLUE, 5, 0.38, 0, null); V.glow(b, c, 11, 1, 16, null);
    });
    V.glow([[80, 972], [130, 972]], BLUE, 8, 0.5, 0, null); txt("noisy input", 145, 972, 46, INK, 1, { ...U, align: "left" });
    V.glow([[520, 972], [570, 972]], c, 12, 1, 8, null); txt("filtered", 585, 972, 46, INK, 1, { ...U, align: "left" });
    const w = (PX1 - PX0) / WIN * 10; V.glow([[PX0, 1405], [PX0 + w, 1405]], INK, 7, 1, 0, null); V.glow([[PX0, 1393], [PX0, 1417]], INK, 5, 1, 0, null); V.glow([[PX0 + w, 1393], [PX0 + w, 1417]], INK, 5, 1, 0, null);
    txt("10 ms", PX0 + w + 24, 1405, 46, INK, 1, { ...U, align: "left" });
  }
  const SA = (t) => (t < 7.9 ? 1 : t < T.rule1 ? 1 - seg(t, 7.9, 8.0) : seg(t, T.rule1 + 0.1, T.rule1 + 0.25));
  const AA = (t) => seg(t, T.ans, T.ans + 0.15) * (1 - seg(t, T.rule1, T.rule1 + 0.1));
  function knob(t, p, a) {
    if (a <= 0.003) return;
    const c = col(p), kx = 140 + 800 * p, ky = 872;
    ctx.save(); ctx.globalAlpha = a; ctx.lineCap = "round"; ctx.lineWidth = 12; ctx.strokeStyle = "rgba(20,33,61,.18)"; ctx.beginPath(); ctx.moveTo(140, ky); ctx.lineTo(940, ky); ctx.stroke(); ctx.restore();
    V.glow([[140, ky], [kx, ky]], c, 12, a, 10, null);
    [1 / 3, 2 / 3].forEach((q) => V.glow([[140 + 800 * q, ky - 16], [140 + 800 * q, ky + 16]], PURPLE, 6, a * 0.7, 0, null));
    V.dot(kx, ky, 30, "#fff", a, 10); V.dot(kx, ky, 21, c, a, 12);
  }
  function sweepGlass(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    [GEO.A, GEO.B].forEach((z) => { ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip(); const gr = ctx.createLinearGradient(x - 150, 0, x + 150, 0); gr.addColorStop(0, "rgba(255,255,255,0)"); gr.addColorStop(0.5, "rgba(255,255,255,.5)"); gr.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = gr; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore(); });
  }
  V.run((t) => {
    if (t >= DUR) t -= DUR;
    const p = pOf(t), S = stage(p), sa = SA(t), aa = AA(t);
    hook(t); blocks(t, p, S);
    if (sa > 0.003) txt("fc = 100 Hz   order n = " + S.n, 540, 550, 54, col(p), sa, U);
    knob(t, p, sa);
    if (aa > 0.003) { txt("400 Hz noise: × 0.24 → × 0.004", 540, 550, 52, RED, aa, U); txt("order 4 keeps 25 Hz, kills the noise", 540, 872, 50, INK, aa, U); }
    plot(t, p, S); sweepGlass(t);
  });
})();
