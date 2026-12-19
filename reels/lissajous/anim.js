// Timeline for "LISSAJOUS FIGURES: TWO SIGNALS, ONE PICTURE" (18.0 s, a seamless loop).
// An oscilloscope in XY mode: x = sin(a theta), y = sin(b theta + delta). Six figures (a : b = 1:1 1:2 1:3 2:3 3:4 4:5) fade into one another;
// the beam, the edge touches, the two signal tracks and the numbers are drawn on a canvas from the time alone (hf-seek protocol); the
// captions are GSAP. Everything is periodic in the loop length, so the last frame flows into the first one: no hook, no rewind, no flash,
// no call to action.
(function () {
  const CFG = window.__CFG;
  const { DUR, P, STG, ND, D0, TH0, EV, SWAPS, SC, CORE, XF } = CFG;
  const NG = STG.length;
  const tl = gsap.timeline({ paused: true });
  const ft = (target, from, to, at) =>
    tl.fromTo(target, from, Object.assign({ immediateRender: false }, to), at);

  const CUES = CFG.CUES.map((c) => [c[0], c[1]]);
  const EXPORT = [];
  const used = new Set();
  /** every cue is tied to the element that visibly appears at that instant (probed by verify.mjs) */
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
    ft(curForm, { opacity: 1 }, { opacity: 0, duration: 0.18, ease: "power1.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.25, ease: "power1.out" }, t + 0.08);
    curForm = n;
  }
  for (const [t, g] of SWAPS) {
    hit(t, "click", "#bn" + g);
    bnSwap("#bn" + g, t);
    const tc = Math.round((t + 0.2) * 10) / 10;
    hit(tc, "snap", "#c" + g);
    cswap("#c" + g, tc);
    fswap("#f" + g, tc + 0.3);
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
  const clamp01 = (v) => Math.max(0, Math.min(1, v));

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
    ctx.arc(x, y, r, 0, 2 * Math.PI);
    ctx.fill();
    ctx.restore();
  }
  /** a number in the KaTeX digits followed by an optional unit in math italic */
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

  // ---------------------------------------------------------------- the maths of the picture (the same formulas as the build)
  const sm3 = (e) => e * e * (3 - 2 * e);
  const cd = (t, k) => {
    const SEG = DUR / NG;
    const d = Math.abs((((t - SEG * k) % DUR) + DUR) % DUR);
    return Math.min(d, DUR - d);
  };
  const weight = (t, k) => 1 - sm3(clamp01((cd(t, k) - CORE) / XF));
  const delta = (t) => D0 + (TWO_PI * ND * t) / DUR;
  const theta = (t) => TH0 + (TWO_PI * t) / P;
  const COLS = [BLUE, PURPLE, RED, BLUE, PURPLE, RED];
  const X = (u) => SC.cx + SC.A * u,
    Y = (v) => SC.cy - SC.A * v;

  function drawFrame() {
    ctx.save();
    ctx.fillStyle = "rgba(10,10,16,0.55)";
    ctx.fillRect(SC.cx - SC.A, SC.cy - SC.A, 2 * SC.A, 2 * SC.A);
    ctx.restore();
    for (const u of [-0.5, 0, 0.5]) {
      line(
        [
          [X(u), Y(-1)],
          [X(u), Y(1)],
        ],
        WHITE,
        2,
        u === 0 ? 0.28 : 0.12,
        0,
      );
      line(
        [
          [X(-1), Y(u)],
          [X(1), Y(u)],
        ],
        WHITE,
        2,
        u === 0 ? 0.28 : 0.12,
        0,
      );
    }
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,0.55)";
    ctx.lineWidth = 4;
    ctx.strokeRect(SC.cx - SC.A, SC.cy - SC.A, 2 * SC.A, 2 * SC.A);
    ctx.restore();
    // the two tracks: the beam's shadow on the left edge is signal y, on the bottom edge signal x
    line(
      [
        [SC.ly, Y(1)],
        [SC.ly, Y(-1)],
      ],
      WHITE,
      3,
      0.5,
      0,
    );
    line(
      [
        [X(-1), SC.by],
        [X(1), SC.by],
      ],
      WHITE,
      3,
      0.5,
      0,
    );
    for (const v of [-1, 0, 1]) {
      line(
        [
          [SC.ly - 9, Y(v)],
          [SC.ly + 9, Y(v)],
        ],
        WHITE,
        3,
        0.6,
        0,
      );
      line(
        [
          [X(v), SC.by - 9],
          [X(v), SC.by + 9],
        ],
        WHITE,
        3,
        0.6,
        0,
      );
    }
  }

  // the morph between neighbouring figures: the curve is the weighted sum of the two figures, point by point (the weights add up to one, so
  // the curve is always closed, always inside the box, and changes smoothly from one figure to the next)
  const mixRgb = (cols, ws) => {
    const c = [0, 0, 0];
    cols.forEach((col, i) => {
      const h = [1, 3, 5].map((q) => parseInt(col.slice(q, q + 2), 16));
      for (let q = 0; q < 3; q++) c[q] += h[q] * ws[i];
    });
    return `rgb(${c.map(Math.round).join(",")})`;
  };
  function pos(t, th) {
    let x = 0,
      y = 0;
    const d = delta(t);
    for (let k = 0; k < NG; k++) {
      const w = weight(t, k);
      if (w <= 0) continue;
      x += w * Math.sin(STG[k][0] * th);
      y += w * Math.sin(STG[k][1] * th + d);
    }
    return [x, y];
  }
  function drawCurve(t) {
    const ws = [];
    for (let k = 0; k < NG; k++) ws.push(weight(t, k));
    const col = mixRgb(COLS, ws);
    const pts = [];
    const NP = 720;
    for (let i = 0; i <= NP; i++) {
      const [x, y] = pos(t, (TWO_PI * i) / NP);
      pts.push([X(x), Y(y)]);
    }
    line(pts, col, 14, 0.12, 0);
    line(pts, col, 5, 1, 14);
    // the edge touches of each figure fade in and out with its weight
    for (let k = 0; k < NG; k++) {
      const w = ws[k];
      if (w <= 0.002) continue;
      const [a, b] = STG[k],
        d = delta(t);
      for (let m = 0; m < a; m++) {
        const th = (Math.PI / 2 + TWO_PI * m) / a;
        dot(X(1), Y(Math.sin(b * th + d)), 9, WHITE, 0.95 * w, 10);
      }
      for (let m = 0; m < b; m++) {
        const th = (Math.PI / 2 - d + TWO_PI * m) / b;
        dot(X(Math.sin(a * th)), Y(1), 9, WHITE, 0.95 * w, 10);
      }
    }
    // the beam, with a short trail; and its shadows on the two tracks
    const th0 = theta(t);
    for (let m = 12; m >= 1; m--) {
      const tt = t - m * 0.014;
      const [x, y] = pos(tt, theta(tt));
      dot(X(x), Y(y), 11 * (1 - m / 14), col, 0.5 * (1 - m / 13), 0);
    }
    const [bx, by] = pos(t, th0);
    line(
      [
        [X(bx), Y(by)],
        [X(bx), SC.by],
      ],
      WHITE,
      2,
      0.22,
      0,
      [6, 8],
    );
    line(
      [
        [X(bx), Y(by)],
        [SC.ly, Y(by)],
      ],
      WHITE,
      2,
      0.22,
      0,
      [6, 8],
    );
    dot(X(bx), SC.by, 11, RED, 1, 12);
    dot(SC.ly, Y(by), 11, PURPLE, 1, 12);
    dot(X(bx), Y(by), 15, WHITE, 1, 18);
    dot(X(bx), Y(by), 8, col, 1, 0);
  }

  /** a ring on the edge at the instant the beam touches it (a note sounds with it) */
  function drawRings(t) {
    for (const [te, kind, k] of EV) {
      for (const off of [0, -DUR]) {
        const age = t - (te + off);
        if (age < 0 || age > 0.22) continue;
        const f = 1 - age / 0.22;
        const [a, b] = STG[k];
        const th = theta(te),
          d = delta(te);
        const px = kind === 0 ? 1 : Math.sin(a * th),
          py = kind === 0 ? Math.sin(b * th + d) : 1;
        ctx.save();
        ctx.globalAlpha = 0.7 * f * Math.min(1, age / 0.05);
        ctx.strokeStyle = WHITE;
        ctx.lineWidth = 3;
        ctx.shadowColor = WHITE;
        ctx.shadowBlur = 12;
        ctx.beginPath();
        ctx.arc(X(px), Y(py), 14 + 22 * (1 - f), 0, TWO_PI);
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  function drawNumbers(t) {
    // the phase shift, wrapped into (-180, 180] degrees: it runs on through the loop point without a jump
    let deg = (delta(t) * 180) / Math.PI;
    deg = deg - 360 * Math.round(deg / 360);
    const r = Math.round(deg);
    numText((r < 0 ? "−" : "") + Math.abs(r), "deg", 300, 1244, 40, PURPLE, 1);
    let g = 0,
      wb = -1;
    for (let k = 0; k < NG; k++) {
      const wk = weight(t, k);
      if (wk > wb) {
        wb = wk;
        g = k;
      }
    }
    numText(STG[g][0] + " : " + STG[g][1], "", 780, 1244, 40, BLUE, 1);
  }

  function draw(t) {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, 1080, 1920);
    drawFrame();
    drawCurve(t);
    drawRings(t);
    drawNumbers(t);
  }

  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
