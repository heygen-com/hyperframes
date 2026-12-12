// Timeline for "INTEGRAL WINDUP" (18.0 s, a seamless loop).
// Two scopes (plain PI in red, clamped PI in blue) and their gauges are drawn on a canvas from the time alone (hf-seek protocol) under a moving camera; the captions are GSAP.
(function () {
  const CFG = window.__CFG;
  const {
    DUR,
    FS,
    KP,
    R0,
    EV,
    BIG,
    INIT,
    HL,
    BLUEON,
    ROT,
    yP,
    IP,
    yA,
    IA,
    CUM,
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
  let curBanner = "#bn" + INIT,
    curCount = "#c" + INIT,
    curForm = "#f" + INIT;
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
    for (const [a, b, t0, t1, f, dip = 0] of MOVES)
      if (x >= t0 && x < t1) {
        const e = EASE[f]((x - t0) / (t1 - t0));
        const p = POSES[a].map((v, i) => v + (POSES[b][i] - v) * e);
        p[2] -= dip * Math.sin(Math.PI * e);
        return p;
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
  const smoothstep = (x) => {
    const u = Math.min(1, Math.max(0, x));
    return u * u * (3 - 2 * u);
  };
  const winf = (t, a, b, r = 0.25) => smoothstep((t - a) / r) * smoothstep((b - t) / r);
  const rOf = (t) => {
    const x = wrap(t);
    let v = R0 + EV.reduce((a, [s, e, d]) => a + d * ez((x - s) / (e - s)), 0);
    if (x < BIG.down[1]) v += BIG.a * (1 - ez((x - BIG.down[0]) / (BIG.down[1] - BIG.down[0])));
    else if (x >= BIG.up[0]) v += BIG.a * ez((x - BIG.up[0]) / (BIG.up[1] - BIG.up[0]));
    return v;
  };
  const rd = (arr, t) => {
    const x = wrap(t) * FS,
      i = Math.min(Math.floor(x), arr.length - 2),
      f = x - i;
    return arr[i] * (1 - f) + arr[i + 1] * f;
  };
  const sat = (u) => Math.min(1, Math.max(0, u));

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
  const circle = (x, y, r, color, width, alpha, blur) => {
    if (alpha <= 0.001) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    if (blur) {
      ctx.shadowColor = color;
      ctx.shadowBlur = blur;
    }
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TWO_PI);
    ctx.stroke();
    ctx.restore();
  };
  const plen = (pts) => {
    let L = 0;
    for (let i = 1; i < pts.length; i++)
      L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    return L;
  };
  const atLen = (pts, s) => {
    let L = s;
    for (let i = 1; i < pts.length; i++) {
      const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      if (d > 0 && L <= d)
        return [
          pts[i - 1][0] + ((pts[i][0] - pts[i - 1][0]) * L) / d,
          pts[i - 1][1] + ((pts[i][1] - pts[i - 1][1]) * L) / d,
        ];
      L -= d;
    }
    return pts[pts.length - 1];
  };
  // a wire with signal dots running along it (3 dots, one lap every 1.8 s: 10 laps in the film, so the picture is periodic)
  function wire(pts, color, mag, t, w1) {
    line(pts, WHITE, 3 * w1 + 0.5, 0.35, 0);
    const L = plen(pts);
    const a = Math.min(1, 0.55 + 0.7 * mag);
    for (let k = 0; k < 3; k++) {
      const ph = (((t / 1.8 + k / 3) % 1) + 1) % 1;
      const p = atLen(pts, ph * L);
      dot(p[0], p[1], 5 + 4 * Math.min(1, mag), color, a, 10);
    }
  }
  function block(x0, y0, x1, y1, ring, color, w1) {
    rect(x0, y0, x1, y1, WHITE, 3 * w1 + 0.5, 0.8, 0);
    if (ring > 0.003) rect(x0 - 8, y0 - 8, x1 + 8, y1 + 8, color, 5 * w1, ring, 16);
  }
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
  // the block diagram, in two rows (row 1: setpoint, error, PI controller; row 2: supply limit, motor, feedback)
  function drawDiagram(t, w1) {
    const r = rOf(t),
      y = rd(yP, t),
      I = rd(IP, t),
      e = r - y,
      Pt = KP * e,
      u = Pt + I,
      us = sat(u);
    const hErr = winf(t, HL.err[0], HL.err[1]),
      hPI = winf(t, HL.pi[0], HL.pi[1]),
      hSat = winf(t, HL.sat[0], HL.sat[1]),
      hTank = Math.max(winf(t, HL.tank[0], HL.tank[1]), winf(t + DUR, HL.tank[0], HL.tank[1])),
      hFrz = winf(t, HL.frz[0], HL.frz[1]),
      bl = winf(t, BLUEON[0], BLUEON[1], 0.35);
    const Y1 = 470,
      Y2 = 710;
    // ---- row 1
    block(105, 425, 235, 515, hErr, PURPLE, w1);
    glyph("SETPOINT", 170, 450, 22, WHITE, 0.95);
    glyph("r", 170, 487, 44, WHITE, 1);
    circle(330, Y1, 28, WHITE, 3 * w1 + 0.5, 0.85, 0);
    if (hErr > 0.003) circle(330, Y1, 38, PURPLE, 5 * w1, hErr, 16);
    glyph("+", 298, 446, 30, WHITE, 0.95);
    glyph("-", 352, 522, 34, WHITE, 0.95);
    glyph("ERROR e", 382, 418, 22, PURPLE, 1);
    glyph("PI CONTROLLER", 600, 366, 24, WHITE, 0.95);
    rect(436, 385, 770, 585, WHITE, 2 * w1 + 0.5, 0.3, 0, [9, 8]);
    block(462, 400, 612, 445, hPI, PURPLE, w1);
    glyph("P: PUSH BY e", 537, 423, 22, BLUE, 1);
    glyph("I: ADDS UP e", 537, 468, 22, RED, 1);
    const tankTop = 500,
      tankBot = 574,
      IMAX = 16;
    const lvl = (v) => Math.min(1, Math.max(0, v / IMAX));
    rect(462, tankTop, 537, tankBot, WHITE, 2.5 * w1 + 0.5, 0.85, 0);
    fillRect(464, tankBot - 1 - (tankBot - tankTop - 3) * lvl(I), 535, tankBot - 1, RED, 0.7);
    if (hTank > 0.003) rect(454, tankTop - 8, 545, tankBot + 8, RED, 5 * w1, hTank, 16);
    if (bl > 0.003) {
      const Ia = rd(IA, t);
      rect(552, tankTop, 627, tankBot, WHITE, 2.5 * w1 + 0.5, 0.85 * bl, 0);
      fillRect(
        554,
        tankBot - 1 - (tankBot - tankTop - 3) * lvl(Ia),
        625,
        tankBot - 1,
        BLUE,
        0.7 * bl,
      );
      if (hFrz > 0.003) rect(544, tankTop - 8, 635, tankBot + 8, BLUE, 5 * w1, hFrz, 16);
      glyph("FREEZE", 590, 606, 22, BLUE, bl);
      glyph("WHEN SATURATED", 590, 630, 20, BLUE, bl);
    }
    circle(705, Y1, 20, WHITE, 3 * w1 + 0.5, 0.85, 0);
    glyph("+", 705, Y1 + 1, 28, WHITE, 0.95);
    glyph("CONTROL VARIABLE u", 862, 425, 22, WHITE, 1);
    // ---- row 2
    glyph("FINAL ELEMENT:", 750, 775, 21, WHITE, 0.95);
    glyph("SUPPLY LIMIT", 750, 800, 22, WHITE, 0.95);
    block(700, 670, 800, 750, hSat, RED, w1);
    line(
      [
        [714, 735],
        [740, 735],
        [760, 685],
        [786, 685],
      ],
      RED,
      5 * w1 + 0.5,
      0.95,
      8,
    );
    glyph("PROCESS: MOTOR", 520, 783, 23, WHITE, 0.95);
    const ang = ROT * rd(CUM, t);
    circle(520, Y2, 56, WHITE, 3 * w1 + 0.5, 0.9, 0);
    for (let k = 0; k < 3; k++) {
      const a = ang + (k * TWO_PI) / 3;
      line(
        [
          [520, Y2],
          [520 + 42 * Math.cos(a), Y2 + 42 * Math.sin(a)],
        ],
        RED,
        7 * w1 + 0.5,
        k === 0 ? 1 : 0.45,
        8,
      );
    }
    dot(520, Y2, 7, WHITE, 1, 0);
    glyph("PROCESS VARIABLE y", 330, 752, 21, RED, 1);
    rect(280, 575, 380, 640, WHITE, 2.5 * w1 + 0.5, 0.85, 0);
    glyph("SENSOR", 330, 607, 22, WHITE, 0.95);
    glyph("FEEDBACK y", 236, 538, 21, RED, 1);
    // ---- the wires and their signals
    wire(
      [
        [235, Y1],
        [302, Y1],
      ],
      WHITE,
      Math.min(1, r / 2.2),
      t,
      w1,
    );
    wire(
      [
        [358, Y1],
        [448, Y1],
      ],
      PURPLE,
      Math.min(1, Math.abs(e)),
      t,
      w1,
    );
    line(
      [
        [448, 422],
        [448, 524],
      ],
      WHITE,
      3 * w1 + 0.5,
      0.35,
      0,
    );
    wire(
      [
        [448, 422],
        [462, 422],
      ],
      BLUE,
      Math.min(1, Math.abs(Pt) / 2),
      t,
      w1,
    );
    wire(
      [
        [448, 524],
        [462, 524],
      ],
      RED,
      Math.min(1, Math.abs(e)),
      t,
      w1,
    );
    wire(
      [
        [612, 422],
        [705, 422],
        [705, 450],
      ],
      BLUE,
      Math.min(1, Math.abs(Pt) / 2),
      t,
      w1,
    );
    wire(
      [
        [500, 565],
        [500, 574],
        [705, 574],
        [705, 490],
      ],
      RED,
      Math.min(1, I / 6),
      t,
      w1,
    );
    wire(
      [
        [725, Y1],
        [860, Y1],
        [860, Y2],
        [800, Y2],
      ],
      WHITE,
      Math.min(1, Math.abs(u) / 3),
      t,
      w1,
    );
    wire(
      [
        [700, Y2],
        [576, Y2],
      ],
      WHITE,
      us,
      t,
      w1,
    );
    wire(
      [
        [464, Y2],
        [330, Y2],
        [330, 640],
      ],
      RED,
      Math.min(1, y),
      t,
      w1,
    );
    wire(
      [
        [330, 575],
        [330, 498],
      ],
      RED,
      Math.min(1, y),
      t,
      w1,
    );
  }
  const HIST = 4.0,
    PX0 = 130,
    PX1 = 900;
  function strip(y0, h, vmin, vmax, label, color, series, t, w1, opts) {
    const vy = (v) => y0 + h - ((Math.min(vmax, Math.max(vmin, v)) - vmin) / (vmax - vmin)) * h;
    rect(PX0, y0, PX1, y0 + h, WHITE, 1.5 * w1, 0.18, 0);
    glyphL(label, PX0 + 4, y0 - 17, 22, color, 1);
    for (const g of opts.grid) {
      line(
        [
          [PX0, vy(g)],
          [PX1, vy(g)],
        ],
        WHITE,
        1.5 * w1,
        g === 0 && vmin < 0 ? 0.3 : 0.12,
        0,
      );
      numText(String(g), "", PX0 - 14, vy(g), 20, WHITE, 0.7, "right");
    }
    if (opts.limit !== undefined) {
      line(
        [
          [PX0, vy(opts.limit)],
          [PX1, vy(opts.limit)],
        ],
        PURPLE,
        2.5 * w1,
        0.6,
        6,
        [9, 9],
      );
      glyph(opts.limitLabel, PX1 - 52, vy(opts.limit) - 13, 19, PURPLE, 0.95);
    }
    for (const s of series) {
      if (s.a <= 0.003) continue;
      const pts = [];
      for (let k = 0; k <= 160; k++) {
        const ss = HIST * (1 - k / 160);
        pts.push([PX0 + ((PX1 - PX0) * k) / 160, vy(s.f(t - ss))]);
      }
      if (s.fill !== undefined) {
        const base = vy(s.fill);
        ctx.save();
        ctx.globalAlpha = 0.3 * s.a;
        ctx.fillStyle = s.color;
        ctx.beginPath();
        ctx.moveTo(pts[0][0], base);
        for (const p of pts) ctx.lineTo(p[0], s.up ? Math.min(p[1], base) : p[1]);
        ctx.lineTo(pts[pts.length - 1][0], base);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
      line(pts, s.color, s.w * w1 + 0.5, 0.95 * s.a, s.dash ? 0 : 12, s.dash);
      if (!s.dash) dot(PX1, pts[pts.length - 1][1], 7, s.color, s.a, 12);
    }
  }
  function drawPlots(t, w1) {
    const bl = winf(t, BLUEON[0], BLUEON[1], 0.35);
    const yPf = (x) => rd(yP, x),
      yAf = (x) => rd(yA, x);
    const eP = (x) => rOf(x) - yPf(x),
      eA = (x) => rOf(x) - yAf(x);
    const uP = (x) => KP * eP(x) + rd(IP, x),
      uA = (x) => KP * eA(x) + rd(IA, x);
    strip(
      935,
      120,
      0,
      2.2,
      "SETPOINT r (DASHED) AND PROCESS VARIABLE y",
      RED,
      [
        { f: rOf, color: WHITE, w: 3, a: 0.85, dash: [10, 8] },
        { f: yPf, color: RED, w: 5, a: 1 },
        { f: yAf, color: BLUE, w: 5, a: bl },
      ],
      t,
      w1,
      { grid: [0, 1, 2], limit: 1, limitLabel: "MAX 1" },
    );
    strip(
      1120,
      80,
      -0.4,
      1.8,
      "ERROR e = r - y",
      PURPLE,
      [
        { f: eP, color: RED, w: 4, a: 1, fill: 0 },
        { f: eA, color: BLUE, w: 4, a: bl },
      ],
      t,
      w1,
      { grid: [0, 1] },
    );
    strip(
      1255,
      90,
      -0.5,
      3.2,
      "CONTROL VARIABLE u (RED = ABOVE THE LIMIT)",
      WHITE,
      [
        { f: uP, color: RED, w: 4, a: 1, fill: 1, up: true },
        { f: uA, color: BLUE, w: 4, a: bl },
      ],
      t,
      w1,
      { grid: [0, 1, 2, 3], limit: 1, limitLabel: "LIMIT 1" },
    );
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
    drawDiagram(t, w1);
    drawPlots(t, w1);
  }
  function drawNumbers(t0) {
    const t = wrap(t0);
    numText(rOf(t).toFixed(2), "", 240, 1200, 46, WHITE, 1);
    numText(rd(yP, t).toFixed(2), "", 540, 1200, 46, RED, 1);
    numText(rd(IP, t).toFixed(1), "", 840, 1200, 46, RED, 1);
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
  window.__drawWorld = drawWorld;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
