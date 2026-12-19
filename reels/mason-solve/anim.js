// Timeline for "MASON'S RULE, SOLVED STEP BY STEP" (22.0 s, a seamless loop).
// One signal flow graph (two forward paths, three loops) is drawn on a canvas from the time alone (hf-seek protocol) under a moving camera; the captions are GSAP.
(function () {
  const CFG = window.__CFG;
  const { DUR, WIN, REV, POSES, HOLDS, MOVES, DRIFT, SWAPS, PA } = CFG;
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
  // ================================================================ the graph (world = canvas pixels) and the camera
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

  const YL = 700,
    NR = 30;
  const NP = { R: [150, YL], x1: [345, YL], x2: [540, YL], x3: [735, YL], C: [930, YL] };
  const NAME = { R: ["R", ""], x1: ["x", "1"], x2: ["x", "2"], x3: ["x", "3"], C: ["C", ""] };
  const quad = (p0, c, p1, n) => {
    const out = [];
    for (let i = 0; i <= n; i++) {
      const s = i / n,
        a = (1 - s) * (1 - s),
        b = 2 * s * (1 - s),
        d = s * s;
      out.push([a * p0[0] + b * c[0] + d * p1[0], a * p0[1] + b * c[1] + d * p1[1]]);
    }
    return out;
  };
  // edges: name -> [from, to, kind]
  const EDGE = {
    G1: ["R", "x1"],
    G2: ["x1", "x2"],
    G3: ["x2", "x3"],
    G4: ["x3", "C"],
    G5: ["R", "x3", "bypass"],
    H1: ["x2", "x1", "back"],
    H2: ["x3", "x2", "back"],
    H3: ["C", "x3", "back"],
  };
  const GEO = {};
  for (const [nm, [a, b, kind]] of Object.entries(EDGE)) {
    const A = NP[a],
      B = NP[b];
    let pts;
    if (kind === "bypass") {
      const dy = -NR * Math.sin(Math.PI * 0.3),
        dx = NR * Math.cos(Math.PI * 0.3);
      pts = quad([A[0] + dx, A[1] + dy], [(A[0] + B[0]) / 2, 286], [B[0] - dx, B[1] + dy], 40);
    } else if (kind === "back") {
      const dx = 16,
        dy = Math.sqrt(NR * NR - 16 * 16);
      pts = quad([A[0] - dx, A[1] + dy], [(A[0] + B[0]) / 2, 863], [B[0] + dx, B[1] + dy], 40);
    } else
      pts = [
        [A[0] + NR, A[1]],
        [B[0] - NR - 3, B[1]],
      ];
    const n = pts.length;
    GEO[nm] = {
      pts,
      ang: Math.atan2(pts[n - 1][1] - pts[n - 2][1], pts[n - 1][0] - pts[n - 2][0]),
    };
  }
  const GROUP = {
    P1: ["G1", "G2", "G3", "G4"],
    P2: ["G5", "G4"],
    L1: ["G2", "H1"],
    L2: ["G3", "H2"],
    L3: ["G4", "H3"],
  };
  const GNODES = {};
  for (const [g, es] of Object.entries(GROUP)) {
    GNODES[g] = new Set();
    for (const e of es) {
      GNODES[g].add(EDGE[e][0]);
      GNODES[g].add(EDGE[e][1]);
    }
  }
  const win = (t, a, b, r = 0.2) => smoothstep((t - a) / r) * smoothstep((b - t) / r);
  const W = (name, t) =>
    Math.min(
      1,
      WIN[name].reduce((s_, [a, b]) => s_ + win(t, a, b), 0),
    );
  const wRC = (t) => {
    const x = ((t % DUR) + DUR) % DUR;
    return Math.min(1, smoothstep((2.9 - x) / 0.4) + smoothstep((x - 19.4) / 0.4));
  };
  const lenPts = (pts) => {
    let L = 0;
    for (let i = 1; i < pts.length; i++)
      L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    return L;
  };
  const pathPts = (names) => {
    const out = [];
    for (const n of names) for (const p of GEO[n].pts) out.push(p);
    return out;
  };
  const posAt = (pts, u) => {
    const total = lenPts(pts);
    let d = (u - Math.floor(u)) * total;
    for (let i = 1; i < pts.length; i++) {
      const seg = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      if (d <= seg || i === pts.length - 1) {
        const f = seg > 0 ? Math.min(1, d / seg) : 0;
        return [
          pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * f,
          pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * f,
        ];
      }
      d -= seg;
    }
    return pts[pts.length - 1];
  };
  const PATHS = {
    P1: ["G1", "G2", "G3", "G4"],
    P2: ["G5", "G4"],
    L1: ["G2", "H1"],
    L2: ["G3", "H2"],
    L3: ["G4", "H3"],
  };
  const PCOL = { P1: BLUE, P2: PURPLE, L1: RED, L2: RED, L3: RED };
  const PERIOD = { P1: 1.1, P2: 0.9, L1: 0.9, L2: 0.9, L3: 0.9 };

  // a symbol with a subscript, centred on x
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

  function drawGraph(t, w1) {
    const Wd = {};
    let any = 0;
    for (const g of Object.keys(GROUP)) {
      Wd[g] = W(g, t);
      any = Math.max(any, Wd[g]);
    }
    const eW = (e) =>
      Math.max(
        ...Object.keys(GROUP)
          .filter((g) => GROUP[g].includes(e))
          .map((g) => Wd[g]),
      );
    const dimA = (w) => 0.92 - 0.58 * any * (1 - w);
    // base edges (white, dimmed away from the selection)
    for (const e of Object.keys(EDGE)) {
      const G = GEO[e],
        a = dimA(eW(e));
      line(G.pts, WHITE, 3.2 * w1, a, 0);
      arrowHead(
        G.pts[G.pts.length - 1][0],
        G.pts[G.pts.length - 1][1],
        G.ang,
        13 * w1 + 5,
        WHITE,
        a,
      );
    }
    // the selected paths: a wide soft halo; the selected loops: a thin bright line on top
    for (const g of ["P1", "P2"]) {
      if (Wd[g] < 0.003) continue;
      for (const e of GROUP[g]) line(GEO[e].pts, PCOL[g], 10 * w1 + 2, 0.55 * Wd[g], 18);
    }
    for (const g of ["L1", "L2", "L3"]) {
      if (Wd[g] < 0.003) continue;
      for (const e of GROUP[g]) {
        line(GEO[e].pts, RED, 5 * w1 + 1, Wd[g], 12);
        const G = GEO[e];
        arrowHead(
          G.pts[G.pts.length - 1][0],
          G.pts[G.pts.length - 1][1],
          G.ang,
          14 * w1 + 5,
          RED,
          Wd[g],
        );
      }
    }
    // the gains on the edges
    const LAB = {
      G1: [247, 662],
      G2: [442, 662],
      G3: [637, 662],
      G4: [832, 662],
      G5: [442, 436],
      H1: [442, 838],
      H2: [637, 838],
      H3: [832, 838],
    };
    for (const e of Object.keys(LAB))
      sym(e[0], e.slice(1), LAB[e][0], LAB[e][1], 40, WHITE, dimA(eW(e)));
    // the names of the selected structures
    sym("P", "1", 442, 606, 46, BLUE, Wd.P1);
    sym("P", "2", 442, 520, 46, PURPLE, Wd.P2);
    for (const [k, x] of [
      ["1", 442],
      ["2", 637],
      ["3", 832],
    ])
      sym("L", k, x, 756, 46, RED, Wd["L" + k]);
    // nodes
    const rc = wRC(t) * (0.55 + 0.45 * Math.sin((TWO_PI * t) / 2));
    for (const [n, p] of Object.entries(NP)) {
      let nw = 0;
      for (const g of Object.keys(GROUP)) if (GNODES[g].has(n)) nw = Math.max(nw, Wd[g]);
      const a = dimA(nw);
      ctx.save();
      ctx.beginPath();
      ctx.arc(p[0], p[1], NR, 0, TWO_PI);
      ctx.fillStyle = "rgba(10,10,16,0.95)";
      ctx.fill();
      ctx.lineWidth = 4 * w1;
      ctx.strokeStyle = WHITE;
      ctx.globalAlpha = a;
      ctx.stroke();
      ctx.restore();
      if ((n === "R" || n === "C") && rc > 0.003) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(p[0], p[1], NR + 6 + 6 * rc, 0, TWO_PI);
        ctx.lineWidth = 5 * w1;
        ctx.strokeStyle = BLUE;
        ctx.shadowColor = BLUE;
        ctx.shadowBlur = 20;
        ctx.globalAlpha = 0.9 * wRC(t);
        ctx.stroke();
        ctx.restore();
      }
      sym(NAME[n][0], NAME[n][1], p[0], p[1] - 1, 32, WHITE, a);
    }
    // the signal travelling along every selected path or loop
    for (const g of Object.keys(PATHS)) {
      if (Wd[g] < 0.003) continue;
      const pts = pathPts(PATHS[g]);
      const x0 = WIN[g].find(([a, b]) => t >= a - 0.2 && t <= b + 0.2);
      const u = ((t - (x0 ? x0[0] : 0)) / PERIOD[g]) % 1;
      const p = posAt(pts, u);
      dot(p[0], p[1], 11 * w1 + 3, WHITE, Wd[g], 16);
      dot(p[0], p[1], 5.5 * w1 + 1.5, PCOL[g], Wd[g], 0);
    }
    // the loops that share no node: a dashed gap between them
    const wp = W("PAIR", t);
    if (wp > 0.003) {
      line(
        [
          [637, 540],
          [637, 880],
        ],
        WHITE,
        3.5 * w1,
        0.85 * wp,
        8,
        [9 * w1, 8 * w1],
      );
      sym("L", "1", 560, 940, 40, RED, wp);
      glyph("·", 637, 944, 40, WHITE, wp);
      sym("L", "3", 714, 940, 40, RED, wp);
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
    drawGraph(t, w1);
  }

  // the three readouts: what has been found so far ("?" until it is)
  function drawNumbers(t0) {
    const t = ((t0 % DUR) + DUR) % DUR; // wrapped: t = DUR is t = 0
    const hide =
      1 - smoothstep(((((t % DUR) + DUR) % DUR) - REV.hide[0]) / (REV.hide[1] - REV.hide[0]));
    const items = [
      [240, REV.P, "2", BLUE],
      [540, REV.L, "3", RED],
      [840, REV.N, "1", PURPLE],
    ];
    for (const [x, t0, val, col] of items) {
      const r = smoothstep((t - t0) / 0.3) * hide;
      numText("?", "", x, 1200, 46, WHITE, 0.55 * (1 - r));
      numText(val, "", x, 1200, 46, col, r);
    }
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
  function arrowHead(x, y, ang, size, color, a) {
    ctx.save();
    ctx.globalAlpha = a;
    ctx.fillStyle = color;
    ctx.translate(x, y);
    ctx.rotate(ang);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(-size, -size * 0.55);
    ctx.lineTo(-size, size * 0.55);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  window.__state = (t) => ({ cam: cam(t) });
  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
