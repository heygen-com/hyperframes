// Timeline for "THREE PULSES, ONE LAW" (18.0 s, a seamless loop).
// The pulse x(t) and its spectrum X(f), the nulls and the 2/tau bracket are drawn on a canvas from the time alone (hf-seek protocol) under a moving camera; the captions are GSAP.
(function () {
  const CFG = window.__CFG;
  const { DUR, TP, ROW, TIME, FREQ, POSES, HOLDS, MOVES, DRIFT, SWAPS, PA } = CFG;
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
  const STAGECOL = { 1: "#FF0044", 2: "#0072DC", 3: "#B026FF", 4: "#FF0044", 5: "#B026FF" };
  const rgba = (hex, al) => "rgba(" + [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16)).join(",") + "," + al + ")";
  let curBanner = "#bn1",
    curCount = "#c1",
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
    hit(tc, "snap", "#c" + g);
    cswap("#c" + g, tc);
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
  // ================================================================ the maths (mirrors build.mjs) and the camera
  const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2;
  const ezE = (x) => {
    const g = (u) => (u < 0.5 ? Math.pow(2, 12 * u - 6) / 2 : 1 - Math.pow(2, -12 * u + 6) / 2);
    const u = Math.min(1, Math.max(0, x));
    return (g(u) - g(0)) / (g(1) - g(0));
  };
  const EASE = { ez, ezE };
  const tauOf = (t) =>
    Math.exp(
      TP.a +
        TP.b * Math.sin((TWO_PI * TP.n * t) / DUR + TP.phi) +
        TP.c * Math.sin((TWO_PI * 2 * TP.n * t) / DUR + TP.psi),
    );
  const sinc = (x) => (Math.abs(x) < 1e-12 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x));
  const SHAPES = ["rect", "tri", "gauss"];
  const xt = (shape, tau, t) =>
    shape === "rect"
      ? Math.abs(t) < tau / 2
        ? 1
        : 0
      : shape === "tri"
        ? Math.max(0, 1 - Math.abs(t) / tau)
        : Math.exp((-Math.PI * t * t) / (tau * tau));
  const Xf = (shape, tau, f) =>
    shape === "rect"
      ? tau * sinc(tau * f)
      : shape === "tri"
        ? tau * sinc(tau * f) * sinc(tau * f)
        : tau * Math.exp(-Math.PI * tau * tau * f * f);
  const baseCam = (t) => {
    const x = ((t % DUR) + DUR) % DUR;
    for (const [a, b, t0, t1, f] of MOVES)
      if (x >= t0 && x < t1) {
        const e = EASE[f]((x - t0) / (t1 - t0));
        return POSES[a].map((v, i) => v + (POSES[b][i] - v) * e);
      }
    for (const [p, t0, t1] of HOLDS) if (x >= t0 && x <= t1) return POSES[p].slice();
    return POSES.wide.slice();
  };
  const cam = (t) => {
    const b = baseCam(t);
    return [
      b[0] + DRIFT.ax * Math.sin((TWO_PI * DRIFT.fx * t) / DUR + DRIFT.px),
      b[1] + DRIFT.ay * Math.sin((TWO_PI * DRIFT.fy * t) / DUR + DRIFT.py),
      b[2] * (1 + DRIFT.az * Math.sin((TWO_PI * DRIFT.fz * t) / DUR + DRIFT.pz)),
    ];
  };

  const NAMES = [
    ["rect", "sinc"],
    ["triangle", "sinc · sinc"],
    ["Gaussian", "Gaussian"],
  ];
  const tcx = TIME.x0 + TIME.w / 2; // centre of the pulse plot
  const fcx = FREQ.x0 + FREQ.w / 2; // centre of the spectrum plot
  function tick(txt, x, y, a) {
    ctx.save();
    ctx.globalAlpha = a === undefined ? 0.65 : a;
    ctx.fillStyle = WHITE;
    ctx.font = "22px KaTeX_Main";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(txt, x, y);
    ctx.restore();
  }
  function drawRow(k, tau, w1) {
    const top = ROW.top[k],
      y0 = top + ROW.base;
    const tX = (t) => tcx + TIME.per * t,
      tY = (v) => y0 - TIME.sc * v;
    const fX = (f) => fcx + FREQ.per * f,
      fY = (v) => y0 - FREQ.sc * v;
    const sh = SHAPES[k];
    const xl = TIME.x0,
      xr = TIME.x0 + TIME.w,
      fl = FREQ.x0,
      fr = FREQ.x0 + FREQ.w;
    // grids and axes
    for (let s = -2; s <= 2; s++)
      line(
        [
          [tX(s), tY(1.1)],
          [tX(s), y0 + 8],
        ],
        WHITE,
        1.5 * w1,
        s === 0 ? 0.28 : 0.09,
        0,
      );
    for (let f = -4; f <= 4; f += 2)
      line(
        [
          [fX(f), top + 24],
          [fX(f), y0 + 8],
        ],
        WHITE,
        1.5 * w1,
        f === 0 ? 0.28 : 0.09,
        0,
      );
    line(
      [
        [xl, y0],
        [xr, y0],
      ],
      WHITE,
      2.5 * w1,
      0.45,
      0,
    );
    line(
      [
        [fl, y0],
        [fr, y0],
      ],
      WHITE,
      2.5 * w1,
      0.45,
      0,
    );
    line(
      [
        [xl, tY(1)],
        [xr, tY(1)],
      ],
      WHITE,
      1.5 * w1,
      0.12,
      0,
      [8 * w1, 8 * w1],
    );
    for (let s = -2; s <= 2; s++) tick(String(s).replace("-", "−"), tX(s), y0 + 26);
    for (let f = -4; f <= 4; f += 2) tick(String(f).replace("-", "−"), fX(f), y0 + 26);
    glyph(NAMES[k][0], xl + 12 + NAMES[k][0].length * 7, top + 14, 26, WHITE, 0.95);
    glyph(NAMES[k][1], fl + 12 + NAMES[k][1].length * 7, top + 14, 26, WHITE, 0.95);
    glyph("t", xr + 14, y0 - 16, 24, WHITE, 0.8);
    glyph("f", fr + 14, y0 - 16, 24, WHITE, 0.8);
    // the pulse x(t): the ghost of the 1 s pulse, the live pulse filled
    const NT = 260;
    const ghostT = [],
      liveT = [];
    for (let i = 0; i <= NT; i++) {
      const t = -2 + (4 * i) / NT;
      ghostT.push([tX(t), tY(xt(sh, 1, t))]);
      liveT.push([tX(t), tY(xt(sh, tau, t))]);
    }
    if (sh === "rect") {
      // keep the vertical edges sharp
      const e = (tau0) => [
        [tX(-2), tY(0)],
        [tX(-tau0 / 2), tY(0)],
        [tX(-tau0 / 2), tY(1)],
        [tX(tau0 / 2), tY(1)],
        [tX(tau0 / 2), tY(0)],
        [tX(2), tY(0)],
      ];
      line(e(1), PURPLE, 2.5 * w1, 0.4, 0, [9 * w1, 9 * w1]);
      ctx.save();
      ctx.globalAlpha = 0.2;
      ctx.fillStyle = BLUE;
      ctx.fillRect(tX(-tau / 2), tY(1), TIME.per * tau, TIME.sc);
      ctx.restore();
      line(e(tau), BLUE, 6 * w1, 1, 12);
    } else {
      line(ghostT, PURPLE, 2.5 * w1, 0.4, 0, [9 * w1, 9 * w1]);
      ctx.save();
      ctx.globalAlpha = 0.2;
      ctx.fillStyle = BLUE;
      ctx.beginPath();
      ctx.moveTo(liveT[0][0], y0);
      for (const p of liveT) ctx.lineTo(p[0], p[1]);
      ctx.lineTo(liveT[liveT.length - 1][0], y0);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
      line(liveT, BLUE, 6 * w1, 1, 12);
    }
    // the spectrum X(f): the ghost, the live curve, the main lobe filled, the markers at +-1/tau
    const NF = 300;
    const ghostF = [],
      liveF = [],
      lobe = [];
    for (let i = 0; i <= NF; i++) {
      const f = -4 + (8 * i) / NF;
      ghostF.push([fX(f), fY(Xf(sh, 1, f))]);
      liveF.push([fX(f), fY(Xf(sh, tau, f))]);
      if (Math.abs(f) <= 1 / tau) lobe.push([fX(f), fY(Xf(sh, tau, f))]);
    }
    line(ghostF, PURPLE, 2.5 * w1, 0.4, 0, [9 * w1, 9 * w1]);
    if (lobe.length > 2) {
      ctx.save();
      ctx.globalAlpha = 0.2;
      ctx.fillStyle = PURPLE;
      ctx.beginPath();
      ctx.moveTo(lobe[0][0], y0);
      for (const p of lobe) ctx.lineTo(p[0], p[1]);
      ctx.lineTo(lobe[lobe.length - 1][0], y0);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
    line(liveF, PURPLE, 6 * w1, 1, 12);
    const n = 1 / tau;
    for (const sg of [-1, 1]) {
      if (n <= 4.05) {
        line(
          [
            [fX(sg * n), y0 - 3],
            [fX(sg * n), top + 34],
          ],
          WHITE,
          2 * w1,
          0.3,
          0,
          [6 * w1, 7 * w1],
        );
        dot(fX(sg * n), fY(Xf(sh, tau, sg * n)), 8 * w1, WHITE, 1, 12);
        if (sh !== "gauss") dot(fX(sg * n), y0, 4 * w1, RED, 1, 0);
      }
    }
    dot(fX(0), fY(tau), 8 * w1, WHITE, 1, 12);
  }
  function drawWorld(t, z) {
    const w1 = 1 / z; // one screen pixel in world units
    const cm_ = cam(t);
    const hx = 450 / cm_[2] + 80,
      hy = 380 / cm_[2] + 80;
    const gx0 = Math.floor((cm_[0] - hx) / 60) * 60,
      gy0 = Math.floor((cm_[1] - hy) / 60) * 60;
    for (let gx = gx0; gx < cm_[0] + hx; gx += 60)
      for (let gy = gy0; gy < cm_[1] + hy; gy += 60) dot(gx, gy, 2.2 * w1, WHITE, 0.14, 0);
    const tau = tauOf(t);
    for (let k = 0; k < 3; k++) drawRow(k, tau, w1);
  }

  function drawNumbers(t) {
    const tau = tauOf(t);
    numText(tau.toFixed(2), "s", 240, 1200, 46, WHITE, 1);
    numText((1 / tau).toFixed(2), "Hz", 540, 1200, 46, PURPLE, 1);
    numText((1).toFixed(2), "", 840, 1200, 46, WHITE, 1);
  }
  function draw(t) {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, 1080, 1920);
    const c = cam(t);
    ctx.save();
    ctx.beginPath();
    ctx.rect(PA[0] + 2, PA[1] + 2, PA[2] - 4, PA[3] - 4);
    ctx.clip();
    ctx.translate(PA[0] + PA[2] / 2, PA[1] + PA[3] / 2);
    ctx.scale(c[2], c[2]);
    ctx.translate(-c[0], -c[1]);
    drawWorld(t, c[2]);
    ctx.restore();
    drawNumbers(t);
  }

  window.__state = (t) => ({ cam: cam(t), tau: tauOf(t) });
  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
