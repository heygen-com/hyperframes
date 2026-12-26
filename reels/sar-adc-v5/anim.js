// BINARY SEARCH vs LINEAR SEARCH (SAR ADC): one conversion, Vin = 1.736 V, Vref = 2.56 V, 8 bits (1 LSB = 10 mV). Left: count up (174 comparisons). Right: SAR, 8 comparisons.
// 0-2.45 s the hook: both race fast on the same voltage, the right one locks at the word "eight"; 2.45-2.85 s rewind; then the slow, bit-by-bit explanation; the end resets to frame 0.
(function () {
  const { T, GEO, CAP, CAPS, STEPS, TTb, DTb, TTh, DTh, VIN_MV, LSB_MV } = window.__CFG;
  const V = CV({ title: "UP TO 255 STEPS… OR 8?", sub: "", titleSize: 62, titleY: 285, banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1482, handleAlpha: 0.82, handleSize: 34, sheen: [T.q1, T.q2, T.c173, T.lg] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, lerp, tw, dot, ctx, rrect } = V;
  // MODE: "g" = graphics only (these dissolve at the loop seam), "t" = text only (these fade out in the last 60 ms), "all" = everything (pills)
  let MODE = "all"; const NOP = () => {};
  const txt = (...q) => (MODE === "g" ? 0 : V.txt(...q));
  function setMode(m) { MODE = m; ["fill", "stroke", "fillRect", "strokeRect"].forEach((k) => { if (m === "t") ctx[k] = NOP; else delete ctx[k]; }); }
  const DUR = V.DUR;
  const INK = "rgba(20,33,61,.92)", INKF = "rgba(20,33,61,.92)", LINE = "#14213D";
  const B = { bold: true }, U = { upright: true, bold: true };
  const VIN_L = VIN_MV / LSB_MV;                       // 173.6 levels
  const BAR = { top: 495, bot: 810 }, yL = (c) => BAR.bot - (c * (BAR.bot - BAR.top)) / 256;
  const BWD = 90, PX = { L: GEO.L.x, R: GEO.R.x };
  const bin8 = (n) => n.toString(2).padStart(8, "0");
  const volts = (mv) => (mv / 1000).toFixed(2) + " V";
  // ================= states
  const KRATE = 45;                                    // hook: comparisons per second of the counting search
  function kLin(t) {
    if (t < T.HR0) return Math.min(174, KRATE * t);
    if (t < T.HR1) return Math.min(174, KRATE * T.HR0 * (1 - ez(seg(t, T.HR0, T.HR1))));
    return 174 * clamp((t - T.sv) / (T.c173 - T.sv));
  }
  // right (SAR) state at time t for the step times TT / DT
  function sarState(TT, DT, t) {
    let j = -1; for (let i = 0; i < 8; i++) if (t >= TT[i]) j = i;
    const S = { j, bits: [], int: [0, 256], trial: null, done: false, doneAt: 0 };
    for (let i = 0; i < 8; i++) S.bits.push(t >= DT[i] ? (STEPS[i].keep ? 2 : 3) : t >= TT[i] ? 1 : 0);
    if (j >= 0) {
      const s = STEPS[j], e = ez(seg(t, DT[j], DT[j] + 0.25)), nx = j < 7 ? [STEPS[j + 1].lo, STEPS[j + 1].hi] : [s.keep ? s.trial : s.lo, s.keep ? s.hi : s.trial];
      const prev = j > 0 ? STEPS[j - 1].trial : 256, from = j > 0 ? yL(prev) : yL(256);
      S.int = [lerp(s.lo, nx[0], e), lerp(s.hi, nx[1], e)];
      S.trial = { y: lerp(from, yL(s.trial), ez(seg(t, TT[j], TT[j] + 0.2))), a: j < 7 ? 1 : 1 - seg(t, DT[7] + 0.3, DT[7] + 0.5), code: s.trial, mv: s.vt, decided: t >= DT[j], keep: s.keep, td: t - DT[j] };
      if (j === 7 && t >= DT[7] + 0.25) { S.done = true; S.doneAt = DT[7] + 0.25; }
    }
    return S;
  }
  function stateAt(t) {
    if (t < T.HR0) return { k: kLin(t), R: sarState(TTh, DTh, t), tau: t };
    if (t < T.HR1) { const tau = T.HR0 * (1 - ez(seg(t, T.HR0, T.HR1))); return { k: kLin(t), R: sarState(TTh, DTh, tau), tau }; }
    return { k: kLin(t), R: sarState(TTb, DTb, t), tau: t };
  }
  // ================= drawing
  function axis(px, a, accent) {
    const x0 = px + 135;
    ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = "rgba(255,255,255,.78)"; ctx.strokeStyle = "rgba(20,33,61,.55)"; ctx.lineWidth = 3; rrect(x0, BAR.top, BWD, BAR.bot - BAR.top, 14); ctx.fill(); ctx.stroke(); ctx.restore();
    [[256, "2.56 V"], [128, "1.28 V"], [0, "0 V"]].forEach(([c, s]) => txt(s, x0 - 14, yL(c), 34, "#14213D", a, { upright: true, bold: true, align: "right" }));
    // Vin
    ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = RED; ctx.lineWidth = 5; ctx.setLineDash([14, 9]); ctx.lineDashOffset = -(window.__t || 0) * 46; ctx.beginPath(); ctx.moveTo(x0 - 12, yL(VIN_L)); ctx.lineTo(x0 + BWD + 12, yL(VIN_L)); ctx.stroke(); ctx.restore();
    txt("Vin", x0 - 14, yL(VIN_L) - 2, 38, RED, a, { upright: true, bold: true, align: "right" });
    return x0;
  }
  function boxes(px, a, vals, accent, popT, label, weights, la) {          // vals: 0 empty, 1 "?", 2 "1", 3 "0"; la = alpha of the label and the weights (full ink)
    const bw = 50, gap = 8, x0 = px + 20, cy = 1098;
    label.split("|").forEach((p, i) => txt(p, px + 248, 993 + i * 38, i ? 34 : 36, "#14213D", la, { upright: true, bold: true }));
    if (weights) [128, 64, 32, 16, 8, 4, 2, 1].forEach((w, i) => txt(String(w), x0 + i * (bw + gap) + bw / 2, 1156, 34, "#14213D", la, { upright: true, bold: true }));
    vals.forEach((v, i) => {
      const cx = x0 + i * (bw + gap) + bw / 2, p = popT && popT[i] ? 1 + 0.18 * Math.sin(Math.PI * clamp(popT[i])) : 1;
      ctx.save(); ctx.translate(cx, cy); ctx.scale(p, p); ctx.globalAlpha = a;
      ctx.fillStyle = v === 2 ? "rgba(255,0,68,.14)" : "rgba(255,255,255,.9)"; ctx.strokeStyle = v === 2 ? RED : v === 3 ? "rgba(20,33,61,.85)" : accent; ctx.lineWidth = v === 1 ? 5 : 3.5;
      if (v === 1) { ctx.shadowColor = accent; ctx.shadowBlur = 16; }
      rrect(-bw / 2, -35, bw, 70, 14); ctx.fill(); ctx.stroke(); ctx.restore();
      const s = v === 2 ? "1" : v === 3 ? "0" : v === 1 ? "?" : "";
      if (s) { ctx.save(); ctx.translate(cx, cy); ctx.scale(p, p); txt(s, 0, 3, 46, v === 2 ? RED : v === 1 ? accent : INKF, a, { upright: true, bold: true, noRec: true }); ctx.restore(); }
    });
  }
  const winPop = (t, vals) => { const w = seg(t, 24.0, 24.1) * (1 - seg(t, 25.6, 25.85)), ph = ((t - 24.0) / 0.65) % 1; return vals.map((v) => (v === 2 && w > 0.5 ? ph : 0)); };
  function leftPanel(S, a, t) {
    const px = PX.L, k = S.k, kf = Math.floor(k), stop = kf >= 174, x0 = axis(px, a);
    txt("LINEAR SEARCH", px + 248, 385, 42, PURPLE, a, U);
    txt("STEP " + Math.min(kf, 174), px + 248, 445, 50, INK, a, U);
    const kk = Math.min(k, 174), yk = yL(kk);
    ctx.save(); ctx.globalAlpha = a * 0.36; ctx.fillStyle = PURPLE; rrect(x0 + 4, yk, BWD - 8, BAR.bot - yk - 4, 8); ctx.fill(); ctx.restore();
    const mc = stop ? RED : PURPLE;
    ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = mc; ctx.lineWidth = 7; ctx.shadowColor = mc; ctx.shadowBlur = 18; ctx.beginPath(); ctx.moveTo(x0 - 10, yk); ctx.lineTo(x0 + BWD + 10, yk); ctx.stroke(); ctx.restore();
    if (kf > 0) txt(volts(Math.min(kf, 174) * LSB_MV), x0 + BWD + 24, yk, 46, mc, a, { upright: true, bold: true, align: "left" });
    txt(stop ? "1.74 V > Vin → STOP" : "below Vin → count on", px + 248, 860, 38, stop ? RED : "#14213D", a, { upright: true, bold: stop });
    if (stop) txt("174 steps for this Vin", px + 248, 906, 40, RED, a * (t > T.HR1 ? seg(t, T.c173 - 0.1, T.c173 + 0.2) : 1), U);
    // register = step during the race; at the stop it reads 174 (10101110) for 0.4 s, then flips to the output 173 (10101101) with an explanation under COUNT
    const flipT = T.c173 + 0.4, cnt = stop ? (t < flipT ? 174 : 173) : Math.min(kf, 173), bits = bin8(cnt).split("").map((c) => (c === "1" ? 2 : 3));
    const fp = clamp((t - flipT) / 0.3), pops = stop && t >= flipT && t < flipT + 0.3 ? bits.map(() => fp) : winPop(t, bits), la = a * (stop ? seg(t, flipT, flipT + 0.25) : 0);
    txt("COUNT (BINARY)", px + 248, 960, 36, "#14213D", a, U);
    if (la > 0.003) { txt("OUTPUT = 174 − 1 = 173", px + 248, 1000, 34, RED, la, U); txt("(last level ≤ Vin)", px + 248, 1038, 34, "#14213D", la, U); }
    boxes(px, a, bits.map((v, i) => (kf === 0 ? 0 : v)), PURPLE, pops, "", false, a);
  }
  function rightPanel(S, a, t) {
    const px = PX.R, R = S.R, x0 = axis(px, a), j = R.j;
    txt("BINARY SEARCH", px + 248, 385, 42, BLUE, a, U);
    txt("STEP " + (j + 1) + " / 8", px + 248, 445, 50, INK, a, U);
    const yh = yL(R.int[1]), yl = yL(R.int[0]), hh = Math.max(7, yl - yh);
    if (R.int[1] - R.int[0] < 255.5) { ctx.save(); ctx.globalAlpha = a * 0.3; ctx.fillStyle = BLUE; rrect(x0 + 4, yh, BWD - 8, hh, 6); ctx.fill(); ctx.globalAlpha = a; ctx.strokeStyle = BLUE; ctx.lineWidth = 4; rrect(x0 + 2, yh - 1, BWD - 4, hh + 2, 8); ctx.stroke(); ctx.restore(); }
    const tr = R.trial;
    if (tr && tr.a > 0.003) {
      const col = tr.decided && tr.keep ? RED : BLUE;
      ctx.save(); ctx.globalAlpha = a * tr.a; ctx.strokeStyle = col; ctx.lineWidth = 7; ctx.shadowColor = col; ctx.shadowBlur = 18; ctx.beginPath(); ctx.moveTo(x0 - 10, tr.y); ctx.lineTo(x0 + BWD + 10, tr.y); ctx.stroke(); ctx.restore();
      txt(volts(tr.mv), x0 + BWD + 24, tr.y, 46, col, a * tr.a, { upright: true, bold: true, align: "left" });
    }
    let r1 = "", r2 = "", c2 = RED;
    if (R.done) { r1 = "8 STEPS · DONE"; r2 = "CODE = 173"; }
    else if (tr) { r1 = "Vin ≥ " + volts(tr.mv) + " ?"; if (tr.decided) { r2 = tr.keep ? "YES → bit 1" : "NO → bit 0"; c2 = tr.keep ? RED : INKF; } }
    txt(r1, px + 248, 860, 40, R.done ? BLUE : INK, a, { upright: true, bold: true });
    txt(r2, px + 248, 906, 44, c2, a, U);
    const pop = R.bits.map((v, i) => (v >= 2 && R.j >= 0 ? clamp((t - (S.tau !== t ? 0 : 0) - 0) * 0) : 0));
    boxes(px, a, R.bits, BLUE, winPop(t, R.bits), "SAR REGISTER|MSB → LSB", true, a);
  }
  const win = (t, a, b, e = 0.25) => seg(t, a, a + e) * (1 - seg(t, b, b + e));
  function render(S, a, t) { leftPanel(S, a, t); rightPanel(S, a, t); }
  function rings(t, K = 1) {
    const ring = (z, col, t0) => { const e = seg(t, t0, t0 + 0.5); if (e <= 0 || e >= 1) return; ctx.save(); ctx.globalAlpha = 0.8 * (1 - e) * (1 - e) * K; ctx.strokeStyle = col; ctx.lineWidth = 9 * (1 - e) + 2; ctx.shadowColor = col; ctx.shadowBlur = 24; rrect(z.x - 14 * ez(e), z.y - 14 * ez(e), z.w + 28 * ez(e), z.h + 28 * ez(e), 44 + 12 * e); ctx.stroke(); ctx.restore(); };
    ring(GEO.L, PURPLE, T.lc); ring(GEO.R, BLUE, T.rg); ring(GEO.R, BLUE, T.HLOCK - 0.1); ring(GEO.R, BLUE, DTb[7] + 0.25); ring(GEO.L, PURPLE, T.c173);
  }
  // ---- info panel
  function info(t, K = 1) {
    const Z = GEO.I, cx = Z.x + Z.w / 2, outro = 1;
    const aBase = (1 - seg(t, T.c173 - 0.15, T.c173 + 0.1));
    const aCode = seg(t, T.c173 + 0.05, T.c173 + 0.3) * (1 - seg(t, T.lg - 0.2, T.lg + 0.05)) * K;
    const aFin = seg(t, T.lg, T.lg + 0.3) * outro * K;
    const ab = clamp(aBase) * K;
    if (ab > 0.003) {
      txt("Vin = 1.736 V  ·  Vref = 2.56 V", cx, Z.y + 52, 48, "#14213D", ab, U);
      txt("256 levels  ·  1 LSB = 10 mV", cx, Z.y + 120, 44, "#14213D", ab, U);
    }
    if (aCode > 0.003) {
      const a = aCode;
      txt("173 × 10 mV = 1.73 V", cx, Z.y + 52, 56, RED, a, U);
      txt("Vin = 1.736 V → error < 1 LSB", cx, Z.y + 120, 44, "#14213D", a, U);
    }
    if (aFin > 0.003) {
      const a = aFin;
      const pz = 1 + 0.12 * Math.sin(Math.PI * clamp((t - (T.lge - 0.75)) / 0.5));     // small pulse on the word "eight"
      txt("256 − 1 = 255", cx - 250, Z.y + 52, 58, PURPLE, a, U); txt("steps, worst case", cx - 250, Z.y + 120, 40, "#14213D", a, U);
      ctx.save(); ctx.translate(cx + 250, Z.y + 52); ctx.scale(pz, pz); txt("log₂ 256 = 8", 0, 0, 58, BLUE, a, { upright: true, bold: true, noRec: true }); ctx.restore(); V.rec("log₂ 256 = 8", cx + 250, Z.y + 52, 330, 58); txt("steps, always", cx + 250, Z.y + 120, 40, "#14213D", a, U);
      ctx.save(); ctx.globalAlpha = a * 0.5; ctx.strokeStyle = "rgba(20,33,61,.4)"; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(cx, Z.y + 20); ctx.lineTo(cx, Z.y + 150); ctx.stroke(); ctx.restore();
    }
  }
  // ---- captions
  const KEY = { "255": PURPLE, "steps…": PURPLE, "8?": BLUE, "Left": PURPLE, "Right": BLUE, "173.": RED, "1.73": RED, "volts.": RED, "keep.": RED, "clear.": INKF, "Yes,": RED, "8": BLUE, "log₂": BLUE, "=": BLUE, "256": BLUE };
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
    words.forEach((wd) => { const col = KEY[wd] || KEY[wd.toLowerCase()] || INK; txt(wd, x, cy + 2 + dy, size, col, ta, { upright: true, bold: true, align: "left" }); x += tw(wd, size, U) + sp; });
  }
  function sweep(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    ["L", "R", "I"].forEach((n) => { const z = GEO[n]; ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip(); const g = ctx.createLinearGradient(x - 150, 0, x + 150, 0); g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(255,255,255,.5)"); g.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = g; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore(); });
    // rewind streak
    const r = seg(t, T.HR0, T.HR1 + 0.1);
    if (r > 0 && r < 1) { const x1 = 1200 - 1350 * ez(r); ctx.save(); const g = ctx.createLinearGradient(x1 - 200, 0, x1 + 200, 0); g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(176,38,255,.26)"); g.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = g; ctx.fillRect(0, 335, 1080, 815); ctx.restore(); }
  }
  V.run((t) => {
    window.__t = t;
    if (t >= DUR) t -= DUR;                                              // t = DUR is frame 0
    const x = seg(t, DUR - 0.15, DUR), tk = 1 - seg(t, DUR - 0.06, DUR);  // graphics: 150 ms cross-dissolve; all text: the old text fades out in the last 60 ms with nothing new on top; pills are not dissolved
    setMode("g"); render(stateAt(t), 1 - x, t); rings(t, 1 - x); if (x > 0.003) { render(stateAt(0), x, 0); rings(0, x); } sweep(t);
    setMode("t"); render(stateAt(t), tk, t); info(t, tk);
    setMode("all"); captions(t);
  });
})();
