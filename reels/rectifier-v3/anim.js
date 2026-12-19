// 3-PHASE RECTIFIER v3: one thyristor bridge, two loads. Split view (R-L | R-C at alpha = 60) at t = 0 and at the end; in between a single
// view walks through the bridge, the R-L load (alpha 0 -> 60 -> 75) and the R-C load (alpha 30). All curves come from the simulated tables.
(function () {
  const { T, AK, PC, GEO, CAP, CAPS, TAB } = window.__CFG;
  const V = CV({ title: "3-PHASE RECTIFIER", sub: "SAME BRIDGE · TWO LOADS", titleSize: 64, titleY: 292, subY: 348, subSize: 42,
    banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1490, sheen: [T.single[0], T.swap, T.single[1]] });
  const { RED, BLUE, PURPLE, BT, clamp, ez, seg, backOut, txt, tw, glow, dot, ctx, rrect } = V;
  const DUR = V.DUR;
  const INK = "rgba(20,33,61,.86)", INKF = "rgba(20,33,61,.62)", D2R = Math.PI / 180;
  const lerp = (a, b, k) => a + (b - a) * k;
  const win = (t, a, b, e = 0.25) => seg(t, a, a + e) * (1 - seg(t, b, b + e));
  // ---- state
  const sv = (t) => seg(t, T.single[0], T.single[0] + 0.45) * (1 - seg(t, T.single[1], T.single[1] + 0.45));   // 0 = split view, 1 = single view
  const lm = (t) => seg(t, T.swap, T.swap + 0.6);                                                               // single view: 0 = R-L, 1 = R-C
  const alphaS = (t) => { if (t <= AK[0][0] || t >= AK[AK.length - 1][0]) return 60; for (let k = 1; k < AK.length; k++) if (t <= AK[k][0]) return AK[k - 1][1] + (AK[k][1] - AK[k - 1][1]) * ez((t - AK[k - 1][0]) / (AK[k][0] - AK[k - 1][0])); return 60; };
  const alphaC = (t) => lerp(60, alphaS(t), sv(t));                                                              // the alpha the circuit shows
  const theta = (t) => (360 * t) / PC;                                                                           // supply angle (deg)
  const segOf = (th, al) => { const u = (((th - 30 - al) % 360) + 360) % 360; return 1 + Math.floor(u / 60); };
  // table lookup with alpha interpolation; j = 0..359 (deg)
  function curve(load, al, key) {
    const a0 = Math.max(0, Math.min(TAB.AMAX, Math.floor(al))), a1 = Math.min(TAB.AMAX, a0 + 1), f = al - a0, A = TAB[load][a0][key], B = TAB[load][a1][key];
    return A.map((x, j) => lerp(x, B[j], f));
  }
  const vdc = (load, al) => { const a0 = Math.max(0, Math.min(TAB.AMAX, Math.floor(al))), a1 = Math.min(TAB.AMAX, a0 + 1); return lerp(TAB.VDC[load][a0], TAB.VDC[load][a1], al - a0); };
  // ---- plots: 2 supply cycles (720 deg) across [x0, x1]
  const VLO = -0.45, VHI = 1.12;
  function path(arr, x0, x1, yOf) { const pts = []; for (let d = 0; d <= 720; d += 1) pts.push([x0 + ((x1 - x0) * d) / 720, yOf(arr[d % 360], d)]); return pts; }
  function stroke(pts, col, w, a, blur = 0) { if (a <= 0.003) return; ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = w; ctx.lineJoin = "round"; ctx.lineCap = "round"; if (blur) { ctx.shadowColor = col; ctx.shadowBlur = blur; } ctx.beginPath(); pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke(); ctx.restore(); }
  function hline(x0, x1, y, col, a, w = 2, dash) { ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = w; if (dash) ctx.setLineDash(dash); ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke(); ctx.restore(); }
  function cursor(t, x0, x1, yTop, yBot, a) {
    const d = theta(t) % 720, x = x0 + ((x1 - x0) * d) / 720, e = Math.min(d, 720 - d), fa = a * clamp(e / 25);
    if (fa <= 0.01) return; ctx.save(); ctx.globalAlpha = fa * 0.35; ctx.strokeStyle = PURPLE; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(x, yTop); ctx.lineTo(x, yBot); ctx.stroke(); ctx.restore();
    return { x, d, fa };
  }
  function vPlot(t, v, x0, x1, top, bot, a, o = {}) {
    const yOf = (y) => bot - ((y - VLO) / (VHI - VLO)) * (bot - top);
    hline(x0, x1, yOf(0), "#14213D", 0.28 * a, 2);
    if (o.lines > 0.01) for (let k = 1; k <= 6; k++) stroke(path(Array.from({ length: 360 }, (_, j) => Math.cos((j - 60 * k) * D2R)), x0, x1, yOf), PURPLE, 2, 0.28 * o.lines * a);
    if (o.peak > 0.01) { hline(x0, x1, yOf(1), PURPLE, 0.7 * o.peak * a, 2, [10, 8]); stxt("V_{pk}", x0 + 70, yOf(1) - 26, 32, PURPLE, o.peak * a, { align: "left", bold: true }); }
    const pts = path(v, x0, x1, yOf);
    if (o.neg > 0.01) {           // the parts of v_o below zero, tinted
      ctx.save(); ctx.globalAlpha = 0.42 * o.neg * a; ctx.fillStyle = RED; ctx.beginPath(); ctx.moveTo(x0, yOf(0)); pts.forEach(([x, y]) => ctx.lineTo(x, Math.max(y, yOf(0)))); ctx.lineTo(x1, yOf(0)); ctx.closePath(); ctx.fill(); ctx.restore();
    }
    if (o.dc > 0.01) hline(x0, x1, yOf(o.dcv), PURPLE, 0.85 * o.dc * a, 3, [14, 10]);
    stroke(pts, RED, 5, a, o.glow ? 18 * o.glow : 0);
    const c = cursor(t, x0, x1, top, bot, a); if (c) dot(c.x, yOf(v[Math.floor(c.d) % 360]), 9, RED, c.fa, 14);
  }
  function iPlot(t, i, x0, x1, top, bot, scale, a, o = {}) {
    const yOf = (y) => bot - (y / scale) * (bot - top);
    hline(x0, x1, bot, "#14213D", 0.28 * a, 2);
    const pts = path(i, x0, x1, yOf);
    stroke(pts, BLUE, 5, a, o.glow ? 18 * o.glow : 0);
    const c = cursor(t, x0, x1, top, bot, a); if (c) dot(c.x, yOf(i[Math.floor(c.d) % 360]), 9, BLUE, c.fa, 14);
  }
  const fmt = (x) => x.toFixed(2);
  // text with subscripts: "V_{dc} = 0.48 V_{pk}" -> base runs and subscript runs (0.62 size, lowered); align left / right / center
  function stxt(str, x, y, size, color, a, o = {}) {
    if (a <= 0.002) return;
    const runs = []; str.replace(/([^_]+)|_\{([^}]*)\}/g, (m0, b, sb) => { if (b) runs.push([b, 0]); else runs.push([sb, 1]); return ""; });
    const fo = (r) => ({ bold: o.bold, upright: r[1] ? true : o.upright }), sz = (r) => (r[1] ? size * 0.62 : size);
    const W = runs.reduce((w, r) => w + tw(r[0], sz(r), fo(r)), 0);
    let xx = o.align === "left" ? x : o.align === "right" ? x - W : x - W / 2;
    runs.forEach((r) => { txt(r[0], xx, y + (r[1] ? size * 0.3 : 0), sz(r), color, a, Object.assign(fo(r), { align: "left", noRec: true })); xx += tw(r[0], sz(r), fo(r)); });
    V.rec(str, xx - W / 2, y, W, size * 1.2);
  }
  // ================= circuit
  const TOPR = 480, BOTR = 680, LEG = [440, 580, 720], UY = 530, LY = 630, WYS = [565, 580, 595], SRC = [520, 590, 660], SX = 190;
  const DEV = { 1: [0, UY], 3: [1, UY], 5: [2, UY], 4: [0, LY], 6: [1, LY], 2: [2, LY] };    // thyristor -> [leg, y]
  function seg2(x0, y0, x1, y1, col, a, w = 4) { ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = w; ctx.lineCap = "round"; ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); ctx.restore(); }
  function hopLine(x0, x1, y, hops, col, a, w) {   // horizontal wire that jumps over the legs it crosses
    ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = w; ctx.lineCap = "round"; ctx.beginPath(); ctx.moveTo(x0, y);
    for (const hx of hops) { ctx.lineTo(hx - 11, y); ctx.arc(hx, y, 11, Math.PI, 0, false); }
    ctx.lineTo(x1, y); ctx.stroke(); ctx.restore();
  }
  function thy(k, on, flash) {
    const [l, y] = DEV[k], x = LEG[l], col = on ? RED : "#14213D", a = on ? 1 : 0.78;
    ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = on ? "rgba(255,0,68,.22)" : "rgba(255,255,255,.6)"; ctx.strokeStyle = col; ctx.lineWidth = 4; ctx.lineJoin = "round";
    if (on) { ctx.shadowColor = RED; ctx.shadowBlur = 16; }
    ctx.beginPath(); ctx.moveTo(x - 17, y + 14); ctx.lineTo(x + 17, y + 14); ctx.lineTo(x, y - 14); ctx.closePath(); ctx.fill(); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(x - 19, y - 14); ctx.lineTo(x + 19, y - 14); ctx.stroke();
    ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(x + 6, y - 6); ctx.lineTo(x + 22, y + 6); ctx.stroke();      // gate
    ctx.restore();
    if (flash > 0.01) { ctx.save(); ctx.globalAlpha = flash; ctx.strokeStyle = PURPLE; ctx.lineWidth = 4; ctx.shadowColor = PURPLE; ctx.shadowBlur = 16; ctx.beginPath(); ctx.arc(x, y, 26 + 10 * (1 - flash), 0, 2 * Math.PI); ctx.stroke(); ctx.restore(); }
    txt("T" + k, x + 36, y, 32, on ? RED : INKF, 1, { upright: true, bold: on, align: "left" });
  }
  function resistorV(x, y0, y1, col, a) { const n = 6, h = (y1 - y0) / n, pts = [[x, y0]]; for (let k = 0; k < n; k++) pts.push([x + (k % 2 ? -14 : 14), y0 + h * (k + 0.5)]); pts.push([x, y1]); stroke(pts, col, 4, a); }
  function inductorV(x, y0, y1, col, a, g = 0) { const n = 4, h = (y1 - y0) / n; ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = 4; if (g) { ctx.shadowColor = PURPLE; ctx.shadowBlur = 20 * g; } ctx.beginPath(); for (let k = 0; k < n; k++) ctx.arc(x, y0 + h * (k + 0.5), h / 2, -Math.PI / 2, Math.PI / 2, false); ctx.stroke(); ctx.restore(); }
  function capV(x, yc, col, a, g = 0) { ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = 5; if (g) { ctx.shadowColor = BLUE; ctx.shadowBlur = 20 * g; } ctx.beginPath(); ctx.moveTo(x - 24, yc - 8); ctx.lineTo(x + 24, yc - 8); ctx.moveTo(x - 24, yc + 8); ctx.lineTo(x + 24, yc + 8); ctx.stroke(); ctx.restore(); }
  function circuit(t) {
    const s = sv(t), m = lm(t), al = alphaC(t), th = theta(t), k = segOf(th, al), on = { [k]: 1, [k === 1 ? 6 : k - 1]: 1 };
    txt("3-PHASE SOURCE", 92, 428, 32, INKF, 1, { upright: true, bold: true, align: "left" });
    txt("DC LOAD", 990, 428, 32, INKF, 1, { upright: true, bold: true, align: "right" });
    txt("α = " + Math.round(al) + "°", 600, 428, 38, PURPLE, 1, { upright: true, bold: true });
    // phase of each conducting device: upper T1 T3 T5 -> a b c, lower T4 T6 T2 -> a b c
    const PH = { 1: 0, 3: 1, 5: 2, 4: 0, 6: 1, 2: 2 }, upOn = [1, 3, 5].find((d) => on[d]), loOn = [4, 6, 2].find((d) => on[d]);
    const wc = (p) => (PH[upOn] === p ? RED : PH[loOn] === p ? BLUE : "#14213D"), wa = (p) => (PH[upOn] === p || PH[loOn] === p ? 0.95 : 0.55);
    // sources
    ["a", "b", "c"].forEach((nm, p) => {
      const y = SRC[p]; ctx.save(); ctx.globalAlpha = 0.85; ctx.strokeStyle = "#14213D"; ctx.lineWidth = 4; ctx.fillStyle = "rgba(255,255,255,.7)"; ctx.beginPath(); ctx.arc(SX, y, 24, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
      ctx.beginPath(); for (let j = 0; j <= 24; j++) { const xx = SX - 13 + (26 * j) / 24, yy = y - 8 * Math.sin((2 * Math.PI * j) / 24); j ? ctx.lineTo(xx, yy) : ctx.moveTo(xx, yy); } ctx.lineWidth = 3; ctx.stroke(); ctx.restore();
      txt(nm, SX - 50, y, 34, INK, 1, { align: "right" });
    });
    // phase wires (a: jog at 300, b: jog at 320, c: jog at 340), b and c hop over the legs they cross
    seg2(SX + 24, SRC[0], 300, SRC[0], wc(0), wa(0)); seg2(300, SRC[0], 300, WYS[0], wc(0), wa(0)); seg2(300, WYS[0], LEG[0], WYS[0], wc(0), wa(0));
    seg2(SX + 24, SRC[1], 320, SRC[1], wc(1), wa(1)); seg2(320, SRC[1], 320, WYS[1], wc(1), wa(1)); hopLine(320, LEG[1], WYS[1], [LEG[0]], wc(1), wa(1), 4);
    seg2(SX + 24, SRC[2], 340, SRC[2], wc(2), wa(2)); seg2(340, SRC[2], 340, WYS[2], wc(2), wa(2)); hopLine(340, LEG[2], WYS[2], [LEG[0], LEG[1]], wc(2), wa(2), 4);
    // legs and rails
    LEG.forEach((x, l) => { seg2(x, TOPR, x, UY - 14, "#14213D", 0.75); seg2(x, UY + 14, x, LY - 14, "#14213D", 0.75); seg2(x, LY + 14, x, BOTR, "#14213D", 0.75); dot(x, WYS[l], 6, "#14213D", 0.85); dot(x, TOPR, 6, "#14213D", 0.85); dot(x, BOTR, 6, "#14213D", 0.85); });
    const xr = lerp(905, 940, m * s);
    seg2(LEG[0], TOPR, xr, TOPR, RED, 0.8); seg2(LEG[0], BOTR, xr, BOTR, BLUE, 0.8);
    txt("+", LEG[0] - 28, TOPR, 34, RED, 1, { upright: true, bold: true }); txt("−", LEG[0] - 28, BOTR, 34, BLUE, 1, { upright: true, bold: true });
    // gate flashes: T_k fires at 30 + 60 (k - 1) + alpha
    for (let d = 1; d <= 6; d++) { const f = 30 + 60 * (d - 1) + al, dt = ((((th - f) % 360) + 360) % 360) / 360 * PC; thy(d, !!on[d], dt < 0.35 ? 1 - dt / 0.35 : 0); }
    // load: split view -> a box naming both loads; single view -> R-L, then R-C
    const sa = 1 - s;
    if (sa > 0.01) {
      ctx.save(); ctx.globalAlpha = sa; ctx.fillStyle = "rgba(255,255,255,.75)"; ctx.strokeStyle = PURPLE; ctx.lineWidth = 3; rrect(845, 530, 130, 100, 22); ctx.fill(); ctx.stroke(); ctx.restore();
      seg2(905, TOPR, 905, 530, "#14213D", 0.75 * sa); seg2(905, 630, 905, BOTR, "#14213D", 0.75 * sa);
      txt("R–L", 910, 562, 32, PURPLE, sa, { upright: true, bold: true }); txt("R–C", 910, 600, 32, BT, sa, { upright: true, bold: true });
    }
    if (s > 0.01) {
      const gL = win(t, T.ind, T.ind + 1.6, 0.25), gC = win(t, T.swap + 0.4, T.swap + 2.2, 0.25), aL = s * (1 - m), aC = s * m;
      if (aL > 0.01) { seg2(905, TOPR, 905, 505, "#14213D", 0.8 * aL); resistorV(905, 505, 570, "#14213D", 0.85 * aL); seg2(905, 570, 905, 585, "#14213D", 0.8 * aL); inductorV(905, 585, 660, PURPLE, aL, gL); seg2(905, 660, 905, BOTR, "#14213D", 0.8 * aL);
        txt("R", 872, 538, 34, INK, aL, { align: "right" }); txt("L", 872, 622, 34, PURPLE, aL, { align: "right", bold: true }); }
      if (aC > 0.01) { seg2(875, TOPR, 875, 540, "#14213D", 0.8 * aC); resistorV(875, 540, 620, "#14213D", 0.85 * aC); seg2(875, 620, 875, BOTR, "#14213D", 0.8 * aC);
        seg2(940, TOPR, 940, 572, "#14213D", 0.8 * aC); capV(940, 580, BT, aC, gC); seg2(940, 588, 940, BOTR, "#14213D", 0.8 * aC); dot(875, TOPR, 6, "#14213D", aC); dot(875, BOTR, 6, "#14213D", aC);
        txt("R", 845, 580, 34, INK, aC, { align: "right" }); txt("C", 978, 580, 34, BT, aC, { align: "left", bold: true }); }
    }
  }
  // ================= waveform panels
  function plots(t) {
    const s = sv(t), m = lm(t), al = alphaS(t), Vp = GEO.v, Ip = GEO.i;
    const vt = Vp.y + 92, vb = Vp.y + Vp.h - 22, it = Ip.y + 86, ib = Ip.y + Ip.h - 26;
    // split view: R-L left, R-C right, both at alpha 60
    const sa = 1 - s;
    if (sa > 0.01) {
      const L0 = 100, L1 = 520, R0 = 580, R1 = 1000, gI = win(t, T.tagL, DUR - 0.9, 0.3), gV = win(t, T.tagC, DUR - 0.9, 0.3);
      ctx.save(); ctx.globalAlpha = 0.25 * sa; ctx.strokeStyle = "#14213D"; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(550, Vp.y + 24); ctx.lineTo(550, Vp.y + Vp.h - 24); ctx.moveTo(550, Ip.y + 24); ctx.lineTo(550, Ip.y + Ip.h - 24); ctx.stroke(); ctx.restore();
      txt("R–L", 96, Vp.y + 46, 36, PURPLE, sa, { upright: true, bold: true, align: "left" }); stxt("V_{dc} = " + fmt(TAB.VDC.RL[60]), 524, Vp.y + 46, 34, INK, sa, { upright: true, align: "right" });
      txt("R–C", 576, Vp.y + 46, 36, BT, sa, { upright: true, bold: true, align: "left" }); stxt("V_{dc} = " + fmt(TAB.VDC.RC[60]), 984, Vp.y + 46, 34, INK, sa, { upright: true, align: "right" });
      vPlot(t, TAB.RL[60].v, L0, L1, vt, vb, sa, { neg: 0 }); vPlot(t, TAB.RC[60].v, R0, R1, vt, vb, sa, { glow: gV });
      stxt("smooth i_{o}", 96, Ip.y + 44, 34, BT, sa, { upright: true, bold: true, align: "left" }); stxt("i_{o} in spikes", 576, Ip.y + 44, 34, BT, sa, { upright: true, bold: true, align: "left" });
      stxt("flat v_{o}", 984, Vp.y + Vp.h - 46, 32, RED, sa * gV, { upright: true, bold: true, align: "right" });
      iPlot(t, TAB.RL[60].i, L0, L1, it, ib, TAB.IMAX.RL * 1.05, sa, { glow: gI }); iPlot(t, TAB.RC[60].i, R0, R1, it, ib, TAB.IMAX.RC * 1.02, sa);
    }
    if (s <= 0.01) return;
    // single view
    const X0 = 110, X1 = 990;
    const vRL = curve("RL", al, "v"), vRC = curve("RC", al, "v"), v = vRL.map((x, j) => lerp(x, vRC[j], m));
    const iRL = curve("RL", al, "i").map((x) => x / (TAB.IMAX.RL * 1.05)), iRC = curve("RC", al, "i").map((x) => x / (TAB.IMAX.RC * 1.02)), i = iRL.map((x, j) => lerp(x, iRC[j], m));
    const dcA = seg(t, T.avg, T.avg + 0.4), dcv = lerp(vdc("RL", al), vdc("RC", al), m);
    stxt("v_{o}", 96, Vp.y + 46, 40, RED, s, { bold: true, align: "left" });
    stxt("V_{dc} = " + fmt(dcv) + " V_{pk}", 984, Vp.y + 46, 36, PURPLE, s * dcA, { upright: true, bold: true, align: "right" });
    vPlot(t, v, X0, X1, vt, vb, s, { lines: win(t, T.highest, T.avg, 0.4) * (1 - m) + m * win(t, T.peak, T.single[1] - 0.4, 0.4), dc: dcA, dcv, neg: seg(t, T.neg, T.neg + 0.4) * (1 - m), peak: m * win(t, T.peak, T.single[1] - 0.4, 0.4), glow: m * win(t, T.flat, T.flat + 1.6, 0.25) });
    // firing marks under the curve while the voice says "one every sixty degrees" (alpha = 0 then)
    const fm = win(t, T.every, T.ind - 0.2, 0.3) * s;
    if (fm > 0.01) for (let d = 0; d < 12; d++) { const ang = 30 + 60 * d + al, x = X0 + ((X1 - X0) * ang) / 720; if (ang > 720) continue; seg2(x, vb - 6, x, vb - 42, PURPLE, 0.8 * fm, 3); txt("T" + (1 + (d % 6)), x, vb - 66, 32, PURPLE, fm, { upright: true, bold: true }); }
    stxt("i_{o}", 96, Ip.y + 44, 40, BT, s, { bold: true, align: "left" });
    txt("keeps flowing", 984, Ip.y + 44, 34, BT, s * win(t, T.flow, T.swap, 0.3), { upright: true, bold: true, align: "right" });
    txt("sharp spikes", 984, Ip.y + 44, 34, BT, s * win(t, T.spikes, T.single[1] - 0.3, 0.3), { upright: true, bold: true, align: "right" });
    iPlot(t, i, X0, X1, it, ib, 1, s * lerp(0.4, 1, seg(t, T.smooth, T.smooth + 0.4)), { glow: Math.max(win(t, T.smooth, T.smooth + 1.6, 0.25), win(t, T.flow, T.flow + 1.4, 0.25)) * (1 - m) + m * win(t, T.spikes, T.spikes + 1.6, 0.25) });
  }
  // ---- captions (same pill as nodal-vs-mesh v6): one line, fitted inside the pill, key words in brand colour
  const KEY = { "inductor": PURPLE, "inductor.": PURPLE, "capacitor:": BT, "capacitor": BT, "current": BT, "current.": BT, "voltage": RED, "voltage.": RED, "voltage,": RED, "spikes.": BT, "zero,": RED, "α.": PURPLE, "smooth,": BT, "flat,": RED };
  const CS = 48, PADX = 44;
  function captions(t) {
    let k = -1; for (let j = 0; j < CAPS.length; j++) if (t >= CAPS[j][1] && t < CAPS[j][2] + 0.04) k = j;
    if (k < 0) return;
    const [s, a, b] = CAPS[k], nextGap = k + 1 < CAPS.length ? CAPS[k + 1][1] - b : 9;
    const pillIn = (k > 0 && a - CAPS[k - 1][2] < 0.6) ? 1 : seg(t, a, a + 0.12);
    const pillOut = nextGap < 0.6 ? 1 : 1 - seg(t, b - 0.04, b + 0.04);
    const pa = pillIn * pillOut, ta = seg(t, a, a + 0.1) * (nextGap < 0.6 ? 1 : pillOut), dy = 8 * (1 - ez(clamp((t - a) / 0.18)));
    const cx = CAP.x + CAP.w / 2, cy = CAP.y + CAP.h / 2;
    ctx.save(); ctx.globalAlpha = pa * 0.9; ctx.fillStyle = "rgba(255,255,255,.92)"; ctx.shadowColor = "rgba(20,33,61,.12)"; ctx.shadowBlur = 18; rrect(CAP.x, CAP.y, CAP.w, CAP.h, 40); ctx.fill(); ctx.restore();
    ctx.save(); ctx.globalAlpha = pa * 0.55; ctx.strokeStyle = RED; ctx.lineWidth = 3; rrect(CAP.x, CAP.y, CAP.w, CAP.h, 40); ctx.stroke(); ctx.restore();
    const words = s.split(" "); let size = CS, W;
    for (;;) { const sp = tw(" ", size, { bold: true }); W = words.reduce((w, x) => w + tw(x, size, { bold: true }), 0) + sp * (words.length - 1); if (W <= CAP.w - 2 * PADX || size <= 34) break; size -= 2; }
    const sp = tw(" ", size, { bold: true }); let x = cx - W / 2;
    words.forEach((wd) => { const col = KEY[wd.toLowerCase()] || INK; txt(wd, x, cy + 2 + dy, size, col, ta, { bold: true, align: "left" }); x += tw(wd, size, { bold: true }) + sp; });
  }
  V.run((t) => { circuit(t); plots(t); captions(t); });
})();
