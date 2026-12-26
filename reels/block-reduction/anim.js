// BLOCK DIAGRAM REDUCTION: six blocks, two loops, four moves. Every move highlights the part it reduces (colour = the rule: blue parallel,
// red feedback, purple series), then the parts slide together and become one block; the lower panel shows the rule and the result.
(function () {
  const { T, SEC, GEO, CAP, CAPS } = window.__CFG;
  const V = CV({ title: "BLOCK DIAGRAM REDUCTION", sub: "", titleSize: 54, titleY: 285, banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1440, sheen: [T.u1, T.u2, T.u3, T.u4, T.rec] });
  const { RED, BLUE, PURPLE, BT, clamp, ez, seg, lerp, txt, tw, dot, ctx, rrect } = V;
  const DUR = V.DUR;
  const INK = "rgba(20,33,61,.9)", INKF = "rgba(20,33,61,.72)", LINE = "#14213D";
  const win = (t, a, b, e = 0.25) => seg(t, a, a + e) * (1 - seg(t, b, b + e));
  // ---- geometry (canvas coordinates; the diagram panel is x 60-1020, y 320-800)
  const Y = 520, Y3 = 450, Y4 = 585, YH1 = 650, YH2 = 730;
  const X = { R: 92, s1: 158, G1: 248, s2: 352, G2: 442, P: 512, S: 562, G34: 655, s3: 752, Q: 812, C: 945 };
  const INN = { x: 440, w: 240, h: 112 }, PAR = { x: 672, w: 180, h: 112 }, BIG = { x: 490, w: 380, h: 112 }, TT = { x: 545, w: 260, h: 100 };
  const BW = 84, BH = 64;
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
  const WIRES = [];      // [pts, colour, alpha] of the frame (the signal dots ride on them)
  function wire(pts, col, a, arrow, dots) {
    if (a <= 0.003) return;
    ctx.save(); ctx.globalAlpha = a * 0.9; ctx.strokeStyle = LINE; ctx.lineWidth = 4.5; ctx.lineJoin = "round"; ctx.lineCap = "round";
    ctx.beginPath(); pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke();
    if (arrow) { const [x1, y1] = pts[pts.length - 2], [x2, y2] = pts[pts.length - 1], an = Math.atan2(y2 - y1, x2 - x1); ctx.fillStyle = LINE; ctx.beginPath(); ctx.moveTo(x2, y2); ctx.lineTo(x2 - 15 * Math.cos(an - 0.45), y2 - 15 * Math.sin(an - 0.45)); ctx.lineTo(x2 - 15 * Math.cos(an + 0.45), y2 - 15 * Math.sin(an + 0.45)); ctx.closePath(); ctx.fill(); }
    ctx.restore();
    if (dots) WIRES.push([pts, dots, a]);
  }
  function flow(t) {            // signal dots: 120 px apart, 180 px/s (48 spacings in the loop, so the seam closes)
    WIRES.forEach(([pts, col, a]) => {
      const seglen = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1])), L = seglen.reduce((s, v) => s + v, 0);
      for (let d = (t * 180) % 90; d < L; d += 90) {
        let r = d, k = 0; while (k < seglen.length - 1 && r > seglen[k]) { r -= seglen[k]; k++; }
        const f = r / seglen[k], x = lerp(pts[k][0], pts[k + 1][0], f), y = lerp(pts[k][1], pts[k + 1][1], f), edge = Math.min(1, Math.min(d, L - d) / 14);
        dot(x, y, 8, col, a * 0.95 * edge, 12);
      }
    });
    WIRES.length = 0;
  }
  function box(cx, cy, w, h, col, a, sc, draw) {
    if (a <= 0.003) return;
    ctx.save(); ctx.translate(cx, cy); ctx.scale(sc, sc);
    ctx.globalAlpha = a; ctx.fillStyle = "rgba(255,255,255,.93)"; ctx.strokeStyle = col; ctx.lineWidth = 4.5; ctx.shadowColor = "rgba(20,33,61,.22)"; ctx.shadowBlur = 16;
    rrect(-w / 2, -h / 2, w, h, 20); ctx.fill(); ctx.shadowBlur = 0; ctx.stroke(); ctx.restore();
    ctx.save(); ctx.translate(cx, cy); ctx.scale(sc, sc); draw(a); ctx.restore();
  }
  const lab = (s, col = INK, size = 46) => (a) => txt(s, 0, 2, size, col, a, { bold: true, noRec: true });
  function junction(cx, cy, a, signs) {
    if (a <= 0.003) return;
    ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = "rgba(255,255,255,.93)"; ctx.strokeStyle = LINE; ctx.lineWidth = 4.5; ctx.beginPath(); ctx.arc(cx, cy, 22, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
    ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(cx - 12, cy); ctx.lineTo(cx + 12, cy); ctx.moveTo(cx, cy - 12); ctx.lineTo(cx, cy + 12); ctx.stroke(); ctx.restore();   // a "+" inside: a summing junction
    signs.forEach(([s, dx, dy, col]) => txt(s, cx + dx, cy + dy, 36, col, a, { upright: true, bold: true, noRec: true }));
  }
  // the dashed highlight around the part that is about to be reduced
  function hl(x, y, w, h, col, a) {
    if (a <= 0.003) return;
    ctx.save(); ctx.globalAlpha = a * 0.1; ctx.fillStyle = col; rrect(x, y, w, h, 26); ctx.fill(); ctx.restore();
    ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = col; ctx.lineWidth = 5; ctx.setLineDash([16, 11]); ctx.lineDashOffset = -(window.__t || 0) * 54; ctx.shadowColor = col; ctx.shadowBlur = 10; rrect(x, y, w, h, 26); ctx.stroke(); ctx.restore();
  }
  // ================= the diagram in a state: u = progress of the four moves (0..1 each, eased); A = overall alpha
  function dia(t, u, A) {
    if (A <= 0.003) return;
    const [u1, u2, u3, u4] = u;
    const oPar = (1 - u1) * A, par = u1 * (1 - u3) * A, oInn = (1 - u2) * A, inn = u2 * (1 - u3) * A, g1 = (1 - u3) * A, big = u3 * (1 - u4) * A, s1 = (1 - u4) * A, tt = u4 * A;
    const MAIN = RED, FB = PURPLE;
    // --- wires (drawn first; the blocks cover them)
    wire([[116, Y], [136, Y]], 0, s1, true, MAIN);
    wire([[180, Y], [206, Y]], 0, g1, true, MAIN);
    wire([[180, Y], [300, Y]], 0, big, true, MAIN);
    wire([[290, Y], [330, Y]], 0, oInn, true, MAIN);
    wire([[290, Y], [320, Y]], 0, inn, true, MAIN);
    wire([[374, Y], [400, Y]], 0, oInn, true, MAIN);
    wire([[484, Y], [562, Y]], 0, oPar, false, MAIN);
    wire([[484, Y], [582, Y]], 0, u1 * oInn, true, MAIN);
    wire([[560, Y], [582, Y]], 0, inn, true, MAIN);
    wire([[562, Y], [562, Y3], [613, Y3]], 0, oPar, true, MAIN);
    wire([[562, Y], [562, Y4], [613, Y4]], 0, oPar, true, MAIN);
    wire([[697, Y3], [752, Y3], [752, Y - 22]], 0, oPar, true, MAIN);
    wire([[697, Y4], [752, Y4], [752, Y + 22]], 0, oPar, true, MAIN);
    wire([[774, Y], [812, Y]], 0, oPar, false, MAIN);
    wire([[762, Y], [812, Y]], 0, par, false, MAIN);
    wire([[680, Y], [812, Y]], 0, big, false, MAIN);
    wire([[812, Y], [905, Y]], 0, s1, true, MAIN);
    wire([[675, Y], [905, Y]], 0, tt, true, MAIN);
    wire([[116, Y], [415, Y]], 0, tt, true, MAIN);
    // feedback loops (negative): H1 round G2, H2 round everything
    wire([[512, Y], [512, YH1], [494, YH1]], 0, oInn, false, FB);
    wire([[410, YH1], [352, YH1], [352, Y + 22]], 0, oInn, true, FB);
    wire([[812, Y], [812, YH2], [529, YH2]], 0, s1, false, FB);
    wire([[445, YH2], [158, YH2], [158, Y + 22]], 0, s1, true, FB);
    flow(t);
    dot(X.P, Y, 8, LINE, oInn, 0); dot(X.S, Y, 8, LINE, oPar, 0); dot(X.Q, Y, 8, LINE, s1, 0);
    // loop glow while the voice says "two loops"
    const lg = win(t, T.loops, T.one - 0.1, 0.2) * A;
    if (lg > 0.003) { [[[512, Y], [512, YH1], [352, YH1], [352, Y + 22]], [[812, Y], [812, YH2], [158, YH2], [158, Y + 22]]].forEach((p) => { ctx.save(); ctx.globalAlpha = lg * 0.8; ctx.strokeStyle = PURPLE; ctx.lineWidth = 9; ctx.lineJoin = "round"; ctx.shadowColor = PURPLE; ctx.shadowBlur = 20; ctx.beginPath(); p.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke(); ctx.restore(); }); }
    // --- junctions
    junction(X.s1, Y, s1, [["+", -22, -40, INK], ["−", 28, 40, INK]]);
    junction(X.s2, Y, oInn, [["+", -22, -40, INK], ["−", 28, 40, INK]]);
    junction(X.s3, Y, oPar, [["+", 26, -34, INK], ["+", 26, 42, INK]]);
    // --- blocks; the parts that merge slide toward their new block while they fade
    const pop = (u) => 1 + 0.07 * Math.sin(Math.PI * clamp(u * 1.4));
    const sl = (a, b, u) => lerp(a, b, ez(u));
    box(sl(655, 672, u1), sl(Y3, Y, u1), BW, BH, LINE, oPar, 1 - 0.15 * u1, lab("G₃"));
    box(sl(655, 672, u1), sl(Y4, Y, u1), BW, BH, LINE, oPar, 1 - 0.15 * u1, lab("G₄"));
    box(sl(442, 440, u2), Y, BW, BH, LINE, oInn, 1 - 0.15 * u2, lab("G₂"));
    box(sl(452, 440, u2), sl(YH1, Y, u2), BW, BH, LINE, oInn, 1 - 0.15 * u2, lab("H₁", PURPLE));
    box(sl(248, 490, u3), Y, BW, BH, LINE, g1, 1 - 0.15 * u3, lab("G₁"));
    box(sl(487, 545, u4), sl(YH2, Y, u4), BW, BH, LINE, s1, 1 - 0.15 * u4, lab("H₂", PURPLE));
    // merged blocks (drawn with their content)
    box(sl(PAR.x, BIG.x, u3), Y, PAR.w, PAR.h, BLUE, par, pop(u1) * (1 - 0.15 * u3), (a) => txt("G₃ + G₄", 0, 2, 44, BLUE, a, { bold: true, noRec: true }));
    box(sl(INN.x, BIG.x, u3), Y, INN.w, INN.h, RED, inn, pop(u2) * (1 - 0.15 * u3), (a) => frac("G₂", "1 + G₂H₁", 0, 0, 42, RED, a, true));
    box(sl(BIG.x, TT.x, u4), Y, BIG.w, BIG.h, PURPLE, big, pop(u3) * (1 - 0.15 * u4), (a) => frac("G₁G₂(G₃+G₄)", "1 + G₂H₁", 0, 0, 42, PURPLE, a, true));
    box(TT.x, Y, TT.w, TT.h, RED, tt, pop(u4), (a) => txt("T = C/R", 0, 2, 52, RED, a, { bold: true, noRec: true }));
    // input / output labels
    txt("R", X.R, Y, 54, INK, A, B); txt("C", X.C, Y, 54, INK, A, B);
    // H and the G labels of the loops sit inside their blocks; signs above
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
  const NUM = "G₁G₂(G₃+G₄)", DEN = "1 + G₂H₁ + G₁G₂(G₃+G₄)H₂", GG = "G₁G₂(G₃+G₄)";
  function panel(t) {
    const P = GEO.p, cx = 540; let a;
    a = secA(t, "ans");
    if (a > 0.003) {
      txt("6 BLOCKS → 1 BLOCK", cx, P.y + 62, 54, RED, a, { upright: true, bold: true });
      ex(["T = ", { f: [NUM, DEN] }], cx, P.y + 215, 50, INK, a);
      const out = 1 - seg(t, DUR - 0.8, DUR - 0.5);
      [[T.padd, "PARALLEL +", BLUE, 215], [T.smul, "SERIES ×", PURPLE, 540], [T.fdiv, "FEEDBACK ÷", RED, 865]].forEach(([ts, s, col, x]) => {
        const ca = seg(t, ts - 0.05, ts + 0.3) * a * out; if (ca <= 0.003) return;
        ctx.save(); ctx.globalAlpha = ca; ctx.fillStyle = "rgba(255,255,255,.92)"; ctx.strokeStyle = col; ctx.lineWidth = 4; rrect(x - 140, P.y + 345, 280, 72, 36); ctx.fill(); ctx.stroke(); ctx.restore();
        txt(s, x, P.y + 383, 34, col, ca, { upright: true, bold: true });
      });
    }
    a = secA(t, "c1");
    if (a > 0.003) {
      txt("MOVE 1 · PARALLEL", cx, P.y + 62, 54, BLUE, a, { upright: true, bold: true });
      txt("same input, outputs add", cx, P.y + 170, 46, INK, a * seg(t, T.par, T.par + 0.3), { upright: true, bold: true });
      ex(["G₃ + G₄"], cx, P.y + 320, 100, BLUE, a * seg(t, T.g34, T.g34 + 0.3));
    }
    a = secA(t, "c2");
    if (a > 0.003) {
      txt("MOVE 2 · FEEDBACK LOOP", cx, P.y + 62, 54, RED, a, { upright: true, bold: true });
      ex([{ f: ["G", "1 + GH"] }], cx, P.y + 175, 54, INK, a * seg(t, T.rule, T.rule + 0.3));
      txt("↓", cx, P.y + 268, 48, RED, a * seg(t, T.g2h1 - 0.1, T.g2h1 + 0.3), { upright: true, bold: true });
      ex([{ f: ["G₂", "1 + G₂H₁"] }], cx, P.y + 365, 54, RED, a * seg(t, T.g2h1, T.g2h1 + 0.3));
    }
    a = secA(t, "c3");
    if (a > 0.003) {
      txt("MOVE 3 · SERIES", cx, P.y + 62, 54, PURPLE, a, { upright: true, bold: true });
      ex(["G₁ · ", { f: ["G₂", "1 + G₂H₁"] }, " · (G₃ + G₄)"], cx, P.y + 185, 50, INK, a * seg(t, T.ser, T.ser + 0.3));
      txt("↓", cx, P.y + 285, 48, PURPLE, a * seg(t, T.u3, T.u3 + 0.3), { upright: true, bold: true });
      ex([{ f: [GG, "1 + G₂H₁"] }], cx, P.y + 375, 52, PURPLE, a * seg(t, T.u3 + 0.2, T.u3 + 0.5));
    }
    a = secA(t, "c4");
    if (a > 0.003) {
      txt("MOVE 4 · OUTER LOOP", cx, P.y + 62, 54, RED, a, { upright: true, bold: true });
      ex(["T = ", { f: ["G", "1 + G H₂"] }], cx, P.y + 185, 54, RED, a * seg(t, T.outer, T.outer + 0.3));
      ex(["G = ", { f: [GG, "1 + G₂H₁"] }], cx, P.y + 365, 50, INK, a * seg(t, T.h2, T.h2 + 0.3));
    }
    // the answer pulses when the voice says "become one"
    const pz = win(t, T.one, T.one + 0.6, 0.12) * secA(t, "ans");
    if (pz > 0.003) { ctx.save(); ctx.globalAlpha = 0.7 * pz; ctx.strokeStyle = RED; ctx.lineWidth = 8; ctx.shadowColor = RED; ctx.shadowBlur = 22; rrect(P.x + 6, P.y + 6, P.w - 12, P.h - 12, 38); ctx.stroke(); ctx.restore(); }
  }
  // ---- sequence of the four moves
  const mg = (t, t0) => ez((t - t0) / T.MD);
  function diagram(t) {
    window.__t = t;       // dash march: 54 px/s over a 27 px period, so it closes with the loop
    const u = [mg(t, T.u1), mg(t, T.u2), mg(t, T.u3), mg(t, T.u4)];
    const tf = seg(t, DUR - 0.8, DUR - 0.5), ff = seg(t, DUR - 0.5, DUR - 0.15);
    // dashed boxes: appear with the words that introduce the move, hold until the merge is half done
    const bx = (t0, t1) => win(t, t0, t1, 0.3);
    hl(598, 404, 180, 230, BLUE, bx(T.par - 0.1, T.u1 + 0.35) * (1 - tf));
    hl(322, 472, 230, 218, RED, bx(T.fb - 0.1, T.u2 + 0.35) * (1 - tf));
    hl(192, 458, 584, 124, PURPLE, bx(T.ser - 0.1, T.u3 + 0.35) * (1 - tf));
    hl(128, 418, 720, 360, RED, bx(T.outer - 0.1, T.u4 + 0.35) * (1 - tf));
    dia(t, u, 1 - tf);
    dia(t, [0, 0, 0, 0], ff);
  }
  // ---- captions (same pill as the other reels)
  const KEY = { "parallel": BLUE, "add.": BLUE, "adds.": BLUE, "series": PURPLE, "multiply.": PURPLE, "multiplies.": PURPLE, "feedback": RED, "divides": RED, "loop": RED, "G3": BLUE, "G4": BLUE, "H1": PURPLE, "H2": PURPLE, "one.": RED };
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
  V.run((t) => { diagram(t); panel(t); sweep(t); captions(t); });
})();
