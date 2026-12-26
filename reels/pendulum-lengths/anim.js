// Timeline for "THE PENDULUM WAVE PHYSICS" (18.0 s, a seamless loop).
// Eight pendulums (and a red ghost row of wrong lengths) are drawn on a canvas from the time alone (hf-seek protocol) under a moving camera; the captions are GSAP.
(function () {
  const CFG = window.__CFG;
  const {
    DUR,
    NSW,
    NG,
    Lpx,
    LpxG,
    Lm,
    Tper,
    AMP,
    GHOST,
    CURVE,
    STEP0,
    STEPW,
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
  const win = (t, a, b, r = 0.2) => smoothstep((t - a) / r) * smoothstep((b - t) / r);
  const NP = NSW.length;
  const theta = (i, t) => AMP * Math.cos((TWO_PI * NSW[i] * t) / DUR);
  const thetaG = (i, t) => AMP * Math.cos((TWO_PI * NG[i] * t) / DUR);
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
  const colOf = (i) => {
    const u = i / (NP - 1);
    return u < 0.5 ? lerpc(BLUE, PURPLE, u * 2) : lerpc(PURPLE, RED, (u - 0.5) * 2);
  };

  // ================================================================ the drawing (world = canvas pixels)
  const BY = 400; // the beam
  const px = (i) => 190 + (750 * i) / (NP - 1);
  function drawPendulums(t, w1) {
    const h = [];
    let any = 0;
    for (let i = 0; i < NP; i++) {
      h.push(win(t, STEP0 + i * STEPW, STEP0 + (i + 1) * STEPW, 0.08));
      any = Math.max(any, h[i]);
    }
    const dim = 1 - 0.55 * any;
    // the beam, the pivots and the swing counts
    line(
      [
        [140, BY],
        [990, BY],
      ],
      WHITE,
      10 * w1 + 2,
      0.85,
      0,
    );
    for (let i = 0; i < NP; i++) {
      dot(px(i), BY, 7, WHITE, 0.95, 0);
      numText(String(NSW[i]), "", px(i), BY - 34, 26, WHITE, 0.85);
    }
    // the rest positions: the curve L ~ 1/n^2 (emphasised while the caption names it)
    const wc = win(t, CURVE[0], CURVE[1], 0.4);
    const rest = [];
    for (let i = 0; i < NP; i++) rest.push([px(i), BY + Lpx[i]]);
    line(rest, WHITE, 3 * w1 + 1, 0.2 + 0.7 * wc, wc * 10, [9 * w1 + 2, 8 * w1 + 2]);
    if (wc > 0.003)
      for (let i = 0; i < NP; i++) {
        line([[px(i), BY], rest[i]], WHITE, 1.5 * w1, 0.25 * wc, 0, [3, 6]);
        dot(rest[i][0], rest[i][1], 6, WHITE, 0.9 * wc, 8);
      }
    // the wrong row (equal steps in length): red, thin, hollow
    const ga = win(t, GHOST[0], GHOST[1], 0.4);
    if (ga > 0.003)
      for (let i = 0; i < NP; i++) {
        const th = thetaG(i, t),
          bx = px(i) + LpxG[i] * Math.sin(th),
          by = BY + LpxG[i] * Math.cos(th);
        line(
          [
            [px(i), BY],
            [bx, by],
          ],
          RED,
          2 * w1 + 0.5,
          0.55 * ga,
          0,
        );
        ctx.save();
        ctx.beginPath();
        ctx.arc(bx, by, 14, 0, TWO_PI);
        ctx.lineWidth = 4 * w1;
        ctx.strokeStyle = RED;
        ctx.shadowColor = RED;
        ctx.shadowBlur = 10;
        ctx.globalAlpha = 0.9 * ga;
        ctx.stroke();
        ctx.restore();
      }
    // the right row
    const bob = [];
    for (let i = 0; i < NP; i++) {
      const th = theta(i, t);
      bob.push([px(i) + Lpx[i] * Math.sin(th), BY + Lpx[i] * Math.cos(th)]);
    }
    line(bob, WHITE, 2.5 * w1, 0.4 * dim, 0);
    for (let i = 0; i < NP; i++) {
      const a = dim + (1 - dim) * h[i];
      line([[px(i), BY], bob[i]], WHITE, (2.5 + 3 * h[i]) * w1, (0.55 + 0.4 * h[i]) * a, h[i] * 12);
      dot(bob[i][0], bob[i][1], 14, colOf(i), a, 12 + 10 * h[i]);
      if (h[i] > 0.003) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(bob[i][0], bob[i][1], 21, 0, TWO_PI);
        ctx.lineWidth = 3.5 * w1;
        ctx.strokeStyle = WHITE;
        ctx.globalAlpha = h[i];
        ctx.stroke();
        ctx.restore();
        // the length of the highlighted pendulum: a bracket beside the string
        const x = px(i) - 26;
        line(
          [
            [x, BY],
            [x, BY + Lpx[i]],
          ],
          WHITE,
          3 * w1,
          0.9 * h[i],
          6,
        );
        line(
          [
            [x - 8, BY],
            [x + 8, BY],
          ],
          WHITE,
          3 * w1,
          0.9 * h[i],
          0,
        );
        line(
          [
            [x - 8, BY + Lpx[i]],
            [x + 8, BY + Lpx[i]],
          ],
          WHITE,
          3 * w1,
          0.9 * h[i],
          0,
        );
        glyph("L", x - 22, BY + Lpx[i] / 2, 34, WHITE, h[i]);
      }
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
    drawPendulums(t, w1);
  }
  // the three readouts: swings, period and length of the highlighted pendulum (the first one when none is)
  function drawNumbers(t0) {
    const t = wrap(t0);
    const k = Math.floor((t - STEP0) / STEPW);
    const i = k >= 0 && k < NP ? k : 0;
    numText(String(NSW[i]), "", 240, 1200, 46, BLUE, 1);
    numText(Tper[i].toFixed(2), "", 540, 1200, 46, PURPLE, 1);
    numText((100 * Lm[i]).toFixed(1), "", 840, 1200, 46, RED, 1);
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
