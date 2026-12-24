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
  const Y = 640;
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
  
  const W = (pts, col = RED, arrow = true, dots = true) => ({ pts, col, arrow, dots });
  const base = () => ({
    boxes: { G1: bx(250, Y, BW, BH, "G₁"), G2: bx(465, Y, BW, BH, "G₂"), G3: bx(730, 470, BW, BH, "G₃"), G4: bx(730, 810, BW, BH, "G₄"), H1: bx(330, 900, BW, BH, "H₁", LINE, 54, PURPLE), H2: bx(640, 330, BW, BH, "H₂", LINE, 54, PURPLE) },
    jns: { s1: jn(140, Y, [["+", -30, -38], ["−", 32, 46]]), s2: jn(360, Y, [["+", -30, -38], ["−", 32, -46]]), sp: jn(845, Y, [["+", 30, -40], ["+", 30, 50]]) },
    dots: { x: [560, Y], sd: [610, Y], ct: [905, Y] },
    wires: { w0: W([[82, Y], [116, Y]]), w1: W([[164, Y], [200, Y]]), w2: W([[300, Y], [336, Y]]), w3: W([[384, Y], [415, Y]]), w4: W([[515, Y], [610, Y]]),
      g3a: W([[610, Y], [610, 470], [680, 470]]), g4a: W([[610, Y], [610, 810], [680, 810]]), g3b: W([[780, 470], [845, 470], [845, Y - 24]]), g4b: W([[780, 810], [845, 810], [845, Y + 24]]), w5: W([[869, Y], [950, Y]]),
      fk1: W([[560, Y], [560, 900], [380, 900]], PURPLE, false), fk1b: W([[280, 900], [140, 900], [140, Y + 24]], PURPLE, true),
      fk2: W([[905, Y], [905, 330], [690, 330]], PURPLE, false), fk2b: W([[590, 330], [360, 330], [360, Y - 24]], PURPLE, true) },
    merge: {},
  });
  const S = [base()];
  const cl = (o) => JSON.parse(JSON.stringify(o));
  const IN_NUM = "G₂(G₃+G₄)", IN_DEN = "1 + G₂(G₃+G₄)H₂", B_NUM = "G₁G₂(G₃+G₄)", F_DEN = "1 + G₁G₂H₁ + G₂(G₃+G₄)H₂";
  { // S1 (move 1): G3 || G4 = one block
    const s = cl(S[0]); delete s.boxes.G3; delete s.boxes.G4; delete s.jns.sp; delete s.dots.sd; ["g3a", "g4a", "g3b", "g4b"].forEach((k) => delete s.wires[k]);
    s.boxes.GP = bx(730, Y, 210, 100, "G₃ + G₄", BLUE, 46, BLUE); s.wires.w4 = W([[515, Y], [625, Y]]); s.wires.w5 = W([[835, Y], [950, Y]]); s.merge = { G3: "GP", G4: "GP" }; S.push(s);
  }
  { // S2 (move 2): the takeoff slides past G_p; the feedback wire follows
    const s = cl(S[1]); s.merge = {}; s.dots.x = [905, Y]; s.wires.fk1 = W([[905, Y], [905, 900], [380, 900]], PURPLE, false); S.push(s);
  }
  { // S3: the feedback block becomes H1 / G_p
    const s = cl(S[2]); s.boxes.H1 = bx(480, 900, 210, 130, ["H₁", FR("H₁", "G₃+G₄")], LINE, 44, PURPLE); s.wires.fk1 = W([[905, Y], [905, 900], [585, 900]], PURPLE, false); s.wires.fk1b = W([[375, 900], [140, 900], [140, Y + 24]], PURPLE, true); S.push(s);
  }
  { // S4 (move 3): the inner loop around G2 and G_p
    const s = cl(S[3]); delete s.boxes.G2; delete s.boxes.GP; delete s.boxes.H2; delete s.jns.s2; delete s.dots.ct; ["w3", "w4", "fk2", "fk2b"].forEach((k) => delete s.wires[k]);
    s.boxes.IN = bx(620, Y, 480, 140, FR(IN_NUM, IN_DEN), RED, 44, RED); s.wires.w2 = W([[300, Y], [380, Y]]); s.wires.w5 = W([[860, Y], [950, Y]]); s.merge = { G2: "IN", GP: "IN", H2: "IN" }; S.push(s);
  }
  { // S5 (move 4): series with G1
    const s = cl(S[4]); delete s.boxes.G1; delete s.boxes.IN; delete s.wires.w2;
    s.boxes.BX = bx(520, Y, 480, 140, FR(B_NUM, IN_DEN), PURPLE, 44, PURPLE); s.wires.w1 = W([[164, Y], [280, Y]]); s.wires.w5 = W([[760, Y], [950, Y]]); s.merge = { G1: "BX", IN: "BX" }; S.push(s);
  }
  { // S6 (move 5): the outer loop with H1 / G_p: one block
    const s = cl(S[5]); delete s.boxes.BX; delete s.boxes.H1; delete s.jns.s1; delete s.dots.x; delete s.wires.w1; delete s.wires.fk1; delete s.wires.fk1b;
    s.boxes.ONE = bx(545, Y, 690, 140, FR(B_NUM, F_DEN), PURPLE, 44, PURPLE); s.wires.w0 = W([[82, Y], [200, Y]]); s.wires.w5 = W([[890, Y], [950, Y]]); s.merge = { BX: "ONE", H1: "ONE" }; S.push(s);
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
    const dids = new Set([...Object.keys(A.dots), ...Object.keys(B.dots)]);
    dids.forEach((id) => { const a = A.dots[id], b = B.dots[id]; if (a && b) dot(lerp(a[0], b[0], e), lerp(a[1], b[1], e), 9, LINE, K, 0); else if (a) dot(a[0], a[1], 9, LINE, K * (1 - seg(u, 0, 0.5)), 0); else dot(b[0], b[1], 9, LINE, K * seg(u, 0.5, 1), 0); });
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
  const TEQ = ["T = ", { f: [B_NUM, F_DEN] }];
  function panel(t) {
    const P = GEO.p, cx = 540; let a;
    a = secA(t, "ans");
    if (a > 0.003) txt("6 BLOCKS → 1 BLOCK", cx, P.y + 165, 64, RED, a, { upright: true, bold: true });
    a = secA(t, "c1");
    if (a > 0.003) {
      txt("MOVE 1 · PARALLEL", cx, P.y + 50, 54, BLUE, a, { upright: true, bold: true });
      txt("same input, outputs add", cx, P.y + 135, 50, INK, a * seg(t, T.par, T.par + 0.3), { upright: true, bold: true });
      ex(["G₃ + G₄"], cx, P.y + 245, 92, BLUE, a * seg(t, T.par + 0.6, T.par + 0.9));
    }
    a = secA(t, "c2");
    if (a > 0.003) {
      txt("MOVE 2 · TAKEOFF POINT", cx, P.y + 50, 54, BLUE, a, { upright: true, bold: true });
      ex(["after the block, the tap sees (G₃+G₄)·x"], cx, P.y + 128, 48, INK, a * seg(t, T.pick + 0.4, T.pick + 0.7), 940);
      ex(["H₁", "   →   ", { f: ["H₁", "G₃ + G₄"] }], cx, P.y + 245, 54, PURPLE, a * seg(t, T.hov, T.hov + 0.3), 940);
    }
    a = secA(t, "c3");
    if (a > 0.003) {
      txt("MOVE 3 · INNER LOOP", cx, P.y + 50, 54, RED, a, { upright: true, bold: true });
      ex(["G = G₂(G₃+G₄) ,   H = H₂"], cx, P.y + 125, 50, INK, a * seg(t, T.inner, T.inner + 0.3), 940);
      ex([{ f: ["G", "1 + GH"] }, "  =  ", { f: [IN_NUM, IN_DEN] }], cx, P.y + 250, 50, RED, a * seg(t, T.inner + 1.4, T.inner + 1.7), 960);
    }
    a = secA(t, "c4");
    if (a > 0.003) {
      txt("MOVE 4 · SERIES", cx, P.y + 50, 54, PURPLE, a, { upright: true, bold: true });
      ex(["G₁  ·  ", { f: [IN_NUM, IN_DEN] }], cx, P.y + 205, 54, INK, a * seg(t, T.ser, T.ser + 0.3), 940);
    }
    a = secA(t, "c5");
    if (a > 0.003) {
      txt("MOVE 5 · OUTER LOOP", cx, P.y + 50, 54, RED, a, { upright: true, bold: true });
      ex(["G = G₁G₂(G₃+G₄)/(…) ,   H = H₁ / (G₃+G₄)"], cx, P.y + 125, 44, INK, a * seg(t, T.outer, T.outer + 0.3), 960);
      ex([{ f: ["G", "1 + G·H"] }, "  =  ", { f: [B_NUM, F_DEN] }], cx, P.y + 250, 48, RED, a * seg(t, T.outer + 1.6, T.outer + 1.9), 960);
    }
    a = secA(t, "fin");
    if (a > 0.003) {
      const e = seg(t, T.tf, T.tf + 0.4) * (1 - seg(t, DUR - 0.8, DUR - 0.5));
      txt("6 BLOCKS → 1 BLOCK", cx, lerp(P.y + 165, P.y + 48, ez(seg(t, T.five - 0.15, T.five + 0.25))), 64, RED, a, { upright: true, bold: true });
      txt("5 MOVES", cx, P.y + 135, 52, PURPLE, a * seg(t, T.five, T.five + 0.25) * (1 - seg(t, T.tf - 0.15, T.tf + 0.1)), { upright: true, bold: true });
      if (e > 0.003) ex(TEQ, cx, P.y + 225, 52, INK, a * e, 960);
    }
  }
  // ---- the hook: 0 = the full diagram, 1 = one block T. Contraction 0.26 s ending on the word ONE, hold, quick rewind.
  const hook = (t) => { const up = Math.pow(clamp((t - T.h0) / (T.snap - T.h0)), 2.4), r = clamp((t - T.HR0) / (T.HR1 - T.HR0)); return up * (1 - (1 - Math.pow(1 - r, 3))); };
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
    hl(595, 420, 290, 450, BLUE, hw(T.par - 0.1, M[0] + 0.35) * (1 - tf));
    hl(530, 570, 430, 140, BLUE, hw(T.pick - 0.1, M[1] + 0.35) * (1 - tf));
    hl(380, 815, 130, 170, PURPLE, 0);
    hl(335, 285, 625, 430, RED, hw(T.inner - 0.1, M[3] + 0.35) * (1 - tf));
    hl(195, 575, 680, 130, PURPLE, hw(T.ser - 0.1, M[4] + 0.35) * (1 - tf));
    hl(105, 575, 870, 410, RED, hw(T.outer - 0.1, M[5] + 0.35) * (1 - tf));
    const hk = hook(t);
    ring(TTB, t, T.snap, RED); ring(TTB, t, T.snap + 0.06, PURPLE);
    [["GP", 0, BLUE], ["IN", 3, RED], ["BX", 4, PURPLE], ["ONE", 5, PURPLE]].forEach(([id, k, col]) => { const tg = S[k + 1].boxes[id]; if (tg) ring(tg, t, M[k] + 0.7, col); });
    if (hk > 0.003) {
      const sc = 1 - 0.58 * hk;
      ctx.save(); ctx.translate(TTB.cx, Y); ctx.scale(sc, sc); ctx.translate(-TTB.cx, -Y); morph(t, S[0], S[0], 0, 1 - hk); ctx.restore();
      const hold = t < T.HR0 ? 0.35 + 0.65 * (1 - ez(seg(t, T.snap, T.snap + 0.7))) : 0.35;
      tblock(t, hk, hold * hk, 1 + 0.16 * Math.sin(Math.PI * clamp((t - T.snap) / 0.4)));
    } else {
      const s = stateAt(t), u = s < 6 ? mp(t, s) : 0, A = S[s], B = S[Math.min(6, s + 1)];
      const gl = { GP: lit(t, M[0]), H1: lit(t, M[2]), IN: lit(t, M[3]), BX: lit(t, M[4]), ONE: lit(t, M[5]) };
      morph(t, A, s < 6 ? B : A, u, 1 - tf, gl);
    }
    morph(t, S[0], S[0], 0, ff);
    txt("R", 62, Y, 58, INK, 1, B); txt("C", 985, Y, 58, INK, 1, B);
    const r = seg(t, T.HR0, T.HR1 + 0.1);
    if (r > 0 && r < 1) { const x0 = 1100 - 1250 * ez(r); ctx.save(); rrect(GEO.d.x, GEO.d.y, GEO.d.w, GEO.d.h, 44); ctx.clip(); const gr = ctx.createLinearGradient(x0 - 200, 0, x0 + 200, 0); gr.addColorStop(0, "rgba(255,255,255,0)"); gr.addColorStop(0.5, "rgba(176,38,255,.28)"); gr.addColorStop(1, "rgba(255,255,255,0)"); ctx.fillStyle = gr; ctx.fillRect(GEO.d.x, GEO.d.y, GEO.d.w, GEO.d.h); ctx.restore(); }
  }
  // ---- captions (same pill as the other reels)
  const KEY = { "parallel": BLUE, "paths": BLUE, "add:": BLUE, "G2": BLUE, "G4.": BLUE, "loop": RED, "closes": RED, "takeoff": BLUE, "H1": PURPLE, "G1.": PURPLE, "Six": PURPLE, "Five": PURPLE, "series": PURPLE, "multiply.": PURPLE, "again.": PURPLE, "feedback": RED, "loop": RED, "ONE": RED, "block.": RED };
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
    for (;;) { const sp = tw(" ", size, B); W = words.reduce((w, x) => w + tw(x, size, B), 0) + sp * (words.length - 1); if (W <= CAP.w - 2 * PADX || size <= 44) break; size -= 2; }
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
