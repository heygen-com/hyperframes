// Timeline for "ONE KNOB, STABLE OR NOT: THE ROOT LOCUS AND THE STEP RESPONSE" (18.0 s, a seamless loop).
// The s-plane, the poles and the step response are drawn on a canvas from the time alone (hf-seek protocol) under a moving camera; the captions are GSAP.
(function () {
  const CFG = window.__CFG;
  const { INIT, DUR, KSEG, KC, KD, SPL, PLOT, POSES, HOLDS, MOVES, DRIFT, SWAPS, PA } = CFG;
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
  const Kof = (t) => {
    const x = ((t % DUR) + DUR) % DUR;
    let level = KSEG[0][2];
    for (const [t0, t1, a, b] of KSEG) {
      if (x >= t1) level = b;
      else if (x > t0) return a + (b - a) * ez((x - t0) / (t1 - t0));
    }
    return level;
  };
  const cm = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
  const cdv = (a, b) => {
    const d = b[0] * b[0] + b[1] * b[1];
    return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d];
  };
  const Qf = (s, K) => {
    const s2 = cm(s, s),
      s3 = cm(s2, s);
    return [s3[0] + 3 * s2[0] + 2 * s[0] + K, s3[1] + 3 * s2[1] + 2 * s[1]];
  };
  const Qd = (s) => {
    const s2 = cm(s, s);
    return [3 * s2[0] + 6 * s[0] + 2, 3 * s2[1] + 6 * s[1]];
  };
  const rootsK = (K) => {
    const z0 = [0.4, 0.9];
    const z1 = cm(z0, z0);
    const p = [z0, z1, cm(z1, z0)];
    for (let it = 0; it < 200; it++)
      for (let i = 0; i < 3; i++) {
        let d = [1, 0];
        for (let j = 0; j < 3; j++) if (j !== i) d = cm(d, [p[i][0] - p[j][0], p[i][1] - p[j][1]]);
        const q = cdv(Qf(p[i], K), d);
        p[i] = [p[i][0] - q[0], p[i][1] - q[1]];
      }
    return p;
  };
  const yStepRoots = (K, rts, tau) => {
    let y = 1;
    for (let i = 0; i < 3; i++) {
      const p = rts[i];
      const r = cdv([K, 0], cm(p, Qd(p)));
      const e = Math.exp(p[0] * tau);
      y += r[0] * e * Math.cos(p[1] * tau) - r[1] * e * Math.sin(p[1] * tau);
    }
    return y;
  };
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

  // the root locus: three branches for K from 0 to KD, tracked by nearest neighbour (a static curve, computed once)
  const NK = 420;
  const LOC = [[], [], []];
  {
    let prev = [
      [0, 0],
      [-1, 0],
      [-2, 0],
    ];
    for (let i = 0; i <= NK; i++) {
      const K = (KD * i) / NK;
      const r = i === 0 ? prev : rootsK(K);
      // best permutation against the previous point
      const perms = [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
      ];
      let best = perms[0],
        bd = 1e18;
      for (const pm of perms) {
        let d = 0;
        for (let k = 0; k < 3; k++)
          d += Math.hypot(r[pm[k]][0] - prev[k][0], r[pm[k]][1] - prev[k][1]);
        if (d < bd) {
          bd = d;
          best = pm;
        }
      }
      const cur = [r[best[0]], r[best[1]], r[best[2]]];
      for (let k = 0; k < 3; k++) LOC[k].push([(KD * i) / NK, cur[k][0], cur[k][1]]);
      prev = cur;
    }
  }
  const sx = (s) => SPL.x0 + SPL.sc * s;
  const sy = (w) => SPL.y0 - SPL.sc * w;
  const lerpc = (a, b, f) => {
    const pa = [
      parseInt(a.slice(1, 3), 16),
      parseInt(a.slice(3, 5), 16),
      parseInt(a.slice(5, 7), 16),
    ];
    const pb = [
      parseInt(b.slice(1, 3), 16),
      parseInt(b.slice(3, 5), 16),
      parseInt(b.slice(5, 7), 16),
    ];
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
  const stabColor = (sg) => {
    const f = Math.min(1, Math.max(0, (sg + 0.12) / 0.24)); // blue when clearly stable, red when clearly unstable
    return f < 0.5 ? lerpc(BLUE, PURPLE, f * 2) : lerpc(PURPLE, RED, (f - 0.5) * 2);
  };

  function tick(txt, x, y) {
    ctx.save();
    ctx.globalAlpha = 0.75;
    ctx.fillStyle = WHITE;
    ctx.font = "22px KaTeX_Main";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(txt, x, y);
    ctx.restore();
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
    const K = Kof(t);
    const rts = rootsK(K);
    const sg = Math.max(rts[0][0], rts[1][0], rts[2][0]);
    const col = stabColor(sg);
    // the right half plane (unstable) tinted red, the axes, the grid of integer lines
    ctx.save();
    ctx.fillStyle = "rgba(255,0,68,0.07)";
    ctx.fillRect(SPL.x0, sy(1.95), SPL.sc * 1.2, SPL.sc * 3.9);
    ctx.restore();
    for (let s = -3; s <= 1; s++)
      line(
        [
          [sx(s), sy(1.95)],
          [sx(s), sy(-1.95)],
        ],
        WHITE,
        1.5 * w1,
        0.1,
        0,
      );
    for (let w = -1; w <= 1; w++)
      line(
        [
          [sx(-3.6), sy(w)],
          [sx(1.2), sy(w)],
        ],
        WHITE,
        1.5 * w1,
        0.1,
        0,
      );
    line(
      [
        [sx(-3.6), sy(0)],
        [sx(1.2), sy(0)],
      ],
      WHITE,
      2.5 * w1,
      0.4,
      0,
    );
    line(
      [
        [sx(0), sy(1.95)],
        [sx(0), sy(-1.95)],
      ],
      RED,
      4 * w1,
      0.85,
      10,
    );
    glyph("σ", sx(1.1), sy(0) - 22, 30, WHITE, 0.9);
    glyph("jω", sx(0) + 34, sy(1.82), 30, WHITE, 0.9);
    // tick numbers on both axes (so the positions of the poles can be read)
    for (let s = -3; s <= 1; s++) tick((s < 0 ? "−" : "") + Math.abs(s), sx(s), sy(0) + 24);
    tick("1", sx(0) - 16, sy(1));
    tick("−1", sx(0) - 20, sy(-1));
    // the whole locus (dashed), the part already travelled (bright), the starting poles (crosses)
    for (let k = 0; k < 3; k++) {
      line(
        LOC[k].map((p) => [sx(p[1]), sy(p[2])]),
        PURPLE,
        2.5 * w1,
        0.5,
        0,
        [9 * w1, 9 * w1],
      );
      line(
        LOC[k].filter((p) => p[0] <= K).map((p) => [sx(p[1]), sy(p[2])]),
        WHITE,
        4.5 * w1,
        0.9,
        8,
      );
    }
    for (const s0 of [0, -1, -2]) {
      line(
        [
          [sx(s0) - 9 * w1, sy(0) - 9 * w1],
          [sx(s0) + 9 * w1, sy(0) + 9 * w1],
        ],
        WHITE,
        3 * w1,
        0.6,
        0,
      );
      line(
        [
          [sx(s0) - 9 * w1, sy(0) + 9 * w1],
          [sx(s0) + 9 * w1, sy(0) - 9 * w1],
        ],
        WHITE,
        3 * w1,
        0.6,
        0,
      );
    }
    for (const p of rts) dot(sx(p[0]), sy(p[1]), 10 * w1, stabColor(p[0]), 1, 16);
    // ripples round the complex poles: the pole pair rings, so it sends out rings (every 1.5 s, three staggered), a steady motion at K = 6
    rts.forEach((p) => {
      if (Math.abs(p[1]) < 0.05) return;
      for (let q = 0; q < 3; q++) {
        const f = (t / 1.5 + q / 3) % 1;
        const al = 0.55 * (1 - f) * (1 - f);
        ctx.save();
        ctx.globalAlpha = al;
        ctx.strokeStyle = stabColor(p[0]);
        ctx.lineWidth = 3 * w1;
        ctx.beginPath();
        ctx.arc(sx(p[0]), sy(p[1]), (12 + 40 * f) * w1, 0, TWO_PI);
        ctx.stroke();
        ctx.restore();
      }
    });
    // the step response of the closed loop at this gain, below the s-plane. The axis is LINEAR and widens as the oscillation grows
    // (its tick values follow), so a growing oscillation looks like growth, not like a ceiling.
    const P = PLOT;
    const NX = 330;
    const vals = [];
    let amax = 0;
    for (let n = 0; n <= NX; n++) {
      const v = yStepRoots(K, rts, (n / NX) * P.T);
      vals.push(v);
      amax = Math.max(amax, Math.abs(v - 1));
    }
    const sc = Math.min(1, 1.7 / amax); // 1 for the quiet cases, then the axis shrinks so that every curve fits with room to spare
    const yc = P.y0 - P.sc; // the level y = 1 (centre of the window)
    const Yv = (v) => yc - (v - 1) * P.sc * sc;
    const half = 1.8 / sc; // the half range of the window, in units of y
    const steps = [1, 2, 5, 10, 20, 50, 100, 200, 500];
    let stp = 1;
    for (const s_ of steps) if (s_ <= half) stp = s_;
    ctx.save();
    ctx.beginPath();
    ctx.rect(P.x0 - 6, P.top, P.w + 12, P.h);
    ctx.clip();
    const kmax = Math.floor(half / stp + 1e-9);
    for (let k = -kmax; k <= kmax; k++) {
      const yy = Yv(1 + k * stp);
      line(
        [
          [P.x0, yy],
          [P.x0 + P.w, yy],
        ],
        WHITE,
        2 * w1,
        k === 0 ? 0.32 : 0.22,
        0,
        k === 0 ? [10 * w1, 9 * w1] : undefined,
      );
    }
    line(
      [
        [P.x0, P.top],
        [P.x0, P.top + P.h],
      ],
      WHITE,
      2 * w1,
      0.25,
      0,
    );
    // the envelope of the oscillation of the complex pair, 1 +- 2|r| e^(sigma t): constant at K = 6, growing above it
    const cp = rts.filter((p) => p[1] > 0.05)[0];
    if (cp) {
      const rc = cdv([K, 0], cm(cp, Qd(cp)));
      const mag = 2 * Math.hypot(rc[0], rc[1]);
      const ea = Math.min(1, Math.max(0, (cp[0] + 0.08) / 0.1));
      if (ea > 0.01) {
        const up = [],
          dn = [];
        for (let n = 0; n <= NX; n += 3) {
          const e = mag * Math.exp(cp[0] * (n / NX) * P.T);
          up.push([P.x0 + (n / NX) * P.w, Yv(1 + e)]);
          dn.push([P.x0 + (n / NX) * P.w, Yv(1 - e)]);
        }
        line(up, stabColor(cp[0]), 3 * w1, 0.75 * ea, 0, [14 * w1, 9 * w1]);
        line(dn, stabColor(cp[0]), 3 * w1, 0.75 * ea, 0, [14 * w1, 9 * w1]);
      }
    }
    const pts = vals.map((v, n) => [P.x0 + (n / NX) * P.w, Yv(v)]);
    line(pts, col, 5.5 * w1, 1, 12);
    // a probe sweeps along the curve every 3 s, with a comet tail: the oscillation is always moving, whatever the gain
    const tc = (t / 3) % 1;
    const nc = Math.round(tc * NX);
    for (let q = 24; q >= 1; q--) {
      const n1 = nc - q;
      if (n1 < 0) continue;
      line([pts[n1], pts[n1 + 1]], WHITE, 7 * w1, 0.5 * (1 - q / 25), 10);
    }
    const pcx = pts[nc][0],
      pcy = pts[nc][1];
    line(
      [
        [pcx, Yv(1)],
        [pcx, pcy],
      ],
      WHITE,
      2 * w1,
      0.4,
      0,
    );
    dot(pcx, pcy, 10 * w1, WHITE, 1, 18);
    ctx.restore();
    glyph("y", P.x0 + 16, P.top + 14, 28, WHITE, 0.9);
    glyph("t", P.x0 + P.w - 12, P.y0 + 18, 26, WHITE, 0.9);
    for (let k = -kmax; k <= kmax; k++) {
      const v = 1 + k * stp;
      tick((v < 0 ? "−" : "") + Math.abs(v), P.x0 - 18, Yv(v));
    }
  }

  function drawNumbers(t) {
    const K = Kof(t);
    const rts = rootsK(K);
    const sg = Math.max(rts[0][0], rts[1][0], rts[2][0]);
    numText(K.toFixed(2), "", 240, 1200, 46, WHITE, 1);
    numText((sg >= 0 ? "+" : "−") + Math.abs(sg).toFixed(3), "", 540, 1200, 46, stabColor(sg), 1);
    numText((KC / K).toFixed(2), "", 840, 1200, 46, PURPLE, 1);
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

  window.__state = (t) => ({ cam: cam(t), K: Kof(t), poles: rootsK(Kof(t)) });
  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
