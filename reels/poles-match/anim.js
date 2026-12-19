// Timeline for "MATCH THE POLES": canvas drawn from the time alone (hf-seek protocol), GSAP only for the drifting light and the glass sheen.
(function () {
  const { DUR, T, GEO, POLES, SHUFFLE, COL, BT } = window.__CFG;
  const RED = COL.red, BLUE = COL.blue, PURPLE = COL.purple, INK = COL.ink;
  const SETCOL = { A: RED, B: BLUE, C: PURPLE }, SETTXT = { A: RED, B: BT, C: PURPLE };
  const TWO_PI = 2 * Math.PI;
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const ez = (x) => (1 - Math.cos(Math.PI * clamp(x))) / 2;
  const seg = (t, a, b) => ez((t - a) / (b - a));
  const lerp = (a, b, f) => a + (b - a) * f;
  const backOut = (x, s = 1.9) => { x = clamp(x); const c = s + 1; return 1 + c * Math.pow(x - 1, 3) + s * Math.pow(x - 1, 2); };
  const hexA = (hex, al) => "rgba(" + [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16)).join(",") + "," + al + ")";

  // ================================================================ GSAP: the drifting light and the glass sheen (whole cycles in the loop)
  const tl = gsap.timeline({ paused: true });
  const ft = (sel, from, to, at) => tl.fromTo(sel, from, Object.assign({ immediateRender: false }, to), at);
  for (const [id, dx, dy, ds, P] of [["#o1", 190, 140, 1.14, 6], ["#o2", -170, -120, 0.9, 4.5], ["#o3", 160, -170, 1.16, 9], ["#o4", -150, -110, 1.12, 6], ["#o5", 150, 120, 1.18, 4.5], ["#o6", -130, 150, 0.88, 9]]) {
    for (let c = 0; c < DUR / P; c++) {
      ft(id, { x: 0, y: 0, scale: 1 }, { x: dx, y: dy, scale: ds, duration: P / 2, ease: "sine.inOut" }, c * P);
      ft(id, { x: dx, y: dy, scale: ds }, { x: 0, y: 0, scale: 1, duration: P / 2, ease: "sine.inOut" }, c * P + P / 2);
    }
  }
  for (const t0 of [0.02, T.lock, T.rev.A, T.rev.B, T.rev.C, T.sum]) ft(".glass > .sh", { xPercent: -300 }, { xPercent: 560, duration: 1.1, ease: "power2.inOut", stagger: 0.05 }, t0);
  tl.set(".glass > .sh", { xPercent: -300 }, DUR - 0.002);
  tl.to({}, { duration: 0.0001 }, DUR - 0.0001);

  // ================================================================ canvas
  const cvs = document.getElementById("cv");
  const ctx = cvs.getContext("2d");
  const DPR = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  cvs.width = Math.round(1080 * DPR);
  cvs.height = Math.round(1920 * DPR);
  const TB = [];
  window.__TB = TB;
  function rec(s, x, y, w, h) { TB.push({ s, x0: x - w / 2, x1: x + w / 2, y0: y - h / 2, y1: y + h / 2 }); }
  function txt(s, x, y, size, color, a = 1, o = {}) {
    if (a <= 0.002) return;
    ctx.save();
    ctx.globalAlpha = a;
    ctx.fillStyle = color;
    ctx.textBaseline = "middle";
    ctx.textAlign = o.align || "center";
    ctx.font = `${o.bold ? "bold " : ""}${o.math ? "italic" : o.upright ? "" : "italic"} ${size}px ${o.math ? "KaTeX_Math" : "KaTeX_Main"}`;
    if (o.shadow) { ctx.shadowColor = o.shadow; ctx.shadowBlur = 22; }
    ctx.fillText(s, x, y);
    const w = ctx.measureText(s).width;
    ctx.restore();
    const cx = (o.align === "left" ? x + w / 2 : o.align === "right" ? x - w / 2 : x);
    if (!o.noRec) rec(s, cx, y, w * (o.scale || 1), size * (o.scale || 1));
  }
  function rrect(x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }
  function glow(pts, color, w, a, blur) {
    if (a <= 0.002 || pts.length < 2) return;
    ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = color; ctx.lineWidth = w; ctx.lineCap = "round"; ctx.lineJoin = "round";
    if (blur) { ctx.shadowColor = color; ctx.shadowBlur = blur; }
    ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]); ctx.stroke(); ctx.restore();
  }
  function dot(x, y, r, color, a, blur = 0) { ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = color; if (blur) { ctx.shadowColor = color; ctx.shadowBlur = blur; } ctx.beginPath(); ctx.arc(x, y, r, 0, TWO_PI); ctx.fill(); ctx.restore(); }

  // ---- the step responses (closed forms, checked against the ODE in the build)
  const RESP = {
    A: (t) => 1 - Math.exp(-0.5 * t) * (Math.cos(3 * t) + (0.5 / 3) * Math.sin(3 * t)),
    B: (t) => 1 - Math.exp(-2 * t) * (Math.cos(2 * t) + Math.sin(2 * t)),
    C: (t) => 1 - 1.5 * Math.exp(-t) + 0.5 * Math.exp(-3 * t),
  };
  const TMAX = 8, NS = 240;
  const CUR_X0 = 190, CUR_X1 = 990;
  const PLOT = (c) => ({ yb: c.y + 226, ky: 112 });

  // ---- reveal state of each pole set (0 = puzzle, 1 = matched) and the banner stages
  const revOf = (k, t) => seg(t, T.rev[k], T.rev[k] + 0.5) * (1 - seg(t, T.reset, T.reset + 0.8));
  const STAGES = [
    { t0: 0, l1: "THREE POLE SETS, THREE STEP RESPONSES", l2: "WHICH GOES WITH WHICH?", c2: RED },
    { t0: T.swapLock, l1: "EVERY SYSTEM HAS DC GAIN 1", l2: "LOCK YOUR ANSWER", c2: RED, ring: true },
    { t0: T.rev.A, l1: "A-2", l2: "RE = −0.5: LIGHTLY DAMPED, 59% OVERSHOOT", c2: RED, big: true },
    { t0: T.rev.B, l1: "B-3", l2: "−2 ± j2: DAMPING 0.71, ONLY 4% OVERSHOOT", c2: BT, big: true },
    { t0: T.rev.C, l1: "C-1", l2: "REAL POLES: NO OVERSHOOT, NO RINGING", c2: PURPLE, big: true },
    { t0: T.sum, l1: "A-2     B-3     C-1", l2: "HOW MANY DID YOU GET RIGHT?", c2: RED, big: true },
    { t0: T.swapBack, l1: "THREE POLE SETS, THREE STEP RESPONSES", l2: "WHICH GOES WITH WHICH?", c2: RED },
  ];
  function drawBanner(t) {
    const B = GEO.banner;
    let i = 0;
    for (let k = 0; k < STAGES.length; k++) if (t >= STAGES[k].t0) i = k;
    // stage swap: the outgoing text leaves in 0.22 s, the incoming one springs in
    const cur = STAGES[i], prev = i > 0 ? STAGES[i - 1] : STAGES[STAGES.length - 1];
    const u = i > 0 ? t - cur.t0 : t - cur.t0 + 1e9;
    const draw = (st, a, dy, sc) => {
      ctx.save(); ctx.translate(540, B.y + B.h / 2 + dy); ctx.scale(sc, sc); ctx.translate(-540, -(B.y + B.h / 2));
      if (st.ring) {
        const n = clamp(Math.floor(t - T.digits[0]), 0, 4);
        const d = t >= T.lock ? null : String(5 - n);
        const ph = t - T.digits[0] - n;
        const pop = t >= T.digits[0] ? backOut(ph / 0.35, 2.4) : 1;
        const cx = B.x + 74, cy = B.y + B.h / 2;
        ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = hexA(RED, 0.9); ctx.lineWidth = 7; ctx.fillStyle = "rgba(255,255,255,.9)";
        ctx.beginPath(); ctx.arc(cx, cy, 40, 0, TWO_PI); ctx.fill(); ctx.stroke();
        ctx.beginPath(); ctx.arc(cx, cy, 40, -Math.PI / 2, -Math.PI / 2 + TWO_PI * (t >= T.digits[0] ? 1 - clamp((t - T.digits[0]) / 5) : 1)); ctx.strokeStyle = RED; ctx.lineWidth = 9; ctx.stroke(); ctx.restore();
        if (d) txt(d, cx, cy + 2, 52 * pop, RED, a, { upright: true, bold: true, scale: 1 });
        txt(st.l1, B.x + 460, B.y + 36, 30, "rgba(20,33,61,.84)", a);
        txt(st.l2, B.x + 460, B.y + 84, 42, st.c2, a);
      } else if (st.big) {
        txt(st.l1, 540, B.y + 38, st.l1.length > 6 && st.l1.indexOf("-") < 0 ? 30 : 50, st.c2 === BT ? BT : st.c2, a, { bold: true });
        txt(st.l2, 540, B.y + 88, 32, "rgba(20,33,61,.9)", a);
      } else {
        txt(st.l1, 540, B.y + 36, 30, "rgba(20,33,61,.84)", a);
        txt(st.l2, 540, B.y + 82, 42, st.c2, a);
      }
      ctx.restore();
    };
    const dOut = clamp(u / 0.15), v = u - 0.15; // the outgoing text is gone before the incoming one appears: never two readable at once
    if (dOut < 1) draw(prev, 1 - dOut, -26 * ez(dOut), 1);
    if (v > 0) draw(cur, ez(v / 0.25), 40 * (1 - backOut(v / 0.65, 1.9)), 1);
  }

  // ---- the plane
  function drawPlane(t) {
    const P = GEO.plane, [ox, oy] = GEO.origin, k = GEO.k;
    ctx.save(); rrect(P.x + 6, P.y + 6, P.w - 12, P.h - 12, 38); ctx.clip();
    // axes and the unit grid
    ctx.strokeStyle = "rgba(20,33,61,.12)"; ctx.lineWidth = 2;
    for (let r = -4; r <= 1; r++) { ctx.beginPath(); ctx.moveTo(ox + r * k, oy - 3.3 * k); ctx.lineTo(ox + r * k, oy + 3.3 * k); ctx.stroke(); }
    for (let i = -3; i <= 3; i++) { ctx.beginPath(); ctx.moveTo(ox - 4.4 * k, oy - i * k); ctx.lineTo(ox + 1.5 * k, oy - i * k); ctx.stroke(); }
    ctx.strokeStyle = "rgba(20,33,61,.62)"; ctx.lineWidth = 3.2;
    ctx.beginPath(); ctx.moveTo(ox - 4.4 * k, oy); ctx.lineTo(ox + 1.45 * k, oy); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(ox, oy + 3.25 * k); ctx.lineTo(ox, oy - 3.25 * k); ctx.stroke();
    ctx.restore();
    txt("σ", ox + 1.3 * k, oy + 28, 34, "rgba(20,33,61,.7)", 1, { math: true });
    txt("jω", ox + 70, oy - 3.1 * k, 32, "rgba(20,33,61,.7)", 1, { math: true, align: "left" });
    // the poles: crosses, with a ring that pings in time with the curves and a glow when matched
    const cyc = ((t / 3) % 1 + 1) % 1;
    for (const key of ["A", "B", "C"]) {
      const col = SETCOL[key], r = revOf(key, t);
      for (const [pr, pi] of POLES[key]) {
        const x = ox + pr * k, y = oy - pi * k;
        const ring = clamp(cyc / 0.35);
        if (ring > 0 && ring < 1) { ctx.save(); ctx.globalAlpha = 0.55 * (1 - ring); ctx.strokeStyle = col; ctx.lineWidth = 4; ctx.beginPath(); ctx.arc(x, y, 14 + 34 * ring, 0, TWO_PI); ctx.stroke(); ctx.restore(); }
        if (r > 0.01) { dot(x, y, 30 + 10 * Math.sin(t * TWO_PI / 1.5) * r, col, 0.22 * r, 16); }
        const s = 14 + 5 * r;
        ctx.save(); ctx.strokeStyle = col; ctx.lineWidth = 7; ctx.lineCap = "round"; ctx.shadowColor = col; ctx.shadowBlur = 10;
        ctx.beginPath(); ctx.moveTo(x - s, y - s); ctx.lineTo(x + s, y + s); ctx.moveTo(x - s, y + s); ctx.lineTo(x + s, y - s); ctx.stroke(); ctx.restore();
      }
      const [pr, pi] = POLES[key][0];
      const lx = key === "C" ? ox + -2 * k : ox + pr * k + (key === "A" ? 40 : -44), ly = key === "C" ? oy + 52 : oy - pi * k - 8;
      txt(key, lx, ly, 46, SETTXT[key], 1, { bold: true });
    }
    // the legend
    const rows = [["A", "−0.5 ± j3"], ["B", "−2 ± j2"], ["C", "−1 and −3"]];
    rows.forEach(([key, s], i) => {
      const x = 640, y = 306 + i * 104, w = 360, h = 86, r = revOf(key, t);
      ctx.save();
      ctx.shadowColor = "rgba(70,80,170,.30)"; ctx.shadowBlur = 20; ctx.shadowOffsetY = 8;
      rrect(x, y, w, h, 28); ctx.fillStyle = r > 0 ? hexA(SETCOL[key], 0.10 + 0.14 * r) : "rgba(255,255,255,.8)"; ctx.fill();
      ctx.shadowColor = "transparent"; ctx.lineWidth = 3; ctx.strokeStyle = hexA(SETCOL[key], 0.55 + 0.4 * r); ctx.stroke(); ctx.restore();
      txt(key, x + 52, y + h / 2 + 2, 54, SETTXT[key], 1, { bold: true });
      txt(s, x + 112, y + h / 2 + 2, 38, INK, 1, { align: "left", upright: true });
    });
    txt("DC GAIN = 1", 820, 668, 42, BT, 1);
  }

  // ---- the three live curves
  function drawCurves(t) {
    const ph = (t / 3 + 0.3) % 1; // the sweep restarts every 3 s (6 laps in the loop) and is already 30 % of the way in the first frame
    const prog = clamp(ph / 0.8);
    GEO.curves.forEach((c, i) => {
      const key = SHUFFLE[i + 1], r = revOf(key, t), col = SETCOL[key];
      const { yb, ky } = PLOT(c);
      // panel glow when matched
      if (r > 0.01) { ctx.save(); ctx.globalAlpha = 0.9 * r; ctx.strokeStyle = col; ctx.lineWidth = 5; rrect(c.x + 3, c.y + 3, c.w - 6, c.h - 6, 38); ctx.stroke(); ctx.restore(); }
      // axes, the unit line
      ctx.save(); ctx.strokeStyle = "rgba(20,33,61,.5)"; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(CUR_X0, yb); ctx.lineTo(CUR_X1, yb); ctx.moveTo(CUR_X0, yb); ctx.lineTo(CUR_X0, yb - 1.75 * ky); ctx.stroke();
      ctx.setLineDash([12, 10]); ctx.strokeStyle = "rgba(20,33,61,.38)"; ctx.beginPath(); ctx.moveTo(CUR_X0, yb - ky); ctx.lineTo(CUR_X1, yb - ky); ctx.stroke(); ctx.restore();
      txt("1", CUR_X0 - 16, yb - ky, 28, "rgba(20,33,61,.7)", 1, { align: "right" });
      txt("8 s", CUR_X1 - 6, yb + 22, 26, "rgba(20,33,61,.55)", 1, { align: "right" });
      // the curve up to the sweep position
      const pts = [];
      const nmax = Math.round(NS * prog);
      for (let s = 0; s <= nmax; s++) { const tt = (s / NS) * TMAX; pts.push([CUR_X0 + (tt / TMAX) * (CUR_X1 - CUR_X0), yb - ky * RESP[key](tt)]); }
      const base = "#3D4C80";
      const cc = r > 0.5 ? col : base;
      const a = 1;
      // blend neutral -> set colour as the reveal progresses
      const mix = (c0, c1, f) => { const p = (h) => [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16)); const A = p(c0), B = p(c1); return "rgb(" + A.map((v, j) => Math.round(lerp(v, B[j], f))).join(",") + ")"; };
      const colNow = mix(base, col, r);
      glow(pts, colNow, 16, 0.18, 0);
      glow(pts, colNow, 7, 1, 10 + 8 * r);
      if (pts.length) { const [hx, hy] = pts[pts.length - 1]; dot(hx, hy, 11, "#FFFFFF", 1, 12); dot(hx, hy, 7, colNow, 1, 0); }
      // the tag on the left: the curve number, and the pole set it belongs to once revealed
      const tx = 112, ty = c.y + c.h / 2;
      txt(String(i + 1), tx, ty - (r > 0.01 ? 18 * r : 0), 84 - 20 * r, INK, 1, { upright: true, bold: true });
      if (r > 0.01) txt(key, tx, ty + 44 * r, 54 * r, SETTXT[key], r, { bold: true });
    });
  }

  // ---- the opening punch: the title is big in the first frame and settles in 0.4 s (and swells back at the end of the loop, so the seam is closed)
  const punch = (t) => (t < 1 ? 1 + 0.5 * (1 - backOut(t / 0.42, 2.2)) : 1 + 0.5 * seg(t, DUR - 0.5, DUR) * 1) * 1;
  function drawHeader(t) {
    const p = t < 1 ? 1 + 0.1 * (1 - backOut(t / 0.42, 2.2)) : 1 + 0.1 * ez((t - (DUR - 0.5)) / 0.5) * (t > DUR - 0.5 ? 1 : 0);
    const q = 1 + (p - 1) * 2;
    ctx.save(); ctx.translate(540, 122); ctx.scale(p, p); ctx.translate(-540, -122);
    txt("MATCH THE POLES", 540, 122, 80, RED, 1, { bold: true, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
    ctx.save(); ctx.translate(540, 196); ctx.scale(q, q); ctx.translate(-540, -196);
    txt("TO THE STEP RESPONSE", 540, 196, 38, PURPLE, 1, { scale: q });
    ctx.restore();
  }
  function drawWash(t) {
    const a = t < 1 ? 0.16 * (1 - ez(t / 0.45)) * 1 : 0.16 * ez((t - (DUR - 0.5)) / 0.5) * (t > DUR - 0.5 ? 1 : 0);
    if (a <= 0.001) return;
    ctx.save(); ctx.globalAlpha = a * 6.25;
    const g = ctx.createRadialGradient(540, 420, 0, 540, 420, 1100); g.addColorStop(0, "rgba(255,0,68,.16)"); g.addColorStop(0.55, "rgba(176,38,255,.10)"); g.addColorStop(1, "rgba(0,136,255,0)");
    ctx.fillStyle = g; ctx.fillRect(0, 0, 1080, 1920); ctx.restore();
  }

  function draw(t) {
    TB.length = 0;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, 1080, 1920);
    drawHeader(t);
    drawPlane(t);
    drawCurves(t);
    drawBanner(t);
    txt("@MAE.Academy", 540, 1838, 30, "rgba(20,33,61,.45)", 1);
    drawWash(t);
  }
  let cur = 0;
  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => { cur = ev.detail.time; draw(cur); });
  const fonts = ["italic 40px KaTeX_Main", "40px KaTeX_Main", "bold italic 40px KaTeX_Main", "bold 40px KaTeX_Main", "italic 40px KaTeX_Math"];
  Promise.all(fonts.map((f) => document.fonts.load(f))).then(() => draw(cur));
  draw(0);
})();
