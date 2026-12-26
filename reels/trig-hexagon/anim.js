// THE TRIG HEXAGON: 27 identities from one drawing. Vertices clockwise from the top-left: sin, cos, cot, csc, sec, tan; a 1 in the middle.
// 0-1.75 s hook: a swarm of the 27 identities (frame 1) is sucked into the one hexagon on the word "hexagon"; then the rules, one family at a time; the counter n / 27 counts every identity once.
(function () {
  const { T, GEO, CAP, CAPS, EV, CNT, IDS } = window.__CFG;
  const V = CV({ title: "27 IDENTITIES. ONE HEXAGON.", sub: "", titleSize: 50, titleY: 285, banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1482, sheen: [T.h2, T.u4, T.u9, T.u10] });
  const { RED, BLUE, PURPLE, clamp, ez, seg, lerp, backOut, txt, tw, ctx, rrect } = V;
  const DUR = V.DUR;
  const INK = "rgba(20,33,61,.92)", INKF = "rgba(20,33,61,.72)", LINE = "#14213D";
  const U = { upright: true, bold: true };
  const H = GEO.H, P0 = GEO.P;
  const CX = 540, CY = 698, R = 290;
  const ANG = [120, 60, 0, 300, 240, 180].map((d) => (d * Math.PI) / 180);
  const m6 = (i) => ((i % 6) + 6) % 6;
  const PT = (i, r = R) => { i = m6(i); return [CX + r * Math.cos(ANG[i]), CY - r * Math.sin(ANG[i])]; };
  const NM = ["sin", "cos", "cot", "csc", "sec", "tan"], SIDE = [BLUE, RED, RED, RED, BLUE, BLUE];
  const FAMC = { R: BLUE, Q: RED, P: PURPLE, T: RED };
  const win = (t, a, b, e = 0.18) => seg(t, a, a + e) * (1 - seg(t, b - e, b));
  // ---- swarm of the 27 identities
  const SW = IDS.map((d, n) => ({ ...d, rx: 190 + (150 * ((n * 7) % 27)) / 26, ry: 150 + (140 * ((n * 11) % 27)) / 26, ph: (2 * Math.PI * n) / 27 + 0.4, w: (n % 2 ? -1 : 1) * (2.6 + 0.7 * ((n * 5) % 4)) }));
  const S0 = 0.85, S1 = T.h2;                                     // suck-in window, ends on the word "hexagon"
  function swarm(t, a) {
    const e = ez(seg(t, S0, S1)); if (e >= 0.999 || a <= 0.003) return;
    ctx.save(); rrect(H.x, H.y, H.w, H.h, 44); ctx.clip();
    SW.forEach((s) => {
      const ang = s.ph + s.w * t + 3.2 * e * Math.sign(s.w), k = 1 - e, x = CX + s.rx * k * Math.cos(ang), y = CY + s.ry * k * Math.sin(ang);
      const sc = (1 + 0.12 * Math.sin(4 * t + s.ph)) * (1 - 0.6 * e), al = a * (1 - seg(e, 0.7, 1)), size = 44, w = tw(s.text, size, U) + 44;
      ctx.save(); ctx.translate(x, y); ctx.scale(sc, sc); ctx.globalAlpha = al; ctx.fillStyle = "rgba(255,255,255,.93)"; ctx.strokeStyle = FAMC[s.fam]; ctx.lineWidth = 4.5; ctx.shadowColor = FAMC[s.fam]; ctx.shadowBlur = 10;
      rrect(-w / 2, -36, w, 72, 36); ctx.fill(); ctx.stroke(); ctx.shadowBlur = 0; txt(s.text, 0, 3, size, INK, al, { upright: true, bold: true, align: "center", noRec: true }); ctx.restore();
    });
    ctx.restore();
  }
  function ghost27(t, a) {
    const e = ez(seg(t, S0, S1)), sl = 1 + 0.45 * (1 - backOut(clamp(t / 0.4))), al = a * 0.5 * (1 - e) * (1 - e);
    if (al <= 0.003) return;
    ctx.save(); rrect(H.x, H.y, H.w, H.h, 44); ctx.clip(); ctx.translate(CX, CY); ctx.scale(sl * (1 - 0.7 * e), sl * (1 - 0.7 * e));
    txt("27", 0, 0, 430, RED, al, { upright: true, bold: true, align: "center", noRec: true }); ctx.restore();
  }
  // ---- the hexagon
  function hexagon(t, a, hexA) {
    const ha = a * hexA;
    ctx.save(); ctx.globalAlpha = ha;
    ctx.beginPath(); for (let i = 0; i < 6; i++) { const [x, y] = PT(i); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); } ctx.closePath();
    ctx.fillStyle = "rgba(255,255,255,.55)"; ctx.fill(); ctx.strokeStyle = LINE; ctx.lineWidth = 7; ctx.lineJoin = "round"; ctx.shadowColor = "rgba(176,38,255,.55)"; ctx.shadowBlur = 20; ctx.stroke(); ctx.restore();
    // spokes (drawn out from the 1 after the snap), marching dashes
    const per1 = DUR / Math.round(DUR / 1);
    for (let i = 0; i < 6; i++) {
      const p = ez(seg(t, T.h2 + 0.1 + 0.12 * i, T.h2 + 0.55 + 0.12 * i)), [x, y] = PT(i); if (p <= 0) continue;
      ctx.save(); ctx.globalAlpha = a * 0.55 * Math.max(p, 0); ctx.strokeStyle = SIDE[i]; ctx.lineWidth = 3.5; ctx.setLineDash([10, 12]); ctx.lineDashOffset = -22 * ((t % per1) / per1);
      ctx.beginPath(); ctx.moveTo(CX, CY); ctx.lineTo(lerp(CX, x, p), lerp(CY, y, p)); ctx.stroke(); ctx.restore();
    }
    // a light dot travelling round the outline
    const per3 = DUR / Math.round(DUR / 3), s = 6 * ((t % per3) / per3), i0 = Math.floor(s) % 6, f = s - Math.floor(s), A = PT(i0), B = PT(i0 + 1);
    ctx.save(); ctx.globalAlpha = ha; ctx.fillStyle = PURPLE; ctx.shadowColor = PURPLE; ctx.shadowBlur = 24; ctx.beginPath(); ctx.arc(lerp(A[0], B[0], f), lerp(A[1], B[1], f), 11, 0, 7); ctx.fill(); ctx.restore();
    for (let i = 0; i < 6; i++) { const [x, y] = PT(i); ctx.save(); ctx.globalAlpha = ha; ctx.fillStyle = LINE; ctx.beginPath(); ctx.arc(x, y, 12, 0, 7); ctx.fill(); ctx.restore(); }
    for (let i = 0; i < 6; i++) {
      const [x, y] = PT(i, R + (i === 2 || i === 5 ? 92 : 64)), q = seg(t, T.h2 + 0.1 + 0.12 * i, T.h2 + 0.4 + 0.12 * i), sc = 0.4 + 0.6 * backOut(q);
      ctx.save(); ctx.translate(x, y); ctx.scale(sc, sc); txt(NM[i], 0, 0, 58, SIDE[i], a * q, { upright: true, bold: true, align: "center", noRec: true }); ctx.restore(); V.rec(NM[i], x, y, tw(NM[i], 58, U), 58);
    }
  }
  function centre(t, a, hexA) {
    const ha = a * hexA;
    // centre 1
    const pu = 1 + 0.16 * Math.sin(Math.PI * clamp((t - T.u1) / 0.5)) + 0.1 * Math.sin(Math.PI * clamp((t - T.h2) / 0.4));
    ctx.save(); ctx.translate(CX, CY); ctx.scale(pu, pu); ctx.globalAlpha = ha; ctx.fillStyle = "rgba(255,255,255,.97)"; ctx.strokeStyle = LINE; ctx.lineWidth = 6; ctx.shadowColor = "rgba(176,38,255,.5)"; ctx.shadowBlur = 20; ctx.beginPath(); ctx.arc(0, 0, 54, 0, 7); ctx.fill(); ctx.stroke(); ctx.shadowBlur = 0;
    txt("1", 0, 4, 70, LINE, ha, { upright: true, bold: true, align: "center", noRec: true }); ctx.restore(); V.rec("1", CX, CY, 40, 70);
    const rp = (t % 1), rpa = a * 0.4 * seg(t, T.h2 + 0.6, T.h2 + 0.9) * (1 - rp) * (1 - seg(t, DUR - 0.8, DUR - 0.5));
    if (rpa > 0.003 && t > T.h2 + 0.6) { ctx.save(); ctx.globalAlpha = rpa; ctx.strokeStyle = PURPLE; ctx.lineWidth = 6; ctx.beginPath(); ctx.arc(CX, CY, 62 + 120 * rp, 0, 7); ctx.stroke(); ctx.restore(); }
    // snap ring
    const e = seg(t, T.h2, T.h2 + 0.55);
    if (e > 0 && e < 1) { ctx.save(); ctx.globalAlpha = 0.85 * (1 - e) * (1 - e); ctx.strokeStyle = PURPLE; ctx.lineWidth = 10 * (1 - e) + 2; ctx.shadowColor = PURPLE; ctx.shadowBlur = 26; ctx.beginPath(); ctx.arc(CX, CY, 70 + 330 * ez(e), 0, 7); ctx.stroke(); ctx.restore(); }
  }
  // ---- highlights
  function halo(i, col, al) { const [x, y] = PT(i); ctx.save(); ctx.globalAlpha = al; ctx.strokeStyle = col; ctx.lineWidth = 7; ctx.shadowColor = col; ctx.shadowBlur = 20; ctx.beginPath(); ctx.arc(x, y, 27, 0, 7); ctx.stroke(); ctx.restore(); }
  function poly(pts, col, al, prog = 1, wd = 10) {
    ctx.save(); ctx.globalAlpha = al; ctx.strokeStyle = col; ctx.lineWidth = wd; ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.shadowColor = col; ctx.shadowBlur = 22; ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]);
    const L = []; let tot = 0; for (let k = 1; k < pts.length; k++) { const d = Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]); L.push(d); tot += d; }
    let rem = prog * tot; for (let k = 1; k < pts.length && rem > 0; k++) { const f = Math.min(1, rem / L[k - 1]); ctx.lineTo(lerp(pts[k - 1][0], pts[k][0], f), lerp(pts[k - 1][1], pts[k][1], f)); rem -= L[k - 1]; }
    ctx.stroke(); ctx.restore();
  }
  function highlights(t, a) {
    // opposite corners (blue diameters)
    const fr = 1 - seg(t, T.u3 - 0.1, T.u3 + 0.1);
    EV.recip.forEach((ev) => { const p = ez(seg(t, ev.t, ev.t + 0.4)); if (p > 0 && fr > 0) { poly([PT(ev.i), PT(ev.i + 3)], BLUE, a * fr, p, 10); halo(ev.i, BLUE, a * fr * p); halo(ev.i + 3, BLUE, a * fr * seg(t, ev.t + 0.25, ev.t + 0.4)); } });
    // quotients: corner i, then the next one (numerator) and the one after (denominator), in either direction
    EV.q.forEach((ev, k) => {
      const t0 = k === 0 ? T.u3 + 0.4 : ev.t, t1 = k === 0 ? EV.q[1].t - 0.05 : ev.t + ev.hold, dr = k === 0 ? 1.1 : k === 1 ? 0.5 : 0.17;
      const al = seg(t, t0, t0 + 0.06) * (1 - seg(t, t1 - 0.1, t1)); if (al <= 0.003) return;
      const pts = [PT(ev.i), PT(ev.i + ev.d), PT(ev.i + 2 * ev.d)], pr = ez(seg(t, t0, t0 + dr));
      poly(pts, RED, a * al, pr, 10); halo(ev.i, RED, a * al); halo(ev.i + ev.d, RED, a * al * seg(pr, 0.3, 0.5)); halo(ev.i + 2 * ev.d, RED, a * al * seg(pr, 0.85, 1));
    });
    // products: a corner and its two neighbours (purple)
    EV.p.forEach((ev, k) => {
      const t0 = k === 0 ? T.u6 + 0.5 : ev.t, t1 = k === 0 ? T.u8 - 0.1 : ev.t + ev.hold, dr = k === 0 ? 1.0 : 0.2;
      const al = seg(t, t0, t0 + 0.06) * (1 - seg(t, t1 - 0.1, t1)); if (al <= 0.003) return;
      const pr = ez(seg(t, t0, t0 + dr));
      poly([PT(ev.i - 1), PT(ev.i), PT(ev.i + 1)], PURPLE, a * al, pr, 10); halo(ev.i, PURPLE, a * al); halo(ev.i - 1, PURPLE, a * al * pr); halo(ev.i + 1, PURPLE, a * al * pr);
    });
    // triangles: shaded, one after the other
    const TRI = [[0, 1, RED], [5, 4, BLUE], [2, 3, PURPLE]];
    EV.tri.forEach((ev, k) => {
      const p = ez(seg(t, ev.t, ev.t + 0.5)); if (p <= 0) return; const [i, j, col] = TRI[k], pts = [[CX, CY], PT(i), PT(j)];
      ctx.save(); ctx.globalAlpha = a * 0.26 * p; ctx.fillStyle = col; ctx.beginPath(); pts.forEach(([x, y], q) => (q ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath(); ctx.fill(); ctx.restore();
      poly([pts[0], pts[1], pts[2], pts[0]], col, a * p, p, 9); halo(i, col, a * p); halo(j, col, a * p);
    });
  }
  // ---- lower panel: heading, sub or formula lines, counter n / 27
  const FL = { recip: ["sin θ · csc θ = 1", "cos θ · sec θ = 1", "tan θ · cot θ = 1"], q: ["tan θ = sin θ / cos θ", "tan θ = sec θ / csc θ"], p: ["sin θ = tan θ · cos θ"], tri: ["sin² θ + cos² θ = 1", "tan² θ + 1 = sec² θ", "1 + cot² θ = csc² θ"] };
  const TRIC = [RED, BLUE, PURPLE];
  function head(t, a, s, col, t0, t1, size = 44, e = 0.14) {
    const al = win(t, t0, t1, e) * a; if (al <= 0.003) return; const dy = 8 * (1 - ez(clamp((t - t0) / 0.2)));
    txt(s, P0.x + 52, P0.y + 62 + dy, size, col, al, { upright: true, bold: true, align: "left" });
  }
  function line(t, a, s, col, t0, t1, row, size = 50) {
    const al = win(t, t0, t1, 0.12) * a; if (al <= 0.003) return; const dy = 10 * (1 - ez(clamp((t - t0) / 0.2)));
    txt(s, P0.x + 52, P0.y + 134 + 60 * row + dy, size, col, al, { upright: true, bold: true, align: "left" });
  }
  function lower(t, a) {
    const e = 0.08, end = DUR - 0.8, last = EV.q[1].t;
    // idle
    head(t, a, "ONE HEXAGON", PURPLE, -1, T.u2 - 0.05, 56); line(t, a, "6 functions around a 1", INK, -1, T.u2 - 0.05, 0, 46);
    // opposite corners
    head(t, a, "OPPOSITE CORNERS", BLUE, T.u2 - 0.05, T.u3 - 0.05); EV.recip.forEach((ev, k) => line(t, a, FL.recip[k], BLUE, ev.t, T.u3 - 0.05, k));
    // quotients
    head(t, a, "NEXT ÷ THE ONE AFTER", RED, T.u3 - 0.05, T.u5 - 0.05); line(t, a, "corner = next ÷ after", INK, T.u3 - 0.05, EV.q[0].t, 0, 46);
    line(t, a, FL.q[0], RED, EV.q[0].t, T.u5 - 0.05, 0); line(t, a, FL.q[1], RED, EV.q[1].t, T.u5 - 0.05, 1);
    head(t, a, "BOTH DIRECTIONS", RED, T.u5 - 0.05, T.u6 - 0.05); line(t, a, "all 12 quotients", INK, T.u5 - 0.05, T.u6 - 0.05, 0, 46);
    // products
    head(t, a, "PRODUCT OF NEIGHBORS", PURPLE, T.u6 - 0.05, T.u9 - 0.05); line(t, a, "corner = left × right", INK, T.u6 - 0.05, EV.p[0].t, 0, 46); line(t, a, FL.p[0], PURPLE, EV.p[0].t, T.u9 - 0.05, 0);
    // triangles
    head(t, a, "SQUARED TRIANGLES", RED, T.u9 - 0.05, T.u10 - 0.1); EV.tri.forEach((ev, k) => line(t, a, FL.tri[k], TRIC[k], ev.t, T.u10 - 0.1, k));
    // final
    const fa = win(t, T.u10 - 0.1, end + 0.3, 0.2) * a;
    if (fa > 0.003) { txt("27 IDENTITIES", P0.x + 52, P0.y + 100, 62, BLUE, fa, { upright: true, bold: true, align: "left" }); txt("ONE DRAWING", P0.x + 52, P0.y + 190, 62, PURPLE, fa, { upright: true, bold: true, align: "left" }); }
    // counter n / 27
    let n = 0, tl = -9; CNT.forEach((c) => { if (t >= c) { n++; tl = c; } });
    const p = clamp((t - tl) / 0.3), sc = 1 + 0.2 * Math.sin(Math.PI * p) * (tl > -9 ? 1 : 0), size = 54, ns = String(n) + " / 27", w = tw(ns, size, U), rx = P0.x + P0.w - 52;
    ctx.save(); ctx.translate(rx - w / 2, P0.y + 62); ctx.scale(sc, sc); txt(ns, 0, 0, size, n === 27 ? RED : INK, a, { upright: true, bold: true, align: "center", noRec: true }); ctx.restore(); V.rec(ns, rx - w / 2, P0.y + 62, w, size);
  }
  function render(t, a) {
    const hexA = 0.2 + 0.8 * ez(seg(t, S0, S1));
    ghost27(t, a); hexagon(t, a, hexA); highlights(t, a); centre(t, a, hexA); swarm(t, a); lower(t, a);
  }
  // ---- captions
  const KEY = { "27": RED, identities: RED, hexagon: PURPLE, one: BLUE, drawing: PURPLE, multiply: BLUE, tangent: BLUE, sine: RED, product: PURPLE, times: PURPLE, over: RED, squared: RED, corners: BLUE };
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
    ["H", "P"].forEach((n) => { const z = GEO[n]; ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip(); const g = ctx.createLinearGradient(x - 150, 0, x + 150, 0); g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(255,255,255,.5)"); g.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = g; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore(); });
  }
  V.run((t) => {
    window.__t = t;
    const tf = seg(t, DUR - 0.8, DUR - 0.5), ff = seg(t, DUR - 0.5, DUR - 0.15);
    render(t, 1 - tf);
    if (ff > 0.003) render(0, ff);
    sweep(t); captions(t);
  });
})();
