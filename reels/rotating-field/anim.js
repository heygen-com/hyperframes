// Timeline for "THE ROTATING FIELD: THREE PULSATING COILS, ONE SPINNING ARROW" (18.0 s, a seamless loop).
// The motor, the arrow and the scope are drawn on a canvas from the time alone (hf-seek protocol) under a moving camera; the captions are GSAP.
(function () {
  const CFG = window.__CFG;
  const {
    DUR,
    OMEGA,
    PSI,
    AX,
    SW1,
    SW2,
    POSES,
    HOLDS,
    MOVES,
    DRIFT,
    SWAPS,
    PA,
    MC,
    RS,
    ARW,
    SCOPE,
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

  // ================================================================ the maths (mirrors build.mjs) and the camera
  const D2R = Math.PI / 180;
  const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2;
  const ezE = (x) => {
    const g = (u) => (u < 0.5 ? Math.pow(2, 12 * u - 6) / 2 : 1 - Math.pow(2, -12 * u + 6) / 2);
    const u = Math.min(1, Math.max(0, x));
    return (g(u) - g(0)) / (g(1) - g(0));
  };
  const EASE = { ez, ezE };
  const swapAmt = (t) => {
    const x = ((t % DUR) + DUR) % DUR;
    return ez((x - SW1[0]) / (SW1[1] - SW1[0])) - ez((x - SW2[0]) / (SW2[1] - SW2[0]));
  };
  const phiB = (t) => (120 + 120 * swapAmt(t)) * D2R;
  const phiC = (t) => (240 - 120 * swapAmt(t)) * D2R;
  const cur = (t) => {
    const a = OMEGA * t + PSI;
    return [Math.sin(a), Math.sin(a - phiB(t)), Math.sin(a - phiC(t))];
  };
  const field = (t) => {
    const i = cur(t);
    let bx = 0,
      by = 0;
    for (let k = 0; k < 3; k++) {
      bx += i[k] * Math.cos(AX[k]);
      by += i[k] * Math.sin(AX[k]);
    }
    return [bx, by];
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
  const PHC = [RED, BLUE, PURPLE]; // phase colours a, b, c
  const U = AX.map((a) => [Math.cos(a), -Math.sin(a)]); // screen directions (y down)

  function arrow(x0, y0, x1, y1, color, w, alpha, blur, head) {
    const dx = x1 - x0,
      dy = y1 - y0;
    const L = Math.hypot(dx, dy);
    if (L < 1e-3 || alpha <= 0.001) return;
    const ux = dx / L,
      uy = dy / L;
    const hl = Math.min(head, L * 0.6);
    line(
      [
        [x0, y0],
        [x1 - ux * hl * 0.6, y1 - uy * hl * 0.6],
      ],
      color,
      w,
      alpha,
      blur,
    );
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = blur || 0;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x1 - ux * hl + uy * hl * 0.45, y1 - uy * hl - ux * hl * 0.45);
    ctx.lineTo(x1 - ux * hl - uy * hl * 0.45, y1 - uy * hl + ux * hl * 0.45);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  function drawWorld(t, z) {
    const w1 = 1 / z; // one screen pixel in world units
    const [cx, cy] = MC;
    // faint dot grid (static)
    const cm = cam(t);
    const hx = 450 / cm[2] + 80,
      hy = 380 / cm[2] + 80;
    const gx0 = Math.floor((cm[0] - hx) / 60) * 60,
      gy0 = Math.floor((cm[1] - hy) / 60) * 60;
    for (let gx = gx0; gx < cm[0] + hx; gx += 60)
      for (let gy = gy0; gy < cm[1] + hy; gy += 60) dot(gx, gy, 2.2 * w1, WHITE, 0.14, 0);
    const i = cur(t);
    const [bx, by] = field(t);
    // the stator: a ring, a faint rotor disc, three axes and three coil blocks that glow with |i|
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,0.28)";
    ctx.lineWidth = 3 * w1;
    ctx.beginPath();
    ctx.arc(cx, cy, RS, 0, TWO_PI);
    ctx.stroke();
    ctx.strokeStyle = "rgba(255,255,255,0.10)";
    ctx.lineWidth = 2 * w1;
    ctx.beginPath();
    ctx.arc(cx, cy, 78, 0, TWO_PI);
    ctx.stroke();
    ctx.restore();
    for (let k = 0; k < 3; k++) {
      const ux = U[k][0],
        uy = U[k][1];
      line(
        [
          [cx, cy],
          [cx + ux * (RS - 24), cy + uy * (RS - 24)],
        ],
        PHC[k],
        2 * w1,
        0.28,
        0,
        [10 * w1, 10 * w1],
      );
      const a = Math.abs(i[k]);
      ctx.save();
      ctx.translate(cx + ux * RS, cy + uy * RS);
      ctx.rotate(Math.atan2(uy, ux));
      ctx.globalAlpha = 0.18 + 0.78 * a;
      ctx.fillStyle = PHC[k];
      ctx.shadowColor = PHC[k];
      ctx.shadowBlur = 8 + 26 * a;
      ctx.beginPath();
      ctx.roundRect(-17, -40, 34, 80, 8);
      ctx.fill();
      ctx.restore();
      glyph(["a", "b", "c"][k], cx + ux * (RS + 50), cy + uy * (RS + 50), 46, WHITE, 0.92);
    }
    // the path of the tip when the arrow is of full length, and its comet trail
    ctx.save();
    ctx.setLineDash([8 * w1, 12 * w1]);
    ctx.strokeStyle = "rgba(176,38,255,0.30)";
    ctx.lineWidth = 2 * w1;
    ctx.beginPath();
    ctx.arc(cx, cy, 1.5 * ARW, 0, TWO_PI);
    ctx.stroke();
    ctx.restore();
    const NT = 54,
      TRAIL = 1.1;
    let prev = null;
    for (let n = NT; n >= 0; n--) {
      const s = t - (n / NT) * TRAIL;
      const [fx, fy] = field(s);
      const p = [cx + fx * ARW, cy - fy * ARW];
      if (prev) {
        const f = 1 - n / NT;
        line([prev, p], WHITE, (2 + 5 * f) * w1, 0.08 + 0.7 * f * f, 6, null);
      }
      prev = p;
    }
    // the three pulses added head to tail: a, then b, then c, ending at the tip of B
    let px = cx,
      py = cy;
    for (let k = 0; k < 3; k++) {
      const nx = px + U[k][0] * i[k] * ARW,
        ny = py + U[k][1] * i[k] * ARW;
      arrow(px, py, nx, ny, PHC[k], 5 * w1, 0.95, 10, 16 * w1 * (z > 1.2 ? 1 : 1.3));
      px = nx;
      py = ny;
    }
    // the field: ONE arrow
    arrow(
      cx,
      cy,
      cx + bx * ARW,
      cy - by * ARW,
      WHITE,
      8 * w1,
      1,
      18,
      26 * w1 * (z > 1.2 ? 1 : 1.3),
    );
    dot(cx, cy, 7 * w1, WHITE, 0.95, 10);
    // the scope of the three currents (scrolls from right to left, "now" at SCOPE.nowx)
    const sy = SCOPE.y,
      A = SCOPE.amp;
    line(
      [
        [130, sy],
        [950, sy],
      ],
      WHITE,
      2 * w1,
      0.18,
      0,
    );
    line(
      [
        [130, sy - A],
        [950, sy - A],
      ],
      WHITE,
      1.5 * w1,
      0.1,
      0,
      [8 * w1, 10 * w1],
    );
    line(
      [
        [130, sy + A],
        [950, sy + A],
      ],
      WHITE,
      1.5 * w1,
      0.1,
      0,
      [8 * w1, 10 * w1],
    );
    const NX = Math.round((SCOPE.nowx - 130) / 3);
    for (let k = 0; k < 3; k++) {
      const pts = [];
      for (let n = 0; n <= NX; n++) {
        const x = 130 + (n / NX) * (SCOPE.nowx - 130);
        const s = t - (SCOPE.nowx - x) / SCOPE.pxs;
        pts.push([x, sy - cur(s)[k] * A]);
      }
      line(pts, PHC[k], 4.5 * w1, 0.92, 8);
      dot(SCOPE.nowx, sy - i[k] * A, 7 * w1, PHC[k], 1, 12);
    }
    line(
      [
        [SCOPE.nowx, sy - A - 14],
        [SCOPE.nowx, sy + A + 14],
      ],
      WHITE,
      2.5 * w1,
      0.55,
      6,
    );
  }

  function drawNumbers(t) {
    const [bx, by] = field(t);
    numText(Math.hypot(bx, by).toFixed(3), "", 240, 1200, 46, WHITE, 1);
    numText(String(Math.round((phiB(t) * 180) / Math.PI)) + "°", "", 540, 1200, 46, BLUE, 1);
    numText(String(Math.round((phiC(t) * 180) / Math.PI)) + "°", "", 840, 1200, 46, PURPLE, 1);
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

  window.__state = (t) => ({ cam: cam(t), B: field(t), lags: [phiB(t), phiC(t)] });
  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
