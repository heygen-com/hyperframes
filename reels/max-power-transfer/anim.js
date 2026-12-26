// Timeline for "MAXIMUM POWER TRANSFER" (24.4 s): a source with an internal resistance feeds a load. The circuit, the power curve, where
// the power goes and the efficiency are drawn on a canvas from the load resistance alone (hf-seek protocol). Text, counters and cards are
// GSAP. Everything is a pure function of timeline time: no callbacks, no clocks, no randomness.
(function () {
  const CFG = window.__CFG;
  const { T, CIR, DIA, GAU, DK, V, RS } = CFG;
  const tl = gsap.timeline({ paused: true });
  const ft = (target, from, to, at) =>
    tl.fromTo(target, from, Object.assign({ immediateRender: false }, to), at);

  // @CUES-BEGIN
  const CUES = [
    [0.0, "thump"], // opening impact on the finished picture
    [1.6, "snap"], // rewind
    [2.4, "click"], // a battery is not perfect
    [2.6, "snap"], // it loses voltage inside
    [2.8, "click"], // the inside of the battery
    [3.4, "click"], // the battery's line
    [4.6, "click"], // the rectangle under the line
    [4.8, "snap"], // power = voltage x current
    [6.8, "click"], // a tiny load
    [7.0, "snap"],
    [8.8, "click"], // a huge load
    [9.0, "snap"],
    [11.0, "click"], // slide the load
    [11.2, "snap"],
    [11.2, "click"], // the power gauge
    [13.2, "click"], // the fattest rectangle
    [13.4, "snap"],
    [13.4, "click"], // half the voltage, half the current
    [15.6, "click"], // the price
    [15.8, "snap"],
    [15.8, "click"], // the efficiency gauge
    [17.8, "click"], // when power matters
    [18.0, "snap"],
    [19.8, "thump"], // lock
    [20.6, "click"], // match the load
    [21.8, "snap"], // CTA reveal
    [23.4, "click"], // engagement pulse
  ];
  // @CUES-END
  const EXPORT = [];
  const used = new Set();
  /** every cue is tied to the element that visibly appears at that instant (probed by verify.mjs) */
  function hit(t, kind, sel) {
    const i = CUES.findIndex((c) => c[0] === t && c[1] === kind);
    if (i < 0) throw new Error(`visual event at ${t}s (${kind}) has no CUES entry`);
    used.add(i);
    EXPORT.push({ t, kind, sel });
    return t;
  }
  let curBanner = "#bn0",
    curCount = "#c0",
    curForm = "#fm0";
  function bnSwap(n, t) {
    ft(curBanner, { opacity: 1 }, { opacity: 0, duration: 0.2, ease: "power1.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.2, ease: "power1.out" }, t + 0.08);
    curBanner = n;
  }
  function cswap(n, t, pop) {
    if (curCount)
      ft(
        curCount,
        { opacity: 1 },
        { opacity: 0, duration: pop ? 0.12 : 0.05, ease: "power1.in" },
        t,
      );
    ft(
      n,
      { opacity: 0, scale: pop ? 1.18 : 1.05 },
      { opacity: 1, scale: 1, duration: pop ? 0.4 : 0.12, ease: pop ? "power3.out" : "power2.out" },
      t,
    );
    curCount = n;
  }
  function fswap(n, t) {
    if (curForm) ft(curForm, { opacity: 1 }, { opacity: 0, duration: 0.18, ease: "power1.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.25, ease: "power1.out" }, t + 0.08);
    curForm = n;
  }
  const pop = (sel, at, y) =>
    ft(
      sel,
      { opacity: 0, y: y === undefined ? 10 : y },
      { opacity: 1, y: 0, duration: 0.3, ease: "power2.out" },
      at,
    );
  const fade = (sel, at, d) =>
    ft(sel, { opacity: 1 }, { opacity: 0, duration: d || 0.25, ease: "power1.in" }, at);

  // ---------------------------------------------------------------- 0.0 - 2.4  the finished picture (the best load), then the rewind
  gsap.set(["#lGP", "#lGE", "#lMx", "#lLine", "#lBat"], { opacity: 1 });
  hit(0.0, "thump", "#flash0");
  ft("#flash0", { opacity: 0.6 }, { opacity: 0, duration: 0.7, ease: "power2.out" }, 0);
  hit(T.rewind0, "snap", "#rw");
  ft("#rw", { opacity: 0 }, { opacity: 1, duration: 0.25, ease: "power2.out" }, T.rewind0);
  tl.fromTo(
    "#rw",
    { opacity: 1 },
    { opacity: 0, duration: 0.7, ease: "power2.in", immediateRender: false },
    T.rewind0 + 0.4,
  );
  fade("#c0", T.rewind0, 0.3);
  fade("#fm0", T.rewind0, 0.3);
  const HOOKED = ["#lGP", "#lGE", "#lMx", "#lLine", "#lBat"];
  HOOKED.forEach((s) => fade(s, T.rewind0, 0.3));
  curCount = null;
  curForm = null;

  /** one beat: the counter and the formula (the picture moves in the canvas) */
  function beat(ci, at) {
    hit(at, "snap", "#c" + ci);
    cswap("#c" + ci, at, true);
    fswap("#f" + ci, at + 0.3);
  }
  const bannerAt = (k) => {
    hit(T.st[k], "click", "#bn" + (k + 1));
    bnSwap("#bn" + (k + 1), T.st[k]);
  };
  const popAt = (i, sels) => {
    hit(T.pops[i], "click", sels[0]);
    sels.forEach((s) => pop(s, T.pops[i], 8));
  };
  bannerAt(0);
  beat(1, T.sw[0]);
  popAt(0, ["#lBat"]);
  popAt(1, ["#lLine"]);
  bannerAt(1);
  beat(2, T.sw[1]);
  bannerAt(2);
  beat(3, T.sw[2]);
  bannerAt(3);
  beat(4, T.sw[3]);
  bannerAt(4);
  beat(5, T.sw[4]);
  popAt(2, ["#lGP", "#lMx"]);
  bannerAt(5);
  beat(6, T.sw[5]);
  popAt(3, ["#lHV", "#lHI"]);
  fade("#lHV", T.st[6] - 0.1, 0.25);
  fade("#lHI", T.st[6] - 0.1, 0.25);
  bannerAt(6);
  beat(7, T.sw[6]);
  popAt(4, ["#lGE"]);
  bannerAt(7);
  beat(8, T.sw[7]);

  // ---------------------------------------------------------------- the lock
  const LK = T.lock;
  hit(LK, "thump", "#glow");
  ft("#glow", { opacity: 0 }, { opacity: 1, duration: 0.2, ease: "power2.out" }, LK);
  tl.fromTo(
    "#glow",
    { opacity: 1 },
    { opacity: 0, duration: 1.0, ease: "power2.inOut", immediateRender: false },
    LK + 0.2,
  );
  cswap("#cfin", LK + 0.3, true);
  fswap("#f9", LK + 0.6);
  hit(T.banF, "click", "#bnF");
  bnSwap("#bnF", T.banF);

  // ---------------------------------------------------------------- CTA
  hit(T.card, "snap", "#card");
  ft(curBanner, { opacity: 1 }, { opacity: 0, duration: 0.2, ease: "power1.in" }, T.card - 0.1);
  ft("#banner", { opacity: 1 }, { opacity: 0, duration: 0.2, ease: "power1.in" }, T.card - 0.1);
  ft("#card", { opacity: 0 }, { opacity: 1, duration: 0.25, ease: "power1.out" }, T.card);
  ft("#ct1", { opacity: 0 }, { opacity: 1, duration: 0.25, ease: "power2.out" }, T.card + 0.1);
  ft("#ct2", { opacity: 0 }, { opacity: 1, duration: 0.25, ease: "power2.out" }, T.card + 0.4);
  ft("#ct2b", { opacity: 0 }, { opacity: 1, duration: 0.25, ease: "power2.out" }, T.card + 0.7);
  ft("#ct3", { opacity: 0 }, { opacity: 1, duration: 0.25, ease: "power2.out" }, T.card + 1.1);
  hit(T.pulse, "click", "#ctaglow");
  ft("#ctaglow", { opacity: 0 }, { opacity: 0.45, duration: 0.25, ease: "power2.out" }, T.pulse);
  tl.fromTo(
    "#ctaglow",
    { opacity: 0.45 },
    { opacity: 0, duration: 0.6, ease: "power2.in", immediateRender: false },
    T.pulse + 0.35,
  );

  tl.to({}, { duration: 0.0001 }, 24.3999);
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
  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const smooth = (v) => {
    v = clamp01(v);
    return v * v * (3 - 2 * v);
  };
  const easeOut = (v) => 1 - Math.pow(1 - clamp01(v), 3);
  const box = (t, a, b, fi, fo) => smooth((t - a) / fi) * (1 - smooth((t - b) / fo));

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
    ctx.arc(x, y, r, 0, 2 * Math.PI);
    ctx.fill();
    ctx.restore();
  }
  function arrowHead(x, y, ang, color, alpha, size) {
    if (alpha <= 0.001) return;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.translate(x, y);
    ctx.rotate(ang);
    ctx.beginPath();
    ctx.moveTo(size, 0);
    ctx.lineTo(-size * 0.8, -size * 0.7);
    ctx.lineTo(-size * 0.8, size * 0.7);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
  const hookA = (t) => (t < T.rewind0 ? 1 : 1 - smooth((t - T.rewind0) / 0.5));
  /** alpha of something that is on screen in the finished picture, leaves with the rewind and returns at `start` */
  const stageA = (t, start, fi) => (t < 2.1 ? hookA(t) : smooth((t - start) / (fi || 0.3)));

  /** a number in the KaTeX digits followed by its unit in math italic */
  function numText(num, unit, x, y, size, color, a, align) {
    if (a <= 0.01) return;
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
      ctx.font = `italic ${size}px KaTeX_Math`;
      wu = ctx.measureText(unit).width + size * 0.15;
    }
    const total = wn + wu;
    const x0 = align === "right" ? x - total : align === "left" ? x : x - total / 2;
    ctx.textAlign = "left";
    ctx.font = `${size}px KaTeX_Main`;
    ctx.fillText(num, x0, y);
    if (unit) {
      ctx.font = `italic ${size}px KaTeX_Math`;
      ctx.fillText(unit, x0 + wn + size * 0.15, y);
    }
    ctx.restore();
  }

  // ---------------------------------------------------------------- the load resistance: a monotone cubic through the keyframes
  function monoEval(keys, t) {
    const n = keys.length,
      m = keys[0].length - 1;
    if (t <= keys[0][0]) return keys[0].slice(1);
    if (t >= keys[n - 1][0]) return keys[n - 1].slice(1);
    let i = 0;
    while (keys[i + 1][0] <= t) i++;
    const t0 = keys[i][0],
      t1 = keys[i + 1][0],
      dt = t1 - t0,
      u = (t - t0) / dt;
    const h00 = (1 + 2 * u) * (1 - u) * (1 - u),
      h10 = u * (1 - u) * (1 - u),
      h01 = u * u * (3 - 2 * u),
      h11 = u * u * (u - 1);
    const out = [];
    for (let c = 1; c <= m; c++) {
      const sl = (a, b) => (keys[b][c] - keys[a][c]) / (keys[b][0] - keys[a][0]);
      const tang = (k) => {
        if (k === 0 || k === n - 1) return 0;
        const s0 = sl(k - 1, k),
          s1 = sl(k, k + 1);
        return s0 * s1 <= 0 ? 0 : (2 * s0 * s1) / (s0 + s1);
      };
      out.push(
        h00 * keys[i][c] + h10 * dt * tang(i) + h01 * keys[i + 1][c] + h11 * dt * tang(i + 1),
      );
    }
    return out;
  }
  const rlAt = (t) => monoEval(DK, t)[0];

  // the charge that has flowed (the position of the dots)
  const DT = 0.01,
    NT = Math.ceil(24.4 / DT) + 5;
  const PH = new Float64Array(NT);
  {
    let ph = 0;
    for (let i = 0; i < NT; i++) {
      PH[i] = ph;
      ph += (V / (RS + rlAt(i * DT))) * DT;
    }
  }
  const tab = (arr, t) => {
    const f = Math.max(0, t) / DT,
      i = Math.min(NT - 2, Math.floor(f));
    return arr[i] + (arr[i + 1] - arr[i]) * (f - i);
  };

  // ---------------------------------------------------------------- DOM labels that follow a point
  const EL = {},
    BASE = {};
  ["lPow", "lWst", "lRay"].forEach((id) => {
    EL[id] = document.getElementById(id);
    BASE[id] = [
      EL[id].offsetLeft + EL[id].offsetWidth / 2,
      EL[id].offsetTop + EL[id].offsetHeight / 2,
    ];
  });
  function labelAt(id, p, a, dx, dy) {
    EL[id].style.opacity = String(Math.max(0, Math.min(1, 3.6 * a)));
    EL[id].style.transform =
      `translate(${(p[0] + (dx || 0) - BASE[id][0]).toFixed(1)}px,${(p[1] + (dy || 0) - BASE[id][1]).toFixed(1)}px)`;
  }

  // ================================================================ the circuit, with the inside of the battery
  const loop = [
    [CIR.xl, CIR.yt],
    [CIR.xr, CIR.yt],
    [CIR.xr, CIR.yb],
    [CIR.xl, CIR.yb],
  ];
  const segLen = loop.map((p, i) => {
    const q = loop[(i + 1) % 4];
    return Math.hypot(q[0] - p[0], q[1] - p[1]);
  });
  const PER = segLen.reduce((a, b) => a + b, 0);
  /** the point at distance s along the loop (clockwise from the top left corner) */
  function onLoop(s) {
    s = ((s % PER) + PER) % PER;
    for (let i = 0; i < 4; i++) {
      if (s <= segLen[i]) {
        const p = loop[i],
          q = loop[(i + 1) % 4],
          u = s / segLen[i];
        return [p[0] + (q[0] - p[0]) * u, p[1] + (q[1] - p[1]) * u];
      }
      s -= segLen[i];
    }
    return loop[0];
  }
  function zigzag(x0, y0, x1, y1, amp, teeth) {
    const pts = [[x0, y0]];
    const dx = x1 - x0,
      dy = y1 - y0,
      len = Math.hypot(dx, dy),
      nx = -dy / len,
      ny = dx / len;
    for (let i = 0; i < teeth; i++) {
      const u = (i + 0.5) / teeth,
        sgn = i % 2 ? 1 : -1;
      pts.push([x0 + dx * u + nx * amp * sgn, y0 + dy * u + ny * amp * sgn]);
    }
    pts.push([x1, y1]);
    return pts;
  }
  function rrectPath(x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function drawCircuit(t, rl) {
    const I = V / (RS + rl),
      pw = I * I * RS,
      pl = I * I * rl;
    // the inside of the battery: a dashed box round the cell and its own resistance
    const aBox = t < 2.1 ? hookA(t) : stageA(t, T.pops[0], 0.3);
    if (aBox > 0.01) {
      ctx.save();
      ctx.globalAlpha = aBox;
      rrectPath(150, 398, 330, 150, 22);
      ctx.fillStyle = "rgba(255,255,255,0.05)";
      ctx.fill();
      ctx.setLineDash([12, 9]);
      ctx.strokeStyle = WHITE;
      ctx.lineWidth = 3;
      ctx.globalAlpha = 0.65 * aBox;
      ctx.stroke();
      ctx.restore();
    }
    const wire = (pts) => line(pts, WHITE, 4, 0.85, 6);
    wire([
      [CIR.xl, 448],
      [CIR.xl, CIR.yt],
      [CIR.rs0, CIR.yt],
    ]);
    wire([
      [CIR.rs1, CIR.yt],
      [CIR.xr, CIR.yt],
      [CIR.xr, CIR.rl0],
    ]);
    wire([
      [CIR.xr, CIR.rl1],
      [CIR.xr, CIR.yb],
      [CIR.xl, CIR.yb],
      [CIR.xl, 502],
    ]);
    // the cell: two pairs of plates, the long plate is the positive terminal (top)
    for (const [y, half] of [
      [458, 24],
      [468, 13],
      [482, 24],
      [492, 13],
    ])
      line(
        [
          [CIR.xl - half, y],
          [CIR.xl + half, y],
        ],
        BLUE,
        half > 20 ? 5 : 8,
        1,
        8,
      );
    for (const [y0, y1] of [
      [448, 458],
      [468, 482],
      [492, 502],
    ])
      line(
        [
          [CIR.xl, y0],
          [CIR.xl, y1],
        ],
        WHITE,
        4,
        0.85,
        0,
      );
    numText("+", "", CIR.xl + 42, 458, 28, WHITE, 0.9, "center");
    numText("−", "", CIR.xl + 42, 492, 28, WHITE, 0.9, "center");
    // the internal resistance (red) and the load (blue); the glow is the heat: it grows with the power in each
    const heatS = clamp01(pw / 36),
      heatL = clamp01(pl / 9);
    line(zigzag(CIR.rs0, CIR.yt, CIR.rs1, CIR.yt, 13, 7), RED, 5, 1, 6 + 36 * heatS);
    line(zigzag(CIR.xr, CIR.rl0, CIR.xr, CIR.rl1, 13, 7), BLUE, 5, 1, 6 + 36 * heatL);
    line(
      [
        [CIR.xr - 32, CIR.rl1 - 4],
        [CIR.xr + 32, CIR.rl0 + 4],
      ],
      WHITE,
      3,
      0.8,
      0,
    );
    arrowHead(CIR.xr + 32, CIR.rl0 + 4, Math.atan2(-(CIR.rl1 - CIR.rl0 - 8), 64), WHITE, 0.8, 10);
    // the current: dots round the loop, their speed is the current
    const phase = tab(PH, t) * 110;
    const n = Math.round(PER / 36);
    for (let j = 0; j < n; j++) {
      const p = onLoop(phase + (j * PER) / n);
      if (Math.abs(p[0] - CIR.xl) < 2 && p[1] > 448 && p[1] < 502) continue;
      dot(p[0], p[1], 4.4, WHITE, 0.95, 10);
    }
    numText(I.toFixed(2), "A", 612, 392, 30, WHITE, 1, "left");
    numText(rl.toFixed(1), "Ω", 885, 482, 30, BLUE, 1);
  }

  // ================================================================ the picture of the power rectangle
  const IX = (i) => DIA.ix0 + (i / DIA.imax) * (DIA.ix1 - DIA.ix0);
  const VY = (v) => DIA.vy0 - (v / DIA.vmax) * (DIA.vy0 - DIA.vy1);
  /** a row of numbers with units and operators, centred on cx, on a dark pill so it stays readable over the rectangles */
  function rowText(parts, cx, y, size, a) {
    if (a <= 0.01) return;
    ctx.save();
    ctx.textBaseline = "middle";
    const gap = 16;
    const wid = parts.map((p) => {
      ctx.font = `${size}px KaTeX_Main`;
      const wn = ctx.measureText(p.s).width;
      let wu = 0;
      if (p.u) {
        ctx.font = `italic ${size}px KaTeX_Math`;
        wu = ctx.measureText(p.u).width + size * 0.15;
      }
      return [wn, wu];
    });
    const total = wid.reduce((s, w) => s + w[0] + w[1], 0) + gap * (parts.length - 1);
    ctx.globalAlpha = a;
    rrectPath(cx - total / 2 - 22, y - size * 0.85, total + 44, size * 1.7, 16);
    ctx.fillStyle = "rgba(10,12,28,0.92)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.25)";
    ctx.lineWidth = 2;
    ctx.stroke();
    let x = cx - total / 2;
    parts.forEach((p, i) => {
      ctx.fillStyle = p.c || WHITE;
      ctx.font = `${size}px KaTeX_Main`;
      ctx.textAlign = "left";
      ctx.fillText(p.s, x, y);
      if (p.u) {
        ctx.font = `italic ${size}px KaTeX_Math`;
        ctx.fillText(p.u, x + wid[i][0] + size * 0.15, y);
      }
      x += wid[i][0] + wid[i][1] + gap;
    });
    ctx.restore();
  }

  function drawDiagram(t, rl) {
    const hook = t < 2.1;
    const I = V / (RS + rl),
      VL = rl * I;
    // axes, ticks and a faint grid
    for (const v of [4, 8, 12])
      line(
        [
          [DIA.ix0, VY(v)],
          [DIA.ix1, VY(v)],
        ],
        "rgba(255,255,255,0.09)",
        2,
        1,
        0,
      );
    for (const i of [1, 2, 3])
      line(
        [
          [IX(i), DIA.vy0],
          [IX(i), DIA.vy1],
        ],
        "rgba(255,255,255,0.09)",
        2,
        1,
        0,
      );
    line(
      [
        [DIA.ix0, DIA.vy0],
        [DIA.ix1 + 8, DIA.vy0],
      ],
      WHITE,
      3,
      0.7,
      0,
    );
    line(
      [
        [DIA.ix0, DIA.vy0],
        [DIA.ix0, DIA.vy1 - 8],
      ],
      WHITE,
      3,
      0.7,
      0,
    );
    for (const v of [0, 4, 8, 12])
      numText(String(v), "", DIA.ix0 - 24, VY(v), 22, "rgba(255,255,255,0.8)", 1, "center");
    for (const i of [0, 1, 2, 3])
      numText(String(i), "", IX(i), DIA.vy0 + 22, 22, "rgba(255,255,255,0.8)", 1, "center");

    // the battery's line: the voltage left for the load falls as more current is drawn, V_L = V - I Rs
    const pLine = hook ? 1 : clamp01((t - T.pops[1]) / 0.9);
    const aLine = hook ? hookA(t) : 1;
    if (pLine > 0.001) {
      const e = easeOut(pLine);
      line(
        [
          [IX(0), VY(V)],
          [IX(0) + (IX(V / RS) - IX(0)) * e, VY(V) + (VY(0) - VY(V)) * e],
        ],
        WHITE,
        5,
        aLine,
        12,
      );
    }

    // the rectangles under and over the operating point: blue = power to the load, red = power wasted inside the battery
    const aRect = hook ? hookA(t) : stageA(t, T.st[1] + 0.1, 0.4);
    const px = IX(I),
      py = VY(VL);
    if (aRect > 0.01) {
      ctx.save();
      ctx.globalAlpha = aRect;
      ctx.fillStyle = "rgba(0,136,255,0.38)";
      ctx.fillRect(IX(0), py, px - IX(0), DIA.vy0 - py);
      ctx.fillStyle = "rgba(255,0,68,0.34)";
      ctx.fillRect(IX(0), VY(V), px - IX(0), py - VY(V));
      ctx.restore();
      line(
        [
          [IX(0), DIA.vy0],
          [px, DIA.vy0],
          [px, py],
          [IX(0), py],
        ],
        BLUE,
        3,
        aRect,
        10,
      );
      line(
        [
          [IX(0), py],
          [px, py],
          [px, VY(V)],
          [IX(0), VY(V)],
        ],
        RED,
        3,
        aRect,
        10,
      );
    }
    // the words inside the rectangles, shown only when there is room for them
    const wR = px - IX(0),
      hB = DIA.vy0 - py,
      hR = py - VY(V);
    labelAt(
      "lPow",
      [Math.max(IX(0) + 90, px - 74), DIA.vy0 - 26],
      aRect * clamp01(Math.min(wR / 190, hB / 40) - 0.2),
      0,
      0,
    );
    labelAt(
      "lWst",
      [Math.max(IX(0) + 90, px - 74), VY(V) + 26],
      aRect * clamp01(Math.min(wR / 190, hR / 40) - 0.2),
      0,
      0,
    );

    // the ray from the origin: its slope is the load resistance, and it meets the battery's line at the operating point
    const aRay = hook ? hookA(t) : stageA(t, T.st[2], 0.3);
    if (aRay > 0.01) {
      const ex = IX(DIA.imax * 0.99);
      const k = (py - DIA.vy0) / (px - IX(0));
      line(
        [
          [IX(0), DIA.vy0],
          [px, py],
        ],
        WHITE,
        3,
        0.85 * aRay,
        8,
      );
      line(
        [
          [px, py],
          [Math.min(ex, px + 220), Math.max(VY(V), py + k * Math.min(ex - px, 220))],
        ],
        WHITE,
        2,
        0.4 * aRay,
        0,
        [8, 8],
      );
      labelAt(
        "lRay",
        [IX(0) + (px - IX(0)) * 0.42, DIA.vy0 + (py - DIA.vy0) * 0.42],
        aRay,
        -46,
        -8,
      );
    } else labelAt("lRay", [0, 0], 0, 0, 0);
    // the operating point
    const aDot = hook ? hookA(t) : stageA(t, T.st[1], 0.3);
    dot(px, py, 11, WHITE, aDot, 14);
    dot(px, py, 5.5, BLUE, aDot, 0);

    // half the voltage and half the current: guides to the axes at the best load
    const aHalf = box(t, T.pops[3], T.st[6], 0.3, 0.3);
    if (aHalf > 0.01) {
      line(
        [
          [IX(0), py],
          [px, py],
        ],
        WHITE,
        2,
        0.8 * aHalf,
        0,
        [7, 7],
      );
      line(
        [
          [px, py],
          [px, DIA.vy0],
        ],
        WHITE,
        2,
        0.8 * aHalf,
        0,
        [7, 7],
      );
    }

    // the sum: V_L x I = P, written with the live numbers
    const aEq = hook ? hookA(t) : stageA(t, T.st[1] + 0.2, 0.3);
    rowText(
      [
        { s: VL.toFixed(1), u: "V", c: BLUE },
        { s: "×" },
        { s: I.toFixed(2), u: "A", c: WHITE },
        { s: "=" },
        { s: (VL * I).toFixed(1), u: "W", c: BLUE },
      ],
      700,
      626,
      30,
      aEq,
    );
  }

  // ================================================================ the gauges: power to the load, and efficiency
  function drawGauges(t, rl) {
    const hook = t < 2.1;
    const p = (V * V * rl) / ((RS + rl) * (RS + rl)),
      eta = rl / (RS + rl);
    const gx = (u) => GAU.x0 + u * (GAU.x1 - GAU.x0);
    const aP = hook ? hookA(t) : stageA(t, T.pops[2], 0.3);
    if (aP > 0.01) {
      line(
        [
          [GAU.x0, GAU.yp],
          [GAU.x1, GAU.yp],
        ],
        "rgba(255,255,255,0.16)",
        24,
        aP,
        0,
      );
      line(
        [
          [GAU.x0, GAU.yp],
          [gx(p / GAU.pmax), GAU.yp],
        ],
        BLUE,
        24,
        aP,
        12,
      );
      line(
        [
          [gx(0.9), GAU.yp - 24],
          [gx(0.9), GAU.yp + 24],
        ],
        WHITE,
        4,
        aP,
        8,
      );
      const near = clamp01(1 - Math.abs(p - 9) / 0.4);
      if (near > 0.01) dot(gx(0.9), GAU.yp, 14 + 10 * near, WHITE, 0.6 * near * aP, 18);
      numText(p.toFixed(1), "W", 965, GAU.yp, 34, BLUE, aP, "right");
    }
    const aE = hook ? hookA(t) : stageA(t, T.pops[4], 0.3);
    if (aE > 0.01) {
      line(
        [
          [GAU.x0, GAU.ye],
          [GAU.x1, GAU.ye],
        ],
        "rgba(255,255,255,0.16)",
        24,
        aE,
        0,
      );
      line(
        [
          [GAU.x0, GAU.ye],
          [gx(eta), GAU.ye],
        ],
        PURPLE,
        24,
        aE,
        12,
      );
      line(
        [
          [gx(0.5), GAU.ye - 24],
          [gx(0.5), GAU.ye + 24],
        ],
        WHITE,
        4,
        aE,
        8,
      );
      numText(String(Math.round(eta * 100)), "%", 965, GAU.ye, 34, PURPLE, aE, "right");
    }
  }

  function drawLock(t) {
    const u = t - T.lock;
    if (u < 0 || u > 1.3) return;
    const cx = 540,
      cy = 800;
    if (u < 0.5) {
      const g = ctx.createRadialGradient(cx, cy, 20, cx, cy, 700);
      g.addColorStop(0, "rgba(176,38,255," + (0.3 * (1 - u / 0.5)).toFixed(3) + ")");
      g.addColorStop(1, "rgba(176,38,255,0)");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, 1080, 1920);
    }
    if (u < 0.6) {
      const x = 90 + 900 * easeOut(u / 0.55);
      ctx.save();
      ctx.globalAlpha = 1 - smooth((u - 0.45) / 0.15);
      ctx.shadowColor = PURPLE;
      ctx.shadowBlur = 22;
      ctx.beginPath();
      ctx.moveTo(x, 340);
      ctx.lineTo(x, 1250);
      ctx.strokeStyle = PURPLE;
      ctx.lineWidth = 7;
      ctx.lineCap = "round";
      ctx.stroke();
      ctx.restore();
    }
    [
      [90, 340],
      [990, 340],
      [90, 1250],
      [990, 1250],
    ].forEach(([x, y], i) => {
      const v = clamp01((u - 0.1 - i * 0.05) / 0.5);
      if (v <= 0 || v >= 1) return;
      const r = 20 * Math.sin(Math.PI * v) + 4;
      ctx.save();
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 4;
      ctx.lineCap = "round";
      ctx.shadowColor = "#fff";
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.moveTo(x - r, y);
      ctx.lineTo(x + r, y);
      ctx.moveTo(x, y - r);
      ctx.lineTo(x, y + r);
      ctx.stroke();
      ctx.restore();
    });
    [
      [PURPLE, 660, 0, 0.7],
      [RED, 520, 0.1, 0.6],
    ].forEach(([c, R, d0, dur]) => {
      const v = clamp01((u - d0) / dur);
      if (v <= 0 || v >= 1) return;
      ctx.save();
      ctx.globalAlpha = 1 - v;
      ctx.strokeStyle = c;
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.arc(cx, cy, 10 + R * easeOut(v), 0, 2 * Math.PI);
      ctx.stroke();
      ctx.restore();
    });
    CFG.spark.forEach((sp, i) => {
      const v = clamp01((u - 0.05) / 0.8);
      if (v <= 0 || v >= 1) return;
      ctx.save();
      ctx.globalAlpha = 1 - v;
      ctx.fillStyle = i % 3 === 0 ? RED : i % 3 === 1 ? PURPLE : "#fff";
      ctx.beginPath();
      ctx.arc(
        cx + Math.cos(sp.a) * sp.d * easeOut(v),
        cy + Math.sin(sp.a) * sp.d * easeOut(v),
        sp.r,
        0,
        2 * Math.PI,
      );
      ctx.fill();
      ctx.restore();
    });
  }

  function draw(t) {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, 1080, 1920);
    const rl = rlAt(t);
    drawCircuit(t, rl);
    drawDiagram(t, rl);
    drawGauges(t, rl);
    drawLock(t);
  }

  window.__SCHED = T;
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
