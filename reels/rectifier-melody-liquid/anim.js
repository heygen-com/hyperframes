// Timeline for "3-PHASE RECTIFIER" (18.0 s, a seamless loop).
// A 2D canvas drawn from the time alone (hf-seek protocol): the bridge, the conduction path, the gate pulses (one note each) and the output wave;
// the captions are GSAP. The shared maths is MM (maths.js).
(function () {
  const CFG = window.__CFG;
  const { DUR, SWAPS, PA } = CFG;
  const M = MM;
  const tl = gsap.timeline({ paused: true });
  const ft = (target, from, to, at) =>
    tl.fromTo(target, from, Object.assign({ immediateRender: false }, to), at);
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
  const STAGECOL = { 1: "#FF0044", 2: "#0072DC", 3: "#B026FF", 4: "#FF0044" };
  const rgba = (hex, al) => "rgba(" + [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16)).join(",") + "," + al + ")";
  let curBanner = "#bn1",
    curCount = "#cn1",
    curForm = "#f1",
    curCol = STAGECOL[1];
  function bnSwap(n, t, col) {
    ft(curBanner, { opacity: 1, y: 0, filter: "blur(0px)" }, { opacity: 0, y: -26, filter: "blur(8px)", duration: 0.2, ease: "power2.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.22, ease: "power1.out" }, t + 0.2); // the outgoing text is gone before the incoming one appears
    ft(n, { y: 46, scale: 0.92, filter: "blur(14px)" }, { y: 0, scale: 1, filter: "blur(0px)", duration: 0.7, ease: "back.out(1.9)" }, t + 0.2);
    ft("#banner", { borderColor: rgba(curCol, 0.5) }, { borderColor: rgba(col, 0.5), duration: 0.35, ease: "power1.inOut" }, t);
    ft("#banner .tint", { backgroundColor: rgba(curCol, 0.1) }, { backgroundColor: rgba(col, 0.1), duration: 0.35, ease: "power1.inOut" }, t);
    curBanner = n;
  }
  function cswap(n, t) {
    ft(curCount, { opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }, { opacity: 0, y: -44, scale: 1.06, filter: "blur(10px)", duration: 0.2, ease: "power2.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.2, ease: "power1.out" }, t + 0.2);
    ft(n, { y: 56, scale: 0.8, filter: "blur(16px)" }, { y: 0, scale: 1, filter: "blur(0px)", duration: 0.75, ease: "back.out(2.3)" }, t + 0.2);
    curCount = n;
  }
  function fswap(n, t) {
    ft(curForm, { opacity: 1, y: 0, filter: "blur(0px)" }, { opacity: 0, y: -22, filter: "blur(8px)", duration: 0.18, ease: "power2.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.22, ease: "power1.out" }, t + 0.2);
    ft(n, { y: 34, scale: 0.9, filter: "blur(10px)" }, { y: 0, scale: 1, filter: "blur(0px)", duration: 0.6, ease: "back.out(1.7)" }, t + 0.2);
    curForm = n;
  }
  // the drifting light: every orb moves and breathes all the way through the film (whole cycles in the loop)
  for (const [id, dx, dy, ds, P] of [["#o1", 190, 140, 1.14, 6], ["#o2", -170, -120, 0.9, 6], ["#o3", 160, -170, 1.16, 18], ["#o4", -150, -110, 1.12, 6], ["#o5", 150, 120, 1.18, 3], ["#o6", -130, 150, 0.88, 9]]) {
    for (let c = 0; c < DUR / P; c++) {
      ft(id, { x: 0, y: 0, scale: 1 }, { x: dx, y: dy, scale: ds, duration: P / 2, ease: "sine.inOut" }, c * P);
      ft(id, { x: dx, y: dy, scale: ds }, { x: 0, y: 0, scale: 1, duration: P / 2, ease: "sine.inOut" }, c * P + P / 2);
    }
  }
  // the opening punch: the title and the subtitle are big in the first frame and settle in 0.4 s; at the end of the loop they swell back (closed seam)
  tl.fromTo("#h-sub", { scale: 1.45, transformOrigin: "50% 50%" }, { scale: 1, duration: 0.42, ease: "back.out(2.2)" }, 0);
  tl.fromTo("#h-title", { scale: 1.15, transformOrigin: "50% 50%" }, { scale: 1, duration: 0.42, ease: "back.out(2.2)" }, 0);
  ft("#h-sub", { scale: 1 }, { scale: 1.45, duration: 0.5, ease: "power2.in" }, DUR - 0.5);
  ft("#h-title", { scale: 1 }, { scale: 1.15, duration: 0.5, ease: "power2.in" }, DUR - 0.5);
  ft("#wash", { opacity: 0 }, { opacity: 1, duration: 0.5, ease: "power2.in" }, DUR - 0.5);
  tl.fromTo("#wash", { opacity: 1 }, { opacity: 0, duration: 0.45, ease: "power2.out" }, 0);
  ft(".glass > .sh", { xPercent: -300 }, { xPercent: 560, duration: 1.1, ease: "power2.inOut", stagger: 0.05 }, 0.02);
  for (const [t, g] of SWAPS) {
    hit(t, "click", "#bn" + g);
    bnSwap("#bn" + g, t, STAGECOL[g]);
    ft(".glass > .sh", { xPercent: -300 }, { xPercent: 560, duration: 1.1, ease: "power2.inOut", stagger: 0.05 }, t + 0.02);
    const tc = Math.round((t + 0.2) * 10) / 10;
    hit(tc, "snap", "#cn" + g);
    cswap("#cn" + g, tc);
    fswap("#f" + g, tc);
    curCol = STAGECOL[g];
  }
  tl.set(".t[data-m], .ba", { y: 0, scale: 1 }, DUR - 0.002);
  tl.set(".t[data-m], .ba", { filter: "none" }, DUR - 0.002);
  tl.set(".glass > .sh", { xPercent: -300 }, DUR - 0.002);
  tl.to({}, { duration: 0.0001 }, DUR - 0.0001);
  if (used.size !== CUES.length) throw new Error("some CUES entries have no visual event");
  window.__CUES = EXPORT.sort((a, b) => a.t - b.t || a.kind.localeCompare(b.kind));

  // ================================================================ canvas
  const cvs = document.getElementById("cv");
  const ctx = cvs.getContext("2d");
  const DPR = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  cvs.width = Math.round(1080 * DPR);
  cvs.height = Math.round(1920 * DPR);
  const BLUE = "#0072DC",
    RED = "#FF0044",
    PURPLE = "#B026FF",
    WHITE = "#14213D";
  const TWO_PI = 2 * Math.PI;

  function line(pts, color, width, alpha, blur, dash) {
    if (pts.length < 2 || alpha <= 0.001) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    if (dash) ctx.setLineDash(dash);
    if (blur && color !== WHITE) {
      ctx.shadowColor = color;
      ctx.shadowBlur = blur;
    }
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();
    ctx.restore();
  }
  function dot(x, y, r, color, alpha, blur) {
    if (alpha <= 0.001 || r <= 0) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = color === WHITE ? 0 : blur === undefined ? 14 : blur;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TWO_PI);
    ctx.fill();
    ctx.restore();
  }
  function numText(num, unit, x, y, size, color, a, align) {
    ctx.save();
    ctx.globalAlpha = a;
    ctx.fillStyle = color;
    ctx.textBaseline = "middle";
    ctx.shadowColor = color;
    ctx.shadowBlur = color === WHITE ? 0 : 8;
    ctx.font = `${size}px KaTeX_Main`;
    const wn = ctx.measureText(num).width;
    let wu = 0;
    if (unit) {
      ctx.font = `italic ${size * 0.8}px KaTeX_Math`;
      wu = ctx.measureText(unit).width + size * 0.2;
    }
    const total = wn + wu;
    const x0 = align === "right" ? x - total : align === "left" ? x : x - total / 2;
    ctx.textAlign = "left";
    ctx.font = `${size}px KaTeX_Main`;
    ctx.fillText(num, x0, y);
    if (unit) {
      ctx.font = `italic ${size * 0.8}px KaTeX_Math`;
      ctx.fillText(unit, x0 + wn + size * 0.2, y);
    }
    ctx.restore();
  }

  function glyph(ch, x, y, size, color, a) {
    ctx.save();
    ctx.globalAlpha = a;
    ctx.fillStyle = color;
    ctx.textBaseline = "middle";
    ctx.textAlign = "center";
    ctx.font = `italic ${size}px KaTeX_Math`;
    ctx.fillText(ch, x, y);
    ctx.restore();
  }

  const rect = (x0, y0, x1, y1, color, width, alpha, blur, dash) =>
    line(
      [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
        [x0, y0],
      ],
      color,
      width,
      alpha,
      blur,
      dash,
    );
  const glyphL = (str, x, y, size, color, a) => {
    ctx.save();
    ctx.globalAlpha = a;
    ctx.fillStyle = color;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.font = `italic ${size}px KaTeX_Math`;
    ctx.fillText(str, x, y);
    ctx.restore();
  };

  const smoothstep = M.ss;
  const winf = (t, a, b, r = 0.3) => smoothstep((t - a) / r) * smoothstep((b - t) / r);
  // a window that wraps over the loop point (caption 1 is on screen at both ends of the film): on for t < a and for t > b
  const winWrap = (t, a, b, r = 0.3) =>
    t <= DUR / 2 ? smoothstep((a - t) / r) : smoothstep((t - b) / r);
  const D2R = M.D2R;
  const PHC = [RED, BLUE, PURPLE];
  const NOTE = M.NOTE_NAMES;

  // ================================================================ geometry of the circuit
  const WX = 165,
    WY = [480, 565, 650],
    WR = 34; // the three phase wheels
  const LEGX = [340, 480, 620]; // the three legs (a, b, c)
  const YT = 372,
    YB = 752; // the rails
  const TY_TOP = 425,
    TY_BOT = 700; // centres of the upper and lower thyristors
  const LX = 780,
    LY0 = 450,
    LY1 = 670; // the load
  const THY = [
    [0, 1], // T1: leg a, upper
    [2, 0], // T2: leg c, lower
    [1, 1], // T3: leg b, upper
    [0, 0], // T4: leg a, lower
    [2, 1], // T5: leg c, upper
    [1, 0], // T6: leg b, lower
  ];
  const thyPos = (i) => [LEGX[THY[i][0]], THY[i][1] ? TY_TOP : TY_BOT];
  const thyPhase = (i) => THY[i][0];

  // polylines of the current for a segment s: source -> upper thyristor -> load -> lower thyristor -> source
  const pathFor = (s) => {
    const pt = M.TOP_PH[s],
      pb = M.BOT_PH[s];
    const a = [
      [WX + WR, WY[pt]],
      [LEGX[pt], WY[pt]],
      [LEGX[pt], TY_TOP + 28],
      [LEGX[pt], TY_TOP - 28],
      [LEGX[pt], YT],
      [LX, YT],
      [LX, LY0],
    ];
    const b = [
      [LX, LY1],
      [LX, YB],
      [LEGX[pb], YB],
      [LEGX[pb], TY_BOT + 28],
      [LEGX[pb], TY_BOT - 28],
      [LEGX[pb], WY[pb]],
      [WX + WR, WY[pb]],
    ];
    return { a, b, pt, pb };
  };
  const plen = (pts) => {
    let L = 0;
    for (let i = 1; i < pts.length; i++)
      L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    return L;
  };
  const pointAt = (pts, d) => {
    for (let i = 1; i < pts.length; i++) {
      const L = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      if (d <= L || i === pts.length - 1) {
        const f = Math.min(1, d / L);
        return [
          pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f,
          pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f,
        ];
      }
      d -= L;
    }
    return pts[pts.length - 1];
  };
  const PATHS = [0, 1, 2, 3, 4, 5].map(pathFor);

  // ================================================================ the state at time t
  // output as seen by the eye: averaged over the last 5 degrees so firing steps glide
  function smoothVo(th, al) {
    let s = 0;
    for (let k = 0; k < 6; k++) s += M.vo(th - k * 1.0 * D2R, al);
    return s / 6;
  }

  function stateAt(t) {
    const x = M.wrap(t);
    const th = M.theta(x);
    const al = M.alphaDeg(x);
    const [s, pos] = M.seg(th, al);
    const posDeg = pos * 60;
    const aCur = smoothstep(posDeg / 14);
    const w = [0, 0, 0, 0, 0, 0];
    w[s] += aCur;
    w[(s + 5) % 6] += 1 - aCur;
    const inten = [0, 0, 0, 0, 0, 0];
    for (let q = 0; q < 6; q++) {
      inten[M.TOP_T[q]] += w[q];
      inten[M.BOT_T[q]] += w[q];
    }
    // the gate pulses: age of the last pulse of every thyristor
    const age = [9, 9, 9, 9, 9, 9];
    for (const p of M.PULSES) {
      let d = x - p.t;
      if (d < -DUR / 2) d += DUR;
      if (d > DUR / 2) d -= DUR;
      if (d >= 0 && d < age[p.thy]) age[p.thy] = d;
    }
    return { x, th, al, s, w, inten, age, vo: smoothVo(th, al) };
  }

  // ================================================================ drawing
  function drawWheels(S) {
    for (let k = 0; k < 3; k++) {
      const cx = WX,
        cy = WY[k];
      const phi = S.th - k * 120 * D2R;
      ctx.save();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = PHC[k];
      ctx.lineWidth = 3;
      ctx.shadowColor = PHC[k];
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.arc(cx, cy, WR, 0, TWO_PI);
      ctx.stroke();
      ctx.restore();
      const tip = [cx + (WR - 6) * Math.cos(phi), cy - (WR - 6) * Math.sin(phi)];
      line([[cx, cy], tip], PHC[k], 3.5, 1, 8);
      dot(tip[0], tip[1], 5.5, PHC[k], 1, 12);
      // the instantaneous voltage as a dot that slides on a small vertical rule at the left of the wheel
      const vv = Math.sin(phi);
      line(
        [
          [cx - WR - 22, cy - WR + 4],
          [cx - WR - 22, cy + WR - 4],
        ],
        PHC[k],
        1.5,
        0.35,
        0,
      );
      dot(cx - WR - 22, cy - (WR - 4) * vv, 5, PHC[k], 1, 12);
      glyph(M.PH_NAMES[k], cx - WR - 46, cy, 30, PHC[k], 1);
    }
  }
  function wire(pts, color, alpha) {
    line(pts, color, 3, alpha, 0);
  }
  function thyristor(i, S) {
    const [x, y] = thyPos(i);
    const col = PHC[thyPhase(i)];
    const on = Math.min(1, S.inten[i]);
    const att = smoothstep(S.age[i] / 0.07);
    const fl = Math.exp(-S.age[i] / 0.16) * (S.age[i] < 0.9 ? 1 : 0) * att;
    const a = 0.45 + 0.55 * on;
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.fillStyle = `rgba(255,255,255,.92)`;
    ctx.beginPath();
    ctx.moveTo(x - 18, y + 20);
    ctx.lineTo(x + 18, y + 20);
    ctx.lineTo(x, y - 18);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    ctx.save();
    ctx.globalAlpha = 0.18 * on;
    ctx.fillStyle = col;
    ctx.beginPath();
    ctx.moveTo(x - 18, y + 20);
    ctx.lineTo(x + 18, y + 20);
    ctx.lineTo(x, y - 18);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
    ctx.save();
    ctx.globalAlpha = a;
    ctx.strokeStyle = on > 0.05 ? col : WHITE;
    ctx.lineWidth = 3;
    ctx.shadowColor = col;
    ctx.shadowBlur = 16 * on;
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(x - 18, y + 20);
    ctx.lineTo(x + 18, y + 20);
    ctx.lineTo(x, y - 18);
    ctx.closePath();
    ctx.moveTo(x - 22, y - 20);
    ctx.lineTo(x + 22, y - 20);
    ctx.stroke();
    ctx.restore();
    // the gate: a stub with a terminal, and the spark of its pulse
    const gx = x + 46,
      gy = y + 8;
    line(
      [
        [x + 9, y + 6],
        [x + 22, y + 8],
        [gx, gy],
      ],
      WHITE,
      2,
      0.5 + 0.5 * fl,
      0,
    );
    dot(gx, gy, 5, fl > 0.05 ? col : WHITE, 0.45 + 0.5 * fl, 8 + 14 * fl);
    if (S.age[i] < 0.5) {
      const f = S.age[i] / 0.5;
      ctx.save();
      ctx.globalAlpha = (1 - f) * 0.9 * att;
      ctx.strokeStyle = col;
      ctx.lineWidth = 3;
      ctx.shadowColor = col;
      ctx.shadowBlur = 14;
      ctx.beginPath();
      ctx.arc(gx, gy, 7 + 40 * f, 0, TWO_PI);
      ctx.stroke();
      ctx.restore();
      // the note it plays
      glyphL(NOTE[i], gx + 18, gy - 26 - 18 * f, 30, WHITE, (1 - f * f) * 0.95);
    }
    glyphL("T" + (i + 1), x - 62, y, 24, col, 0.85);
  }
  function drawCircuit(S, aS1) {
    // wires of the bridge
    for (let k = 0; k < 3; k++) {
      wire(
        [
          [WX + WR, WY[k]],
          [LEGX[k], WY[k]],
        ],
        WHITE,
        0.28,
      );
      wire(
        [
          [LEGX[k], TY_TOP + 20],
          [LEGX[k], TY_BOT - 20],
        ],
        WHITE,
        0.28,
      );
      wire(
        [
          [LEGX[k], YT],
          [LEGX[k], TY_TOP - 20],
        ],
        WHITE,
        0.28,
      );
      wire(
        [
          [LEGX[k], TY_BOT + 20],
          [LEGX[k], YB],
        ],
        WHITE,
        0.28,
      );
      dot(LEGX[k], WY[k], 5, PHC[k], 0.9, 6);
    }
    wire(
      [
        [LEGX[0], YT],
        [LX, YT],
        [LX, LY0],
      ],
      WHITE,
      0.28,
    );
    wire(
      [
        [LX, LY1],
        [LX, YB],
        [LEGX[0], YB],
      ],
      WHITE,
      0.28,
    );
    // the load: a resistor, filled by the output voltage
    const zz = [[LX, LY0]];
    for (let q = 0; q < 6; q++)
      zz.push([LX + (q % 2 ? 16 : -16), LY0 + 18 + (q * (LY1 - LY0 - 36)) / 5]);
    zz.push([LX, LY1]);
    const vn = Math.max(0, S.vo) / 1.8;
    line(zz, WHITE, 3.5, 0.4 + 0.6 * Math.min(1, vn * 1.6), 10 * vn);
    glyph("R", LX + 52, (LY0 + LY1) / 2, 30, WHITE, 0.9);
    // the output voltage as a bar next to the load
    const bh = (LY1 - LY0) * vn;
    ctx.save();
    ctx.globalAlpha = 0.85;
    ctx.fillStyle = PHC[M.TOP_PH[S.s]];
    ctx.shadowColor = PHC[M.TOP_PH[S.s]];
    ctx.shadowBlur = 10;
    ctx.fillRect(LX + 84, LY1 - bh, 14, bh);
    ctx.restore();
    rect(LX + 84, LY0, LX + 98, LY1, WHITE, 1.2, 0.3, 0);
    glyph("v", LX + 91, LY0 - 18, 26, WHITE, 0.9);
    // the path of the current: the commutating pair fades in, the one before it fades out
    for (let q = 0; q < 6; q++) {
      const wq = S.w[q];
      if (wq < 0.01) continue;
      const P = PATHS[q];
      line(P.a, PHC[P.pt], 4, 0.85 * wq, 12 * wq);
      line(P.b, PHC[P.pb], 4, 0.85 * wq, 12 * wq);
      // moving charges
      const la = plen(P.a),
        lb = plen(P.b),
        tot = la + lb + 120;
      // n equal gaps round the closed path; 52 laps per film, so the flow closes at the loop point
      const nq = Math.round(tot / 52),
        gap = tot / nq;
      for (let j = 0; j < nq; j++) {
        const u = (j * gap + (S.x / M.DUR) * 52 * gap) % tot;
        let p, c;
        if (u < la) {
          p = pointAt(P.a, u);
          c = PHC[P.pt];
        } else if (u < la + 120) {
          p = [LX, LY0 + (u - la) * ((LY1 - LY0) / 120)];
          c = WHITE;
        } else {
          p = pointAt(P.b, u - la - 120);
          c = PHC[P.pb];
        }
        dot(p[0], p[1], 5, c, wq, 10);
      }
    }
    for (let i = 0; i < 6; i++) thyristor(i, S);
    drawWheels(S);
    // the labels of the first stage (they wrap over the loop point)
    if (aS1 > 0.01) {
      glyphL("3-PHASE SOURCE", WX - 66, 404, 24, WHITE, aS1);
      line(
        [
          [WX, 410],
          [WX, 440],
        ],
        WHITE,
        1.5,
        0.5 * aS1,
        0,
      );
      glyphL("SIX THYRISTORS", LEGX[0] - 10, 342, 24, WHITE, aS1);
      glyphL("DC LOAD", LX - 52, 408, 24, WHITE, aS1);
    }
    glyphL("50 HZ SHOWN 150 TIMES SLOWER", PA[0] + PA[2] - 20 - 372, 352, 18, WHITE, 0.55);
    void aS1;
  }

  // ---------------------------------------------------------------- the plot: the output over one supply cycle
  const PX0 = 130,
    PX1 = 915, // leaves room on the right for the V_dc label and keeps the T6 label inside the panel
    PY0 = 1082, // the degree labels sit 15 px above the panel's bottom edge
    PK = 112; // v_o reaches sqrt(3) = 1.73: the top of the curves is at y = 888, below every label
  const X = (deg) => PX0 + (deg * (PX1 - PX0)) / 360;
  const Y = (v) => PY0 - v * PK;
  function drawPlot(S, aTick, aLine, aAl) {
    // axes
    line(
      [
        [PX0, PY0],
        [PX1, PY0],
      ],
      WHITE,
      1.5,
      0.45,
      0,
    );
    line(
      [
        [PX0, PY0 + 4],
        [PX0, Y(1.9)],
      ],
      WHITE,
      1.5,
      0.3,
      0,
    );
    for (let q = 0; q <= 6; q++) {
      const xx = X(q * 60);
      line(
        [
          [xx, PY0],
          [xx, PY0 + 8],
        ],
        WHITE,
        1.5,
        0.5,
        0,
      );
      numText(String(q * 60), "°", xx, PY0 + 24, 18, WHITE, 0.6);
    }
    glyphL("v_o", PX0 + 6, Y(1.95), 22, WHITE, 0.8);
    // the six line voltages (faint): the output is the top of them
    for (let s = 0; s < 6; s++) {
      const pts = [];
      for (let d = 0; d <= 360; d += 4) pts.push([X(d), Y(M.vLine(s, d * D2R))]);
      line(pts, PHC[M.TOP_PH[s]], 1.6, 0.12 + 0.5 * aLine, 0);
    }
    // the output (thick), by segment, the live one brighter
    const al = S.al;
    let cur = null,
      pts = [];
    const flush = () => {
      if (cur !== null && pts.length > 1) {
        const wq = S.w[cur];
        // fill
        ctx.save();
        ctx.globalAlpha = 0.07 + 0.14 * wq;
        ctx.fillStyle = PHC[M.TOP_PH[cur]];
        ctx.beginPath();
        ctx.moveTo(pts[0][0], PY0);
        pts.forEach((p) => ctx.lineTo(p[0], p[1]));
        ctx.lineTo(pts[pts.length - 1][0], PY0);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
        line(pts, PHC[M.TOP_PH[cur]], 4.5, 0.55 + 0.45 * wq, 4 + 12 * wq);
      }
      pts = [];
    };
    for (let d = 0; d <= 360; d += 0.2) {
      const th = d * D2R;
      const [s] = M.seg(th, al);
      if (s !== cur) {
        const lastP = pts.length ? pts[pts.length - 1] : null;
        flush();
        cur = s;
        if (lastP) pts.push(lastP);
      }
      pts.push([X(d), Y(M.vo(th, al))]);
    }
    flush();
    // the average
    const yv = Y(M.VDC(al));
    line(
      [
        [PX0, yv],
        [PX1, yv],
      ],
      WHITE,
      2.5,
      0.9,
      6,
      [14, 9],
    );
    glyphL("V_dc", PX1 + 12, yv, 24, WHITE, 0.95);
    // the gate pulses on the axis: a tick at 30 + alpha + 60 n, labelled with the thyristor and its note
    for (let n = 0; n < 6; n++) {
      let dg = 30 + al + 60 * n;
      if (dg >= 360) dg -= 360; // the pulse of the next cycle: shown at the left, faded near the ends so it never pops or leaves the plot
      const edge = Math.max(0, Math.min(1, dg / 14, (360 - dg) / 14));
      const xx = X(dg);
      const col = PHC[thyPhase(n)];
      const fl = S.age[n] < 0.9 ? Math.exp(-S.age[n] / 0.2) * smoothstep(S.age[n] / 0.07) : 0;
      line(
        [
          [xx, PY0],
          [xx, 892],
        ],
        col,
        1.5,
        edge * (0.12 + 0.3 * aTick + 0.6 * fl),
        0,
        [5, 6],
      );
      line(
        [
          [xx, 836],
          [xx, 810],
        ],
        col,
        4,
        edge * (0.5 + 0.5 * Math.max(aTick, fl)),
        6 * fl,
      );
      glyph("T" + (n + 1), xx, 798, 24, col, edge * (0.5 + 0.5 * Math.max(aTick, fl)));
      if (aTick > 0.01 || fl > 0.02) glyph(NOTE[n], xx, 776, 28, WHITE, edge * Math.max(aTick * 0.9, fl));
    }
    // the cursor
    const dc = (((S.th / D2R) % 360) + 360) % 360;
    const cxp = X(dc);
    const ce = Math.min(1, Math.min(dc, 360 - dc) / 14);
    line(
      [
        [cxp, PY0 + 2],
        [cxp, Y(1.85)],
      ],
      WHITE,
      2,
      0.5 * ce,
      4,
    );
    dot(cxp, Y(S.vo), 8, WHITE, ce, 16);
    // alpha: the delay of the pulses, from the natural point (30 deg)
    if (aAl > 0.01 && al > 0.5) {
      line(
        [
          [X(30), 858],
          [X(30 + al), 858],
        ],
        WHITE,
        3,
        aAl,
        6,
      );
      line(
        [
          [X(30), 848],
          [X(30), 868],
        ],
        WHITE,
        2,
        aAl * 0.8,
        0,
      );
      glyphL("α = " + Math.round(al) + "°", X(30 + al) + 14, 858, 26, WHITE, aAl);
    }
  }

  function draw(t) {
    const S = stateAt(t);
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, 1080, 1920);
    const x = S.x;
    const aS1 = winWrap(x, 3.4, 16.6, 0.3);
    const aTick = winf(x, M.WIN.ticks[0], M.WIN.ticks[1], 0.35);
    const aLine = winf(x, M.WIN.line[0], M.WIN.line[1], 0.35);
    const aAl = winf(x, M.WIN.alpha[0], M.WIN.alpha[1], 0.35);
    ctx.save();
    ctx.beginPath();
    ctx.rect(PA[0] + 2, PA[1] + 2, PA[2] - 4, PA[3] - 4);
    ctx.clip();
    // the camera never rests: a push-in every 6 s, a drift between the circuit and the plot every 9 s, a small punch on every gate pulse
    // (all periodic in the loop; zoom 1 and no pan at t = 0; the stage-1 labels sit near the window edge, so they limit the push)
    const bob = 0.5 - 0.5 * Math.cos((TWO_PI * x) / 6);
    const drift = Math.sin((TWO_PI * x) / 9);
    const free = 1 - aS1;
    let kick = 0;
    for (let i = 0; i < 6; i++)
      kick = Math.max(
        kick,
        smoothstep(S.age[i] / 0.2) * Math.exp(-S.age[i] / 0.3) * (S.age[i] < 1.2 ? 1 : 0),
      );
    const zoom = 1; // no push-in: it cropped the wheels and T6 at the panel edges (the content moves, the frame does not)
    const cy = 724;
    // the left edge of the wheels stays inside the window: the pan follows the push, plus a slow sway; the drift moves the scene down only
    const px = 0;
    const dy = 0;
    ctx.translate(540 + px, cy + dy);
    ctx.scale(zoom, zoom);
    ctx.translate(-540, -cy);
    drawCircuit(S, aS1);
    drawPlot(S, aTick, aLine, aAl);
    // the bracket "6 humps" in stage 3
    if (aLine > 0.01) {
      line(
        [
          [X(30), 842],
          [X(30), 836],
          [X(360), 836],
        ],
        WHITE,
        0,
        0,
        0,
      );
      glyph("6 HUMPS = 6 PULSES", PX0 + 300, 861, 24, WHITE, aLine);
    }
    ctx.restore();
    // readouts
    numText(String(Math.round(S.al)), "°", 240, 1226, 46, WHITE, 1);
    numText(Math.cos(S.al * D2R).toFixed(2), "", 540, 1226, 46, RED, 1);
    numText((Math.max(0, S.vo) / Math.sqrt(3)).toFixed(2), "", 840, 1226, 46, PURPLE, 1);
  }

  window.__state = (t) => ({ al: M.alphaDeg(t) });
  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
