// ALIASING WHEEL: two cameras film the same wheel (9 rev/s, one marked spoke). Every picture is a true sample: the spoke angle at the
// camera's own sample time, held until its next picture. A: 30 pictures/s. B: 10 pictures/s (sample times from build.mjs: 10 -> 9 -> 10).
(function () {
  const { T, SEC, GEO, CAP, CAPS, TB, F } = window.__CFG;
  const V = CV({ title: "SAME WHEEL · TWO CAMERAS", sub: "", titleSize: 54, titleY: 285, banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1440, sheen: [T.between - 0.1, T.alias - 0.1, T.rule - 0.1] });
  const { RED, BLUE, PURPLE, BT, clamp, ez, seg, txt, tw, dot, ctx, rrect } = V;
  const DUR = V.DUR, D2R = Math.PI / 180;
  const INK = "rgba(20,33,61,.9)", INKF = "rgba(20,33,61,.72)";
  const win = (t, a, b, e = 0.25) => seg(t, a, a + e) * (1 - seg(t, b, b + e));
  // ---- sampling
  const EPS = 1e-7;
  const angAt = (ts) => (((360 * F * ts) % 360) + 360) % 360;
  const sampleA = (t) => Math.floor(30 * t + EPS) / 30;                  // A: pictures at k / 30 s
  function sampleB(t) { let lo = 0, hi = TB.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (TB[m] <= t + EPS) lo = m; else hi = m - 1; } return lo; }
  const fsB = (t) => (t < T.R1 ? 10 : t < T.R1 + T.D1 ? 10 - ez((t - T.R1) / T.D1) : t < T.H ? 9 : 9 + ez((t - T.H) / (DUR - T.H)));
  // ---- sections of the lower panel (sequential: the outgoing one is gone before the incoming one appears)
  function secA(t, name) {
    let a = 0;
    for (let i = 0; i < SEC.length; i++) {
      if (SEC[i][1] !== name) continue;
      const s = SEC[i][0], e = i + 1 < SEC.length ? SEC[i + 1][0] : DUR + 1;
      const fin = s <= 0 ? 1 : seg(t, s + 0.02, s + 0.3), fout = e > DUR ? 1 : 1 - seg(t, e - 0.28, e);
      if (t >= s - 0.3 && t <= e + 0.3) a = Math.max(a, fin * fout * (t >= s ? 1 : 0));
    }
    return a;
  }
  // text with subscripts: "f_{s}/2"
  function stxt(str, x, y, size, color, a, o = {}) {
    if (a <= 0.002) return;
    const runs = []; str.replace(/([^_]+)|_\{([^}]*)\}/g, (m0, b, sb) => { if (b) runs.push([b, 0]); else runs.push([sb, 1]); return ""; });
    const fo = (r) => ({ bold: o.bold, upright: r[1] ? true : o.upright }), sz = (r) => (r[1] ? size * 0.62 : size);
    const W = runs.reduce((w, r) => w + tw(r[0], sz(r), fo(r)), 0);
    let xx = o.align === "left" ? x : o.align === "right" ? x - W : x - W / 2;
    runs.forEach((r) => { txt(r[0], xx, y + (r[1] ? size * 0.3 : 0), sz(r), color, a, Object.assign(fo(r), { align: "left", noRec: true })); xx += tw(r[0], sz(r), fo(r)); });
    V.rec(str, xx - W / 2, y, W, size * 1.2);
  }
  // ---- the wheel (no rim ticks: any marks with symmetry would alias on their own); 4 spokes, so every spoke agrees in direction
  const R = 158;
  function wheel(cx, cy, th, accent, ghost) {
    ctx.save(); ctx.fillStyle = "rgba(255,255,255,.6)"; ctx.strokeStyle = "rgba(20,33,61,.85)"; ctx.lineWidth = 10; ctx.shadowColor = "rgba(20,33,61,.18)"; ctx.shadowBlur = 18;
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, 2 * Math.PI); ctx.fill(); ctx.shadowBlur = 0; ctx.stroke();
    ctx.lineWidth = 3; ctx.strokeStyle = accent; ctx.globalAlpha = 0.35; ctx.beginPath(); ctx.arc(cx, cy, R - 16, 0, 2 * Math.PI); ctx.stroke(); ctx.restore();
    const spoke = (a, col, w, al) => { const r = (a - 90) * D2R; ctx.save(); ctx.globalAlpha = al; ctx.strokeStyle = col; ctx.lineWidth = w; ctx.lineCap = "round"; ctx.beginPath(); ctx.moveTo(cx + 24 * Math.cos(r), cy + 24 * Math.sin(r)); ctx.lineTo(cx + (R - 10) * Math.cos(r), cy + (R - 10) * Math.sin(r)); ctx.stroke(); ctx.restore(); };
    if (ghost) ghost();
    for (let k = 1; k < 4; k++) spoke(th + 90 * k, "#14213D", 8, 0.42);
    spoke(th, RED, 13, 1);
    const r = (th - 90) * D2R; dot(cx + (R - 10) * Math.cos(r), cy + (R - 10) * Math.sin(r), 17, RED, 1, 16);
    dot(cx, cy, 26, "#14213D", 0.9); dot(cx, cy, 11, accent, 1);
  }
  function arcs(cx, cy, th, a) {          // B: the ghost of the last picture, the real 324 deg turn and the 36 deg the eye picks
    if (a <= 0.003) return;
    const tp = th - 324, rr = R + 26, c = (d) => (d - 90) * D2R;
    const r = c(tp); ctx.save(); ctx.globalAlpha = 0.32 * a; ctx.strokeStyle = RED; ctx.lineWidth = 11; ctx.lineCap = "round"; ctx.beginPath(); ctx.moveTo(cx + 24 * Math.cos(r), cy + 24 * Math.sin(r)); ctx.lineTo(cx + (R - 10) * Math.cos(r), cy + (R - 10) * Math.sin(r)); ctx.stroke(); ctx.restore();
    ctx.save(); ctx.globalAlpha = 0.9 * a; ctx.strokeStyle = PURPLE; ctx.lineWidth = 5; ctx.setLineDash([12, 10]); ctx.beginPath(); ctx.arc(cx, cy, rr, c(tp), c(tp + 324), false); ctx.stroke(); ctx.restore();
    ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = RED; ctx.lineWidth = 9; ctx.lineCap = "round"; ctx.shadowColor = RED; ctx.shadowBlur = 12; ctx.beginPath(); ctx.arc(cx, cy, rr, c(tp), c(tp - 36), true); ctx.stroke();
    const e = c(th), hx = cx + rr * Math.cos(e), hy = cy + rr * Math.sin(e), tx = Math.sin(e), ty = -Math.cos(e);   // arrowhead pointing counter-clockwise
    ctx.fillStyle = RED; ctx.beginPath(); ctx.moveTo(hx - tx * 20, hy - ty * 20); ctx.lineTo(hx + ty * 12, hy - tx * 12); ctx.lineTo(hx - ty * 12, hy + tx * 12); ctx.closePath(); ctx.fill(); ctx.restore();
  }
  function cams(t) {
    const A = GEO.a, B = GEO.b, cyy = A.y + 280;
    txt("CAMERA A", A.x + 36, A.y + 46, 36, BLUE, 1, { upright: true, bold: true, align: "left" });
    txt("30 fps", A.x + A.w - 36, A.y + 46, 40, BLUE, 1, { upright: true, bold: true, align: "right" });
    const f = fsB(t), fl = Math.abs(f - Math.round(f)) < 0.005 ? String(Math.round(f)) : f.toFixed(1);
    txt("CAMERA B", B.x + 36, B.y + 46, 36, PURPLE, 1, { upright: true, bold: true, align: "left" });
    txt(fl + " fps", B.x + B.w - 36, B.y + 46, 40, PURPLE, 1, { upright: true, bold: true, align: "right" });
    wheel(A.x + A.w / 2, cyy, angAt(sampleA(t)), BLUE);
    const thB = angAt(TB[sampleB(t)]), aArc = secA(t, "arc") * seg(t, T.between, T.between + 0.3);
    wheel(B.x + B.w / 2, cyy, thB, PURPLE, () => arcs(B.x + B.w / 2, cyy, thB, aArc));
    // status tags
    txt("FORWARD", A.x + A.w / 2, A.y + A.h - 46, 40, BLUE, 1, { upright: true, bold: true });
    const frozen = t >= T.R1 + T.D1 - 0.02 && t < T.H + 0.25 ? 1 : 0, fz = t < T.H ? seg(t, T.R1 + T.D1 - 0.15, T.R1 + T.D1 + 0.1) : 1 - seg(t, T.H + 0.1, T.H + 0.35);
    txt("BACKWARDS", B.x + B.w / 2, B.y + B.h - 46, 40, RED, 1 - fz, { upright: true, bold: true });
    txt("FROZEN", B.x + B.w / 2, B.y + B.h - 46, 40, PURPLE, fz * (frozen || fz), { upright: true, bold: true });
  }
  // ================= lower panel
  function panel(t) {
    const P = GEO.p, cx = 540;
    let a = secA(t, "hook");
    if (a > 0.003) { txt("BOTH WHEELS: 9 rev/s", cx, P.y + 130, 52, INK, a, { upright: true, bold: true }); txt("B SPINS BACKWARDS?", cx, P.y + 255, 66, RED, a, { upright: true, bold: true }); }
    a = secA(t, "stats");
    if (a > 0.003) { txt("WHEEL: 9 turns / s", cx, P.y + 140, 58, RED, a * seg(t, T.wheel, T.wheel + 0.3), { upright: true, bold: true }); txt("CAMERA B: 10 pictures / s", cx, P.y + 260, 56, PURPLE, a * seg(t, T.camB, T.camB + 0.3), { upright: true, bold: true }); }
    a = secA(t, "arc");
    if (a > 0.003) {
      txt("324° per picture", cx, P.y + 100, 62, PURPLE, a * seg(t, T.between, T.between + 0.3), { upright: true, bold: true });
      txt("= 360° − 36°", cx, P.y + 205, 62, INK, a * seg(t, T.almost, T.almost + 0.3), { upright: true, bold: true });
      txt("the eye picks 36° back", cx, P.y + 315, 50, RED, a * seg(t, T.eye, T.eye + 0.3), { upright: true, bold: true });
    }
    a = secA(t, "freq");
    if (a > 0.003) {
      txt("ALIASING", cx, P.y + 50, 48, RED, a * seg(t, T.alias, T.alias + 0.3), { upright: true, bold: true });
      const X0 = 200, X1 = 980, hz = (f) => X0 + ((X1 - X0) * f) / 20, fa = a * seg(t, T.slower, T.slower + 0.3), fb = a * seg(t, T.fast, T.fast + 0.4);
      [[P.y + 165, "A", BLUE, 15], [P.y + 315, "B", PURPLE, 5]].forEach(([y, nm, col, half]) => {
        txt(nm, 112, y, 48, col, a, { upright: true, bold: true });
        ctx.save(); ctx.globalAlpha = 0.6 * a; ctx.strokeStyle = "#14213D"; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(X0, y); ctx.lineTo(X1, y); ctx.stroke();
        [0, 5, 10, 15, 20].forEach((f) => { ctx.beginPath(); ctx.moveTo(hz(f), y - 9); ctx.lineTo(hz(f), y + 9); ctx.stroke(); }); ctx.restore();
        [0, 5, 10, 15, 20].forEach((f) => txt(f === 20 ? "20 Hz" : String(f), hz(f), y + 36, 32, INKF, a, { upright: true }));
        // the fold at f_s / 2
        ctx.save(); ctx.globalAlpha = 0.9 * fa; ctx.strokeStyle = col; ctx.lineWidth = 4; ctx.setLineDash([9, 8]); ctx.beginPath(); ctx.moveTo(hz(half), y - 52); ctx.lineTo(hz(half), y + 14); ctx.stroke(); ctx.restore();
        stxt("f_{s}/2", hz(half), y - 72, 34, col, fa, { bold: true });
        const fold = nm === "B";
        dot(hz(9), y, 13, RED, a * (fold ? 1 - 0.55 * fb : 1), 12);
        txt("9 Hz", hz(9) + 22, y - 30, 34, RED, a * (fold ? 1 - 0.55 * fb : 1), { upright: true, bold: true, align: "left" });
        if (fold && fb > 0.003) {      // 9 Hz folds about 5 Hz onto 10 - 9 = 1 Hz
          const pts = []; for (let k = 0; k <= 40; k++) { const u = k / 40, x = hz(9) + (hz(1) - hz(9)) * u; pts.push([x, y - 8 - 28 * Math.sin(Math.PI * u)]); }
          const n = Math.max(2, Math.round(40 * clamp((t - T.fast) / 0.8)) + 1), vis = pts.slice(0, n);
          ctx.save(); ctx.globalAlpha = fb; ctx.strokeStyle = PURPLE; ctx.lineWidth = 5; ctx.lineCap = "round"; ctx.beginPath(); vis.forEach(([x, yy], k) => (k ? ctx.lineTo(x, yy) : ctx.moveTo(x, yy))); ctx.stroke(); ctx.restore();
          const land = seg(t, T.fast + 0.7, T.fast + 0.9) * a;
          dot(hz(1), y, 13, PURPLE, land, 12); txt("1 Hz", hz(1) - 4, y - 34, 34, PURPLE, land, { upright: true, bold: true, align: "right" });
        }
      });
    }
    a = secA(t, "knob");
    if (a > 0.003) {
      const f = fsB(t), X0 = 230, X1 = 850, x = X0 + ((X1 - X0) * (f - 9)) / 1;
      txt("CAMERA B", cx, P.y + 70, 44, PURPLE, a, { upright: true, bold: true });
      txt(f.toFixed(1) + " pictures / s", cx, P.y + 165, 62, PURPLE, a, { upright: true, bold: true });
      ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = "rgba(20,33,61,.14)"; rrect(X0, P.y + 258, X1 - X0, 14, 7); ctx.fill(); ctx.fillStyle = PURPLE; ctx.shadowColor = PURPLE; ctx.shadowBlur = 12; rrect(X0, P.y + 258, Math.max(14, x - X0), 14, 7); ctx.fill(); ctx.restore();
      dot(x, P.y + 265, 26, "#FFFFFF", a, 14); dot(x, P.y + 265, 17, PURPLE, a);
      txt("9", X0, P.y + 325, 40, INK, a, { upright: true, bold: true }); txt("10", X1, P.y + 325, 40, INK, a, { upright: true, bold: true });
    }
    a = secA(t, "card");
    if (a > 0.003) {
      stxt("f_{s} > 2f", cx, P.y + 150, 110, BLUE, a, { bold: true });
      txt("A: 30 > 18", 300, P.y + 300, 50, BLUE, a, { upright: true, bold: true }); txt("B: 10 < 18", 780, P.y + 300, 50, RED, a, { upright: true, bold: true });
    }
  }
  // ---- captions: one line, fitted inside the pill, key words in brand colour
  const KEY = { "backwards?": RED, "backwards.": RED, "b": PURPLE, "aliasing.": RED, "freezes.": PURPLE, "back.": RED, "ten": PURPLE, "nine": RED, "faster": BLUE, "slower": RED };
  const CS = 48, PADX = 44;
  function captions(t) {
    let k = -1; for (let j = 0; j < CAPS.length; j++) if (t >= CAPS[j][1] && t < (j + 1 < CAPS.length && CAPS[j + 1][1] - CAPS[j][2] < 0.6 ? CAPS[j + 1][1] : CAPS[j][2] + 0.04)) k = j;
    if (k < 0) return;
    const [s, a, b] = CAPS[k], nextGap = k + 1 < CAPS.length ? CAPS[k + 1][1] - b : 9;
    const pillIn = (k > 0 && a - CAPS[k - 1][2] < 0.6) ? 1 : seg(t, a, a + 0.12), pillOut = nextGap < 0.6 ? 1 : 1 - seg(t, b - 0.04, b + 0.04);
    const pa = pillIn * pillOut, ta = seg(t, a, a + 0.1) * (nextGap < 0.6 ? 1 : pillOut), dy = 8 * (1 - ez(clamp((t - a) / 0.18)));
    const cx = CAP.x + CAP.w / 2, cy = CAP.y + CAP.h / 2;
    ctx.save(); ctx.globalAlpha = pa * 0.9; ctx.fillStyle = "rgba(255,255,255,.94)"; ctx.shadowColor = "rgba(20,33,61,.12)"; ctx.shadowBlur = 18; rrect(CAP.x, CAP.y, CAP.w, CAP.h, 40); ctx.fill(); ctx.restore();
    ctx.save(); ctx.globalAlpha = pa * 0.55; ctx.strokeStyle = RED; ctx.lineWidth = 3; rrect(CAP.x, CAP.y, CAP.w, CAP.h, 40); ctx.stroke(); ctx.restore();
    const words = s.split(" "); let size = CS, W;
    for (;;) { const sp = tw(" ", size, { bold: true }); W = words.reduce((w, x) => w + tw(x, size, { bold: true }), 0) + sp * (words.length - 1); if (W <= CAP.w - 2 * PADX || size <= 34) break; size -= 2; }
    const sp = tw(" ", size, { bold: true }); let x = cx - W / 2;
    words.forEach((wd) => { const col = KEY[wd.toLowerCase()] || INK; txt(wd, x, cy + 2 + dy, size, col, ta, { bold: true, align: "left" }); x += tw(wd, size, { bold: true }) + sp; });
  }
  V.run((t) => { cams(t); panel(t); captions(t); });
})();
