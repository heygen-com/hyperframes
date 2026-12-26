// Timeline for "TWO METHODS, ONE ANSWER": block diagram vs Mason's rule (18.0 s, a seamless loop), Liquid Glass look.
// The diagram, its morph into the signal flow graph, the two lanes' highlights and the progress bars are drawn on a canvas from the time alone (hf-seek protocol);
// the captions, lane texts and glass furniture are GSAP.
(function () {
  const CFG = window.__CFG;
  const { DUR, T, SWAPS, STAGECOL, STAGEGLOW, HERO, LANE_A, LANE_B, WORLD, VIEW, COL } = CFG;
  const BLUE = COL.blue,
    RED = COL.red,
    PURPLE = COL.purple,
    INK = COL.ink,
    GLASS = "#FFFFFF";
  const TWO_PI = 2 * Math.PI;
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const ez = (x) => (1 - Math.cos(Math.PI * clamp(x))) / 2;
  const seg = (t, a, b) => ez((t - a) / (b - a));
  const lerp = (a, b, f) => a + (b - a) * f;
  const hexA = (hex, al) => "rgba(" + [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16)).join(",") + "," + al + ")";

  // ================================================================ GSAP: captions, lanes, glass
  const tl = gsap.timeline({ paused: true });
  const ft = (target, from, to, at) => tl.fromTo(target, from, Object.assign({ immediateRender: false }, to), at);
  const CUES = CFG.CUES.map((c) => [c[0], c[1]]);
  const EXPORT = [];
  const used = new Set();
  function hit(t, kind, sel) {
    const i = CUES.findIndex((c) => c[0] === t && c[1] === kind);
    if (i < 0) throw new Error(`visual event at ${t}s (${kind}) has no CUES entry`);
    used.add(i);
    EXPORT.push({ t, kind, sel });
    return t;
  }
  let curBanner = "#bn1",
    curCount = "#c1",
    curForm = "#f1",
    curGlow = "b",
    curCol = STAGECOL[1];
  const rgba = hexA;
  function bnSwap(n, t, col) {
    ft(curBanner, { opacity: 1, y: 0, filter: "blur(0px)" }, { opacity: 0, y: -26, filter: "blur(8px)", duration: 0.22, ease: "power2.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.22, ease: "power1.out" }, t + 0.08);
    ft(n, { y: 46, scale: 0.92, filter: "blur(14px)" }, { y: 0, scale: 1, filter: "blur(0px)", duration: 0.7, ease: "back.out(1.9)" }, t + 0.08);
    ft("#banner", { borderColor: rgba(curCol, 0.5) }, { borderColor: rgba(col, 0.5), duration: 0.35, ease: "power1.inOut" }, t);
    ft("#banner .tint", { backgroundColor: rgba(curCol, 0.1) }, { backgroundColor: rgba(col, 0.1), duration: 0.35, ease: "power1.inOut" }, t);
    curBanner = n;
  }
  function cswap(n, t) {
    ft(curCount, { opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }, { opacity: 0, y: -44, scale: 1.06, filter: "blur(10px)", duration: 0.24, ease: "power2.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.2, ease: "power1.out" }, t);
    ft(n, { y: 56, scale: 0.8, filter: "blur(16px)" }, { y: 0, scale: 1, filter: "blur(0px)", duration: 0.75, ease: "back.out(2.3)" }, t);
    curCount = n;
  }
  function fswap(n, t) {
    ft(curForm, { opacity: 1, y: 0, filter: "blur(0px)" }, { opacity: 0, y: -22, filter: "blur(8px)", duration: 0.18, ease: "power2.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.22, ease: "power1.out" }, t + 0.16);
    ft(n, { y: 34, scale: 0.9, filter: "blur(10px)" }, { y: 0, scale: 1, filter: "blur(0px)", duration: 0.6, ease: "back.out(1.7)" }, t + 0.16);
    curForm = n;
  }
  function glassFx(t, g) {
    ft(".glass > .sh", { xPercent: -300 }, { xPercent: 560, duration: 1.1, ease: "power2.inOut", stagger: 0.05 }, t + 0.02);
    const gl = STAGEGLOW[g];
    if (gl !== curGlow) {
      ft("#sg" + curGlow, { opacity: 1 }, { opacity: 0, duration: 0.9, ease: "power1.inOut" }, t);
      ft("#sg" + gl, { opacity: 0 }, { opacity: 1, duration: 0.9, ease: "power1.inOut" }, t);
      curGlow = gl;
    }
  }
  // the background light: every orb drifts and breathes all the way through the film (whole cycles in the loop, so the seam stays closed)
  for (const [id, dx, dy, ds, P, ph] of [
    ["#o1", 190, 140, 1.14, 6, 0],
    ["#o2", -170, -120, 0.9, 4.5, 1.1],
    ["#o3", 160, -170, 1.16, 9, 0.5],
    ["#o4", -150, -110, 1.12, 6, 2.0],
    ["#o5", 150, 120, 1.18, 4.5, 0.3],
    ["#o6", -130, 150, 0.88, 9, 1.7],
  ]) {
    const cyc = DUR / P;
    for (let c = 0; c < cyc; c++) {
      ft(id, { x: 0, y: 0, scale: 1 }, { x: dx, y: dy, scale: ds, duration: P / 2, ease: "sine.inOut" }, c * P);
      ft(id, { x: dx, y: dy, scale: ds }, { x: 0, y: 0, scale: 1, duration: P / 2, ease: "sine.inOut" }, c * P + P / 2);
    }
  }
  for (const [t, g] of SWAPS) {
    hit(t, "click", "#bn" + g);
    bnSwap("#bn" + g, t, STAGECOL[g]);
    glassFx(t, g);
    const tc = Math.round((t + 0.2) * 10) / 10;
    hit(tc, "snap", "#c" + g);
    cswap("#c" + g, tc);
    fswap("#f" + g, tc);
    curCol = STAGECOL[g];
  }
  // the opening punch: the title and the question are big in the very first frame and settle (back.out) in 0.4 s; at the end of the loop they swell
  // back to the same size, so the seam is closed and the loop itself has a beat
  tl.fromTo("#h-sub", { scale: 1.7, transformOrigin: "50% 50%" }, { scale: 1, duration: 0.42, ease: "back.out(2.2)" }, 0);
  tl.fromTo("#h-title", { scale: 1.2, transformOrigin: "50% 50%" }, { scale: 1, duration: 0.42, ease: "back.out(2.2)" }, 0);
  ft("#h-sub", { scale: 1 }, { scale: 1.7, duration: 0.5, ease: "power2.in" }, DUR - 0.5);
  ft("#h-title", { scale: 1 }, { scale: 1.2, duration: 0.5, ease: "power2.in" }, DUR - 0.5);
  ft("#wash", { opacity: 0 }, { opacity: 1, duration: 0.5, ease: "power2.in" }, DUR - 0.5);
  tl.fromTo("#wash", { opacity: 1 }, { opacity: 0, duration: 0.45, ease: "power2.out" }, 0);
  // generic springy in / out
  const popIn = (sel, at, o = {}) => {
    ft(sel, { opacity: 0 }, { opacity: 1, duration: 0.22, ease: "power1.out", stagger: o.stagger || 0 }, at);
    ft(sel, { y: o.y === undefined ? 40 : o.y, scale: o.scale || 0.86 }, { y: 0, scale: 1, duration: o.dur || 0.7, ease: o.ease || "back.out(1.9)", stagger: o.stagger || 0 }, at);
  };
  const blurIn = (sel, at, o = {}) => ft(sel, { filter: "blur(12px)" }, { filter: "blur(0px)", duration: 0.5, ease: "power2.out", stagger: o.stagger || 0 }, at);
  const popOut = (sel, at, o = {}) => {
    ft(sel, { opacity: 1, y: 0, scale: 1 }, { opacity: 0, y: o.y === undefined ? -30 : o.y, scale: 0.92, duration: o.dur || 0.3, ease: "power2.in", stagger: o.stagger || 0 }, at);
  };
  const blurOut = (sel, at, o = {}) => ft(sel, { filter: "blur(0px)" }, { filter: "blur(9px)", duration: o.dur || 0.3, ease: "power2.in", stagger: o.stagger || 0 }, at);
  // the tag above the diagram: BLOCK DIAGRAM -> SIGNAL FLOW GRAPH -> (gone while the lanes run) -> BLOCK DIAGRAM again
  popOut("#ht1", T.tagSwap[0], { y: -18, dur: 0.25 });
  blurOut("#ht1", T.tagSwap[0], { dur: 0.25 });
  popIn("#ht2", T.tagSwap[0] + 0.1, { y: 26, scale: 0.9, dur: 0.6 });
  blurIn("#ht2", T.tagSwap[0] + 0.1);
  popOut("#ht2", T.chipsOut, { y: -20, dur: 0.3 });
  blurOut("#ht2", T.chipsOut);
  popIn("#ht1", T.tagSwap[1], { y: 26, scale: 0.9, dur: 0.6 });
  blurIn("#ht1", T.tagSwap[1]);
  // the value chips and the question pill: out when the race starts, back when the lanes merge
  const CH = "#vc0,#vc1,#vc2,#vc3,#vc4";
  const CT = "#vt0,#vt1,#vt2,#vt3,#vt4";
  popOut(CH, T.chipsOut, { stagger: 0.05 });
  popOut(CT, T.chipsOut, { stagger: 0.05 });
  blurOut(CT, T.chipsOut, { stagger: 0.05 });
  popOut("#q,#q0", T.chipsOut + 0.1);
  blurOut("#q0", T.chipsOut + 0.1);
  popIn(CH, T.chipsIn, { stagger: 0.07 });
  popIn(CT, T.chipsIn, { stagger: 0.07 });
  blurIn(CT, T.chipsIn, { stagger: 0.07 });
  popIn("#q,#q0", T.chipsIn + 0.25, { scale: 0.8, dur: 0.8, ease: "back.out(2.2)" });
  blurIn("#q0", T.chipsIn + 0.25);
  // the lanes
  function lane(ln, steps, land) {
    const n = steps.length;
    let curS = `#s${ln}0`,
      curE = `#e${ln}0`;
    popIn(`#strip${ln},#t${ln},#s${ln}0`, T.laneIn, { stagger: 0.06 });
    popIn(`#e${ln}0`, T.laneIn + 0.15, { scale: 0.9, y: 24 });
    blurIn(`#t${ln},#s${ln}0,#e${ln}0`, T.laneIn, { stagger: 0.06 });
    steps.forEach((ts, i) => {
      const sN = `#s${ln}${i + 1}`,
        eN = `#e${ln}${i + 1}`;
      ft(curS, { opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }, { opacity: 0, y: -22, scale: 1.05, filter: "blur(8px)", duration: 0.2, ease: "power2.in" }, ts);
      ft(sN, { opacity: 0 }, { opacity: 1, duration: 0.18, ease: "power1.out" }, ts);
      ft(sN, { y: 34, scale: 0.8, filter: "blur(10px)" }, { y: 0, scale: 1, filter: "blur(0px)", duration: 0.6, ease: "back.out(2.2)" }, ts);
      ft(curE, { opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }, { opacity: 0, y: -24, scale: 1.04, filter: "blur(9px)", duration: 0.22, ease: "power2.in" }, ts);
      ft(eN, { opacity: 0 }, { opacity: 1, duration: 0.22, ease: "power1.out" }, ts + 0.1);
      ft(eN, { y: 34, scale: 0.88, filter: "blur(12px)" }, { y: 0, scale: 1, filter: "blur(0px)", duration: 0.65, ease: "back.out(1.8)" }, ts + 0.1);
      curS = sN;
      curE = eN;
    });
    // landing: the counter turns into DONE, the strip lights up, the result pops
    const dN = `#s${ln}${n + 1}`;
    ft(curS, { opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }, { opacity: 0, y: -22, scale: 1.05, filter: "blur(8px)", duration: 0.2, ease: "power2.in" }, land);
    ft(dN, { opacity: 0 }, { opacity: 1, duration: 0.18, ease: "power1.out" }, land);
    ft(dN, { y: 34, scale: 0.7, filter: "blur(10px)" }, { y: 0, scale: 1, filter: "blur(0px)", duration: 0.7, ease: "back.out(2.6)" }, land);
    ft(`#strip${ln} .tint`, { backgroundColor: "rgba(0,136,255,0)" }, { backgroundColor: "rgba(0,136,255,0.30)", duration: 0.22, ease: "power2.out" }, land);
    ft(curE, { scale: 1 }, { scale: 1.08, duration: 0.16, ease: "power2.out" }, land);
    ft(curE, { scale: 1.08 }, { scale: 1, duration: 0.6, ease: "elastic.out(1,0.45)" }, land + 0.16);
    // exit (the lanes merge)
    const all = `#strip${ln},#t${ln},${dN},${curE}`;
    ft(all, { opacity: 1 }, { opacity: 0, duration: 0.4, ease: "power2.in", stagger: 0.03 }, T.laneOut);
    ft(`#strip${ln} .tint`, { backgroundColor: "rgba(0,136,255,0.30)" }, { backgroundColor: "rgba(0,136,255,0)", duration: 0.4, ease: "power2.in" }, T.laneOut);
  }
  lane("A", T.stepsA, T.landA);
  lane("B", T.stepsB, T.landB);
  // the seam: every moving DOM piece is back at rest at the very end (hidden ones are at opacity 0 either way)
  tl.set(".t[data-m], .ba, #ht1, #ht2, #q0, .vchip, .qchip, #laneA .t, #laneB .t, .strip, [id^=vt]", { y: 0, scale: 1 }, DUR - 0.002);
  tl.set(".t[data-m], .ba, #ht1, #ht2, #q0, #laneA .t, #laneB .t, [id^=vt]", { filter: "none" }, DUR - 0.002);
  tl.set(".glass > .sh", { xPercent: -300 }, DUR - 0.002); // the sheens rest far outside their panels at both ends of the loop
  tl.to({}, { duration: 0.0001 }, DUR - 0.0001);
  if (used.size !== CUES.length) throw new Error("some CUES entries have no visual event");
  window.__CUES = EXPORT.sort((a, b) => a.t - b.t || a.kind.localeCompare(b.kind));

  // ================================================================ canvas
  const cvs = document.getElementById("cv");
  const ctx = cvs.getContext("2d");
  const DPR = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  cvs.width = Math.round(1080 * DPR);
  cvs.height = Math.round(1920 * DPR);
  const elPa = document.getElementById("pa"),
    elPb = document.getElementById("pb");
  const TB = [];
  window.__TB = TB; // every text drawn on the canvas, in canvas pixels (for the label-inside-the-frame check)
  let CVIEW = { ox: 0, oy: 0, s: 1 };
  const rec = (what, x, y, w, h) => {
    if (!window.__rec) return;
    TB.push({ what, x0: CVIEW.ox + CVIEW.s * x - (CVIEW.s * w) / 2, x1: CVIEW.ox + CVIEW.s * x + (CVIEW.s * w) / 2, y0: CVIEW.oy + CVIEW.s * y - (CVIEW.s * h) / 2, y1: CVIEW.oy + CVIEW.s * y + (CVIEW.s * h) / 2 });
  };

  // ---- the geometry of the system, in world units (x 0..900, the main row at y = 0): the block diagram and its signal flow graph, as polylines sampled by arc length
  const NS = 48;
  function polyline(pts) {
    const d = [0];
    for (let i = 1; i < pts.length; i++) d.push(d[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    const Lt = d[d.length - 1];
    const out = [];
    let j = 0;
    for (let k = 0; k <= NS; k++) {
      const s = (Lt * k) / NS;
      while (j < pts.length - 2 && d[j + 1] < s) j++;
      const f = d[j + 1] - d[j] > 0 ? (s - d[j]) / (d[j + 1] - d[j]) : 0;
      out.push([lerp(pts[j][0], pts[j + 1][0], f), lerp(pts[j][1], pts[j + 1][1], f)]);
    }
    return out;
  }
  function bez(p0, p1, p2, p3) {
    const pts = [];
    for (let i = 0; i <= 200; i++) {
      const u = i / 200,
        v = 1 - u;
      pts.push([v * v * v * p0[0] + 3 * v * v * u * p1[0] + 3 * v * u * u * p2[0] + u * u * u * p3[0], v * v * v * p0[1] + 3 * v * v * u * p1[1] + 3 * v * u * u * p2[1] + u * u * u * p3[1]]);
    }
    return polyline(pts);
  }
  const BP = {
    e1: polyline([[50, 0], [182, 0]]),
    e2: polyline([[238, 0], [482, 0]]),
    e3: polyline([[538, 0], [842, 0]]),
    g3: polyline([[110, 0], [110, -130], [510, -130], [510, -28]]),
    h1: polyline([[790, 0], [790, 100], [510, 100], [510, 28]]),
    h2: polyline([[790, 0], [790, 170], [210, 170], [210, 28]]),
  };
  const SP = {
    e1: polyline([[52, 0], [196, 0]]),
    e2: polyline([[224, 0], [496, 0]]),
    e3: polyline([[524, 0], [776, 0]]),
    g3: bez([46, -10], [60, -175], [480, -175], [506, -14]),
    h1: bez([792, 12], [770, 129], [532, 129], [512, 12]),
    h2: bez([788, 12], [770, 223], [230, 223], [212, 12]),
  };
  const UM = { e1: 0.05, g3: 0.2, e2: 0.3, e3: 0.62, h1: 0.8, h2: 0.7 };
  const mE = (m, u) => ez(clamp((m - 0.35 * u) / 0.65));
  const lerpPts = (a, b, f) => a.map((p, i) => [lerp(p[0], b[i][0], f), lerp(p[1], b[i][1], f)]);
  const chain = (P, names) => [].concat(...names.map((n) => P[n]));

  // ---- drawing helpers (all in world units inside drawSys; widths in screen pixels are divided by the view scale)
  function line(pts, color, width, alpha, blur, dash, dashOff) {
    if (pts.length < 2 || alpha <= 0.002) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    if (dash) {
      ctx.setLineDash(dash);
      ctx.lineDashOffset = dashOff || 0;
    }
    if (blur) {
      ctx.shadowColor = hexA(color, 0.42);
      ctx.shadowBlur = blur;
    }
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();
    ctx.restore();
  }
  function dot(x, y, r, color, alpha, blur) {
    if (alpha <= 0.002 || r <= 0) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.shadowColor = hexA(color, 0.5);
    ctx.shadowBlur = blur === undefined ? 12 : blur;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TWO_PI);
    ctx.fill();
    ctx.restore();
  }
  function arrowHead(pts, color, size, alpha) {
    const a = pts[pts.length - 2],
      b = pts[pts.length - 1];
    const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.translate(b[0], b[1]);
    ctx.rotate(ang);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(-size, -size * 0.55);
    ctx.lineTo(-size, size * 0.55);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
  function rrect(x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }
  // a label: an optional minus sign, an italic letter and a subscript digit, centred at (x, y); size in world units
  function lab(letter, sub, x, y, size, color, a, minus) {
    if (a <= 0.002) return;
    ctx.save();
    ctx.globalAlpha = a;
    ctx.fillStyle = color;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    const parts = [];
    if (minus) parts.push(["−", `${size}px KaTeX_Main`, 0, size * 0.1]);
    parts.push([letter, `italic ${size}px KaTeX_Math`, 0, 0]);
    if (sub) parts.push([sub, `${size * 0.68}px KaTeX_Main`, 0, size * 0.22]);
    let tot = 0;
    for (const p of parts) {
      ctx.font = p[1];
      p.w = ctx.measureText(p[0]).width;
      tot += p.w;
    }
    let cx = x - tot / 2;
    for (const p of parts) {
      ctx.font = p[1];
      ctx.fillText(p[0], cx, y + p[3]);
      cx += p.w;
    }
    ctx.restore();
    rec(letter + (sub || ""), x, y, tot, size);
  }
  function txt(s, x, y, size, color, a, italic) {
    if (a <= 0.002) return;
    ctx.save();
    ctx.globalAlpha = a;
    ctx.fillStyle = color;
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    ctx.font = `${italic ? "italic " : ""}${size}px ${italic ? "KaTeX_Math" : "KaTeX_Main"}`;
    ctx.fillText(s, x, y);
    const w = ctx.measureText(s).width;
    ctx.restore();
    rec(s, x, y, w, size);
  }
  function bead(pts, u, color, r, a) {
    const f = clamp(u) * (pts.length - 1);
    const i = Math.min(pts.length - 2, Math.floor(f));
    const q = f - i;
    const x = lerp(pts[i][0], pts[i + 1][0], q),
      y = lerp(pts[i][1], pts[i + 1][1], q);
    dot(x, y, r * 1.5, GLASS, a, 12);
    dot(x, y, r, color, a, 0);
  }
  const win = (t, a, b, soft = 0.3) => seg(t, a, a + soft) * (1 - seg(t, b, b + soft));

  // ================================================================ the diagram
  // m: the morph (0 = block diagram, 1 = signal flow graph); o: { t, which: "A" | "B", alpha }
  function drawSys(view, m, o) {
    const { t, which } = o;
    const k = 1 / view.s;
    const SZ = 42; // label size in world units (31 px on the canvas at the lane scale)
    CVIEW = view;
    ctx.save();
    ctx.globalAlpha = o.alpha;
    ctx.translate(view.ox, view.oy);
    ctx.scale(view.s, view.s);
    // the reduction state of lane A: 1 once the inner loop has collapsed into a block "1"; the dimming at the end of each lane
    const isA = which === "A",
      isB = which === "B";
    const merge = seg(t, T.laneOut, T.laneOut + 0.7);
    const rA1 = isA ? seg(t, T.stepsA[0] + 0.5, T.stepsA[0] + 1.3) * (1 - merge) : 0;
    const dim = (isA ? seg(t, T.stepsA[2], T.landA) : isB ? seg(t, T.landB, T.landB + 0.5) : 0) * (1 - merge);
    const base = 1 - 0.55 * dim;
    const P = {};
    for (const n of Object.keys(BP)) P[n] = lerpPts(BP[n], SP[n], mE(m, UM[n]));
    const ph = (t / 3) % 1; // the marching dashes of the feedback wires: one dash period every 3 s (18 / 3: closed)
    // ---- wires
    const W0 = 3.6 * k;
    for (const n of ["e1", "e2", "e3", "g3"]) {
      line(P[n], INK, W0, 0.5 * base, 0);
      arrowHead(P[n], INK, 13 * k, 0.55 * base);
    }
    const fa = 1 - rA1; // the inner feedback wire fades out when the inner loop has been collapsed
    line(P.h1, RED, W0, 0.62 * base * fa, 0, [14 * k, 10 * k], -ph * 24 * k);
    arrowHead(P.h1, RED, 13 * k, 0.7 * base * fa);
    line(P.h2, RED, W0, 0.62 * base, 0, [14 * k, 10 * k], -ph * 24 * k);
    arrowHead(P.h2, RED, 13 * k, 0.7 * base);
    // ---- the loops and paths of lane B (and the sub-loops of lane A), highlighted
    if (isB) {
      const wP = 8 * k;
      const [b0, b1, b2, b3] = T.stepsB;
      const hP1 = win(t, b0, b1 + 0.2),
        hP2 = win(t, b0 + 0.7, b1 + 0.2),
        hL1 = win(t, b1, b2 + 0.2),
        hL2 = win(t, b1 + 0.6, b2 + 0.2),
        hT = win(t, b2, b3 - 0.1),
        hF = seg(t, b3, b3 + 0.6) * (1 - merge);
      const p1 = chain(P, ["e1", "e2", "e3"]),
        p2 = chain(P, ["g3", "e3"]),
        l1 = chain(P, ["e3", "h1"]),
        l2 = chain(P, ["e2", "e3", "h2"]);
      for (const [pts, col, a, dash] of [[p1, BLUE, Math.max(hP1, 0.7 * hF), null], [p2, PURPLE, Math.max(hP2, 0.7 * hF), null], [l1, RED, hL1 * 0.95 + hT * 0.4, null], [l2, RED, hL2 * 0.95 + hT * 0.4, [16 * k, 10 * k]]]) {
        line(pts, GLASS, wP * 1.9, a * 0.7, 0);
        line(pts, col, wP, a, 12 * k, dash);
      }
      // beads running along them
      const run = (pts, a, t0, per, col) => {
        if (a > 0.05) bead(pts, ((t - t0) / per) % 1, col, 8 * k, a);
      };
      run(p1, hP1 + hF * 0.7, b0, 1.1, BLUE);
      run(p2, hP2 + hF * 0.7, b0 + 0.7, 0.9, PURPLE);
      run(l1, hL1, b1, 0.9, RED);
      run(l2, hL2, b1 + 0.6, 1.1, RED);
      // the loops touch: pulsing rings at the shared nodes N2 and C
      if (hT > 0.02) {
        const pu = 0.5 + 0.5 * Math.sin(((t - b2) / 0.5) * TWO_PI);
        for (const [nx, ny] of [[510, 0], [790, 0]]) {
          ctx.save();
          ctx.globalAlpha = hT * (0.55 + 0.35 * pu);
          ctx.strokeStyle = RED;
          ctx.lineWidth = 4 * k;
          ctx.beginPath();
          ctx.arc(nx, ny, (24 + 10 * pu) * 1, 0, TWO_PI);
          ctx.stroke();
          ctx.restore();
        }
      }
    }
    if (isA) {
      const [s0, s1, s2] = T.stepsA;
      const a1 = win(t, s0, s1),
        a2 = win(t, s1, s2);
      // step 1: the inner loop (G2 with H1) is boxed, then collapses into a single block
      if (a1 > 0.02) {
        ctx.save();
        ctx.globalAlpha = a1 * (0.75 + 0.25 * Math.sin(((t - s0) / 0.6) * TWO_PI));
        ctx.setLineDash([16 * k, 10 * k]);
        ctx.lineDashOffset = -ph * 26 * k;
        ctx.strokeStyle = PURPLE;
        ctx.lineWidth = 5 * k;
        rrect(470, -56, 345, 206, 30);
        ctx.stroke();
        ctx.restore();
      }
      // step 2: the outer loop (G1, H2) and the G3 path
      if (a2 > 0.02) {
        ctx.save();
        ctx.globalAlpha = a2 * (0.75 + 0.25 * Math.sin(((t - s1) / 0.6) * TWO_PI));
        ctx.setLineDash([16 * k, 10 * k]);
        ctx.lineDashOffset = -ph * 26 * k;
        ctx.strokeStyle = RED;
        ctx.lineWidth = 5 * k;
        rrect(180, -60, 645, 262, 34);
        ctx.stroke();
        ctx.restore();
        const pg = chain(P, ["g3", "e3"]);
        line(pg, GLASS, 14 * k, a2 * 0.6, 0);
        line(pg, PURPLE, 7 * k, a2 * 0.9, 10 * k);
        bead(pg, ((t - s1) / 1.0) % 1, PURPLE, 8 * k, a2);
      }
    }
    // ---- ambient signal flow: beads running along the wires, a whole number of laps in the loop
    const flow = (pts, per, ph0, col, r, a) => bead(pts, (((t / per + ph0) % 1) + 1) % 1, col, r, a);
    const quiet = isB ? 1 - 0.8 * win(t, T.stepsB[0], T.stepsB[3] + 0.6) : isA ? 1 - 0.6 * win(t, T.stepsA[0], T.stepsA[2]) : 1;
    {
      // the signal pulses: two comets from R to C, each lap 1.5 s (12 laps in the loop), already running in the first frame
      const pf = chain(P, ["e1", "e2", "e3"]);
      const sub = (pts, u0, u1) => {
        const n = pts.length - 1,
          out = [];
        const at = (u) => {
          const f = clamp(u) * n,
            i = Math.min(n - 1, Math.floor(f)),
            q = f - i;
          return [lerp(pts[i][0], pts[i + 1][0], q), lerp(pts[i][1], pts[i + 1][1], q)];
        };
        out.push(at(u0));
        for (let i = Math.ceil(u0 * n); i <= Math.floor(u1 * n); i++) if (i / n > u0 && i / n < u1) out.push(pts[i]);
        out.push(at(u1));
        return out;
      };
      for (const off of [0, 0.5]) {
        const u = (((t / 1.5 + off) % 1) + 1) % 1;
        const u0 = Math.max(0, u - 0.2);
        if (u - u0 > 0.01) {
          const tr = sub(pf, u0, u);
          line(tr, GLASS, 16 * k, 0.5 * base * quiet, 0);
          line(tr, BLUE, 8 * k, 0.55 * base * quiet, 14 * k);
        }
        for (let i = 0; i < 6; i++) {
          const ui = u - i * 0.02;
          if (ui <= 0) break;
          bead(pf, ui, BLUE, (10 - i * 1.1) * k, (0.98 - i * 0.14) * base * quiet);
        }
      }
    }
    flow(chain(P, ["g3", "e3"]), 3, 0.35, PURPLE, 5.5 * k, 0.9 * base * quiet);
    flow(P.h1, 4.5, 0.1, RED, 5.5 * k, 0.9 * base * fa * quiet);
    flow(P.h2, 4.5, 0.55, RED, 5.5 * k, 0.9 * base * quiet);
    // ---- the sum junctions and the nodes
    const mS1 = mE(m, 0.3),
      mS2 = mE(m, 0.55),
      mC = mE(m, 0.8),
      mR = mE(m, 0.05);
    for (const [cx, mm] of [[210, mS1], [510, mS2]]) {
      const r = lerp(26, 10, mm);
      ctx.save();
      ctx.globalAlpha = base;
      ctx.fillStyle = mm < 0.5 ? "rgba(255,255,255,.95)" : INK;
      ctx.strokeStyle = INK;
      ctx.lineWidth = 3.2 * k;
      ctx.shadowColor = hexA(INK, 0.25);
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.arc(cx, 0, r, 0, TWO_PI);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.stroke();
      ctx.restore();
    }
    // the signs at the inputs of the sums (they leave with the circles)
    const sgA = (1 - clamp(mS1 * 2)) * base,
      sgB = (1 - clamp(mS2 * 2)) * base;
    txt("+", 176, -24, 40, INK, sgA * 0.9);
    txt("−", 234, 50, 40, RED, sgA);
    txt("+", 476, -24, 40, INK, sgB * 0.9);
    txt("+", 538, -54, 40, PURPLE, sgB);
    txt("−", 538, 54, 40, RED, sgB);
    // the input / output and the branch points
    dot(40, 0, lerp(6, 10, mR), INK, base, 6);
    txt("R", 14, 0, SZ, INK, base, true);
    dot(110, 0, 6, INK, base * (1 - clamp(mE(m, 0.1) * 1.6)), 4);
    dot(790, 0, lerp(6, 10, mC), INK, base, 6);
    const cx = lerp(876, 826, mC),
      cy = lerp(0, -34, mC);
    txt("C", cx, cy, SZ, INK, base, true);
    // ---- the blocks: they shrink into branch labels
    const blocks = [
      ["G", "1", 350, 0, 360, -34, BLUE, 0.3, false, 1],
      ["G", "2", 650, 0, 650, -34, BLUE, 0.62, false, 1],
      ["G", "3", 350, -130, 276, -172, PURPLE, 0.2, false, 1],
      ["H", "1", 650, 100, 650, 64, RED, 0.8, true, fa],
      ["H", "2", 350, 170, 500, 208, RED, 0.7, true, 1],
    ];
    for (const [L0, s0, bx, by, lx, ly, col, u, neg, av] of blocks) {
      const mm = mE(m, u);
      const f = 1 - mm;
      const isG2 = L0 === "G" && s0 === "2";
      // the box
      if (f > 0.02 && av > 0.02) {
        ctx.save();
        ctx.globalAlpha = base * av * f;
        ctx.translate(bx, by);
        ctx.scale(f, f);
        ctx.fillStyle = "rgba(255,255,255,.95)";
        ctx.strokeStyle = isG2 && rA1 > 0.5 ? PURPLE : col;
        ctx.lineWidth = 3.4 * k;
        ctx.shadowColor = hexA(INK, 0.22);
        ctx.shadowBlur = 14;
        rrect(-52, -36, 104, 72, 18);
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.stroke();
        ctx.restore();
      }
      const x = lerp(bx, lx, mm),
        y = lerp(by, ly, mm);
      const lblA = base * av;
      if (isG2 && rA1 > 0.001) {
        lab(L0, s0, x, y, SZ, col, lblA * (1 - rA1), false);
        txt("1", x, y, SZ + 4, PURPLE, lblA * rA1, false);
      } else lab(L0, s0, x, y, SZ, col, lblA, false);
      if (neg) txt("−", x - 40, y + 3, SZ, col, lblA * mm);
    }
    // the minus sign of the feedback gains fades in as the box turns into an edge label (it is part of the label above for mm > 0.5)
    ctx.restore();
  }

  // ---- sparkles and rings in canvas pixels (a pure function of time)
  const SPARK = Array.from({ length: 14 }, (_, i) => [(i / 14) * TWO_PI + 0.35 * Math.sin(i * 2.7), 70 + (55 * ((i * 7) % 5)) / 4, 3.4 + (i % 3)]);
  function burst(t, t0, x, y, color, scale = 1) {
    const u = (t - t0) / 1.1;
    if (u <= 0 || u >= 1) return;
    for (const [d, r1] of [[0, 170], [0.12, 115]]) {
      const v = (u - d) / (1 - d);
      if (v <= 0 || v >= 1) continue;
      const e = 1 - Math.pow(1 - v, 3);
      ctx.save();
      ctx.globalAlpha = (1 - v) * 0.85;
      ctx.strokeStyle = color;
      ctx.lineWidth = 7 * (1 - v) + 1.5;
      ctx.beginPath();
      ctx.arc(x, y, (14 + r1 * e) * scale, 0, TWO_PI);
      ctx.stroke();
      ctx.restore();
    }
    const e2 = 1 - Math.pow(1 - u, 3);
    for (const [ang, dist, sz] of SPARK) {
      dot(x + Math.cos(ang) * dist * e2 * 1.5 * scale, y + Math.sin(ang) * dist * e2 * 1.5 * scale, sz * (1 - u) * 1.4, color, 1 - u, 10);
    }
  }

  // ---- the progress bar of a lane, under its header
  function bar(lane, steps, land, color, a) {
    if (a <= 0.01) return;
    const n = steps.length;
    const x0 = lane.x + 24,
      x1 = lane.x + lane.w - 24,
      y = lane.y + 62;
    const gap = 10;
    const wSeg = (x1 - x0 - gap * (n - 1)) / n;
    const flash = win(timeNow, land, land + 0.5, 0.15);
    for (let i = 0; i < n; i++) {
      const sx = x0 + i * (wSeg + gap);
      line([[sx, y], [sx + wSeg, y]], INK, 8, 0.1 * a, 0);
      const f = seg(timeNow, steps[i], steps[i] + 0.6);
      if (f > 0.001) line([[sx, y], [sx + wSeg * f, y]], color, 8, a * (0.9 + 0.1 * flash), 8);
    }
  }
  let timeNow = 0;

  // ================================================================ one frame
  function setRect(el, x, y, w, h) {
    el.style.left = x + "px";
    el.style.top = y + "px";
    el.style.width = w + "px";
    el.style.height = h + "px";
  }
  const lerpView = (a, b, f) => ({ ox: lerp(a.ox, b.ox, f), oy: lerp(a.oy, b.oy, f), s: lerp(a.s, b.s, f) });
  function draw(t) {
    timeNow = t;
    TB.length = 0;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, 1080, 1920);
    // the split in two beats so that no two sets of labels are ever readable at once:
    //   split: panel A shrinks up into its lane first (turning back into the block diagram), then panel B rises into its own lane
    //   merge: panel B fades down first, then panel A grows back to the hero size
    const ds = T.split[1] - T.split[0],
      dm = T.merge[1] - T.merge[0];
    const sA = clamp(seg(t, T.split[0], T.split[0] + 0.55 * ds) - seg(t, T.merge[0] + 0.45 * dm, T.merge[1]));
    const sB = clamp(seg(t, T.split[0] + 0.45 * ds, T.split[1]) - seg(t, T.merge[0], T.merge[0] + 0.55 * dm));
    const mA = seg(t, T.morph[0], T.morph[1]) * (1 - seg(t, T.split[0], T.split[0] + 0.55 * ds)); // A turns back into the block diagram as it shrinks
    const mB = seg(t, T.morph[0], T.morph[1]);
    const hA = lerp(HERO.h, LANE_A.h, sA);
    setRect(elPa, HERO.x, HERO.y, HERO.w, hA);
    const yB = LANE_B.y + (1 - sB) * 90;
    setRect(elPb, LANE_B.x, yB, LANE_B.w, LANE_B.h);
    elPb.style.opacity = String(clamp(sB * 2));
    const vA = lerpView(VIEW.hero, VIEW.A, sA);
    const aB = clamp(sB * 1.6);
    if (aB > 0.01) {
      ctx.save();
      rrect(HERO.x + 8, yB + 8, HERO.w - 16, LANE_B.h - 16, 36);
      ctx.clip();
      drawSys(VIEW.B, mB, { t, which: "B", alpha: aB });
      ctx.restore();
    }
    ctx.save();
    rrect(HERO.x + 8, HERO.y + 8, HERO.w - 16, hA - 16, 36);
    ctx.clip();
    drawSys(vA, mA, { t, which: "A", alpha: 1 });
    ctx.restore();
    CVIEW = { ox: 0, oy: 0, s: 1 };
    // the progress bars, the landings
    const laneA = clamp(seg(t, T.laneIn, T.laneIn + 0.4) - seg(t, T.laneOut, T.laneOut + 0.4));
    bar(LANE_A, T.stepsA, T.landA, BLUE, laneA);
    bar(LANE_B, T.stepsB, T.landB, PURPLE, laneA);
  }

  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
