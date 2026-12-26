// Timeline for "THE DAMPING KNOB: FROM NO DAMPING TO CRITICAL AND BACK TO ZERO" (18.0 s, a seamless loop).
// T(s) = wn^2 / (s^2 + 2 zeta wn s + wn^2), wn = 2. zeta(t) comes from the table ZT (the same one the build asserts); the s-plane, the
// knob, the readouts and the step response are drawn on a canvas from the time alone (hf-seek protocol); the captions are GSAP.
(function () {
  const CFG = window.__CFG;
  const { DUR, SPS, P, T0, ZT, EV, SWAPS, SP, PL, TAU, WN } = CFG;
  const NN = Math.round(DUR * SPS);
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
  // blue (0) to red (1), smoothly: the meter ball changes colour without a jump when the output crosses the target
  const mixCol = (w) =>
    `rgb(${Math.round(0 + 255 * w)},${Math.round(136 * (1 - w) + 0 * w)},${Math.round(255 * (1 - w) + 68 * w)})`;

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
  function cross(x, y, r, color, alpha) {
    line(
      [
        [x - r, y - r],
        [x + r, y + r],
      ],
      color,
      6,
      alpha,
      12,
    );
    line(
      [
        [x - r, y + r],
        [x + r, y - r],
      ],
      color,
      6,
      alpha,
      12,
    );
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

  // ---------------------------------------------------------------- the maths (the same as the build)
  const Zt = (t) => {
    const f = (((t % DUR) + DUR) % DUR) * SPS,
      i = Math.min(NN - 1, Math.floor(f));
    return ZT[i] + (ZT[i + 1] - ZT[i]) * (f - i);
  };
  const lapU = (t) => (((((t - T0) / P) % 1) + 1) % 1) * TAU;
  function step(z, t) {
    if (Math.abs(z - 1) < 1e-9) return 1 - (1 + WN * t) * Math.exp(-WN * t);
    if (z > 1) {
      const r = Math.sqrt(z * z - 1),
        p1 = WN * (-z + r),
        p2 = WN * (-z - r);
      return 1 + (p2 * Math.exp(p1 * t) - p1 * Math.exp(p2 * t)) / (p1 - p2);
    }
    const sq = Math.sqrt(1 - z * z),
      wd = WN * sq;
    return 1 - Math.exp(-z * WN * t) * (Math.cos(wd * t) + (z / sq) * Math.sin(wd * t));
  }
  const poles = (z) => {
    if (z < 1) {
      const im = WN * Math.sqrt(1 - z * z);
      return [
        [-z * WN, im],
        [-z * WN, -im],
      ];
    }
    const r = Math.sqrt(z * z - 1);
    return [
      [WN * (-z + r), 0],
      [WN * (-z - r), 0],
    ];
  };
  const SX = (re) => SP.ox + SP.s * re,
    SY = (im) => SP.oy - SP.s * im;
  const PX = (u) => PL.x0 + ((PL.x1 - PL.x0) * u) / TAU,
    PY = (y) => PL.y0 - PL.ys * y;

  function drawPlane(t) {
    const z = Zt(t);
    line(
      [
        [SX(-5.4), SY(0)],
        [SX(1.0), SY(0)],
      ],
      WHITE,
      3,
      0.45,
      0,
    );
    line(
      [
        [SX(0), SY(-2.7)],
        [SX(0), SY(2.7)],
      ],
      WHITE,
      3,
      0.45,
      0,
    );
    // the root locus: the circle |s| = wn in the left half-plane for zeta < 1, then the real axis
    ctx.save();
    ctx.globalAlpha = 0.35;
    ctx.strokeStyle = PURPLE;
    ctx.lineWidth = 6;
    ctx.setLineDash([14, 10]);
    ctx.beginPath();
    ctx.arc(SX(0), SY(0), WN * SP.s, Math.PI / 2, (3 * Math.PI) / 2);
    ctx.stroke();
    ctx.restore();
    line(
      [
        [SX(-5.2), SY(0)],
        [SX(-WN), SY(0)],
      ],
      PURPLE,
      6,
      0.3,
      0,
    );
    glyph("σ", SX(1.0) - 4, SY(0) - 22, 26, WHITE, 0.8);
    glyph("jω", SX(0) + 34, SY(2.7) - 2, 26, WHITE, 0.8);
    const [p1, p2] = poles(z);
    const af = clamp01((1 - z) / 0.12);
    if (af > 0) {
      line(
        [
          [SX(0), SY(0)],
          [SX(p1[0]), SY(p1[1])],
        ],
        WHITE,
        3,
        0.55 * af,
        0,
        [8, 8],
      );
      const ang = Math.atan2(p1[1], -p1[0]);
      ctx.save();
      ctx.globalAlpha = 0.85 * af;
      ctx.strokeStyle = WHITE;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(SX(0), SY(0), 46, Math.PI, Math.PI + ang, false);
      ctx.stroke();
      ctx.restore();
    }
    for (let m = 14; m >= 1; m--) {
      const tt = t - m * 0.03,
        [a, b] = poles(Zt(tt));
      dot(SX(a[0]), SY(a[1]), 7 * (1 - m / 16), RED, 0.35 * (1 - m / 15), 0);
      dot(SX(b[0]), SY(b[1]), 7 * (1 - m / 16), BLUE, 0.35 * (1 - m / 15), 0);
    }
    cross(SX(p1[0]), SY(p1[1]), 13, RED, 1);
    cross(SX(p2[0]), SY(p2[1]), 13, BLUE, 1);
  }

  function drawKnob(t) {
    const z = Zt(t),
      cx = 880,
      cy = 546,
      R = 62;
    const f = (zz) => zz / 1.5;
    const aOf = (fr) => ((-225 + 270 * fr) * Math.PI) / 180;
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,.35)";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(cx, cy, R + 14, aOf(0), aOf(1));
    ctx.stroke();
    ctx.restore();
    for (const [k, col] of [
      [0.5, PURPLE],
      [1, BLUE],
    ]) {
      const a = aOf(f(k));
      line(
        [
          [cx + (R + 6) * Math.cos(a), cy + (R + 6) * Math.sin(a)],
          [cx + (R + 24) * Math.cos(a), cy + (R + 24) * Math.sin(a)],
        ],
        col,
        5,
        1,
        8,
      );
    }
    dot(cx, cy, R, "#1E1E2E", 1, 0);
    ctx.save();
    ctx.strokeStyle = WHITE;
    ctx.globalAlpha = 0.7;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, TWO_PI);
    ctx.stroke();
    ctx.restore();
    const a = aOf(f(z));
    line(
      [
        [cx + 12 * Math.cos(a), cy + 12 * Math.sin(a)],
        [cx + (R - 8) * Math.cos(a), cy + (R - 8) * Math.sin(a)],
      ],
      RED,
      8,
      1,
      12,
    );
  }

  function drawStep(t) {
    const z = Zt(t);
    line(
      [
        [PX(0), PY(0)],
        [PX(TAU), PY(0)],
      ],
      WHITE,
      3,
      0.5,
      0,
    );
    line(
      [
        [PX(0), PY(-0.05)],
        [PX(0), PY(2.15)],
      ],
      WHITE,
      3,
      0.5,
      0,
    );
    line(
      [
        [PX(0), PY(1)],
        [PX(TAU), PY(1)],
      ],
      WHITE,
      3,
      0.5,
      0,
      [12, 10],
    );
    glyph("1", PL.x0 - 28, PY(1), 28, WHITE, 0.85);
    // ghosts: the responses of the last moments (smaller and smaller alpha) show the curve being reshaped by the knob
    for (let g = 4; g >= 1; g--) {
      const Kg = Zt(t - g * 0.35),
        gp = [];
      for (let i = 0; i <= 160; i++) {
        const u = (TAU * i) / 160;
        gp.push([PX(u), PY(step(Kg, u))]);
      }
      line(gp, g % 2 ? PURPLE : BLUE, 4, 0.22 * (1 - g / 5), 0);
    }
    const pts = [];
    for (let i = 0; i <= 320; i++) {
      const u = (TAU * i) / 320;
      pts.push([PX(u), PY(step(z, u))]);
    }
    // the overshoot, filled: the area above the target is the ringing
    ctx.save();
    ctx.fillStyle = RED;
    ctx.globalAlpha = 0.3;
    ctx.beginPath();
    let open = false;
    for (let i = 0; i <= 320; i++) {
      const yy = step(z, (TAU * i) / 320);
      const py = Math.min(pts[i][1], PY(1));
      if (yy > 1) {
        if (!open) {
          ctx.moveTo(pts[i][0], PY(1));
          open = true;
        }
        ctx.lineTo(pts[i][0], py);
      } else if (open) {
        ctx.lineTo(pts[i][0], PY(1));
        ctx.closePath();
        open = false;
      }
    }
    if (open) {
      ctx.lineTo(pts[320][0], PY(1));
      ctx.closePath();
    }
    ctx.fill();
    ctx.restore();
    line(pts, BLUE, 12, 0.14, 0);
    line(pts, BLUE, 5, 1, 12);
    const pf = clamp01((1 - z) / 0.15);
    if (pf > 0) {
      const tp = Math.PI / (WN * Math.sqrt(Math.max(1e-9, 1 - z * z)));
      if (tp < TAU) {
        const yp = step(z, tp);
        line(
          [
            [PX(tp), PY(0)],
            [PX(tp), PY(yp)],
          ],
          RED,
          2,
          0.4 * pf,
          0,
          [6, 8],
        );
        dot(PX(tp), PY(yp), 9, RED, pf, 12);
      }
    }
    const u = lapU(t),
      y = step(z, u);
    const fr = Math.min(1, u / 1.4, (TAU - u) / 1.4),
      fade = fr * fr * (3 - 2 * fr);
    line(
      [
        [PX(u), PY(0)],
        [PX(u), PY(y)],
      ],
      WHITE,
      2,
      0.22 * fade,
      0,
      [6, 8],
    );
    for (let m = 12; m >= 1; m--) {
      const tt = t - m * 0.012,
        uu = lapU(tt);
      if (uu > u) continue;
      dot(PX(uu), PY(step(Zt(tt), uu)), 11 * (1 - m / 14), WHITE, 0.45 * (1 - m / 13) * fade, 0);
    }
    // the output meter: a ball that rides the same height (this is what the ear follows too)
    const gx = 925;
    line(
      [
        [gx, PY(0)],
        [gx, PY(2.15)],
      ],
      WHITE,
      4,
      0.45,
      0,
    );
    line(
      [
        [gx - 16, PY(1)],
        [gx + 16, PY(1)],
      ],
      WHITE,
      3,
      0.7,
      0,
    );
    line(
      [
        [PX(u), PY(y)],
        [gx, PY(y)],
      ],
      WHITE,
      2,
      0.25 * fade,
      0,
      [4, 8],
    );
    dot(gx, PY(y), 17 + 6 * Math.max(0, y - 1), mixCol(clamp01((y - 0.9) / 0.4)), fade, 22);
    dot(gx, PY(y), 7, WHITE, fade, 0);
    dot(PX(u), PY(y), 14, WHITE, fade, 16);
    dot(PX(u), PY(y), 7, RED, fade, 0);
  }

  function drawRings(t) {
    for (const [te] of EV) {
      for (const off of [0, -DUR]) {
        const age = t - (te + off);
        if (age < 0 || age > 0.22) continue;
        const f = 1 - age / 0.22;
        const px = PX(lapU(te)),
          py = PY(1);
        ctx.save();
        ctx.globalAlpha = 0.7 * f * Math.min(1, age / 0.05);
        ctx.strokeStyle = WHITE;
        ctx.lineWidth = 3;
        ctx.shadowColor = WHITE;
        ctx.shadowBlur = 12;
        ctx.beginPath();
        ctx.arc(px, py, 14 + 22 * (1 - f), 0, TWO_PI);
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  function drawNumbers(t) {
    const z = Zt(t);
    const mp = z < 1 ? Math.exp((-Math.PI * z) / Math.sqrt(1 - z * z)) : 0;
    const wd = z < 1 ? WN * Math.sqrt(1 - z * z) : 0;
    numText(z.toFixed(2), "", 650, 452, 46, WHITE, 1);
    numText(Math.round(mp * 100) + " %", "", 650, 572, 46, RED, 1);
    numText(wd.toFixed(2), "", 650, 692, 46, PURPLE, 1);
  }

  function draw(t) {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, 1080, 1920);
    drawPlane(t);
    drawKnob(t);
    drawNumbers(t);
    drawStep(t);
    drawRings(t);
  }

  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
