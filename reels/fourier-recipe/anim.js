// Timeline for "FOURIER SERIES" (18.0 s, a seamless loop).
// Rows of sines, their sum, the ideal wave and the bars of the recipe are drawn on a canvas from the time alone (hf-seek protocol) under a moving camera; the captions are GSAP.
(function () {
  const CFG = window.__CFG;
  const {
    DUR,
    KMAX,
    NSTART,
    NEND,
    NFALL0,
    NFALL1,
    MORPH,
    SCROLL,
    NG,
    NAMES,
    CHK,
    POSES,
    HOLDS,
    MOVES,
    DRIFT,
    SWAPS,
    PA,
  } = CFG;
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
  let curBanner = "#bn1",
    curCount = "#c1",
    curForm = "#f1";
  function bnSwap(n, t) {
    ft(curBanner, { opacity: 1 }, { opacity: 0, duration: 0.2, ease: "power1.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.2, ease: "power1.out" }, t + 0.08);
    curBanner = n;
  }
  function cswap(n, t) {
    ft(curCount, { opacity: 1 }, { opacity: 0, duration: 0.12, ease: "power1.in" }, t);
    ft(
      n,
      { opacity: 0, scale: 1.12 },
      { opacity: 1, scale: 1, duration: 0.4, ease: "power3.out" },
      t,
    );
    curCount = n;
  }
  function fswap(n, t) {
    ft(curForm, { opacity: 1 }, { opacity: 0, duration: 0.15, ease: "power1.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.2, ease: "power1.out" }, t + 0.16);
    curForm = n;
  }
  for (const [t, g] of SWAPS) {
    hit(t, "click", "#bn" + g);
    bnSwap("#bn" + g, t);
    const tc = Math.round((t + 0.2) * 10) / 10;
    hit(tc, "snap", "#c" + g);
    cswap("#c" + g, tc);
    fswap("#f" + g, tc);
  }
  tl.to({}, { duration: 0.0001 }, DUR - 0.0001);
  if (used.size !== CUES.length) throw new Error("some CUES entries have no visual event");
  window.__CUES = EXPORT.sort((a, b) => a.t - b.t || a.kind.localeCompare(b.kind));

  // ================================================================ canvas
  const cvs = document.getElementById("cv");
  const ctx = cvs.getContext("2d");
  const DPR = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  cvs.width = Math.round(1080 * DPR);
  cvs.height = Math.round(1920 * DPR);
  const BLUE = "#0088FF",
    RED = "#FF0044",
    PURPLE = "#B026FF",
    WHITE = "#FFFFFF";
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
    if (blur) {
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
    ctx.shadowBlur = blur === undefined ? 14 : blur;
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
    ctx.shadowBlur = 8;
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
  const wrap = (t) => ((t % DUR) + DUR) % DUR;
  const baseCam = (t) => {
    const x = wrap(t);
    for (const [a, b, t0, t1, f] of MOVES)
      if (x >= t0 && x < t1) {
        const e = EASE[f]((x - t0) / (t1 - t0));
        return POSES[a].map((v, i) => v + (POSES[b][i] - v) * e);
      }
    for (const [p, t0, t1] of HOLDS) if (x >= t0 && x <= t1) return POSES[p].slice();
    return POSES.ov.slice();
  };
  const cam = (t) => {
    const b = baseCam(t);
    return [
      b[0] + DRIFT.ax * Math.sin((TWO_PI * DRIFT.fx * t) / DUR + DRIFT.px),
      b[1] + DRIFT.ay * Math.sin((TWO_PI * DRIFT.fy * t) / DUR + DRIFT.py),
      b[2] * (1 + DRIFT.az * Math.sin((TWO_PI * DRIFT.fz * t) / DUR + DRIFT.pz)),
    ];
  };
  const ss = (x) => {
    const u = Math.min(1, Math.max(0, x));
    return u * u * (3 - 2 * u);
  };
  // the recipes
  const aSq = (k) => (k % 2 ? 4 / (Math.PI * k) : 0);
  const aTri = (k) =>
    k % 2 ? (8 / (Math.PI * Math.PI * k * k)) * (((k - 1) / 2) % 2 ? -1 : 1) : 0;
  const aSaw = (k) => (2 / (Math.PI * k)) * (k % 2 ? 1 : -1);
  const tSq = (x) => Math.sign(Math.sin(x));
  const tTri = (x) => (2 / Math.PI) * Math.asin(Math.sin(x));
  const tSaw = (x) => ((((x + Math.PI) % TWO_PI) + TWO_PI) % TWO_PI) / Math.PI - 1;
  const nOf = (t) => {
    const x = wrap(t);
    if (x < NSTART) return 1;
    if (x < NEND) return 1 + (KMAX - 1) * ez((x - NSTART) / (NEND - NSTART));
    if (x < NFALL0) return KMAX;
    if (x < NFALL1) return 1 + (KMAX - 1) * (1 - ez((x - NFALL0) / (NFALL1 - NFALL0)));
    return 1;
  };
  const pOf = (t) => {
    const x = wrap(t);
    let cur = 0;
    for (const [t0, t1, a, b] of MORPH) {
      if (x >= t1) cur = b;
      else if (x >= t0) {
        const e = ez((x - t0) / (t1 - t0));
        const p = [0, 0, 0];
        p[a] = 1 - e;
        p[b] += e;
        return p;
      }
    }
    const p = [0, 0, 0];
    p[cur] = 1;
    return p;
  };
  const wk = (n, k) => ss(n - k + 1);
  const full = (p, k) => p[0] * aSq(k) + p[1] * aTri(k) + p[2] * aSaw(k);
  const coef = (t, k) => full(pOf(t), k) * wk(nOf(t), k);
  const errPct = (t) => {
    const p = pOf(t),
      a = [];
    for (let k = 1; k <= KMAX; k++) a.push(coef(t, k));
    let se = 0,
      st = 0;
    for (let j = 0; j < NG; j++) {
      const x = (TWO_PI * (j + 0.5)) / NG;
      let S = 0;
      for (let k = 1; k <= KMAX; k++) S += a[k - 1] * Math.sin(k * x);
      const T = p[0] * tSq(x) + p[1] * tTri(x) + p[2] * tSaw(x);
      se += (S - T) * (S - T);
      st += T * T;
    }
    return 100 * Math.sqrt(se / st);
  };
  const PH = (t) => TWO_PI * (((SCROLL * t) / DUR) % 1);
  // the page must reproduce the build's maths exactly
  for (const [t, n, e, p0, p1, p2, c3, c2] of CHK) {
    const p = pOf(t);
    const bad = [
      [nOf(t), n],
      [errPct(t), e],
      [p[0], p0],
      [p[1], p1],
      [p[2], p2],
      [coef(t, 3), c3],
      [coef(t, 2), c2],
    ].some(([x, y]) => Math.abs(x - y) > 1e-9 * Math.max(1, Math.abs(y)));
    if (bad) throw new Error("the page's maths differs from the build at t = " + t);
  }

  // ================================================================ the drawing (world = canvas pixels)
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
  const fillRect = (x0, y0, x1, y1, color, alpha) => {
    if (alpha <= 0.001 || x1 <= x0 || y1 <= y0) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    ctx.restore();
  };
  function glyphL(str, x, y, size, color, a) {
    ctx.save();
    ctx.globalAlpha = a;
    ctx.fillStyle = color;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.font = `italic ${size}px KaTeX_Math`;
    ctx.fillText(str, x, y);
    ctx.restore();
  }
  const X0 = 185,
    X1 = 860,
    SUMY = 452,
    SUMS = 45,
    ROWY = [585, 631, 677, 723, 769],
    ROWS = 16,
    BARX0 = 200,
    BARDX = 47,
    BARY = 935,
    BARS = 60;
  const thetaAt = (x, t) => (TWO_PI * 2 * (x - X0)) / (X1 - X0) - PH(t);
  function drawSum(t, w1, p, a) {
    rect(X0 - 8, SUMY - 65, X1 + 8, SUMY + 65, WHITE, 1.5 * w1, 0.18, 0);
    for (const g of [-1, 0, 1]) {
      line(
        [
          [X0 - 8, SUMY - SUMS * g],
          [X1 + 8, SUMY - SUMS * g],
        ],
        WHITE,
        1.5 * w1,
        g === 0 ? 0.3 : 0.12,
        0,
      );
      numText(String(g), "", X0 - 20, SUMY - SUMS * g, 20, WHITE, 0.7, "right");
    }
    glyphL("THE SUM OF THE ROWS BELOW (BLUE)", 120, 345, 22, BLUE, 1);
    glyphL("THE IDEAL WAVE (DASHED)", 120, 368, 20, PURPLE, 1);
    const ideal = [],
      sum = [];
    for (let i = 0; i <= 240; i++) {
      const x = X0 + ((X1 - X0) * i) / 240,
        th = thetaAt(x, t);
      const T = p[0] * tSq(th) + p[1] * tTri(th) + p[2] * tSaw(th);
      let S = 0;
      for (let k = 1; k <= KMAX; k++) S += a[k - 1] * Math.sin(k * th);
      ideal.push([x, SUMY - SUMS * T]);
      sum.push([x, SUMY - SUMS * Math.max(-1.42, Math.min(1.42, S))]);
    }
    // the ideal wave: a jump is drawn as a vertical dash, not a slanted line
    line(ideal, PURPLE, 3 * w1 + 0.5, 0.75, 0, [10, 8]);
    line(sum, BLUE, 5 * w1 + 0.5, 1, 12);
  }
  function drawRows(t, w1, a, nn) {
    glyphL("THE SINES THAT ARE ADDED: THE FIRST FIVE", 120, 548, 21, RED, 1);
    for (let k = 1; k <= 5; k++) {
      const y0 = ROWY[k - 1],
        w = wk(nn, k),
        ak = a[k - 1];
      line(
        [
          [X0 - 8, y0],
          [X1 + 8, y0],
        ],
        WHITE,
        1.5 * w1,
        0.14,
        0,
      );
      const pts = [];
      for (let i = 0; i <= 200; i++) {
        const x = X0 + ((X1 - X0) * i) / 200;
        pts.push([x, y0 - ROWS * ak * Math.sin(k * thetaAt(x, t))]);
      }
      const flash = 4 * w * (1 - w);
      line(pts, RED, 3.5 * w1 + 0.5, 0.35 + 0.65 * Math.min(1, w * 2), 8 + 14 * flash);
      glyph(k === 1 ? "+  f" : "+ " + k + "f", 142, y0, 24, WHITE, 0.55 + 0.45 * w);
      numText(ak.toFixed(2), "", 912, y0, 22, RED, 0.45 + 0.55 * w, "right");
      if (flash > 0.01) rect(X0 - 14, y0 - 22, X1 + 14, y0 + 22, RED, 3 * w1, flash, 14);
    }
  }
  function drawBars(t, w1, p, a, nn) {
    glyphL("THE RECIPE: SIZE OF EACH SINE, k = 1 TO 15", 120, 808, 22, WHITE, 1);
    glyphL("FILL = ALREADY IN THE SUM, OUTLINE = FULL SIZE", 120, 832, 20, RED, 1);
    line(
      [
        [BARX0 - 30, BARY],
        [BARX0 + BARDX * (KMAX - 1) + 30, BARY],
      ],
      WHITE,
      2 * w1,
      0.4,
      0,
    );
    for (let k = 1; k <= KMAX; k++) {
      const cx = BARX0 + BARDX * (k - 1),
        fs = Math.abs(full(p, k)) * BARS,
        w = wk(nn, k),
        h = Math.abs(a[k - 1]) * BARS;
      if (fs > 1) rect(cx - 15, BARY - fs, cx + 15, BARY, WHITE, 2 * w1, 0.4, 0, [6, 5]);
      fillRect(cx - 14, BARY - h, cx + 14, BARY, RED, 0.85);
      const flash = 4 * w * (1 - w);
      if (flash > 0.01 && fs > 1)
        rect(cx - 19, BARY - fs - 5, cx + 19, BARY + 5, RED, 3 * w1, flash, 14);
      numText(String(k), "", cx, BARY + 22, 20, WHITE, 0.55 + 0.4 * w);
    }
  }
  function drawWorld(t, z) {
    const w1 = 1 / z;
    const cm_ = cam(t);
    const hx = 450 / cm_[2] + 80,
      hy = 380 / cm_[2] + 80;
    const gx0 = Math.floor((cm_[0] - hx) / 60) * 60,
      gy0 = Math.floor((cm_[1] - hy) / 60) * 60;
    for (let gx = gx0; gx < cm_[0] + hx; gx += 60)
      for (let gy = gy0; gy < cm_[1] + hy; gy += 60) dot(gx, gy, 2.2 * w1, WHITE, 0.14, 0);
    const p = pOf(t),
      nn = nOf(t),
      a = [];
    for (let k = 1; k <= KMAX; k++) a.push(coef(t, k));
    drawSum(t, w1, p, a);
    drawRows(t, w1, a, nn);
    drawBars(t, w1, p, a, nn);
  }
  function drawNumbers(t0) {
    const t = wrap(t0),
      p = pOf(t);
    const r = p.indexOf(Math.max(...p));
    glyph(NAMES[r], 240, 1200, 40, WHITE, 1);
    numText(String(Math.round(nOf(t))), "", 540, 1200, 56, RED, 1);
    numText(errPct(t).toFixed(1), "%", 840, 1200, 52, PURPLE, 1);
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

  window.__state = (t) => ({ cam: cam(t), n: nOf(t), err: errPct(t) });
  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
