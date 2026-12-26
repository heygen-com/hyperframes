// Timeline for "ONE KNOB, ONE MARGIN: THE BODE PLOT AND THE STEP RESPONSE", Liquid Glass edition (18.0 s, a seamless loop).
// The Bode plot (magnitude and phase), the crossover, the phase margin and the step response are drawn on a canvas from the time alone (hf-seek protocol) under a moving camera; the captions are GSAP.
(function () {
  const CFG = window.__CFG;
  const { DUR, KA, KSEG, BODE, MAG, PH, PLOT, POSES, HOLDS, MOVES, DRIFT, SWAPS, PA, STAGECOL, STAGEGLOW, PUNCH } = CFG;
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
    curForm = "#f1",
    curGlow = "b",
    curCol = STAGECOL[1];
  const rgba = (hex, al) =>
    "rgba(" + [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16)).join(",") + "," + al + ")";
  const TINT0 = rgba(STAGECOL[1], 0.1),
    RIM0 = rgba(STAGECOL[1], 0.5);
  // the banner: the old one lifts away and blurs out, the new one springs up from below; the glass rim and tint change to the stage colour
  function bnSwap(n, t, col) {
    ft(curBanner, { opacity: 1, y: 0, filter: "blur(0px)" }, { opacity: 0, y: -26, filter: "blur(8px)", duration: 0.22, ease: "power2.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.22, ease: "power1.out" }, t + 0.08);
    ft(n, { y: 46, scale: 0.92, filter: "blur(14px)" }, { y: 0, scale: 1, filter: "blur(0px)", duration: 0.7, ease: "back.out(1.9)" }, t + 0.08);
    ft("#banner", { borderColor: rgba(curCol, 0.5) }, { borderColor: rgba(col, 0.55), duration: 0.35, ease: "power1.inOut" }, t);
    ft("#banner .tint", { backgroundColor: rgba(curCol, 0.1) }, { backgroundColor: rgba(col, 0.1), duration: 0.35, ease: "power1.inOut" }, t);
    curBanner = n;
  }
  // the big caption: the old one rises and blurs out, the new one pops in from below with an overshoot
  function cswap(n, t) {
    ft(curCount, { opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }, { opacity: 0, y: -44, scale: 1.06, filter: "blur(10px)", duration: 0.24, ease: "power2.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.2, ease: "power1.out" }, t);
    ft(n, { y: 56, scale: 0.8, filter: "blur(16px)" }, { y: 0, scale: 1, filter: "blur(0px)", duration: 0.75, ease: "back.out(2.3)" }, t);
    curCount = n;
  }
  function fswap(n, t) {
    ft(curForm, { opacity: 1, y: 0, filter: "blur(0px)" }, { opacity: 0, y: -22, filter: "blur(8px)", duration: 0.18, ease: "power2.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.22, ease: "power1.out" }, t + 0.16);
    ft(n, { y: 34, scale: 0.9, filter: "blur(10px)" }, { y: 0, scale: 1, filter: "blur(0px)", duration: 0.6, ease: "back.out(1.7)" }, t + 0.16);
    curForm = n;
  }
  // the glass: a sheen sweeps over every panel (staggered), the three readout chips flash in the stage colour, the glow behind the plot changes colour
  function glassFx(t, g) {
    const col = STAGECOL[g];
    ft(".glass > .sh", { xPercent: -130 }, { xPercent: 420, duration: 1.0, ease: "power2.inOut", stagger: 0.07 }, t + 0.02);
    ft(".chip > .tint", { backgroundColor: rgba(col, 0) }, { backgroundColor: rgba(col, 0.26), duration: 0.14, ease: "power2.out", stagger: 0.06 }, t + 0.2);
    ft(".chip > .tint", { backgroundColor: rgba(col, 0.26) }, { backgroundColor: rgba(col, 0), duration: 0.7, ease: "power2.inOut", stagger: 0.06 }, t + 0.34);
    const gl = STAGEGLOW[g];
    if (gl !== curGlow) {
      ft("#sg" + curGlow, { opacity: 1 }, { opacity: 0, duration: 0.9, ease: "power1.inOut" }, t);
      ft("#sg" + gl, { opacity: 0 }, { opacity: 1, duration: 0.9, ease: "power1.inOut" }, t);
      curGlow = gl;
    }
  }
  // ambient glass: the colour orbs behind the panels drift in closed loops (out and back in DUR), so the frosted blur keeps moving
  for (const [id, dx, dy, ds] of [["#o1", 120, 90, 1.08], ["#o2", -110, -70, 0.94], ["#o3", 100, -110, 1.1], ["#o4", -90, -60, 1.06]]) {
    tl.to(id, { x: dx, y: dy, scale: ds, duration: DUR / 2, ease: "sine.inOut" }, 0);
    tl.to(id, { x: 0, y: 0, scale: 1, duration: DUR / 2, ease: "sine.inOut" }, DUR / 2);
  }
  for (const [t, g] of SWAPS) {
    hit(t, "click", "#bn" + g);
    bnSwap("#bn" + g, t, STAGECOL[g]);
    glassFx(t, g);
    const tc = Math.round((t + 0.2) * 10) / 10;
    hit(tc, "snap", "#c" + g);
    cswap("#c" + g, tc);
    fswap("#f" + g, tc);
    curCol = STAGECOL[g];
  }
  // the seam: every caption element is back at rest (no offset, no blur) at the very end, so the last frame is the first frame (the hidden ones are at opacity 0 either way)
  tl.set(".t[data-m], .ba", { y: 0, scale: 1, filter: "blur(0px)" }, DUR - 0.002);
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
    WHITE = "#14213D", // the ink of the axes and the text on the glass (name kept from the dark edition)
    GLASS = "#FFFFFF";
  const hexA = (hex, al) => "rgba(" + [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16)).join(",") + "," + al + ")";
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
      ctx.shadowColor = hexA(color, 0.42);
      ctx.shadowBlur = blur;
    }
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();
    ctx.restore();
  }
  function halo(pts, width, alpha) {
    // a wide frosted-white stroke under a strong curve: it lifts the line off the glass
    line(pts, GLASS, width, alpha, 0);
  }
  function dot(x, y, r, color, alpha, blur) {
    if (alpha <= 0.001 || r <= 0) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.shadowColor = hexA(color, 0.5);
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
    ctx.shadowColor = hexA(color, 0.28);
    ctx.shadowBlur = 10;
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
    let level = KA;
    for (const [, t1, , b] of KSEG) if (x >= t1) level = b;
    for (const [t0, t1, a, b] of KSEG)
      for (const xx of [x, x - DUR])
        if (xx > t0 && xx < t1) return a + (b - a) * ez((xx - t0) / (t1 - t0));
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
  const punch = (t) => {
    let s = 0;
    for (const [ts] of SWAPS) {
      const x = (t - ts) / PUNCH.dur;
      if (x > 0 && x < 1) s += Math.pow(Math.sin(Math.PI * x), 2) * (1 - x);
    }
    return 1 + PUNCH.amp * s;
  };
  const cam = (t) => {
    const b = baseCam(t);
    return [
      b[0] + DRIFT.ax * Math.sin((TWO_PI * DRIFT.fx * t) / DUR + DRIFT.px),
      b[1] + DRIFT.ay * Math.sin((TWO_PI * DRIFT.fy * t) / DUR + DRIFT.py),
      b[2] * (1 + DRIFT.az * Math.sin((TWO_PI * DRIFT.fz * t) / DUR + DRIFT.pz)) * punch(t),
    ];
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
  // the Bode quantities (mirror build.mjs)
  const magL = (K, w) => K / (w * Math.sqrt(1 + w * w) * Math.sqrt(4 + w * w));
  const dBf = (K, w) => 20 * Math.log10(magL(K, w));
  const phaseDeg = (w) => -90 - (Math.atan(w) * 180) / Math.PI - (Math.atan(w / 2) * 180) / Math.PI;
  const wcOf = (K) => {
    let a = 1e-6,
      b = 50;
    for (let i = 0; i < 200; i++) {
      const m = (a + b) / 2;
      if (m * m * (1 + m * m) * (4 + m * m) < K * K) a = m;
      else b = m;
    }
    return (a + b) / 2;
  };
  const pmOf = (K) => 180 + phaseDeg(wcOf(K));
  const pmColor = (pm) => {
    const f = Math.min(1, Math.max(0, (20 - pm) / 30)); // blue with a wide margin, purple near zero, red once it is negative
    return f < 0.5 ? lerpc(BLUE, PURPLE, f * 2) : lerpc(PURPLE, RED, (f - 0.5) * 2);
  };
  const wx = (w) => BODE.x0 + (BODE.w * (Math.log10(w) + 1)) / 2;
  const my = (db) => MAG.top + (MAG.h * (MAG.hi - db)) / (MAG.hi - MAG.lo);
  const py = (deg) => PH.top + (PH.h * (PH.hi - deg)) / (PH.hi - PH.lo);
  const NW = 260;
  const WGRID = [];
  for (let i = 0; i <= NW; i++) WGRID.push(Math.pow(10, -1 + (2 * i) / NW));

  const DISP = (v) => 1 + 1.8 * Math.tanh((v - 1) / 1.8); // the vertical axis of the step plot: linear near 0..1.5, softly compressed beyond, so a growing oscillation stays on the chart
  function tick(txt, x, y, color, a) {
    ctx.save();
    ctx.globalAlpha = a === undefined ? 0.75 : a;
    ctx.fillStyle = color || WHITE;
    ctx.font = "22px KaTeX_Main";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(txt, x, y);
    ctx.restore();
  }
  function arrow(x, y0, y1, color, width, w1) {
    // a vertical arrow from y0 to y1 with a head at y1
    const d = Math.sign(y1 - y0) || 1;
    const hl = Math.min(14 * w1, Math.abs(y1 - y0) * 0.6);
    line(
      [
        [x, y0],
        [x, y1 - d * hl * 0.5],
      ],
      color,
      width,
      1,
      10,
    );
    if (hl > 1) {
      ctx.save();
      ctx.fillStyle = color;
      ctx.shadowColor = hexA(color, 0.5);
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.moveTo(x, y1);
      ctx.lineTo(x - 8 * w1, y1 - d * hl);
      ctx.lineTo(x + 8 * w1, y1 - d * hl);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }
  }
  // at every stage swap: two rings and a burst of twelve sparkles leave the crossover point in the colour of the new stage (a pure function of time)
  const SPARK = Array.from({ length: 12 }, (_, i) => [(i / 12) * TWO_PI + 0.4 * Math.sin(i * 2.7), 70 + 55 * ((i * 7) % 5) / 4, 3 + (i % 3)]);
  function ripples(t, x, y, w1) {
    for (const [ts, g] of SWAPS) {
      const u = (t - ts) / 1.1;
      if (u <= 0 || u >= 1) continue;
      const colr = STAGECOL[g];
      for (const [d, r1] of [[0, 190], [0.12, 130]]) {
        const v = (u - d) / (1 - d);
        if (v <= 0 || v >= 1) continue;
        const e = 1 - Math.pow(1 - v, 3);
        ctx.save();
        ctx.globalAlpha = (1 - v) * 0.85;
        ctx.strokeStyle = colr;
        ctx.lineWidth = (7 * (1 - v) + 1.5) * w1;
        ctx.beginPath();
        ctx.arc(x, y, 14 + r1 * e, 0, TWO_PI);
        ctx.stroke();
        ctx.restore();
      }
      const e2 = 1 - Math.pow(1 - u, 3);
      for (const [ang, dist, sz] of SPARK) {
        const px = x + Math.cos(ang) * dist * e2 * 1.6,
          py2 = y + Math.sin(ang) * dist * e2 * 1.6;
        dot(px, py2, sz * (1 - u) * w1 * 1.4, colr, 1 - u, 10);
      }
    }
  }
  function drawWorld(t, z) {
    const w1 = 1 / z; // one screen pixel in world units
    const cm_ = cam(t);
    const hx = 450 / cm_[2] + 80,
      hy = 380 / cm_[2] + 80;
    const gx0 = Math.floor((cm_[0] - hx) / 60) * 60,
      gy0 = Math.floor((cm_[1] - hy) / 60) * 60;
    for (let gx = gx0; gx < cm_[0] + hx; gx += 60)
      for (let gy = gy0; gy < cm_[1] + hy; gy += 60) dot(gx, gy, 2.2 * w1, WHITE, 0.09, 0);
    const K = Kof(t);
    const wc = wcOf(K);
    const pm = pmOf(K);
    const col = pmColor(pm);
    const xr = BODE.x0 + BODE.w;
    // ---- the magnitude panel: grid of decades and 20 dB, the 0 dB line, the reference curve (K = 1) and the live curve
    for (const w of [0.1, 1, 10])
      line(
        [
          [wx(w), MAG.top],
          [wx(w), PH.top + PH.h],
        ],
        WHITE,
        1.5 * w1,
        0.12,
        0,
      );
    for (const w of [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 2, 3, 4, 5, 6, 7, 8, 9])
      line(
        [
          [wx(w), MAG.top],
          [wx(w), PH.top + PH.h],
        ],
        WHITE,
        1,
        0.05,
        0,
      );
    for (const db of [40, 20, 0, -20, -40, -60])
      line(
        [
          [BODE.x0, my(db)],
          [xr, my(db)],
        ],
        WHITE,
        (db === 0 ? 2.5 : 1.5) * w1,
        db === 0 ? 0.45 : 0.1,
        0,
      );
    for (const db of [40, 20, 0, -20, -40, -60])
      tick(
        (db > 0 ? "+" : db < 0 ? "−" : "") + Math.abs(db),
        BODE.x0 - 30,
        my(db),
        WHITE,
        db === 0 ? 0.95 : 0.6,
      );
    glyph("|L| dB", BODE.x0 + BODE.w - 120, MAG.top + 18, 26, WHITE, 0.9);
    ctx.save();
    ctx.beginPath();
    ctx.rect(BODE.x0 - 2, MAG.top - 2, BODE.w + 4, MAG.h + 4);
    ctx.clip();
    line(
      WGRID.map((w) => [wx(w), my(dBf(1, w))]),
      PURPLE,
      2.5 * w1,
      0.4,
      0,
      [9 * w1, 9 * w1],
    ); // K = 1: the reference
    halo(WGRID.map((w) => [wx(w), my(dBf(K, w))]), 12 * w1, 0.75);
    line(
      WGRID.map((w) => [wx(w), my(dBf(K, w))]),
      WHITE,
      6 * w1,
      1,
      12,
    );
    ctx.restore();
    // ---- the phase panel: -90, -180, -270 lines (-180 in red), the curve that never moves, the margin arrow
    for (const dg of [-90, -180, -270])
      line(
        [
          [BODE.x0, py(dg)],
          [xr, py(dg)],
        ],
        dg === -180 ? RED : WHITE,
        (dg === -180 ? 3.5 : 1.5) * w1,
        dg === -180 ? 0.85 : 0.1,
        dg === -180 ? 8 : 0,
        dg === -180 ? [12 * w1, 8 * w1] : undefined,
      );
    for (const dg of [-90, -180, -270])
      tick(
        "−" + Math.abs(dg),
        BODE.x0 - 34,
        py(dg),
        dg === -180 ? RED : WHITE,
        dg === -180 ? 1 : 0.6,
      );
    glyph("φ", BODE.x0 + BODE.w - 120, PH.top + 18, 28, WHITE, 0.9);
    ctx.save();
    ctx.beginPath();
    ctx.rect(BODE.x0 - 2, PH.top - 2, BODE.w + 4, PH.h + 4);
    ctx.clip();
    halo(WGRID.map((w) => [wx(w), py(phaseDeg(w))]), 12 * w1, 0.7);
    line(
      WGRID.map((w) => [wx(w), py(phaseDeg(w))]),
      PURPLE,
      6 * w1,
      1,
      12,
    );
    ctx.restore();
    for (const [w, s] of [
      [0.1, "0.1"],
      [1, "1"],
      [10, "10"],
    ])
      tick(s, wx(w), PH.top + PH.h + 22);
    glyph("ω", xr + 36, PH.top + PH.h + 22, 28, WHITE, 0.9);
    // ---- the crossover and the margin: a line from the 0 dB point down to the phase curve, the arrow from -180 to the phase at w_c
    const xc = wx(wc);
    const yphase = py(phaseDeg(wc));
    line(
      [
        [xc, my(0)],
        [xc, yphase],
      ],
      col,
      3 * w1,
      0.85,
      6,
      [8 * w1, 7 * w1],
    );
    arrow(xc, py(-180), yphase, col, 7 * w1, w1);
    dot(xc, my(0), 11 * w1, GLASS, 1, 16);
    dot(xc, my(0), 5.5 * w1, col, 1, 0);
    dot(xc, yphase, 10 * w1, GLASS, 1, 16);
    dot(xc, yphase, 6 * w1, col, 1, 0);
    ripples(t, xc, my(0), w1);
    // where the phase is -180 (w = sqrt 2) the magnitude is K / 6: the gain margin, a purple marker on the curve
    const xs = wx(Math.SQRT2);
    line(
      [
        [xs, MAG.top],
        [xs, PH.top + PH.h],
      ],
      PURPLE,
      2 * w1,
      0.45,
      0,
      [6 * w1, 8 * w1],
    );
    dot(xs, my(dBf(K, Math.SQRT2)), 9 * w1, GLASS, 1, 12);
    dot(xs, my(dBf(K, Math.SQRT2)), 5 * w1, PURPLE, 1, 0);
    // ---- the step response of the closed loop at this gain, below the Bode plot
    const rts = rootsK(K);
    const P = PLOT;
    ctx.save();
    ctx.beginPath();
    ctx.rect(P.x0 - 6, P.top, P.w + 12, P.h);
    ctx.clip();
    line(
      [
        [P.x0, P.y0 - DISP(0) * P.sc],
        [P.x0 + P.w, P.y0 - DISP(0) * P.sc],
      ],
      WHITE,
      2 * w1,
      0.25,
      0,
    );
    line(
      [
        [P.x0, P.y0 - P.sc],
        [P.x0 + P.w, P.y0 - P.sc],
      ],
      WHITE,
      2 * w1,
      0.3,
      0,
      [10 * w1, 9 * w1],
    );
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
    const NX = 330;
    const pts = [];
    for (let n = 0; n <= NX; n++) {
      const tau = (n / NX) * P.T;
      pts.push([P.x0 + (n / NX) * P.w, P.y0 - DISP(yStepRoots(K, rts, tau)) * P.sc]);
    }
    line(pts, col, 5.5 * w1, 1, 12);
    // the tracer: the response unfolds in time, one lap every 1.5 s (12 laps in the film), so the plot moves even while the knob rests
    const nT = Math.round(((((t / 1.5) % 1) + 1) % 1) * NX);
    line(pts.slice(Math.max(0, nT - 50), nT + 1), GLASS, 7 * w1, 0.9, 10);
    dot(pts[nT][0], pts[nT][1], 11 * w1, GLASS, 1, 14);
    dot(pts[nT][0], pts[nT][1], 5.5 * w1, col, 1, 0);
    ctx.restore();
    glyph("y", P.x0 + 16, P.top + 14, 28, WHITE, 0.9);
    glyph("t", P.x0 + P.w - 12, P.y0 + 18, 26, WHITE, 0.9);
    tick("1", P.x0 - 18, P.y0 - P.sc);
    tick("0", P.x0 - 18, P.y0 - DISP(0) * P.sc);
    tick("2", P.x0 - 18, P.y0 - DISP(2) * P.sc);
  }

  // a glass meter under each readout: a track, a lit fill and a bead (gain on a log scale, crossover on a log scale, phase margin from -20 to 90 degrees)
  function meter(cx, frac, color, markFrac) {
    const x0 = cx - 100,
      x1 = cx + 100,
      y = 1238;
    const f = Math.min(1, Math.max(0, frac));
    line([[x0, y], [x1, y]], WHITE, 7, 0.1, 0);
    line([[x0, y], [x0 + (x1 - x0) * f, y]], color, 7, 1, 8);
    if (markFrac !== undefined) line([[x0 + (x1 - x0) * markFrac, y - 11], [x0 + (x1 - x0) * markFrac, y + 11]], RED, 3, 0.9, 0);
    dot(x0 + (x1 - x0) * f, y, 10, GLASS, 1, 12);
    dot(x0 + (x1 - x0) * f, y, 5, color, 1, 0);
  }
  function drawNumbers(t) {
    const K = Kof(t);
    const wc = wcOf(K);
    const pm = pmOf(K);
    numText(K.toFixed(2), "", 240, 1200, 46, WHITE, 1);
    numText(wc.toFixed(2), "", 540, 1200, 46, WHITE, 1);
    numText((pm < 0 ? "−" : "") + Math.abs(pm).toFixed(1) + "°", "", 840, 1200, 46, pmColor(pm), 1);
    const col = pmColor(pm);
    meter(240, Math.log(K / 0.2) / Math.log(10 / 0.2), col, Math.log(6 / 0.2) / Math.log(10 / 0.2));
    meter(540, Math.log(wc / 0.1) / Math.log(10 / 0.1), col);
    meter(840, (pm + 20) / 110, col, 20 / 110);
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

  window.__state = (t) => ({ cam: cam(t), K: Kof(t), wc: wcOf(Kof(t)), pm: pmOf(Kof(t)) });
  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
