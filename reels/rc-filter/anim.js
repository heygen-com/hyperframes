// Timeline for "THE RC FILTER: A SQUARE WAVE LOSES ITS CORNERS" (12.0 s, a seamless loop).
// A square wave through a first-order RC low-pass; rho = RC / T(t) comes from the table RT (the same one the build asserts); the waves, the circuit, the
// knob and the readouts are drawn on a canvas from the time alone (hf-seek protocol); the captions are GSAP.
(function () {
  const CFG = window.__CFG;
  const { DUR, SPS, PHI0, SCROLL, RT, SWAPS, PL, CK } = CFG;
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
  const Rt = (t) => {
    const f = (((t % DUR) + DUR) % DUR) * SPS,
      i = Math.min(NN - 1, Math.floor(f));
    return RT[i] + (RT[i + 1] - RT[i]) * (f - i);
  };
  const Vp = (r) => Math.tanh(1 / (4 * r));
  const sq = (th) => (th - Math.floor(th) < 0.5 ? 1 : -1);
  const wave = (r, th) => {
    const x = th - Math.floor(th),
      v = Vp(r);
    return x < 0.5 ? 1 - (1 + v) * Math.exp(-x / r) : -1 + (1 + v) * Math.exp(-(x - 0.5) / r);
  };
  const LR0 = Math.log(0.02),
    LR1 = Math.log(3);
  const WP = (PL.x1 - PL.x0) / 2; // pixels in one period
  const VY = (v) => PL.y0 - PL.ys * v;
  const th0 = (t, xpx) => (xpx - PL.x0) / WP + SCROLL * t + PHI0; // the phase of the wave at pixel xpx: the wave scrolls to the left

  function drawScope(t) {
    const r = Rt(t);
    line(
      [
        [PL.x0, VY(0)],
        [PL.x1 + 30, VY(0)],
      ],
      WHITE,
      3,
      0.5,
      0,
    );
    line(
      [
        [PL.x0, VY(1.3)],
        [PL.x0, VY(-1.3)],
      ],
      WHITE,
      3,
      0.5,
      0,
    );
    for (const v of [1, -1])
      line(
        [
          [PL.x0, VY(v)],
          [PL.x1 + 30, VY(v)],
        ],
        WHITE,
        2,
        0.14,
        0,
        [10, 10],
      );
    // ghosts: the outputs of the last moments
    for (let g = 4; g >= 1; g--) {
      const rg = Rt(t - g * 0.35),
        gp = [];
      for (let x = PL.x0; x <= PL.x1; x += 4) gp.push([x, VY(wave(rg, th0(t, x)))]);
      line(gp, g % 2 ? PURPLE : BLUE, 4, 0.2 * (1 - g / 5), 0);
    }
    const ip = [],
      op = [];
    for (let x = PL.x0; x <= PL.x1 + 0.01; x += 2) {
      const th = th0(t, x);
      ip.push([x, VY(sq(th))]);
      op.push([x, VY(wave(r, th))]);
    }
    // the input square wave: dashed, with the vertical edges drawn (a point at each edge)
    const ipE = [];
    for (let k = -1; k <= 6; k++) {
      // the edges are at theta = k / 2: the pixel x = x0 + (k / 2 - SCROLL t - PHI0) WP, wrapped into the window
      const xe = PL.x0 + ((((k / 2 - SCROLL * t - PHI0) % 2) + 2) % 2) * WP;
      if (xe >= PL.x0 && xe <= PL.x1) ipE.push(xe);
    }
    const ipts = [];
    for (let x = PL.x0; x <= PL.x1 + 0.01; x += 1) ipts.push([x, VY(sq(th0(t, x)))]);
    line(ipts, PURPLE, 4, 0.9, 0, [14, 8]);
    for (const xe of ipE)
      line(
        [
          [xe, VY(1)],
          [xe, VY(-1)],
        ],
        PURPLE,
        3,
        0.35,
        0,
      );
    line(op, BLUE, 12, 0.14, 0);
    line(op, BLUE, 5, 1, 12);
    // the scope head
    line(
      [
        [PL.x1, VY(1.4)],
        [PL.x1, VY(-1.4)],
      ],
      WHITE,
      2,
      0.3,
      0,
      [6, 8],
    );
    const vi = sq(th0(t, PL.x1)),
      vo = wave(r, th0(t, PL.x1));
    dot(PL.x1, VY(vi), 10, PURPLE, 1, 14);
    dot(PL.x1, VY(vo), 12, WHITE, 1, 16);
    dot(PL.x1, VY(vo), 6, BLUE, 1, 0);
    // a ring at the head when an edge arrives (a pure function of time: the same instants every half period)
    for (let k = 0; k < 24; k++) {
      const te = 0.25 + 0.5 * k;
      const age = t - te;
      if (age < 0 || age > 0.25) continue;
      const f = 1 - age / 0.25;
      ctx.save();
      ctx.globalAlpha = 0.7 * f * Math.min(1, age / 0.05);
      ctx.strokeStyle = WHITE;
      ctx.lineWidth = 3;
      ctx.shadowColor = WHITE;
      ctx.shadowBlur = 12;
      ctx.beginPath();
      ctx.arc(PL.x1, VY(sq(th0(te, PL.x1))), 14 + 24 * (1 - f), 0, TWO_PI);
      ctx.stroke();
      ctx.restore();
    }
    // the legend: two swatches on the bottom row
    line(
      [
        [250, 1240],
        [300, 1240],
      ],
      PURPLE,
      4,
      0.9,
      0,
      [10, 6],
    );
    line(
      [
        [460, 1240],
        [510, 1240],
      ],
      BLUE,
      5,
      1,
      8,
    );
  }

  // the RC circuit: v_i --- R ---+--- v_o, with C from the node to ground; the current is drawn as moving dots (brightness = |current|)
  function drawCircuit(t) {
    const r = Rt(t),
      th = th0(t, PL.x1);
    const vi = sq(th),
      vo = wave(r, th);
    const cur = (vi - vo) / 2; // -1..1, proportional to the current (v_i - v_o) / R
    const y = CK.y;
    const wire = (a, b, al) => line([a, b], WHITE, 4, al === undefined ? 0.7 : al, 0);
    // wires
    wire([CK.x0, y], [200, y]);
    wire([330, y], [CK.nx, y]);
    wire([CK.nx, y], [CK.xo, y]);
    wire([CK.x0, y], [CK.x0, CK.sy - 38]);
    wire([CK.x0, CK.sy + 38], [CK.x0, CK.g]);
    wire([CK.x0, CK.g], [CK.nx, CK.g]);
    wire([CK.nx, y], [CK.nx, 560]);
    wire([CK.nx, 584], [CK.nx, CK.g]);
    // the resistor: a zigzag
    const zz = [[200, y]];
    for (let k = 0; k < 6; k++) zz.push([200 + (130 * (k + 0.5)) / 6, y + (k % 2 ? 16 : -16)]);
    zz.push([330, y]);
    line(zz, WHITE, 5, 0.85, 0);
    // the source: a circle with a small square wave in it
    ctx.save();
    ctx.strokeStyle = PURPLE;
    ctx.globalAlpha = 0.9;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(CK.x0, CK.sy, 38, 0, TWO_PI);
    ctx.stroke();
    ctx.restore();
    line(
      [
        [CK.x0 - 22, CK.sy + 8],
        [CK.x0 - 22, CK.sy - 10],
        [CK.x0 - 2, CK.sy - 10],
        [CK.x0 - 2, CK.sy + 10],
        [CK.x0 + 20, CK.sy + 10],
        [CK.x0 + 20, CK.sy - 8],
      ],
      PURPLE,
      4,
      1,
      0,
    );
    // the capacitor: two plates; the charge shows as a glow (red for positive v_o, blue for negative)
    const chg = Math.max(-1, Math.min(1, vo));
    const ccol = chg >= 0 ? RED : BLUE;
    ctx.save();
    ctx.globalAlpha = 0.25 * Math.abs(chg);
    ctx.fillStyle = ccol;
    ctx.fillRect(CK.nx - 46, 556, 92, 32);
    ctx.restore();
    line(
      [
        [CK.nx - 46, 560],
        [CK.nx + 46, 560],
      ],
      WHITE,
      6,
      0.95,
      0,
    );
    line(
      [
        [CK.nx - 46, 584],
        [CK.nx + 46, 584],
      ],
      WHITE,
      6,
      0.95,
      0,
    );
    dot(CK.nx, 560, 6, chg > 0.02 ? RED : WHITE, Math.min(1, Math.abs(chg) * 2), 10);
    dot(CK.nx, 584, 6, chg < -0.02 ? BLUE : WHITE, Math.min(1, Math.abs(chg) * 2), 10);
    // the ground
    for (let k = 0; k < 3; k++)
      line(
        [
          [CK.nx - 20 + k * 7 - 7, CK.g + 10 + k * 10],
          [CK.nx + 20 - k * 7 + 7, CK.g + 10 + k * 10],
        ],
        WHITE,
        4,
        0.7,
        0,
      );
    glyph("R", 265, y - 40, 34, WHITE, 1);
    glyph("C", CK.nx + 70, 572, 34, WHITE, 1);
    glyph("v", CK.x0 - 4, y - 36, 30, PURPLE, 1);
    glyph("i", CK.x0 + 12, y - 28, 20, PURPLE, 1);
    glyph("v", CK.xo - 6, y - 36, 30, BLUE, 1);
    glyph("o", CK.xo + 10, y - 28, 20, BLUE, 1);
    dot(CK.xo, y, 8, BLUE, 1, 10);
    dot(CK.x0, y, 8, PURPLE, 1, 10);
    // the current: dots along the wire and down into the capacitor (right-moving set when v_i > v_o, left-moving when v_i < v_o)
    const path = [
      [CK.x0, y],
      [CK.nx, y],
      [CK.nx, 556],
    ];
    const len = [CK.nx - CK.x0, 556 - y];
    const L = len[0] + len[1];
    const pt = (s) => (s <= len[0] ? [CK.x0 + s, y] : [CK.nx, y + (s - len[0])]);
    void path;
    const N = 9;
    for (let j = 0; j < N; j++) {
      const f = (((1.5 * t + j / N) % 1) + 1) % 1;
      const pr = pt(f * L),
        pl = pt((1 - f) * L);
      dot(pr[0], pr[1], 5, RED, Math.max(0, cur) * 1.0, 8);
      dot(pl[0], pl[1], 5, BLUE, Math.max(0, -cur) * 1.0, 8);
    }
  }

  function drawKnob(t) {
    const r = Rt(t),
      cx = 880,
      cy = 546,
      R = 62;
    const f = (rr) => (Math.log(rr) - LR0) / (LR1 - LR0);
    const aOf = (fr) => ((-225 + 270 * fr) * Math.PI) / 180;
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,.35)";
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(cx, cy, R + 14, aOf(0), aOf(1));
    ctx.stroke();
    ctx.restore();
    for (const [k, col] of [
      [0.1, PURPLE],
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
    const a = aOf(f(r));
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

  function drawNumbers(t) {
    const r = Rt(t);
    numText(r.toFixed(2), "", 650, 452, 46, WHITE, 1);
    numText((1 / (2 * Math.PI * r)).toFixed(2), "", 650, 572, 46, PURPLE, 1);
    numText(Math.round(Vp(r) * 100) + " %", "", 650, 692, 46, RED, 1);
  }

  function draw(t) {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, 1080, 1920);
    drawCircuit(t);
    drawKnob(t);
    drawNumbers(t);
    drawScope(t);
  }

  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
