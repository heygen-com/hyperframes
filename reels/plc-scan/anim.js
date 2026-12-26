// Timeline for "THE PLC SCAN CYCLE" (22.0 s, a seamless loop).
// A ladder rung, the scan ring, the motor and a scrolling timing diagram are drawn on a canvas from the time alone (hf-seek protocol) under a moving camera; the captions are GSAP.
(function () {
  const CFG = window.__CFG;
  const { DUR, TS, PRESS, OMEGA, POSES, HOLDS, MOVES, DRIFT, SWAPS, PA } = CFG;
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

  // the PLC model: the same scans as the build
  const NS = Math.round(DUR / TS);
  const inP = (list, t) => list.some(([a, b]) => t >= a && t < b);
  const rawS = (t) => (inP(PRESS.start, wrap(t)) ? 1 : 0);
  const rawX = (t) => (inP(PRESS.stop, wrap(t)) ? 1 : 0);
  const SC = [];
  {
    let qp = 0;
    for (let k = 0; k < NS; k++) {
      const s = rawS(k * TS),
        x = rawX(k * TS);
      const q = (s || qp) && !x ? 1 : 0;
      SC.push({ s, x, qp, q });
      qp = q;
    }
  }
  const scanOf = (t, off) => ((Math.floor((wrap(t) - off * TS) / TS) % NS) + NS) % NS;
  const Qout = (t) => SC[scanOf(t, 0.75)].q;
  const QEV = [];
  for (let k = 0; k < NS; k++)
    if (SC[k].q !== SC[(k + NS - 1) % NS].q) QEV.push([(k + 0.75) * TS, SC[k].q ? 1 : -1]);
  const Qs = (t) => {
    const x = wrap(t);
    let v = 0;
    for (const [tt, sg] of QEV) v += sg * ez((x - tt) / 0.5);
    return v;
  };
  const GR = 720,
    NT = DUR * GR;
  const ANG = new Float64Array(NT + 1);
  for (let i = 1; i <= NT; i++)
    ANG[i] = ANG[i - 1] + (OMEGA * 0.5 * (Qs((i - 1) / GR) + Qs(i / GR))) / GR;
  const angle = (t) => {
    const x = wrap(t) * GR;
    const i = Math.min(NT - 1, Math.floor(x));
    return ANG[i] + (ANG[i + 1] - ANG[i]) * (x - i);
  };
  const win = (t, a, b, r = 0.2) => smoothstep((t - a) / r) * smoothstep((b - t) / r);
  const pressAmt = (list, t) => Math.max(0, ...list.map(([a, b]) => win(wrap(t), a, b, 0.05)));
  // which presses fall between two snapshots
  const missed = (list) =>
    list.filter(([a, b]) => {
      for (let k = 0; k < NS; k++) if (k * TS >= a && k * TS < b) return false;
      return true;
    });

  // ---- the rung state of the scan whose program phase is running (a short crossfade when the next scan's program starts)
  const derived = (sc) => ({
    s: sc.s,
    q: sc.qp,
    x: sc.x,
    B: sc.s || sc.qp ? 1 : 0,
    coil: (sc.s || sc.qp) && !sc.x ? 1 : 0,
  });
  function rungState(t) {
    const x = wrap(t);
    const u = (x - 0.25 * TS) / TS;
    const j = Math.floor(u);
    const cur = derived(SC[((j % NS) + NS) % NS]),
      prev = derived(SC[(((j - 1) % NS) + NS) % NS]);
    const f = smoothstep(((u - j) * TS) / 0.07);
    const out = {};
    for (const k of Object.keys(cur)) out[k] = prev[k] + (cur[k] - prev[k]) * f;
    return out;
  }

  // ================================================================ the drawing (world = canvas pixels)
  function sym(base, sub, x, y, size, color, a) {
    if (a <= 0.003) return;
    ctx.save();
    ctx.globalAlpha = a;
    ctx.fillStyle = color;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.font = `italic ${size}px KaTeX_Math`;
    const wb = ctx.measureText(base).width;
    ctx.font = `${size * 0.62}px KaTeX_Main`;
    const ws = sub ? ctx.measureText(sub).width + 1 : 0;
    const x0 = x - (wb + ws) / 2;
    ctx.font = `italic ${size}px KaTeX_Math`;
    ctx.fillText(base, x0, y);
    if (sub) {
      ctx.font = `${size * 0.62}px KaTeX_Main`;
      ctx.fillText(sub, x0 + wb + 1, y + size * 0.26);
    }
    ctx.restore();
  }
  const YR = 500,
    YS = 620; // the rung and the seal-in branch
  function contact(x, y, closed, nc, open, w1) {
    // two vertical bars; a closed contact glows blue between them, an open normally-closed one flashes red
    const col = nc ? (open > 0.5 ? RED : WHITE) : closed > 0.5 ? BLUE : WHITE;
    if (!nc && closed > 0.003) {
      ctx.save();
      ctx.globalAlpha = 0.5 * closed;
      ctx.fillStyle = BLUE;
      ctx.shadowColor = BLUE;
      ctx.shadowBlur = 16;
      ctx.fillRect(x - 14, y - 24, 28, 48);
      ctx.restore();
    }
    for (const dx of [-14, 14])
      line(
        [
          [x + dx, y - 26],
          [x + dx, y + 26],
        ],
        col,
        6 * w1 + 1,
        0.95,
        nc && open > 0.5 ? 12 : 0,
      );
    if (nc)
      line(
        [
          [x - 22, y + 24],
          [x + 22, y - 24],
        ],
        col,
        4 * w1 + 1,
        0.95,
        0,
      );
  }
  function drawRung(t, w1) {
    const st = rungState(t);
    const base = [
      [
        [150, YR],
        [230, YR],
      ],
      [
        [230, YR],
        [300, YR],
      ],
      [
        [360, YR],
        [430, YR],
      ],
      [
        [430, YR],
        [510, YR],
      ],
      [
        [570, YR],
        [770, YR],
      ],
      [
        [830, YR],
        [930, YR],
      ],
      [
        [230, YR],
        [230, YS],
        [300, YS],
      ],
      [
        [360, YS],
        [430, YS],
        [430, YR],
      ],
    ];
    for (const p of base) line(p, WHITE, 3.5 * w1, 0.7, 0);
    line(
      [
        [150, 420],
        [150, 680],
      ],
      WHITE,
      7 * w1,
      0.85,
      0,
    );
    line(
      [
        [930, 420],
        [930, 680],
      ],
      WHITE,
      7 * w1,
      0.85,
      0,
    );
    // the power: the left rail is hot; each stretch lights when it is energised in the scan being solved
    const hot = [
      [
        [150, YR],
        [230, YR],
      ],
      [
        [230, YR],
        [300, YR],
      ],
      [
        [230, YR],
        [230, YS],
        [300, YS],
      ],
    ];
    for (const p of hot) line(p, BLUE, 7 * w1 + 1, 0.8, 14);
    line(
      [
        [360, YR],
        [430, YR],
      ],
      BLUE,
      7 * w1 + 1,
      st.s,
      14,
    );
    line(
      [
        [360, YS],
        [430, YS],
        [430, YR],
      ],
      BLUE,
      7 * w1 + 1,
      st.q,
      14,
    );
    line(
      [
        [430, YR],
        [510, YR],
      ],
      BLUE,
      7 * w1 + 1,
      st.B,
      14,
    );
    line(
      [
        [570, YR],
        [770, YR],
      ],
      BLUE,
      7 * w1 + 1,
      st.coil,
      14,
    );
    line(
      [
        [830, YR],
        [930, YR],
      ],
      BLUE,
      7 * w1 + 1,
      st.coil,
      14,
    );
    contact(330, YR, st.s, false, 0, w1);
    contact(330, YS, st.q, false, 0, w1);
    contact(540, YR, 0, true, st.x, w1);
    // the coil
    ctx.save();
    ctx.beginPath();
    ctx.arc(800, YR, 30, 0, TWO_PI);
    ctx.fillStyle = "rgba(10,10,16,0.95)";
    ctx.fill();
    if (st.coil > 0.003) {
      ctx.globalAlpha = 0.55 * st.coil;
      ctx.fillStyle = BLUE;
      ctx.shadowColor = BLUE;
      ctx.shadowBlur = 22;
      ctx.fill();
    }
    ctx.restore();
    ctx.save();
    ctx.beginPath();
    ctx.arc(800, YR, 30, 0, TWO_PI);
    ctx.lineWidth = 5 * w1;
    ctx.strokeStyle = WHITE;
    ctx.globalAlpha = 0.95;
    ctx.stroke();
    ctx.restore();
    // names and addresses
    for (const [x, nm, ad, sb] of [
      [330, "START", "I", "0.0"],
      [540, "STOP", "I", "0.1"],
      [800, "MOTOR", "Q", "0.0"],
    ]) {
      glyph(nm, x, 420, 28, WHITE, 0.9);
      sym(ad, sb, x, 456, 36, WHITE, 0.95);
    }
    sym("Q", "0.0", 330, 676, 36, WHITE, 0.95);
    glyph("SEAL-IN", 330, 712, 24, WHITE, 0.6);
  }
  // the scan ring: three arcs, a head that goes round once per scan
  function drawRing(t, w1) {
    const cx = 240,
      cy = 800,
      r = 62;
    const fr = (wrap(t) / TS) % 1;
    const seg = [
      [0, 0.25, BLUE, "INPUT"],
      [0.25, 0.75, PURPLE, "PROGRAM"],
      [0.75, 1, RED, "OUTPUT"],
    ];
    seg.forEach(([a, b, col, nm], i) => {
      const rr = 0.07 / TS,
        act = smoothstep((fr - a) / rr) * smoothstep((b - fr) / rr); // eased in and out: no jump at a phase boundary
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, r, -Math.PI / 2 + TWO_PI * a + 0.04, -Math.PI / 2 + TWO_PI * b - 0.04);
      ctx.lineWidth = (10 + 6 * act) * w1;
      ctx.strokeStyle = col;
      ctx.shadowColor = col;
      ctx.shadowBlur = act ? 16 : 0;
      ctx.globalAlpha = 0.3 + 0.7 * act;
      ctx.stroke();
      ctx.restore();
      ctx.save();
      ctx.globalAlpha = 0.35 + 0.65 * act;
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(330, 768 + i * 32, 7, 0, TWO_PI);
      ctx.fill();
      ctx.restore();
      glyph(nm, 350 + nm.length * 8.2, 768 + i * 32, 26, WHITE, 0.4 + 0.6 * act);
    });
    const th = -Math.PI / 2 + TWO_PI * fr;
    dot(cx + r * Math.cos(th), cy + r * Math.sin(th), 11 * w1 + 3, WHITE, 1, 16);
    glyph("SCAN", cx, cy, 24, WHITE, 0.8);
  }
  function drawButtons(t, w1) {
    for (const [y, list, col, nm] of [
      [775, PRESS.start, BLUE, "START"],
      [840, PRESS.stop, RED, "STOP"],
    ]) {
      const p = pressAmt(list, t);
      ctx.save();
      ctx.beginPath();
      ctx.arc(600, y, 24 - 4 * p, 0, TWO_PI);
      ctx.fillStyle = col;
      ctx.globalAlpha = 0.18 + 0.72 * p;
      ctx.shadowColor = col;
      ctx.shadowBlur = 18 * p;
      ctx.fill();
      ctx.globalAlpha = 0.95;
      ctx.lineWidth = 4 * w1;
      ctx.strokeStyle = col;
      ctx.stroke();
      ctx.restore();
      glyph(nm, 640 + nm.length * 8.2, y, 26, WHITE, 0.85);
      // a short press that no snapshot caught: a red ring spreads from the button
      for (const [, b] of missed(list)) {
        const f = win(wrap(t), b, b + 1.0, 0.1);
        const grow = smoothstep((wrap(t) - b) / 1.0);
        if (f > 0.003) {
          ctx.save();
          ctx.beginPath();
          ctx.arc(600, y, 30 + 18 * grow, 0, TWO_PI);
          ctx.lineWidth = 4 * w1;
          ctx.strokeStyle = RED;
          ctx.shadowColor = RED;
          ctx.shadowBlur = 12;
          ctx.globalAlpha = 0.9 * f * (1 - grow * 0.5);
          ctx.stroke();
          ctx.restore();
        }
      }
    }
  }
  function drawMotor(t, w1) {
    const cx = 820,
      cy = 800,
      R = 54,
      qs = Qs(t),
      ang = angle(t);
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, R + 8, 0, TWO_PI);
    ctx.lineWidth = 5 * w1;
    ctx.strokeStyle = WHITE;
    ctx.globalAlpha = 0.85;
    if (qs > 0.003) {
      ctx.shadowColor = BLUE;
      ctx.shadowBlur = 24 * qs;
    }
    ctx.stroke();
    ctx.restore();
    for (let i = 0; i < 3; i++) {
      const a = ang + (i * TWO_PI) / 3;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, R, a - 0.5, a + 0.5);
      ctx.closePath();
      ctx.fillStyle = qs > 0.5 ? BLUE : WHITE;
      ctx.globalAlpha = 0.35 + 0.55 * qs;
      ctx.shadowColor = BLUE;
      ctx.shadowBlur = 14 * qs;
      ctx.fill();
      ctx.restore();
    }
    dot(cx, cy, 7, WHITE, 0.95, 0);
    glyph("MOTOR", cx, 722, 26, WHITE, 0.85);
  }
  // the timing diagram: the buttons, the snapshots (a dot at every scan start) and the output, scrolling past a fixed "now"
  function drawTiming(t, w1) {
    const X0 = 270,
      X1 = 930,
      NOW = 666,
      PPS = 110,
      AMP = 26;
    const rows = [
      [935, "START", BLUE, rawS],
      [990, "STOP", RED, rawX],
      [1045, "MOTOR", PURPLE, Qout],
    ];
    ctx.save();
    ctx.beginPath();
    ctx.rect(X0 - 8, 880, X1 - X0 + 16, 195);
    ctx.clip();
    const t0 = t - (NOW - X0) / PPS,
      t1 = t + (X1 - NOW) / PPS;
    for (let j = Math.ceil(t0 / TS); j <= Math.floor(t1 / TS); j++) {
      const x = NOW + (j * TS - t) * PPS;
      line(
        [
          [x, 900],
          [x, 1062],
        ],
        WHITE,
        1.5 * w1,
        0.22,
        0,
      );
    }
    for (const [yb, , col, f] of rows) {
      const pts = [];
      for (let px = X0; px <= X1; px += 3) pts.push([px, yb - AMP * f(t + (px - NOW) / PPS)]);
      line(pts, col, 4 * w1 + 1, 0.95, 8);
      if (f !== Qout) {
        for (let j = Math.ceil(t0 / TS); j <= Math.floor(t1 / TS); j++) {
          const ts_ = j * TS,
            v = f(ts_),
            x = NOW + (ts_ - t) * PPS,
            y = yb - AMP * v;
          ctx.save();
          ctx.beginPath();
          ctx.arc(x, y, 7, 0, TWO_PI);
          if (v) {
            ctx.fillStyle = col;
            ctx.shadowColor = col;
            ctx.shadowBlur = 10;
            ctx.fill();
          } else {
            ctx.fillStyle = "rgba(10,10,16,0.9)";
            ctx.fill();
            ctx.lineWidth = 2.5;
            ctx.strokeStyle = WHITE;
            ctx.globalAlpha = 0.8;
            ctx.stroke();
          }
          ctx.restore();
        }
      }
    }
    // a cross over every press that fell between two snapshots, once it is over
    for (const [yb, list] of [
      [935, PRESS.start],
      [990, PRESS.stop],
    ])
      for (const [a, b] of missed(list))
        for (const d of [-DUR, 0, DUR]) {
          const x = NOW + ((a + b) / 2 + d - t) * PPS;
          const al = smoothstep((t - (b + d)) / 0.25);
          if (al > 0.003 && x > X0 - 20 && x < X1 + 20) {
            line(
              [
                [x - 9, yb - AMP - 30],
                [x + 9, yb - AMP - 12],
              ],
              RED,
              4,
              al,
              8,
            );
            line(
              [
                [x - 9, yb - AMP - 12],
                [x + 9, yb - AMP - 30],
              ],
              RED,
              4,
              al,
              8,
            );
          }
        }
    line(
      [
        [NOW, 892],
        [NOW, 1070],
      ],
      WHITE,
      3 * w1,
      0.95,
      10,
    );
    ctx.restore();
    for (const [yb, nm, col] of rows) glyph(nm, 206, yb - 8, 26, col, 0.95);
    glyph("NOW", NOW, 882, 22, WHITE, 0.8);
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
    drawRung(t, w1);
    drawRing(t, w1);
    drawButtons(t, w1);
    drawMotor(t, w1);
    drawTiming(t, w1);
  }
  // the three readouts: the snapshots of START and STOP taken at the start of the scan, and the motor output
  function drawNumbers(t0) {
    const t = wrap(t0);
    const sc = SC[scanOf(t, 0)];
    const q = Qout(t);
    numText(String(sc.s), "", 240, 1200, 46, sc.s ? BLUE : WHITE, sc.s ? 1 : 0.55);
    numText(String(sc.x), "", 540, 1200, 46, sc.x ? RED : WHITE, sc.x ? 1 : 0.55);
    numText(String(q), "", 840, 1200, 46, q ? PURPLE : WHITE, q ? 1 : 0.55);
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
