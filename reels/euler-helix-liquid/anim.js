// Timeline for "EULER'S IDENTITY IN 3D" (18.0 s, a seamless loop).
// e^(i theta) as a helix with its two shadows and a camera that moves between four poses (3/4, above, front, down the axis) and orbits home;
// everything is drawn on a canvas from the time alone (hf-seek protocol, a small perspective projection); the captions are GSAP.
(function () {
  const CFG = window.__CFG;
  const { DUR, TURNS, TH0, A, POSES, HOLDS, MOVES, SWAPS, EV, SC } = CFG;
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
  const STAGECOL = { 1: "#FF0044", 2: "#0072DC", 3: "#B026FF", 4: "#FF0044", 5: "#B026FF" };
  const rgba = (hex, al) => "rgba(" + [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16)).join(",") + "," + al + ")";
  let curBanner = "#bn1",
    curCount = "#c1",
    curForm = "#f1",
    curCol = STAGECOL[1];
  function bnSwap(n, t, col) {
    ft(curBanner, { opacity: 1, y: 0, filter: "blur(0px)" }, { opacity: 0, y: -26, filter: "blur(8px)", duration: 0.2, ease: "power2.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.22, ease: "power1.out" }, t + 0.2); // the outgoing text is gone before the incoming one appears
    ft(n, { y: 46, scale: 0.92, filter: "blur(14px)" }, { y: 0, scale: 1, filter: "blur(0px)", duration: 0.7, ease: "back.out(1.9)" }, t + 0.2);
    ft("#banner", { borderColor: rgba(curCol, 0.5) }, { borderColor: rgba(col, 0.5), duration: 0.35, ease: "power1.inOut" }, t);
    ft("#banner .tint", { backgroundColor: rgba(curCol, 0.1) }, { backgroundColor: rgba(col, 0.1), duration: 0.35, ease: "power1.inOut" }, t);
    curBanner = n;
  }
  function cswap(n, t) {
    ft(curCount, { opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }, { opacity: 0, y: -44, scale: 1.06, filter: "blur(10px)", duration: 0.2, ease: "power2.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.2, ease: "power1.out" }, t + 0.2);
    ft(n, { y: 56, scale: 0.8, filter: "blur(16px)" }, { y: 0, scale: 1, filter: "blur(0px)", duration: 0.75, ease: "back.out(2.3)" }, t + 0.2);
    curCount = n;
  }
  function fswap(n, t) {
    ft(curForm, { opacity: 1, y: 0, filter: "blur(0px)" }, { opacity: 0, y: -22, filter: "blur(8px)", duration: 0.18, ease: "power2.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.22, ease: "power1.out" }, t + 0.2);
    ft(n, { y: 34, scale: 0.9, filter: "blur(10px)" }, { y: 0, scale: 1, filter: "blur(0px)", duration: 0.6, ease: "back.out(1.7)" }, t + 0.2);
    curForm = n;
  }
  // the drifting light: every orb moves and breathes all the way through the film (whole cycles in the loop)
  for (const [id, dx, dy, ds, P] of [["#o1", 190, 140, 1.14, 6], ["#o2", -170, -120, 0.9, 6], ["#o3", 160, -170, 1.16, 18], ["#o4", -150, -110, 1.12, 6], ["#o5", 150, 120, 1.18, 3], ["#o6", -130, 150, 0.88, 9]]) {
    for (let c = 0; c < DUR / P; c++) {
      ft(id, { x: 0, y: 0, scale: 1 }, { x: dx, y: dy, scale: ds, duration: P / 2, ease: "sine.inOut" }, c * P);
      ft(id, { x: dx, y: dy, scale: ds }, { x: 0, y: 0, scale: 1, duration: P / 2, ease: "sine.inOut" }, c * P + P / 2);
    }
  }
  // the opening punch: the title and the subtitle are big in the first frame and settle in 0.4 s; at the end of the loop they swell back (closed seam)
  tl.fromTo("#h-sub", { scale: 1.45, transformOrigin: "50% 50%" }, { scale: 1, duration: 0.42, ease: "back.out(2.2)" }, 0);
  tl.fromTo("#h-title", { scale: 1.15, transformOrigin: "50% 50%" }, { scale: 1, duration: 0.42, ease: "back.out(2.2)" }, 0);
  ft("#h-sub", { scale: 1 }, { scale: 1.45, duration: 0.5, ease: "power2.in" }, DUR - 0.5);
  ft("#h-title", { scale: 1 }, { scale: 1.15, duration: 0.5, ease: "power2.in" }, DUR - 0.5);
  ft("#wash", { opacity: 0 }, { opacity: 1, duration: 0.5, ease: "power2.in" }, DUR - 0.5);
  tl.fromTo("#wash", { opacity: 1 }, { opacity: 0, duration: 0.45, ease: "power2.out" }, 0);
  ft(".glass > .sh", { xPercent: -300 }, { xPercent: 560, duration: 1.1, ease: "power2.inOut", stagger: 0.05 }, 0.02);
  for (const [t, g] of SWAPS) {
    hit(t, "click", "#bn" + g);
    bnSwap("#bn" + g, t, STAGECOL[g]);
    ft(".glass > .sh", { xPercent: -300 }, { xPercent: 560, duration: 1.1, ease: "power2.inOut", stagger: 0.05 }, t + 0.02);
    const tc = Math.round((t + 0.2) * 10) / 10;
    hit(tc, "snap", "#c" + g);
    cswap("#c" + g, tc);
    fswap("#f" + g, tc);
    curCol = STAGECOL[g];
  }
  tl.set(".t[data-m], .ba", { y: 0, scale: 1 }, DUR - 0.002);
  tl.set(".t[data-m], .ba", { filter: "none" }, DUR - 0.002);
  tl.set(".glass > .sh", { xPercent: -300 }, DUR - 0.002);
  tl.to({}, { duration: 0.0001 }, DUR - 0.0001);
  if (used.size !== CUES.length) throw new Error("some CUES entries have no visual event");
  window.__CUES = EXPORT.sort((a, b) => a.t - b.t || a.kind.localeCompare(b.kind));

  // ================================================================ canvas
  const cvs = document.getElementById("cv");
  const ctx = cvs.getContext("2d");
  const DPR = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  cvs.width = Math.round(1080 * DPR);
  cvs.height = Math.round(1920 * DPR);
  const BLUE = "#0072DC",
    RED = "#FF0044",
    PURPLE = "#B026FF",
    WHITE = "#14213D";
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
    if (blur && color !== WHITE) {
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
    ctx.shadowBlur = color === WHITE ? 0 : blur === undefined ? 14 : blur;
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
    ctx.shadowBlur = color === WHITE ? 0 : 8;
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
  const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2;
  const theta = (t) => TH0 + (TWO_PI * TURNS * t) / DUR;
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
    return POSES.p4;
  };
  // the camera never stands still: a slow periodic drift on top of the eased moves
  const cam = (t) => {
    const b = baseCam(t);
    const w = (TWO_PI * t) / DUR;
    return [
      b[0] + 6 * Math.sin(2 * w + 0.6),
      b[1] + 2.6 * Math.sin(3 * w + 1.9),
      b[2] * (1 + 0.035 * Math.sin(2 * w + 2.6)),
    ];
  };
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const dotp = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const crs = (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const nrm = (a) => {
    const l = Math.hypot(a[0], a[1], a[2]);
    return [a[0] / l, a[1] / l, a[2] / l];
  };
  let CAM = null; // the camera of the frame being drawn: position and basis
  function setCam(t) {
    const [phi, eps, D] = cam(t);
    const p = (phi * Math.PI) / 180,
      e = (eps * Math.PI) / 180;
    const pos = [D * Math.cos(e) * Math.sin(p), D * Math.sin(e), D * Math.cos(e) * Math.cos(p)];
    const f = nrm([-pos[0], -pos[1], -pos[2]]);
    const r = nrm(crs(f, [0, 1, 0]));
    const u = crs(r, f);
    CAM = { pos, f, r, u };
  }
  /** project a world point (X, Y, Z) to the screen: [x, y, depth] */
  function P3(p) {
    const q = sub(p, CAM.pos);
    const z = dotp(q, CAM.f);
    const k = SC.F / Math.max(z, 0.05);
    return [SC.cx + k * dotp(q, CAM.r), SC.cy - k * dotp(q, CAM.u), z];
  }
  const helix = (th, t) => [A * (th - theta(t)), Math.sin(th), Math.cos(th)];
  const FLOOR = -1.4,
    WALL = -1.4,
    XL = 4.2;

  /** a polyline in 3D, drawn in segments whose alpha follows a function of the parameter (so the helix fades toward its ends) */
  function curve3(pts3, color, width, alphaOf, blur, dash) {
    const pts = pts3.map(P3);
    for (let i = 0; i + 1 < pts.length; i += 4) {
      const seg = pts.slice(i, Math.min(pts.length, i + 5));
      if (seg.some((q) => q[2] < 0.5)) continue;
      line(seg, color, width, alphaOf(i / (pts.length - 1)), blur, dash);
    }
  }
  function quad3(c, color, af, ab) {
    const q = c.map(P3);
    if (q.some((v) => v[2] < 0.5)) return;
    ctx.save();
    ctx.globalAlpha = af;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(q[0][0], q[0][1]);
    for (let i = 1; i < 4; i++) ctx.lineTo(q[i][0], q[i][1]);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = ab;
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.restore();
  }
  function dot3(p, r, color, alpha, blur) {
    const q = P3(p);
    if (q[2] < 0.5) return;
    dot(q[0], q[1], r * Math.min(1.6, 12 / q[2] + 0.4), color, alpha, blur);
  }
  function label3(ch, p, size, color, a) {
    const q = P3(p);
    if (q[2] < 0.5) return;
    glyph(ch, q[0], q[1], size, color, a);
  }

  function drawScene(t) {
    const th = theta(t);
    setCam(t);
    ctx.save();
    ctx.beginPath();
    ctx.rect(PA0[0] + 4, PA0[1] + 44, PA0[2] - 8, PA0[3] - 52);
    ctx.clip();
    // the floor (cosine) and the back wall (sine)
    quad3(
      [
        [-XL, FLOOR, -1.4],
        [XL, FLOOR, -1.4],
        [XL, FLOOR, 1.4],
        [-XL, FLOOR, 1.4],
      ],
      PURPLE,
      0.07,
      0.35,
    );
    quad3(
      [
        [-XL, -1.4, WALL],
        [XL, -1.4, WALL],
        [XL, 1.4, WALL],
        [-XL, 1.4, WALL],
      ],
      RED,
      0.07,
      0.35,
    );
    // the three axes
    curve3(
      [
        [-XL, 0, 0],
        [XL, 0, 0],
      ],
      WHITE,
      3,
      () => 0.5,
      0,
    );
    curve3(
      [
        [0, 0, -1.7],
        [0, 0, 1.7],
      ],
      WHITE,
      3,
      () => 0.5,
      0,
    );
    curve3(
      [
        [0, -1.7, 0],
        [0, 1.7, 0],
      ],
      WHITE,
      3,
      () => 0.5,
      0,
    );
    label3("θ", [XL + 0.35, 0, 0], 34, WHITE, 0.9);
    label3("Re", [0, 0, 1.95], 32, PURPLE, 1);
    label3("Im", [0, 1.95, 0], 32, RED, 1);
    // the unit circle at the now plane
    const circ = [];
    for (let i = 0; i <= 96; i++)
      circ.push([0, Math.sin((TWO_PI * i) / 96), Math.cos((TWO_PI * i) / 96)]);
    curve3(circ, WHITE, 3, () => 0.4, 0);
    // the two shadows of the helix: the cosine on the floor, the sine on the wall
    const TH = 2.3 * Math.PI,
      NS = 240;
    const ptsH = [],
      ptsC = [],
      ptsS = [];
    for (let i = 0; i <= NS; i++) {
      const tp = th - TH + (2 * TH * i) / NS;
      const hx = A * (tp - th);
      ptsH.push([hx, Math.sin(tp), Math.cos(tp)]);
      ptsC.push([hx, FLOOR, Math.cos(tp)]);
      ptsS.push([hx, Math.sin(tp), WALL]);
    }
    const fade = (u) => Math.pow(Math.sin(Math.PI * u), 0.6);
    curve3(ptsC, PURPLE, 6, (u) => 0.95 * fade(u), 10);
    curve3(ptsS, RED, 6, (u) => 0.95 * fade(u), 10);
    // the helix, with a marker at every multiple of pi (red: +1, white: -1)
    curve3(ptsH, BLUE, 12, (u) => 0.16 * fade(u), 0);
    curve3(ptsH, BLUE, 5, (u) => fade(u), 14);
    for (let k = Math.ceil((th - TH) / Math.PI); k * Math.PI <= th + TH; k++) {
      const tp = k * Math.PI,
        u = (tp - (th - TH)) / (2 * TH);
      dot3(helix(tp, t), 6, k % 2 === 0 ? RED : WHITE, fade(u), 8);
    }
    // the point, its two components and its two shadows
    const c = Math.cos(th),
      s = Math.sin(th);
    const Pt = [0, s, c];
    curve3(
      [
        [0, 0, 0],
        [0, 0, c],
      ],
      PURPLE,
      8,
      () => 1,
      10,
    );
    curve3([[0, 0, c], Pt], RED, 8, () => 1, 10);
    curve3([[0, 0, 0], Pt], WHITE, 4, () => 0.85, 0);
    curve3([Pt, [0, FLOOR, c]], PURPLE, 3, () => 0.55, 0, [6, 8]);
    curve3([Pt, [0, s, WALL]], RED, 3, () => 0.55, 0, [6, 8]);
    dot3([0, FLOOR, c], 8, PURPLE, 1, 12);
    dot3([0, s, WALL], 8, RED, 1, 12);
    dot3(Pt, 13, WHITE, 1, 18);
    dot3(Pt, 7, BLUE, 1, 0);
    // a ring around the point at every half turn (theta = pi mod 2 pi): the point is on -1
    for (const te of EV) {
      const age = t - te;
      if (age < 0 || age > 0.35) continue;
      const f = 1 - age / 0.35,
        rr = 0.12 + 0.45 * (1 - f);
      const ring = [];
      for (let i = 0; i <= 48; i++)
        ring.push([0, rr * Math.sin((TWO_PI * i) / 48), -1 + rr * Math.cos((TWO_PI * i) / 48)]);
      curve3(ring, WHITE, 4, () => 0.8 * f * Math.min(1, age / 0.05), 12);
    }
    ctx.restore();
  }

  const PA0 = CFG.PA;
  function drawNumbers(t) {
    const th = theta(t);
    let deg = ((((th * 180) / Math.PI) % 360) + 360) % 360;
    let d = Math.round(deg) % 360;
    const fm = (v) => (Math.abs(v) < 0.005 ? "0.00" : (v < 0 ? "−" : "") + Math.abs(v).toFixed(2));
    numText(d + "°", "", 250, 1195, 46, WHITE, 1);
    numText(fm(Math.cos(th)), "", 540, 1195, 46, PURPLE, 1);
    numText(fm(Math.sin(th)), "", 830, 1195, 46, RED, 1);
  }

  function draw(t) {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, 1080, 1920);
    drawScene(t);
    drawNumbers(t);
  }

  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
