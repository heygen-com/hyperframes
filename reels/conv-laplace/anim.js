// Timeline for "CONVOLUTION VS LAPLACE: ONE RED KERNEL, FIVE BLUE SHAPES" (18.0 s, a seamless loop).
// The red kernel walks once round a ring of five blue shapes at a constant speed; both routes (the overlap area and the inverse transform) are drawn on a
// canvas from the time alone (hf-seek protocol); the captions and the Laplace strip are GSAP.
(function () {
  const CFG = window.__CFG;
  const { DUR, PER, P0, V, SHAPES, ORIG, SWAPS, G, PANS, SCENE_C, TP, DRIFT, PPU } = CFG;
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
  let curStrip = "#lS1";
  function sswap(n, t) {
    ft(curStrip, { opacity: 1 }, { opacity: 0, duration: 0.18, ease: "power1.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.25, ease: "power1.out" }, t + 0.08);
    curStrip = n;
  }
  for (const [t, g] of SWAPS) {
    hit(t, "click", "#bn" + g);
    bnSwap("#bn" + g, t);
    const tc = Math.round((t + 0.2) * 10) / 10;
    hit(tc, "snap", "#c" + g);
    cswap("#c" + g, tc);
    fswap("#f" + g, tc + 0.3);
    sswap("#lS" + g, tc + 0.3);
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

  // ---------------------------------------------------------------- the maths of the picture (the same formulas as the build)
  const gS = (t) => (t > 0 ? 1 - Math.exp(-t) : 0);
  const rR = (t) => (t > 0 ? t - 1 + Math.exp(-t) : 0);
  const resp = [
    (t, o) => (t > o ? Math.exp(-(t - o)) : 0),
    (t, o) => gS(t - o) - gS(t - o - 0.6),
    (t, o) => gS(t - o) - gS(t - o - 1.5),
    (t, o) => rR(t - o) - 2 * rR(t - o - 1) + rR(t - o - 2),
    (t, o) => gS(t - o) - gS(t - o - 0.4) + gS(t - o - 0.9) - gS(t - o - 1.3),
  ];
  const areaRaw = (sh, u) => {
    let s = 0;
    for (const [t0, A] of sh.deltas) if (u > t0) s += A * Math.exp(-(u - t0));
    for (const [a, b, al, be] of sh.pieces) {
      if (u <= a) continue;
      const c = Math.min(b, u);
      const F = (tau) => Math.exp(tau) * (al + be * tau - be);
      s += Math.exp(-u) * (F(c) - F(a));
    }
    return s;
  };
  const yConv = (u) => {
    let s = 0;
    for (const sh of SHAPES) for (let k = 0; k <= 3; k++) s += areaRaw(sh, u + k * PER);
    return s;
  };
  const yLap = (u) => {
    let s = 0;
    for (let k = 0; k <= 3; k++) for (let i = 0; i < 5; i++) s += resp[i](u + k * PER, ORIG[i]);
    return s;
  };
  // the camera: eased pans between the scenes plus a drift and a breath that never stop (the same formulas as the build)
  const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2;
  const cBase = (t) => SCENE_C[0] + PANS.reduce((s_, pn) => s_ + pn.d * ez((t - pn.t0) / TP), 0);
  const camC = (t) => cBase(t) + DRIFT.a * Math.sin((TWO_PI * DRIFT.f * t) / DUR + DRIFT.ph);
  const camZ = (t) => 1 + DRIFT.zA * Math.sin((TWO_PI * DRIFT.zf * t) / DUR + DRIFT.zph);
  let CT = 0; // the time of the frame being drawn
  const gx = (u) => 540 + (u - camC(CT)) * PPU * camZ(CT);
  const Y1 = (v) => G.y1 - G.s1 * v;
  const Y2 = (v) => G.y2 - G.s2 * v;
  const VIEW = { x0: 108, x1: 972 }; // the window of the plots (inside the panel)
  const xAt = (tau) => {
    let v = 0;
    for (const sh of SHAPES)
      for (const [a, b, al, be] of sh.pieces) if (tau >= a && tau <= b) v += al + be * tau;
    return v;
  };
  const yPer = (u) => yConv(((u % PER) + PER) % PER);
  const yPerL = (u) => yLap(((u % PER) + PER) % PER);

  function fillPoly(pts, color, alpha) {
    if (pts.length < 3 || alpha <= 0.001) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
  function clipped(fn) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(VIEW.x0, 0, VIEW.x1 - VIEW.x0, 1920);
    ctx.clip();
    fn();
    ctx.restore();
  }
  // the world range that is on screen (tau), a little wider than the window
  const range = () => {
    const c = camC(CT),
      hw = (VIEW.x1 - VIEW.x0) / 2 / (PPU * camZ(CT)) + 0.6;
    return [c - hw, c + hw];
  };
  const axis = (y) => {
    const [lo, hi] = range();
    line(
      [
        [VIEW.x0, y],
        [VIEW.x1, y],
      ],
      WHITE,
      3,
      0.5,
      0,
    );
    for (let u = Math.ceil(lo); u <= hi; u++)
      line(
        [
          [gx(u), y - 6],
          [gx(u), y + 6],
        ],
        WHITE,
        2,
        0.55,
        0,
      );
  };

  function drawPlot1(t) {
    const r = P0 + V * t; // the world position of the red kernel
    clipped(() => {
      axis(G.y1);
      const [lo, hi] = range();
      const k0 = Math.floor((lo - 12) / PER),
        k1 = Math.floor(hi / PER);
      // the purple product x(tau) h(r - tau) under every shape (the copies of the ring in view)
      for (let k = k0; k <= k1; k++) {
        const o = k * PER;
        for (const sh of SHAPES) {
          for (const [a, b] of sh.pieces) {
            if (a + o > r) continue;
            const b2 = Math.min(b + o, r);
            const pts = [];
            for (let u = a + o; u < b2 - 1e-9; u += 0.02)
              pts.push([gx(u), Y1(xAt(u - o + 1e-9) * Math.exp(-(r - u)))]);
            pts.push([gx(b2), Y1(xAt(b2 - o - 1e-9) * Math.exp(-(r - b2)))]);
            fillPoly([[gx(a + o), G.y1], ...pts, [gx(b2), G.y1]], PURPLE, 0.7);
          }
          for (const [t0, A] of sh.deltas) {
            if (t0 + o > r) continue;
            line(
              [
                [gx(t0 + o), G.y1],
                [gx(t0 + o), Y1(A * Math.exp(-(r - t0 - o)))],
              ],
              PURPLE,
              12,
              0.85,
              0,
            );
          }
        }
      }
      // the blue inputs
      for (let k = k0; k <= k1; k++) {
        const o = k * PER;
        for (const sh of SHAPES) {
          for (const [a, b, al, be] of sh.pieces) {
            const pts = [
              [gx(a + o), G.y1],
              [gx(a + o), Y1(al + be * a)],
              [gx(b + o), Y1(al + be * b)],
              [gx(b + o), G.y1],
            ];
            fillPoly(pts, BLUE, 0.16);
            line(pts, BLUE, 5, 1, 12);
          }
          for (const [t0, A] of sh.deltas) {
            const x = gx(t0 + o);
            line(
              [
                [x, G.y1],
                [x, Y1(A)],
              ],
              BLUE,
              5,
              1,
              12,
            );
            line(
              [
                [x - 11, Y1(A) + 20],
                [x, Y1(A)],
                [x + 11, Y1(A) + 20],
              ],
              BLUE,
              5,
              1,
              12,
            );
          }
        }
      }
      // the red flipped kernel e^-(r - tau) for tau <= r, and the axis after it
      const kp = [];
      for (let u = lo; u < r - 1e-9; u += 0.03) kp.push([gx(u), Y1(Math.exp(-(r - u)))]);
      kp.push([gx(r), Y1(1)]);
      line(kp, RED, 5, 1, 12);
      line(
        [
          [gx(r), Y1(1)],
          [gx(r), G.y1],
        ],
        RED,
        5,
        1,
        12,
      );
      dot(gx(r), G.y1, 8, RED, 1, 14);
    });
    glyph("τ", VIEW.x1 + 4, G.y1 - 4, 26, WHITE, 0.9);
  }

  function drawPlot2(t) {
    const r = P0 + V * t;
    clipped(() => {
      axis(G.y2);
      // the output behind the head, fading with the distance run since, and the inverse-Laplace route dashed white on top of it
      const L = 6.5,
        NS = 260,
        st = L / NS;
      for (let i = 0; i < NS; i++) {
        const u0 = r - L + (i + 0.4137) * st, // off the grid of the jump of the impulse, so that the samples never sit on it
          u1 = u0 + st;
        const age = (r - (u0 + u1) / 2) / L; // 0 at the head, 1 at the far end
        const al = 0.1 + 0.9 * Math.pow(Math.max(0, 1 - age), 1.8);
        line(
          [
            [gx(u0), Y2(yPer(u0))],
            [gx(u1), Y2(yPer(u1))],
          ],
          PURPLE,
          7,
          al,
          0,
        );
        if (i % 4 < 2)
          line(
            [
              [gx(u0), Y2(yPerL(u0))],
              [gx(u1), Y2(yPerL(u1))],
            ],
            WHITE,
            3,
            al * 0.9,
            0,
          );
      }
      dot(gx(r), Y2(yPer(r)), 11, PURPLE, 1, 18);
      ctx.save();
      ctx.strokeStyle = WHITE;
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(gx(r), Y2(yPerL(r)), 19, 0, TWO_PI);
      ctx.stroke();
      ctx.restore();
    });
    glyph("t", VIEW.x1 + 4, G.y2 - 4, 26, WHITE, 0.9);
  }

  function drawNumbers(t) {
    const r = P0 + V * t;
    numText(yPer(r).toFixed(3), "", 270, 760, 46, PURPLE, 1);
    numText(yPerL(r).toFixed(3), "", 810, 760, 46, WHITE, 1);
  }

  function draw(t) {
    CT = t;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, 1080, 1920);
    drawPlot1(t);
    drawPlot2(t);
    drawNumbers(t);
  }

  window.__yPair = (t) => {
    const r = P0 + V * t;
    return [yPer(r), yPerL(r)];
  };
  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
