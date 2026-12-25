// SAME SINE, FEWER SAMPLES, WRONG WAVE (12 s, no voice). f0 = 1 kHz. Knob = sample rate fs: 12 kHz -> 1.2 kHz (log) over 0.3-7 s, rule at 8 s, back 10-11.7 s.
// Blue = the real 1 kHz sine, purple dots = the samples x[n] = sin(2 pi f0 n / fs), red = the sine through those samples (alias fa = f0 - m fs, |fa| <= fs/2). Scroll 0.5 ms per second: 6 ms in 12 s, so the loop closes.
(function () {
  const { T, GEO } = window.__CFG;
  const V = CV({ title: "", sub: "", banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1474, handleAlpha: 0.85, handleSize: 44, sheen: [T.ans, T.ret0] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, backOut, mix, tw, ctx, rrect } = V;
  const DUR = V.DUR, U = { upright: true, bold: true };
  const txt = (s, x, y, sz, c, a = 1, o = {}) => V.txt(s, x, y, sz, c, a, o);
  const INK = "rgba(20,33,61,.92)", LINE = "#14213D", F0 = 1;                         // kHz
  const pOf = (t) => (t < T.ret0 ? seg(t, T.s0, T.s1) : t < T.ret1 ? 1 - seg(t, T.ret0, T.ret1) : 0);
  const fsOf = (p) => 12 * Math.pow(0.1, p);                                         // kHz
  const aliasOf = (fs) => F0 - Math.round(F0 / fs) * fs;
  const col = (p) => mix(BLUE, RED, clamp(p / 0.9));
  const PX0 = 150, PX1 = 970, WIN = 4, ZY = 1195, PYS = 120, SCR = 6 / DUR;
  const X = (tm, t0) => PX0 + (PX1 - PX0) * (tm - t0) / WIN, Y = (v) => ZY - PYS * v;
  const wave = (f, t0) => { const p = []; for (let i = 0; i <= 600; i++) { const tm = t0 + WIN * i / 600; p.push([X(tm, t0), Y(Math.sin(2 * Math.PI * f * tm))]); } return p; };
  const clipPlot = (draw) => { ctx.save(); ctx.beginPath(); ctx.rect(PX0 - 6, 1010, PX1 + 40 - PX0 + 6, 350); ctx.clip(); draw(); ctx.restore(); };
  function hook(t) {
    const p = t < 0.5 ? 1 + 0.08 * (1 - backOut(t / 0.45, 2.2)) : 1 + 0.08 * seg(t, DUR - 0.45, DUR);
    ctx.save(); ctx.translate(540, 390); ctx.scale(p, p); ctx.translate(-540, -390);
    txt("Same sine. Fewer samples.", 540, 324, 68, INK, 1, { ...U, scale: p });
    txt("Wrong wave.", 540, 456, 100, RED, 1, { ...U, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
  }
  function box(cx, cy, w, h, s, c, hot) {
    ctx.save(); ctx.fillStyle = "rgba(255,255,255,.93)"; ctx.strokeStyle = c; ctx.lineWidth = 5 + 3 * hot; ctx.shadowColor = c; ctx.shadowBlur = 14 + 20 * hot; rrect(cx - w / 2, cy - h / 2, w, h, 22); ctx.fill(); ctx.shadowBlur = 0; ctx.stroke(); ctx.restore();
    txt(s, cx, cy + 2, 46, c === BLUE ? "#0066CC" : c === RED ? "#E00038" : INK, 1, U);
  }
  function blocks(t, p) {
    const hot = 0.5 + 0.5 * Math.sin(2 * Math.PI * t * 1.2), c2 = col(p);
    [[255, 735], [275, 735]].forEach(() => {});
    V.glow([[385, 700], [425, 700]], LINE, 6, 1, 0, null); V.glow([[425, 700], [412, 690]], LINE, 6, 1, 0, null); V.glow([[425, 700], [412, 710]], LINE, 6, 1, 0, null);
    V.glow([[655, 700], [695, 700]], LINE, 6, 1, 0, null); V.glow([[695, 700], [682, 690]], LINE, 6, 1, 0, null); V.glow([[695, 700], [682, 710]], LINE, 6, 1, 0, null);
    box(235, 700, 270, 96, "1 kHz sine", BLUE, 0); box(540, 700, 230, 96, "sampler", c2, hot); box(845, 700, 270, 96, "rebuilt", RED, 0);
    ctx.save(); ctx.lineWidth = 5; ctx.strokeStyle = LINE; ctx.restore();
  }
  function plot(t, p) {
    const t0 = SCR * t, fs = fsOf(p), fa = aliasOf(fs), c2 = col(p);
    V.glow([[PX0 - 10, Y(1.25)], [PX0 - 10, Y(-1.25)]], "rgba(20,33,61,.55)", 4, 1, 0, null);
    [[1, "1"], [0, "0"], [-1, "−1"]].forEach(([v, s]) => txt(s, PX0 - 26, Y(v), 46, INK, 1, { ...U, align: "right" }));
    clipPlot(() => {
      V.glow([[PX0 - 6, Y(0)], [PX1 + 30, Y(0)]], "rgba(20,33,61,.3)", 3, 1, 0, null);
      V.glow(wave(F0, t0), BLUE, 13, 1, 12, null);
      V.glow(wave(fa, t0), RED, 7, 1, 14, null);
      const n0 = Math.ceil((t0 - 0.2) * fs), n1 = Math.floor((t0 + WIN + 0.2) * fs), r = (n1 - n0) > 24 ? 8 : (n1 - n0) > 12 ? 11 : 15;
      for (let n = n0; n <= n1; n++) { const tm = n / fs, x = X(tm, t0), y = Y(Math.sin(2 * Math.PI * F0 * tm)); V.glow([[x, Y(0)], [x, y]], PURPLE, 3, 0.55, 0, null); V.dot(x, y, r + 3, "#fff", 1); V.dot(x, y, r, PURPLE, 1, 8); }
    });
    V.glow([[80, 972], [130, 972]], BLUE, 12, 1, 8, null); txt("real 1 kHz sine", 145, 972, 46, INK, 1, { ...U, align: "left" });
    V.dot(560, 972, 12, PURPLE, 1, 0); txt("samples", 585, 972, 46, INK, 1, { ...U, align: "left" });
    V.glow([[790, 972], [840, 972]], RED, 10, 1, 8, null); txt("rebuilt", 855, 972, 46, INK, 1, { ...U, align: "left" });
    const w = (PX1 - PX0) / WIN; V.glow([[PX0, 1405], [PX0 + w, 1405]], INK, 7, 1, 0, null); V.glow([[PX0, 1393], [PX0, 1417]], INK, 5, 1, 0, null); V.glow([[PX0 + w, 1393], [PX0 + w, 1417]], INK, 5, 1, 0, null);
    txt("1 ms = 1 period", PX0 + w + 24, 1405, 46, INK, 1, { ...U, align: "left" });
  }
  const SA = (t) => (t < 7.9 ? 1 : t < T.rule1 ? 1 - seg(t, 7.9, 8.25) : seg(t, T.rule1 + 0.05, T.rule1 + 0.4));
  const AA = (t) => seg(t, T.ans, T.ans + 0.25) * (1 - seg(t, T.rule1, T.rule1 + 0.3));
  function knob(t, p, a) {
    if (a <= 0.003) return;
    const c = col(p), kx = 140 + 800 * p, ky = 872;
    ctx.save(); ctx.globalAlpha = a; ctx.lineCap = "round"; ctx.lineWidth = 12; ctx.strokeStyle = "rgba(20,33,61,.18)"; ctx.beginPath(); ctx.moveTo(140, ky); ctx.lineTo(940, ky); ctx.stroke(); ctx.restore();
    V.glow([[140, ky], [kx, ky]], c, 12, a, 10, null);
    V.glow([[140 + 800 * T.x2, ky - 18], [140 + 800 * T.x2, ky + 18]], PURPLE, 6, a * 0.8, 0, null);          // fs = 2 f0
    const d = t - TX; if (d >= 0 && d < 0.55) { const f = seg(d, 0, 0.55); ctx.save(); ctx.globalAlpha = a * (1 - f); ctx.strokeStyle = PURPLE; ctx.lineWidth = 6; ctx.beginPath(); ctx.arc(140 + 800 * T.x2, ky, 30 + 50 * f, 0, 2 * Math.PI); ctx.stroke(); ctx.restore(); }
    V.dot(kx, ky, 30, "#fff", a, 10); V.dot(kx, ky, 21, c, a, 12);
  }
  const TX = T.s0 + (T.s1 - T.s0) * Math.acos(1 - 2 * T.x2) / Math.PI;                  // the instant fs passes 2 kHz
  function sweepGlass(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    [GEO.A, GEO.B].forEach((z) => { ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip(); const gr = ctx.createLinearGradient(x - 150, 0, x + 150, 0); gr.addColorStop(0, "rgba(255,255,255,0)"); gr.addColorStop(0.5, "rgba(255,255,255,.5)"); gr.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = gr; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore(); });
  }
  V.run((t) => {
    if (t >= DUR) t -= DUR;
    const p = pOf(t), fs = fsOf(p), sa = SA(t), aa = AA(t);
    hook(t); blocks(t, p);
    if (sa > 0.003) txt("sample rate fs = " + fs.toFixed(1) + " kHz", 540, 550, 54, col(p), sa, U);
    knob(t, p, sa);
    if (aa > 0.003) { txt("1 kHz at fs = 1.2 kHz → 200 Hz", 540, 550, 54, RED, aa, U); txt("Sample faster than 2 × 1 kHz", 540, 872, 52, INK, aa, U); }
    plot(t, p); sweepGlass(t);
  });
})();
