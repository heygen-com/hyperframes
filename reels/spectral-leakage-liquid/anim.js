// Timeline for "SPECTRAL LEAKAGE" (18.0 s, a seamless loop).
// The tone, its window, the periodic repeat and the DFT bars are drawn on a canvas from the time alone (hf-seek protocol) under a moving camera; the captions are GSAP.
(function () {
  const CFG = window.__CFG;
  const { DUR, N, NK, CPER, BM, GHOST, POSES, HOLDS, MOVES, DRIFT, SWAPS, PA, FLOOR } = CFG;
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
  for (const [id, dx, dy, ds, P] of [["#o1", 190, 140, 1.14, 6], ["#o2", -170, -120, 0.9, 4], ["#o3", 160, -170, 1.16, 12], ["#o4", -150, -110, 1.12, 6], ["#o5", 150, 120, 1.18, 4], ["#o6", -130, 150, 0.88, 12]]) {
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
  const BLUE = "#0088FF",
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
  const smoothstep = (x) => {
    const u = Math.min(1, Math.max(0, x));
    return u * u * (3 - 2 * u);
  };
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
  const winf = (t, a, b, r = 0.2) => smoothstep((t - a) / r) * smoothstep((b - t) / r);
  const seg = (M, t, rest) => {
    const x = wrap(t);
    for (const [a, b, v0, v1] of M)
      if (x >= a && x < b) return v0 + (v1 - v0) * ez((x - a) / (b - a));
    return rest(x);
  };
  const cOf = (t) => 4.5 - 0.5 * Math.cos((TWO_PI * t) / CPER);
  const bOf = (t) => seg(BM, t, (x) => (x < BM[0][0] ? 0 : x < BM[1][0] ? 1 : 0));
  const wn = (n, b) => 1 - b / 2 - (b / 2) * Math.cos((TWO_PI * n) / N);
  // spectrum in dB (same as the build): 2|X_k| / sum(w)
  const specDb = (c, b) => {
    let g = 0;
    for (let n = 0; n < N; n++) g += wn(n, b);
    const out = [];
    for (let k = 0; k < NK; k++) {
      let re = 0,
        im = 0;
      for (let n = 0; n < N; n++) {
        const v = Math.cos((TWO_PI * c * n) / N) * wn(n, b);
        re += v * Math.cos((TWO_PI * k * n) / N);
        im -= v * Math.sin((TWO_PI * k * n) / N);
      }
      out.push(20 * Math.log10(Math.max((2 * Math.hypot(re, im)) / g, 1e-15)));
    }
    return out;
  };
  const lerpc = (a, b, f) => {
    const pa = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16));
    const pb = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16));
    return (
      "#" +
      pa
        .map((v, i) =>
          Math.round(v + (pb[i] - v) * f)
            .toString(16)
            .padStart(2, "0"),
        )
        .join("")
    );
  };

  // ================================================================ the drawing (world = canvas pixels)
  const XW0 = 270,
    XW1 = 810,
    SX = (XW1 - XW0) / N; // the window of N samples on the page
  const YS = 520,
    AY = 105; // the signal's axis and amplitude
  const KX = (k) => 150 + 48.75 * k; // bin positions
  const YB = 1030,
    HB = 250; // the baseline of the bars and their height for 80 dB
  // a log scale with a soft floor (a0 = -50 dB): linear below it, so a bar sinks smoothly to the axis instead of racing down a logarithm
  const A0 = 0.003;
  const ampY = (a) =>
    YB -
    (HB * (Math.log10(Math.abs(a) + A0) - Math.log10(A0))) / (Math.log10(1 + A0) - Math.log10(A0));
  const dbY = (db) => ampY(Math.pow(10, db / 20));
  const sx = (s) => XW0 + s * SX;
  const sy = (v) => YS - AY * v;
  function sig(s, c, b) {
    // the windowed tone at (real) sample position s, repeated with period N outside the window
    const u = ((s % N) + N) % N;
    return Math.cos((TWO_PI * c * u) / N) * wn(u, b);
  }
  function drawSignal(t, w1, c, b) {
    const ga = winf(t, GHOST[0], GHOST[1], 0.4);
    // time axis
    line(
      [
        [150, YS],
        [930, YS],
      ],
      WHITE,
      2 * w1 + 0.5,
      0.25,
      0,
    );
    line(
      [
        [XW0, YS - AY - 14],
        [XW0, YS + AY + 14],
      ],
      WHITE,
      2 * w1 + 0.5,
      0.35,
      0,
      [8, 8],
    );
    line(
      [
        [XW1, YS - AY - 14],
        [XW1, YS + AY + 14],
      ],
      WHITE,
      2 * w1 + 0.5,
      0.35,
      0,
      [8, 8],
    );
    // the window envelope
    const up = [],
      dn = [];
    for (let s = 0; s <= N + 1e-9; s += 0.5) {
      up.push([sx(s), sy(wn(s, b))]);
      dn.push([sx(s), sy(-wn(s, b))]);
    }
    line(up, WHITE, 2.5 * w1 + 0.5, 0.45, 0, [10, 8]);
    line(dn, WHITE, 2.5 * w1 + 0.5, 0.45, 0, [10, 8]);
    // the periodic repeat (ghost), left and right
    if (ga > 0.003) {
      const gl = [],
        gr = [];
      for (let s = -7.1; s <= 0.001; s += 0.25) gl.push([sx(s), sy(sig(s, c, b))]);
      for (let s = N; s <= N + 7.1 + 1e-6; s += 0.25) gr.push([sx(s), sy(sig(s, c, b))]);
      line(gl, BLUE, 4 * w1, 0.4 * ga, 0, [3, 9]);
      line(gr, BLUE, 4 * w1, 0.4 * ga, 0, [3, 9]);
      // the jump at the two joins
      const jl = [
        [XW0, sy(sig(-1e-9, c, b))],
        [XW0, sy(sig(0, c, b))],
      ];
      const jr = [
        [XW1, sy(sig(N - 1e-9, c, b))],
        [XW1, sy(sig(N + 1e-9, c, b))],
      ];
      for (const j of [jl, jr]) line(j, RED, 7 * w1, 0.95 * ga, 14);
      for (const j of [jl, jr]) for (const p of j) dot(p[0], p[1], 6 * w1 + 2, RED, 0.95 * ga, 10);
    }
    // the tone and its samples
    const pts = [];
    for (let s = 0; s <= N + 1e-9; s += 0.25) pts.push([sx(s), sy(sig(s, c, b))]);
    line(pts, BLUE, 5 * w1 + 0.5, 0.95, 12);
    for (let n = 0; n < N; n++) dot(sx(n), sy(sig(n, c, b)), 4.5, WHITE, 0.9, 6);
    glyph("x", 118, YS - AY - 8, 40, WHITE, 0.9);
  }
  function drawSpectrum(t, w1, c, b) {
    const db = specDb(c, b);
    // axis, dB grid
    line(
      [
        [KX(0) - 30, YB],
        [KX(NK - 1) + 30, YB],
      ],
      WHITE,
      2 * w1 + 0.5,
      0.4,
      0,
    );
    for (const g of [0, -20, -40]) {
      line(
        [
          [KX(0) - 30, dbY(g)],
          [KX(NK - 1) + 30, dbY(g)],
        ],
        WHITE,
        1.5 * w1,
        0.16,
        0,
        [6, 10],
      );
      numText(String(g), "", 118, dbY(g) - 14, 22, WHITE, 0.7, "right");
    }
    glyph("X", 118, 790, 40, WHITE, 0.9);
    for (let k = 0; k < NK; k++) {
      const d = Math.abs(k - c);
      const f = smoothstep((d - 1) / 1.2); // 0 near the line, 1 far away: leakage in red
      const col = lerpc(BLUE, RED, f);
      const y = dbY(db[k]);
      const fade = smoothstep((YB - y) / 14); // a bar grows out of the axis: no pop when it passes the floor
      if (fade > 0.001) {
        line(
          [
            [KX(k), YB],
            [KX(k), y],
          ],
          col,
          17,
          0.9 * fade,
          (10 + 6 * (1 - f)) * fade,
        );
        dot(KX(k), y, 8.5, col, 0.95 * fade, 10 * fade);
      }
      numText(String(k), "", KX(k), YB + 28, 22, WHITE, 0.8);
    }
    // the true frequency c on the bin axis
    const xc = KX(c);
    line(
      [
        [xc, YB + 4],
        [xc, 770],
      ],
      PURPLE,
      3 * w1 + 0.5,
      0.85,
      8,
      [7, 8],
    );
    glyph("c", xc, 752, 36, PURPLE, 1);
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
    const c = cOf(t),
      b = bOf(t);
    drawSignal(t, w1, c, b);
    drawSpectrum(t, w1, c, b);
  }
  // the three readouts: c, the jump at the join, the far leak in dB (all continuous functions of time)
  function drawNumbers(t0) {
    const t = wrap(t0);
    const c = cOf(t),
      b = bOf(t);
    const jump = (1 - b) * Math.abs(1 - Math.cos(TWO_PI * c));
    const d = specDb(c, b);
    let m = -300;
    for (let k = 0; k < NK; k++) if (Math.abs(k - c) >= 3.5) m = Math.max(m, d[k]);
    numText(c.toFixed(2), "", 240, 1200, 46, BLUE, 1);
    numText(jump.toFixed(2), "", 540, 1200, 46, PURPLE, 1);
    numText(String(Math.round(Math.max(m, FLOOR))), "", 840, 1200, 46, RED, 1);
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

  window.__state = (t) => ({ cam: cam(t) });
  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
