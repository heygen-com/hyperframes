// Timeline for "A SIGNAL CHASING ITS TAIL" (18.0 s, a seamless loop).
// The three signal flow graphs (R -> x -> C with a self-loop) and the arcs of the laps on a number line are drawn on a canvas from the time alone (hf-seek protocol) under a moving camera; the captions are GSAP.
(function () {
  const CFG = window.__CFG;
  const { DUR, LP, CK, LAP, NLAP, LAPOFF, ROW, GRAPH, NL, POSES, HOLDS, MOVES, DRIFT, SWAPS, PA } =
    CFG;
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
  const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2;
  const ezE = (x) => {
    const g = (u) => (u < 0.5 ? Math.pow(2, 12 * u - 6) / 2 : 1 - Math.pow(2, -12 * u + 6) / 2);
    const u = Math.min(1, Math.max(0, x));
    return (g(u) - g(0)) / (g(1) - g(0));
  };
  const EASE = { ez, ezE };
  const Lbase = (t) =>
    LP.A1 * Math.sin((TWO_PI * LP.n1 * t) / DUR + LP.p1) +
    LP.A2 * Math.sin((TWO_PI * LP.n2 * t) / DUR + LP.p2);
  const Lk = (k, t) => CK[k] * Lbase(t);
  const lapClock = (t) => ((((t % DUR) + DUR) % DUR) + LAPOFF) / LAP + 1e-9;
  const lapIndex = (t) => Math.floor(lapClock(t)) % NLAP;
  const lapPhase = (t) => (lapClock(t) - 1e-9) % 1;
  const smoothstep = (x) => {
    const u = Math.min(1, Math.max(0, x));
    return u * u * (3 - 2 * u);
  };
  const cycleFade = (t) => {
    const c = (lapClock(t) % NLAP) / NLAP;
    return smoothstep(c / 0.05) * smoothstep((1 - c) / 0.05);
  };
  const sums = (L) => {
    const out = [];
    let s_ = 0,
      p_ = 1;
    for (let n = 0; n < NLAP; n++) {
      s_ += p_;
      p_ *= L;
      out.push(s_);
    }
    return out;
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

  const fmtL = (L) => (L < 0 ? "−" : "") + Math.abs(L).toFixed(2);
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
  // the colour follows the gain continuously: purple for a negative gain, blue for a positive one (blended through zero), red as |L| reaches 1
  const lcol = (L) => {
    const base = lerpc(PURPLE, BLUE, smoothstep((L + 0.2) / 0.4));
    return lerpc(base, RED, smoothstep((Math.abs(L) - 0.88) / 0.12));
  };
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
  function tick(txt, x, y, a) {
    ctx.save();
    ctx.globalAlpha = a === undefined ? 0.7 : a;
    ctx.fillStyle = WHITE;
    ctx.font = "22px KaTeX_Main";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(txt, x, y);
    ctx.restore();
  }
  function drawRow(k, t, w1) {
    const top = ROW.top[k];
    const yc = top + GRAPH.dy;
    const L = Lk(k, t);
    const col = lcol(L);
    const n = lapIndex(t),
      ph = lapPhase(t),
      F = cycleFade(t);
    // ---- the signal flow graph: R -> x -> C with a self-loop at x
    const xR = GRAPH.nodeR,
      xX = GRAPH.nodeX,
      xC = GRAPH.nodeC,
      rn = 15;
    line(
      [
        [xR + rn, yc],
        [xX - rn - 4, yc],
      ],
      WHITE,
      3 * w1,
      0.8,
      0,
    );
    arrowHead(xX - rn - 2, yc, 0, 12 * w1 + 4, WHITE, 0.85);
    line(
      [
        [xX + rn, yc],
        [xC - rn - 4, yc],
      ],
      WHITE,
      3 * w1,
      0.8,
      0,
    );
    arrowHead(xC - rn - 2, yc, 0, 12 * w1 + 4, WHITE, 0.85);
    tick("1", (xR + xX) / 2, yc + 20);
    tick("1", (xX + xC) / 2, yc + 20);
    for (const [nx, nm] of [
      [xR, "R"],
      [xX, "x"],
      [xC, "C"],
    ]) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(nx, yc, rn, 0, TWO_PI);
      ctx.fillStyle = "rgba(10,10,16,0.9)";
      ctx.fill();
      ctx.lineWidth = 3.5 * w1;
      ctx.strokeStyle = WHITE;
      ctx.globalAlpha = 0.9;
      ctx.stroke();
      ctx.restore();
      glyph(nm, nx, yc + 40, 24, WHITE, 0.85);
    }
    const lr = GRAPH.loopR,
      cyl = yc - rn - lr + 5;
    ctx.save();
    ctx.beginPath();
    ctx.arc(xX, cyl, lr, 0, TWO_PI);
    ctx.lineWidth = 4 * w1;
    ctx.strokeStyle = col;
    ctx.shadowColor = col;
    ctx.shadowBlur = 10;
    ctx.globalAlpha = 0.8;
    ctx.stroke();
    ctx.restore();
    arrowHead(xX - lr * 0.2 - 2, cyl + lr * 0.98, Math.PI + 0.3, 11 * w1 + 3, col, 1);
    // the signal circling the loop: its size is the size of this lap, L^n
    const a_n = Math.pow(Math.abs(L), n);
    const rad = 5 + 8 * Math.min(1, a_n);
    const th = Math.PI / 2 + TWO_PI * ph;
    dot(xX + lr * Math.cos(th), cyl + lr * Math.sin(th), rad, WHITE, F, 14);
    dot(xX + lr * Math.cos(th), cyl + lr * Math.sin(th), rad * 0.5, col, F, 0);
    glyph("L =", GRAPH.x0 + 18, top + 22, 26, WHITE, 0.95);
    numText(fmtL(L), "", GRAPH.x0 + 46, top + 22, 28, col, 1, "left");
    // ---- the laps on a number line: arc n goes from S_(n-1) to S_n, alternately above and below the line
    const S = sums(L);
    const y = top + NL.dy;
    const xl = NL.x0,
      xr = NL.x0 + NL.w;
    line(
      [
        [xl, y],
        [xr, y],
      ],
      WHITE,
      2.5 * w1,
      0.45,
      0,
    );
    for (const v of [0, 1]) {
      line(
        [
          [NL.ox + NL.sc * v, y - 5],
          [NL.ox + NL.sc * v, y + 5],
        ],
        WHITE,
        2 * w1,
        0.6,
        0,
      );
      tick(String(v), NL.ox + NL.sc * v, y + 28);
    }
    ctx.save();
    ctx.beginPath();
    ctx.rect(xl - 2, top + 38, NL.w + 4, 150);
    ctx.clip();
    for (let m = 0; m < NLAP; m++) {
      const a = m === 0 ? 0 : S[m - 1],
        b = S[m];
      const xa = NL.ox + NL.sc * a,
        xb = NL.ox + NL.sc * b;
      const r = Math.abs(xb - xa) / 2;
      if (r < 0.3) continue;
      const alpha = (m === n ? 1 : m < n ? 0.7 : 0.22) * F;
      ctx.save();
      ctx.beginPath();
      ctx.arc((xa + xb) / 2, y, r, m % 2 === 0 ? Math.PI : 0, m % 2 === 0 ? TWO_PI : Math.PI);
      ctx.lineWidth = (m === n ? 7 : 4.5) * w1;
      ctx.strokeStyle = col;
      ctx.shadowColor = col;
      ctx.shadowBlur = m === n ? 14 : 6;
      ctx.globalAlpha = alpha;
      ctx.stroke();
      ctx.restore();
    }
    // the closed-loop gain 1 / (1 - L): a dashed line (an arrow at the edge when it lies beyond the line)
    const stab = smoothstep((1 - Math.abs(L)) / 0.12); // 1 for a clearly stable loop, 0 once |L| reaches 1
    if (stab > 0.001) {
      const xT = NL.ox + NL.sc * (1 / (1 - Math.min(L, 0.999)));
      if (xT <= xr - 4)
        line(
          [
            [xT, y - 44],
            [xT, y + 44],
          ],
          WHITE,
          3 * w1,
          0.85 * stab,
          6,
          [7 * w1, 6 * w1],
        );
      else arrowHead(xr - 4, y, 0, 14 * w1 + 4, WHITE, 0.8 * stab);
    }
    // the signal travelling along the current arc
    {
      const a = n === 0 ? 0 : S[n - 1],
        b = S[n];
      const u = ph;
      const px = NL.ox + NL.sc * (a + (b - a) * ((1 - Math.cos(Math.PI * u)) / 2));
      const py =
        y - (n % 2 === 0 ? 1 : -1) * ((Math.abs(b - a) * NL.sc) / 2) * Math.sin(Math.PI * u);
      dot(px, py, 8 * w1 + 2, WHITE, F, 14);
      dot(px, py, 4 * w1 + 1, col, F, 0);
    }
    ctx.restore();
    glyph("Σ =", NL.x0 + 30, top + 22, 26, WHITE, 0.95);
    const stab2 = smoothstep((1 - Math.abs(L)) / 0.12);
    if (stab2 > 0.001)
      numText(
        (1 / (1 - Math.min(L, 0.999))).toFixed(2),
        "",
        NL.x0 + 58,
        top + 22,
        28,
        col,
        stab2,
        "left",
      );
    if (stab2 < 0.999) glyph("∞", NL.x0 + 82, top + 24, 34, RED, 1 - stab2);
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
    for (let k = 0; k < 3; k++) drawRow(k, t, w1);
  }

  function drawNumbers(t) {
    let stable = 0;
    for (let k = 0; k < 3; k++) if (Math.abs(Lk(k, t)) < 1) stable++;
    const Lb = Lbase(t);
    numText(fmtL(Lb), "", 240, 1200, 46, lcol(Lb), 1);
    numText(
      stable + " / 3",
      "",
      540,
      1200,
      46,
      stable === 3 ? BLUE : stable === 0 ? RED : PURPLE,
      1,
    );
    numText(String(lapIndex(t)), "", 840, 1200, 46, WHITE, 1);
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

  window.__state = (t) => ({ cam: cam(t), L: Lbase(t), lap: lapIndex(t) });
  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
