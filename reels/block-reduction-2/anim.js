// BLOCK DIAGRAM REDUCTION: six blocks, two loops, four moves. Every move highlights the part it reduces (colour = the rule: blue parallel,
// red feedback, purple series), then the parts slide together and become one block; the lower panel shows the rule and the result.
(function () {
  const { T, SEC, GEO, CAP, CAPS, M } = window.__CFG;
  const V = CV({ title: "", sub: "", titleSize: 54, titleY: 285, banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1482, sheen: [M[0], M[1], M[2], M[3], M[4], M[5]] });
  const { RED, BLUE, PURPLE, BT, clamp, ez, seg, lerp, tw, dot, ctx, rrect } = V;
  let KT = 1;   // text fades out over the last 60 ms of the loop (frame DUR is drawn as frame 0)
  const txt = (s, x, y, size, col, a, o) => V.txt(s, x, y, size, col, a * KT, o);
  const DUR = V.DUR;
  const INK = "rgba(20,33,61,.9)", INKF = "rgba(20,33,61,.72)", LINE = "#14213D";
  const win = (t, a, b, e = 0.25) => seg(t, a, a + e) * (1 - seg(t, b, b + e));
  // ---- geometry (canvas coordinates; the diagram panel is x 40-1040, y 255-1035; the diagram fills it: about 36 % of the frame height)
  const Y = 650, YF = 455, YH = 880;
  const BW = 100, BH = 84;
  // ---- text helpers (the alpha is always explicit: txt sets its own globalAlpha)
  const B = { bold: true };
  function frac(n, d, cx, cy, size, col, a, nr) {
    const w = Math.max(tw(n, size, B), tw(d, size, B)) + 14, o = nr ? { bold: true, noRec: true } : B;
    txt(n, cx, cy - size * 0.62, size, col, a, o); txt(d, cx, cy + size * 0.64, size, col, a, o);
    ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = Math.max(3, size * 0.07); ctx.lineCap = "round"; ctx.beginPath(); ctx.moveTo(cx - w / 2, cy); ctx.lineTo(cx + w / 2, cy); ctx.stroke(); ctx.restore();
    return w;
  }
  // items: "text" | { f: [num, den] }; one expression centred at (cx, cy), shrunk so that it fits maxW
  function ex(items, cx, cy, size, col, a, maxW = 880) {
    const wid = (s) => items.reduce((w, it) => w + (typeof it === "string" ? tw(it, s, B) : Math.max(tw(it.f[0], s, B), tw(it.f[1], s, B)) + 14), 0);
    while (wid(size) > maxW && size > 34) size -= 2;
    let x = cx - wid(size) / 2; const x0 = x;
    items.forEach((it) => {
      if (typeof it === "string") { txt(it, x, cy, size, col, a, { bold: true, align: "left", noRec: true }); x += tw(it, size, B); }
      else { const w = frac(it.f[0], it.f[1], x + (Math.max(tw(it.f[0], size, B), tw(it.f[1], size, B)) + 14) / 2, cy, size, col, a); x += w; }
    });
    V.rec(items.map((i) => (typeof i === "string" ? i : i.f.join("/"))).join(" "), cx, cy, x - x0, size * 2.2);
  }
  // ---- drawing primitives
  const WIRES = [];      // [pts, colour, alpha] of the frame (the signal pulses ride on them)
  function wire(pts, col, a, arrow, dots, fade) {
    if (a <= 0.003) return;
    ctx.save(); ctx.globalAlpha = a * 0.9; ctx.strokeStyle = LINE; ctx.lineWidth = 4.5; ctx.lineJoin = "round"; ctx.lineCap = "round";
    ctx.beginPath(); pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke();
    if (arrow) { const [x1, y1] = pts[pts.length - 2], [x2, y2] = pts[pts.length - 1], an = Math.atan2(y2 - y1, x2 - x1); ctx.fillStyle = LINE; ctx.beginPath(); ctx.moveTo(x2, y2); ctx.lineTo(x2 - 15 * Math.cos(an - 0.45), y2 - 15 * Math.sin(an - 0.45)); ctx.lineTo(x2 - 15 * Math.cos(an + 0.45), y2 - 15 * Math.sin(an + 0.45)); ctx.closePath(); ctx.fill(); }
    ctx.restore();
    if (dots) WIRES.push([pts, dots, a, fade]);
  }
  // signal pulses: 90 px apart, 360 px/s (4 spacings per second, so the seam closes); glowing, so they read as signals racing along the arrows
  const SPD = 360, GAP = 90;
  function flow(t) {
    WIRES.forEach(([pts, col, a, fade]) => {
      const seglen = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1])), L = seglen.reduce((s, v) => s + v, 0);
      for (let d = (t * SPD) % GAP; d < L; d += GAP) {
        let r = d, k = 0; while (k < seglen.length - 1 && r > seglen[k]) { r -= seglen[k]; k++; }
        const f = r / seglen[k], x = lerp(pts[k][0], pts[k + 1][0], f), y = lerp(pts[k][1], pts[k + 1][1], f), edge = Math.min(1, Math.min(d, L - d) / 14);
        const fm = fade ? fade(x) : 1; dot(x, y, 9, col, a * 0.95 * edge * fm, 22 * fm);
        dot(x, y, 4, "#FFFFFF", a * 0.8 * edge * fm, 0);
      }
    });
    WIRES.length = 0;
  }
  function box(cx, cy, w, h, col, a, sc, draw, gl = 0) {
    if (a <= 0.003) return;
    ctx.save(); ctx.translate(cx, cy); ctx.scale(sc, sc);
    ctx.globalAlpha = a; ctx.fillStyle = "rgba(255,255,255,.93)"; ctx.strokeStyle = col; ctx.lineWidth = 4.5 + 3 * gl;
    ctx.shadowColor = gl > 0.01 ? col : "rgba(20,33,61,.22)"; ctx.shadowBlur = 16 + 52 * gl;
    rrect(-w / 2, -h / 2, w, h, 22); ctx.fill(); ctx.shadowBlur = 0; ctx.stroke(); ctx.restore();
    ctx.save(); ctx.translate(cx, cy); ctx.scale(sc, sc); draw(a); ctx.restore();
  }
  const lab = (s, col = INK, size = 54) => (a) => txt(s, 0, 2, size, col, a, { bold: true, noRec: true });
  function junction(cx, cy, a, signs) {
    if (a <= 0.003) return;
    ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = "rgba(255,255,255,.93)"; ctx.strokeStyle = LINE; ctx.lineWidth = 4.5; ctx.beginPath(); ctx.arc(cx, cy, 24, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
    ctx.lineWidth = 5.5; ctx.beginPath(); ctx.moveTo(cx - 13, cy); ctx.lineTo(cx + 13, cy); ctx.moveTo(cx, cy - 13); ctx.lineTo(cx, cy + 13); ctx.stroke(); ctx.restore();   // a "+" inside: a summing junction
    signs.forEach(([s, dx, dy]) => txt(s, cx + dx, cy + dy, 48, "#14213D", a, { upright: true, bold: true, noRec: true }));
  }
  // the dashed highlight around the part that is about to be reduced
  function hl(x, y, w, h, col, a) {
    if (a <= 0.003) return;
    ctx.save(); ctx.globalAlpha = a * 0.1; ctx.fillStyle = col; rrect(x, y, w, h, 26); ctx.fill(); ctx.restore();
    ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = 5; ctx.setLineDash([16, 11]); ctx.lineDashOffset = -(window.__t || 0) * 54; ctx.shadowColor = col; ctx.shadowBlur = 10; rrect(x, y, w, h, 26); ctx.stroke(); ctx.restore();
  }
  // ================= the diagram as data: 7 states (S0 full ... S6 one block). Each move morphs S[k] -> S[k+1]; entities match by id.
  const SQ = (x, y, s) => [x, y, s];
  const jn = (cx, cy, signs) => ({ cx, cy, signs });
  const bx = (cx, cy, w, h, lab, col = LINE, size = 54, lc = INK) => ({ cx, cy, w, h, lab, col, size, lc });
  const FR = (n, d) => ({ f: [n, d] });
  const NUM1 = "(G₂+G₄)G₃", DEN1 = "1 + (G₂+G₄)H₁", NUM2 = "G₁(G₂+G₄)G₃";
  const W = (pts, col = RED, arrow = true, dots = true) => ({ pts, col, arrow, dots });
  const base = () => ({
    boxes: { G1: bx(170, Y, BW, BH, "G₁"), G2: bx(455, Y, BW, BH, "G₂"), G4: bx(455, YF, BW, BH, "G₄"), G3: bx(745, Y, BW, BH, "G₃"), H1: bx(460, YH, BW, BH, "H₁", LINE, 54, PURPLE) },
    jns: { s2: jn(290, Y, [["+", -26, -40], ["−", 30, 44]]), s3: jn(565, Y, [["+", -40, -30], ["+", 30, -46]]) },
    dots: { pa: [345, Y], pp: [630, Y] },
    wires: { w0: W([[82, Y], [120, Y]]), w1: W([[220, Y], [266, Y]]), w2: W([[314, Y], [405, Y]]), w3: W([[505, Y], [541, Y]]), w4: W([[589, Y], [695, Y]]), w5: W([[795, Y], [950, Y]]),
      ff1: W([[345, Y], [345, YF], [405, YF]]), ff2: W([[505, YF], [565, YF], [565, Y - 24]]), fk1: W([[630, Y], [630, YH], [510, YH]], PURPLE, false), fk2: W([[410, YH], [290, YH], [290, Y + 24]], PURPLE, true) },
    merge: {},
  });
  const S = [base()];
  { // S1: parallel
    const s = base(); delete s.boxes.G2; delete s.boxes.G4; delete s.jns.s3; delete s.dots.pa; delete s.wires.w3; delete s.wires.ff1; delete s.wires.ff2;
    s.boxes.PAR = bx(455, Y, 210, 100, "G₂ + G₄", BLUE, 46, BLUE); s.wires.w2 = W([[314, Y], [350, Y]]); s.wires.w4 = W([[560, Y], [695, Y]]); s.merge = { G2: "PAR", G4: "PAR" }; S.push(s);
  }
  { // S2: the pickoff dot slides past G3, the feedback wire follows
    const s = JSON.parse(JSON.stringify(S[1])); s.merge = {}; s.dots.pp = [870, Y]; s.wires.fk1 = W([[870, Y], [870, YH], [510, YH]], PURPLE, false); S.push(s);
  }
  { // S3: the feedback block H1 becomes H1 / G3
    const s = JSON.parse(JSON.stringify(S[2])); s.boxes.H1 = bx(460, YH, 190, 100, ["H₁", "H₁/G₃"], LINE, 50, PURPLE); s.wires.fk1 = W([[870, Y], [870, YH], [555, YH]], PURPLE, false); s.wires.fk2 = W([[365, YH], [290, YH], [290, Y + 24]], PURPLE, true); S.push(s);
  }
  { // S4: series (G2+G4) G3
    const s = JSON.parse(JSON.stringify(S[3])); delete s.boxes.PAR; delete s.boxes.G3; delete s.wires.w4;
    s.boxes.SER = bx(600, Y, 340, 100, "(G₂+G₄)G₃", PURPLE, 46, PURPLE); s.wires.w2 = W([[314, Y], [430, Y]]); s.wires.w5 = W([[770, Y], [950, Y]]); s.merge = { PAR: "SER", G3: "SER" }; S.push(s);
  }
  { // S5: the loop becomes N / (1 + (G2+G4) H1)
    const s = JSON.parse(JSON.stringify(S[4])); delete s.boxes.SER; delete s.boxes.H1; delete s.jns.s2; delete s.dots.pp; delete s.wires.w2; delete s.wires.fk1; delete s.wires.fk2;
    s.boxes.LOOP = bx(600, Y, 420, 140, FR(NUM1, DEN1), RED, 44, RED); s.wires.w1 = W([[220, Y], [390, Y]]); s.wires.w5 = W([[810, Y], [950, Y]]); s.merge = { SER: "LOOP", H1: "LOOP" }; S.push(s);
  }
  { // S6: series with G1: one block
    const s = JSON.parse(JSON.stringify(S[5])); delete s.boxes.G1; delete s.boxes.LOOP; delete s.wires.w1;
    s.boxes.ONE = bx(560, Y, 430, 140, FR(NUM2, DEN1), PURPLE, 44, PURPLE); s.wires.w0 = W([[82, Y], [345, Y]]); s.wires.w5 = W([[775, Y], [950, Y]]); s.merge = { G1: "ONE", LOOP: "ONE" }; S.push(s);
  }
  // ---- drawing of an entity of a state (alpha a, scale sc)
  const labDraw = (lab, size, lc, a, la) => {
    if (typeof lab === "string") txt(lab, 0, 2, size, lc, a * la, { bold: true, noRec: true });
    else if (lab.f) frac(lab.f[0], lab.f[1], 0, 0, size, lc, a * la, true);
  };
  function drawBox(b, a, sc, la, gl, mix) {     // mix: 0..1 crossfade between lab[0] and lab[1] when the label is an array
    box(b.cx, b.cy, b.w, b.h, b.col, a, sc, (aa) => {
      if (Array.isArray(b.lab)) { labDraw(b.lab[0], b.size, b.lc, aa, la * (1 - seg(mix, 0.2, 0.5))); labDraw(b.lab[1], b.size, b.lc, aa, la * seg(mix, 0.55, 0.85)); }
      else labDraw(b.lab, b.size, b.lc, aa, la);
    }, gl);
  }
  const lastLab = (l) => (Array.isArray(l) ? l[l.length - 1] : l), firstLab = (l) => (Array.isArray(l) ? l[0] : l);
  const lerpPts = (p, q, u) => p.map(([x, y], i) => [lerp(x, q[i][0], u), lerp(y, q[i][1], u)]);
  // morph state A -> B with progress u (0..1, linear); K = overall alpha; gl = glows {id: glow}
  function morph(t, A, B, u, K, gl = {}) {
    if (K <= 0.003) return;
    const e = ez(u), same = A === B;
    // wires first (blocks cover them)
    const ids = new Set([...Object.keys(A.wires), ...Object.keys(B.wires)]);
    ids.forEach((id) => {
      const a = A.wires[id], b = B.wires[id];
      if (a && b) wire(a.pts.length === b.pts.length ? lerpPts(a.pts, b.pts, e) : b.pts, 0, K, b.arrow, b.dots ? b.col : 0);
      else if (a) wire(a.pts, 0, K * (1 - seg(u, 0, 0.5)), a.arrow, a.dots ? a.col : 0);
      else wire(b.pts, 0, K * seg(u, 0.5, 1), b.arrow, b.dots ? b.col : 0);
    });
    flow(t);
    const dids = new Set([...Object.keys(A.dots), ...Object.keys(B.dots)]);
    dids.forEach((id) => { const a = A.dots[id], b = B.dots[id]; if (a && b) dot(lerp(a[0], b[0], e), lerp(a[1], b[1], e), 9, LINE, K, 0); else if (a) dot(a[0], a[1], 9, LINE, K * (1 - seg(u, 0, 0.5)), 0); else dot(b[0], b[1], 9, LINE, K * seg(u, 0.5, 1), 0); });
    const jids = new Set([...Object.keys(A.jns), ...Object.keys(B.jns)]);
    jids.forEach((id) => { const a = A.jns[id], b = B.jns[id], j = a || b; junction(j.cx, j.cy, K * (a && b ? 1 : a ? 1 - seg(u, 0, 0.5) : seg(u, 0.5, 1)), j.signs); });
    // blocks: sources slide to the merged block and fade, the new block grows in and its label appears after the sources are gone
    const bids = new Set([...Object.keys(A.boxes), ...Object.keys(B.boxes)]);
    const pop = 1 + 0.07 * Math.sin(Math.PI * clamp(u * 1.4));
    bids.forEach((id) => {
      const a = A.boxes[id], b = B.boxes[id];
      if (a && b) {
        const o = { cx: lerp(a.cx, b.cx, e), cy: lerp(a.cy, b.cy, e), w: lerp(a.w, b.w, e), h: lerp(a.h, b.h, e), col: b.col, size: b.size, lc: b.lc, lab: Array.isArray(b.lab) ? b.lab : b.lab };
        if (!Array.isArray(b.lab) && Array.isArray(a.lab)) o.lab = b.lab;
        const lab2 = Array.isArray(b.lab) ? b.lab : (Array.isArray(a.lab) ? a.lab : b.lab);
        o.lab = lab2; drawBox(o, K, 1, 1, gl[id] || 0, Array.isArray(a.lab) && !Array.isArray(b.lab) ? 1 : (Array.isArray(b.lab) && !Array.isArray(a.lab) ? u : 1));
      } else if (a) {
        const tg = B.boxes[B.merge[id]] || a, o = { ...a, cx: lerp(a.cx, tg.cx, e), cy: lerp(a.cy, tg.cy, e) };
        const al = 1 - ez(seg(u, 0, 0.6)); o.lab = lastLab(a.lab) && Array.isArray(a.lab) ? a.lab[a.lab.length - 1] : a.lab;
        drawBox(o, K * al, 1 - 0.15 * u, al, 0, 1);
      } else {
        const al = ez(seg(u, 0.45, 0.75)); drawBox(b, K * al, pop, seg(u, 0.65, 0.95), gl[id] || 0, 1);
      }
    });
  }
  // ---- sequence: the six moves (u_k = linear progress of morph k)
  const mp = (t, k) => clamp((t - M[k]) / T.MD);
  function stateAt(t) { let s = 0; while (s < 6 && mp(t, s) >= 1) s++; return s; }
  const lit = (t, m) => ez(seg(t, m + 0.55, m + 0.72)) * (1 - ez(seg(t, m + 0.72, m + 1.9)));
  function ring(Bx, t, t0, col) {
    const e = seg(t, t0, t0 + 0.45); if (e <= 0 || e >= 1) return;
    const k = 14 + 190 * ez(e), kv = 14 + 90 * ez(e);
    ctx.save(); ctx.globalAlpha = 0.85 * (1 - e) * (1 - e); ctx.strokeStyle = col; ctx.lineWidth = 9 * (1 - e) + 2; ctx.shadowColor = col; ctx.shadowBlur = 24; rrect(Bx.cx - Bx.w / 2 - k, Bx.cy - Bx.h / 2 - kv, Bx.w + 2 * k, Bx.h + 2 * kv, 36 + 30 * e); ctx.stroke(); ctx.restore();
  }
  // ---- lower panel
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
  const TEQ = ["T = ", { f: [NUM2, DEN1] }];
  function panel(t) {
    const P = GEO.p, cx = 540; let a;
    a = secA(t, "ans");
    if (a > 0.003) {
      const e = seg(t, T.tf, T.tf + 0.4) * (1 - seg(t, DUR - 0.8, DUR - 0.5));
      txt("5 BLOCKS → 1 BLOCK", cx, lerp(P.y + 165, P.y + 58, ez(e)), 64, RED, a, { upright: true, bold: true });
      if (e > 0.003) ex(TEQ, cx, P.y + 218, 50, INK, a * e, 900);
    }
    a = secA(t, "c1");
    if (a > 0.003) {
      txt("MOVE 1 · PARALLEL", cx, P.y + 50, 54, BLUE, a, { upright: true, bold: true });
      txt("feedforward path: same input, outputs add", cx, P.y + 135, 44, INK, a * seg(t, T.par, T.par + 0.3), { upright: true, bold: true });
      ex(["G₂ + G₄"], cx, P.y + 245, 92, BLUE, a * seg(t, T.g24, T.g24 + 0.3));
    }
    a = secA(t, "c2");
    if (a > 0.003) {
      txt("MOVE 2 · PICKOFF POINT", cx, P.y + 50, 54, BLUE, a, { upright: true, bold: true });
      txt("moved past G₃, the signal is G₃ times bigger", cx, P.y + 135, 44, INK, a * seg(t, T.pick, T.pick + 0.3), { upright: true, bold: true });
      ex(["H₁", "  →  ", "H₁ / G₃"], cx, P.y + 245, 84, PURPLE, a * seg(t, T.hov, T.hov + 0.3), 900);
    }
    a = secA(t, "c3");
    if (a > 0.003) {
      txt("MOVE 3 · SERIES", cx, P.y + 50, 54, PURPLE, a, { upright: true, bold: true });
      ex(["(G₂ + G₄) · G₃"], cx, P.y + 205, 78, INK, a * seg(t, T.ser1, T.ser1 + 0.3), 900);
    }
    a = secA(t, "c4");
    if (a > 0.003) {
      txt("MOVE 4 · FEEDBACK LOOP", cx, P.y + 50, 54, RED, a, { upright: true, bold: true });
      ex(["N = (G₂+G₄)G₃ ,  H = H₁/G₃"], cx, P.y + 128, 46, INK, a * seg(t, T.fb, T.fb + 0.3), 900);
      ex([{ f: ["N", "1 + N·H"] }, "    N·H = (G₂+G₄)H₁"], cx, P.y + 238, 50, RED, a * seg(t, T.gh, T.gh + 0.3), 900);
    }
    a = secA(t, "c5");
    if (a > 0.003) {
      txt("MOVE 5 · SERIES", cx, P.y + 50, 54, PURPLE, a, { upright: true, bold: true });
      ex(["G₁ · ", { f: [NUM1, DEN1] }], cx, P.y + 205, 54, INK, a * seg(t, T.ser2, T.ser2 + 0.3), 900);
    }
  }
  // ---- the hook: 0 = the full diagram, 1 = one block T. Contraction 0.26 s ending on the word ONE, hold, quick rewind.
  const hook = (t) => { const up = Math.pow(clamp((t - T.h0) / 0.26), 2.2), r = clamp((t - T.HR0) / (T.HR1 - T.HR0)); return up * (1 - (1 - Math.pow(1 - r, 3))); };
  const TTB = bx(530, Y, 340, 140, "T = C/R", RED, 66, RED);
  function tblock(t, a, gl, pop) {
    if (a <= 0.003) return;
    box(TTB.cx, TTB.cy, TTB.w, TTB.h, RED, a, pop, () => {}, gl);
    wire([[82, Y], [950, Y]], 0, 0, false, 0); WIRES.push([[[82, Y], [950, Y]], RED, a, (px) => (px > TTB.cx - TTB.w / 2 - 20 && px < TTB.cx + TTB.w / 2 + 20 ? 0 : 1)]); flow(t);
    ctx.save(); ctx.translate(TTB.cx, Y); ctx.scale(pop, pop); txt("T = C/R", 0, 2, 66, RED, a, { bold: true, noRec: true }); ctx.restore();
  }
  function diagram(t) {
    window.__t = t;
    const tf = seg(t, DUR - 0.8, DUR - 0.5), ff = seg(t, DUR - 0.5, DUR - 0.15);
    const hw = (t0, t1) => win(t, t0, t1, 0.3);
    hl(385, 400, 235, 300, BLUE, hw(T.par - 0.1, M[0] + 0.35) * (1 - tf));
    hl(605, 590, 290, 120, BLUE, hw(T.pick - 0.1, M[1] + 0.35) * (1 - tf));
    hl(380, 820, 200, 120, BLUE, hw(T.hov - 0.1, M[2] + 0.35) * (1 - tf));
    hl(345, 585, 480, 130, PURPLE, hw(T.ser1 - 0.1, M[3] + 0.35) * (1 - tf));
    hl(262, 585, 560, 370, RED, hw(T.fb - 0.1, M[4] + 0.35) * (1 - tf));
    hl(125, 570, 700, 160, PURPLE, hw(T.ser2 - 0.1, M[5] + 0.35) * (1 - tf));
    const hk = hook(t);
    ring(TTB, t, T.snap, RED); ring(TTB, t, T.snap + 0.06, PURPLE);
    [["PAR", 0, BLUE], ["H1", 2, BLUE], ["SER", 3, PURPLE], ["LOOP", 4, RED], ["ONE", 5, PURPLE]].forEach(([id, k, col]) => { const tg = S[k + 1].boxes[id]; if (tg && k !== 2) ring(tg, t, M[k] + 0.7, col); });
    if (hk > 0.003) {
      const sc = 1 - 0.58 * hk;
      ctx.save(); ctx.translate(TTB.cx, Y); ctx.scale(sc, sc); ctx.translate(-TTB.cx, -Y); morph(t, S[0], S[0], 0, 1 - hk); ctx.restore();
      const hold = t < T.HR0 ? 0.35 + 0.65 * (1 - ez(seg(t, T.snap, T.snap + 0.7))) : 0.35;
      tblock(t, hk, hold * hk, 1 + 0.16 * Math.sin(Math.PI * clamp((t - T.snap) / 0.4)));
    } else {
      const s = stateAt(t), u = s < 6 ? mp(t, s) : 0, A = S[s], B = S[Math.min(6, s + 1)];
      const gl = { PAR: lit(t, M[0]), SER: lit(t, M[3]), LOOP: lit(t, M[4]), ONE: lit(t, M[5]), H1: lit(t, M[2]) };
      morph(t, A, s < 6 ? B : A, u, 1 - tf, gl);
    }
    morph(t, S[0], S[0], 0, ff);
    txt("R", 62, Y, 58, INK, 1, B); txt("C", 985, Y, 58, INK, 1, B);
    const r = seg(t, T.HR0, T.HR1 + 0.1);
    if (r > 0 && r < 1) { const x0 = 1100 - 1250 * ez(r); ctx.save(); rrect(GEO.d.x, GEO.d.y, GEO.d.w, GEO.d.h, 44); ctx.clip(); const gr = ctx.createLinearGradient(x0 - 200, 0, x0 + 200, 0); gr.addColorStop(0, "rgba(255,255,255,0)"); gr.addColorStop(0.5, "rgba(176,38,255,.28)"); gr.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = gr; ctx.fillRect(GEO.d.x, GEO.d.y, GEO.d.w, GEO.d.h); ctx.restore(); }
  }
  // ---- captions (same pill as the other reels)
  const KEY = { "parallel": BLUE, "paths": BLUE, "add:": BLUE, "G2": BLUE, "G4.": BLUE, "pickoff": PURPLE, "H1": PURPLE, "series": PURPLE, "multiply.": PURPLE, "again.": PURPLE, "feedback": RED, "loop": RED, "ONE": RED, "block.": RED };
  const CS = 48, PADX = 44;
  function captions(t) {
    let k = -1; for (let j = 0; j < CAPS.length; j++) if (t >= CAPS[j][1] && t < (j + 1 < CAPS.length && CAPS[j + 1][1] - CAPS[j][2] < 0.6 ? CAPS[j + 1][1] : CAPS[j][2] + 0.04)) k = j;
    if (k < 0) return;
    const [s, a, b] = CAPS[k], nextGap = k + 1 < CAPS.length ? CAPS[k + 1][1] - b : 9;
    const pillIn = (a <= 0 || (k > 0 && a - CAPS[k - 1][2] < 0.6)) ? 1 : seg(t, a, a + 0.12), pillOut = nextGap < 0.6 ? 1 : 1 - seg(t, b - 0.04, b + 0.04);
    const pa = pillIn * pillOut, ta = (a <= 0 ? 1 : seg(t, a, a + 0.1)) * (nextGap < 0.6 ? 1 : pillOut), dy = 8 * (1 - ez(clamp((t - a) / 0.18)));
    const cx = CAP.x + CAP.w / 2, cy = CAP.y + CAP.h / 2;
    ctx.save(); ctx.globalAlpha = pa * 0.9; ctx.fillStyle = "rgba(255,255,255,.94)"; ctx.shadowColor = "rgba(20,33,61,.12)"; ctx.shadowBlur = 18; rrect(CAP.x, CAP.y, CAP.w, CAP.h, 36); ctx.fill(); ctx.restore();
    ctx.save(); ctx.globalAlpha = pa * 0.55; ctx.strokeStyle = RED; ctx.lineWidth = 3; rrect(CAP.x, CAP.y, CAP.w, CAP.h, 36); ctx.stroke(); ctx.restore();
    const words = s.split(" "); let size = CS, W;
    for (;;) { const sp = tw(" ", size, B); W = words.reduce((w, x) => w + tw(x, size, B), 0) + sp * (words.length - 1); if (W <= CAP.w - 2 * PADX || size <= 34) break; size -= 2; }
    const sp = tw(" ", size, B); let x = cx - W / 2;
    words.forEach((wd) => { const col = KEY[wd] || KEY[wd.toLowerCase()] || INK; txt(wd, x, cy + 2 + dy, size, col, ta, { bold: true, align: "left" }); x += tw(wd, size, B) + sp; });
  }
  // soft glass sweep over both panels (keeps the long explanation alive); its period divides DUR
  function sweep(t) {
    const per = DUR / Math.round(DUR / 1.75), x = -300 + 1700 * ((t % per) / per);
    [GEO.d, GEO.p].forEach((z) => {
      ctx.save(); rrect(z.x, z.y, z.w, z.h, 44); ctx.clip();
      const g = ctx.createLinearGradient(x - 150, 0, x + 150, 0); g.addColorStop(0, "rgba(255,255,255,0)"); g.addColorStop(0.5, "rgba(255,255,255,.5)"); g.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = g; ctx.fillRect(z.x, z.y, z.w, z.h); ctx.restore();
    });
  }
  V.run((t) => { if (t >= DUR) t -= DUR; KT = 1 - seg(t, DUR - 0.06, DUR); diagram(t); panel(t); sweep(t); captions(t); });
})();
