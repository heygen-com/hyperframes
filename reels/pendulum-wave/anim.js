// Timeline for "THE PENDULUM WAVE: EIGHT PENDULUMS, ONE HIDDEN PATTERN" (12.0 s, a seamless loop).
// Eight pendulums swing 3 .. 10 times while the clock s runs from 0 to 1; x_i = A cos(2 pi n_i s). The row, the eight phasors, the numbers
// and the clock are drawn on a canvas from the time alone (hf-seek protocol); the captions are GSAP. Everything is periodic in the loop
// length, so the last frame flows into the first one: no hook, no rewind, no flash, no call to action.
(function () {
  const CFG = window.__CFG;
  const { DUR, SPS, EPS, NS, TARGETS, SG, XT, SWAPS, LANE, PH } = CFG;
  const NP = NS.length;
  const tl = gsap.timeline({ paused: true });
  const ft = (target, from, to, at) =>
    tl.fromTo(target, from, Object.assign({ immediateRender: false }, to), at);

  const CUES = CFG.CUES.map((c) => [c[0], c[1]]);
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
  /** a number in the KaTeX digits followed by an optional unit in math italic */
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

  // ---------------------------------------------------------------- the clock s(t): the table the build made (720 points a second)
  const NN = Math.round(DUR * SPS);
  const sAt = (t) => {
    const f = (((t % DUR) + DUR) % DUR) * SPS,
      i = Math.min(NN - 1, Math.floor(f));
    return SG[i] + (SG[i + 1] - SG[i]) * (f - i);
  };
  // the colour of pendulum i: blue at one end, purple in the middle, red at the other
  const hex = (c) => [1, 3, 5].map((k) => parseInt(c.slice(k, k + 2), 16));
  const mix = (a, b, u) => a.map((v, i) => Math.round(v + (b[i] - v) * u));
  const CB = hex(BLUE),
    CP = hex(PURPLE),
    CR = hex(RED);
  const colOf = (i) => {
    const u = i / (NP - 1);
    const c = u < 0.5 ? mix(CB, CP, u * 2) : mix(CP, CR, (u - 0.5) * 2);
    return `rgb(${c[0]},${c[1]},${c[2]})`;
  };
  const COL = NS.map((_, i) => colOf(i));
  const laneY = (i) => LANE.y0 + i * LANE.dy;
  const posX = (i, s) => LANE.cx + LANE.A * Math.cos(TWO_PI * NS[i] * s);

  /** 1 at the instant a pendulum passes the centre, fading to 0 in 0.16 s */
  function ring(i, t) {
    const xs = XT[i];
    let best = -1;
    for (let k = 0; k < xs.length; k++) {
      if (xs[k] <= t) best = xs[k];
      else break;
    }
    if (best < 0) best = xs[xs.length - 1] - DUR; // the last crossing of the previous loop (the build asserts it is far from the seam)
    return clamp01(1 - (t - best) / 0.16);
  }

  // ---------------------------------------------------------------- the row of pendulums, seen from above
  function drawRow(t, s) {
    // centre line
    line(
      [
        [LANE.cx, laneY(0) - 30],
        [LANE.cx, laneY(NP - 1) + 30],
      ],
      WHITE,
      2,
      0.28,
      0,
      [8, 8],
    );
    for (let i = 0; i < NP; i++) {
      const y = laneY(i);
      line(
        [
          [LANE.cx - LANE.A - 24, y],
          [LANE.cx + LANE.A + 24, y],
        ],
        WHITE,
        2,
        0.16,
        0,
      );
      numText(String(NS[i]), "", 140, y, 26, "rgba(255,255,255,0.9)", 1);
    }
    // the wave: a line through the eight bobs
    const pts = [];
    for (let i = 0; i < NP; i++) pts.push([posX(i, s), laneY(i)]);
    line(pts, WHITE, 3, 0.4, 0);
    // the bobs, each with a short trail along its lane
    for (let i = 0; i < NP; i++) {
      const y = laneY(i);
      for (let m = 5; m >= 1; m--) {
        const x = posX(i, sAt(t - m * 0.012));
        dot(x, y, LANE.r * (1 - m * 0.1), COL[i], 0.16 * (1 - m / 6), 0);
      }
      const x = posX(i, s);
      const rg = ring(i, t);
      if (rg > 0.01) {
        ctx.save();
        ctx.globalAlpha = rg * 0.55;
        ctx.strokeStyle = WHITE;
        ctx.lineWidth = 3;
        ctx.shadowColor = WHITE;
        ctx.shadowBlur = 10;
        ctx.beginPath();
        ctx.arc(LANE.cx, y, 12 + 14 * (1 - rg), 0, TWO_PI);
        ctx.stroke();
        ctx.restore();
      }
      dot(x, y, LANE.r, COL[i], 1, 18);
      dot(x, y, LANE.r * 0.38, WHITE, 0.9, 0);
    }
  }

  // ---------------------------------------------------------------- the eight phasors, the numbers and the clock
  function drawPhasors(s, lock) {
    const { cx, cy, R } = PH;
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,0.35)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, TWO_PI);
    ctx.stroke();
    ctx.restore();
    line(
      [
        [cx - R - 14, cy],
        [cx + R + 14, cy],
      ],
      WHITE,
      2,
      0.25,
      0,
    );
    const P = NS.map((n) => {
      const a = TWO_PI * n * s;
      return [cx + R * Math.cos(a), cy - R * Math.sin(a)];
    });
    // the polygon through the eight phasors, in the order of the pendulums
    const poly = P.concat([P[0]]);
    line(poly, WHITE, 2.5 + 1.5 * lock, 0.4 + 0.55 * lock, 14 * lock);
    for (let i = 0; i < NP; i++) {
      // the shadow of the phasor on the axis is the bob
      line(
        [
          [P[i][0], P[i][1]],
          [P[i][0], cy],
        ],
        COL[i],
        2,
        0.25,
        0,
      );
      dot(P[i][0], P[i][1], 9, COL[i], 1, 12);
    }
  }
  function drawNumbers(s) {
    // the phase step, wrapped into (-1/2, 1/2]: it runs on through the loop point without a jump
    const w = s - Math.round(s);
    const txt = Math.abs(w) < 0.0005 ? "0.000" : (w < 0 ? "−" : "") + Math.abs(w).toFixed(3);
    numText(txt, "turn", 720, 962, 46, PURPLE, 1);
    numText((8 * Math.abs(w)).toFixed(1), "", 720, 1062, 46, BLUE, 1);
  }
  // the clock is a dial: one full turn of the hand is one cycle of the film, so it closes on itself like everything else
  function drawClock(s, lock) {
    const cx = 720,
      cy = 1190,
      r = 46;
    ctx.save();
    ctx.strokeStyle = "rgba(255,255,255,0.45)";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, TWO_PI);
    ctx.stroke();
    ctx.restore();
    const ang = (u) => -Math.PI / 2 + TWO_PI * u;
    for (const u of TARGETS) {
      line(
        [
          [cx + (r - 9) * Math.cos(ang(u)), cy + (r - 9) * Math.sin(ang(u))],
          [cx + (r + 9) * Math.cos(ang(u)), cy + (r + 9) * Math.sin(ang(u))],
        ],
        WHITE,
        3,
        0.75,
        0,
      );
    }
    for (let m = 0; m < 14; m++) {
      const a0 = ang(s) - (0.16 * TWO_PI * (m + 1)) / 14,
        a1 = ang(s) - (0.16 * TWO_PI * m) / 14;
      ctx.save();
      ctx.globalAlpha = 0.7 * (1 - m / 14);
      ctx.strokeStyle = PURPLE;
      ctx.lineWidth = 7;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(cx, cy, r, a0, a1);
      ctx.stroke();
      ctx.restore();
    }
    line(
      [
        [cx, cy],
        [cx + (r - 6) * Math.cos(ang(s)), cy + (r - 6) * Math.sin(ang(s))],
      ],
      WHITE,
      4,
      1,
      8,
    );
    dot(cx, cy, 6, WHITE, 1, 0);
    dot(
      cx + r * Math.cos(ang(s)),
      cy + r * Math.sin(ang(s)),
      8 + 3 * lock,
      lock > 0.5 ? BLUE : PURPLE,
      1,
      12,
    );
  }

  function draw(t) {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, 1080, 1920);
    const s = sAt(t);
    // formed: the clock is within EPS of a moment at which a regular polygon forms
    let d = 9;
    for (const c of TARGETS.concat([1])) d = Math.min(d, Math.abs(s - c));
    const lock = clamp01(2 - d / EPS); // 1 inside EPS, easing out to 0 at 2 EPS
    drawRow(t, s);
    drawPhasors(s, lock);
    drawNumbers(s);
    drawClock(s, lock);
  }

  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
