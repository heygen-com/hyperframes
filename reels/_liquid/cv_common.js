// Shared canvas helpers + header / banner / wash / drifting light for the light Liquid Glass reels (inlined into the page).
// usage in anim.js:  const V = CV({ title, sub, titleSize, banner, stages, sheen });  ...  V.run((t) => { draw content using V.* });
function CV(opt) {
  const { DUR, COL, BT } = window.__CFG;
  const RED = COL.red, BLUE = COL.blue, PURPLE = COL.purple, INK = COL.ink;
  const TWO_PI = 2 * Math.PI;
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const ez = (x) => (1 - Math.cos(Math.PI * clamp(x))) / 2;
  const seg = (t, a, b) => ez((t - a) / (b - a));
  const lerp = (a, b, f) => a + (b - a) * f;
  const backOut = (x, s = 1.9) => { x = clamp(x); const c = s + 1; return 1 + c * Math.pow(x - 1, 3) + s * Math.pow(x - 1, 2); };
  const hexA = (hex, al) => "rgba(" + [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16)).join(",") + "," + al + ")";
  const mix = (c0, c1, f) => { const p = (h) => [1, 3, 5].map((k) => parseInt(h.slice(k, k + 2), 16)); const A = p(c0), B = p(c1); return "rgb(" + A.map((v, j) => Math.round(lerp(v, B[j], f))).join(",") + ")"; };
  // ---- GSAP: drifting light (periods divide 18 s) + glass sheen
  const tl = gsap.timeline({ paused: true });
  const ft = (sel, from, to, at) => tl.fromTo(sel, from, Object.assign({ immediateRender: false }, to), at);
  for (const [id, dx, dy, ds, P0] of [["#o1", 190, 140, 1.14, 6], ["#o2", -170, -120, 0.9, 6], ["#o3", 160, -170, 1.16, 18], ["#o4", -150, -110, 1.12, 6], ["#o5", 150, 120, 1.18, 3], ["#o6", -130, 150, 0.88, 9]]) {
    const P = P0 * DUR / 18;
    if (Math.abs(DUR / P - Math.round(DUR / P)) > 1e-9) throw new Error("orb period " + P + " does not divide " + DUR);
    for (let c = 0; c < DUR / P; c++) {
      ft(id, { x: 0, y: 0, scale: 1 }, { x: dx, y: dy, scale: ds, duration: P / 2, ease: "sine.inOut" }, c * P);
      ft(id, { x: dx, y: dy, scale: ds }, { x: 0, y: 0, scale: 1, duration: P / 2, ease: "sine.inOut" }, c * P + P / 2);
    }
  }
  for (const t0 of [0.02].concat(opt.sheen || [])) ft(".glass > .sh", { xPercent: -300 }, { xPercent: 560, duration: 1.1, ease: "power2.inOut", stagger: 0.05 }, t0);
  tl.set(".glass > .sh", { xPercent: -300 }, DUR - 0.002);
  tl.to({}, { duration: 0.0001 }, DUR - 0.0001);
  // ---- canvas
  const cvs = document.getElementById("cv");
  const ctx = cvs.getContext("2d");
  const DPR = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  cvs.width = Math.round(1080 * DPR); cvs.height = Math.round(1920 * DPR);
  const TB = []; window.__TB = TB;
  function rec(s, x, y, w, h, a) { TB.push({ s, a: a === undefined ? 1 : a, x0: x - w / 2, x1: x + w / 2, y0: y - h / 2, y1: y + h / 2 }); }
  function txt(s, x, y, size, color, a = 1, o = {}) {
    if (a <= 0.002) return 0;
    ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = color; ctx.textBaseline = "middle"; ctx.textAlign = o.align || "center";
    ctx.font = `${o.bold ? "bold " : ""}${o.math ? "italic" : o.upright ? "" : "italic"} ${size}px ${o.math ? "KaTeX_Math, KaTeX_Main" : "KaTeX_Main, KaTeX_Math"}`;
    if (o.shadow) { ctx.shadowColor = o.shadow; ctx.shadowBlur = 22; }
    if (!window.__NOTEXT) ctx.fillText(s, x, y);
    const w = ctx.measureText(s).width; ctx.restore();
    const cx = o.align === "left" ? x + w / 2 : o.align === "right" ? x - w / 2 : x;
    if (!o.noRec) { rec(s, cx, y, w * (o.scale || 1), size * (o.scale || 1), a); if (o.nc) TB[TB.length - 1].nc = true; }   // nc: part of a drawn expression (radical sign etc.), skipped by the clearance check
    return w;
  }
  function tw(s, size, o = {}) { ctx.save(); ctx.font = `${o.bold ? "bold " : ""}${o.math ? "italic" : o.upright ? "" : "italic"} ${size}px ${o.math ? "KaTeX_Math, KaTeX_Main" : "KaTeX_Main, KaTeX_Math"}`; const w = ctx.measureText(s).width; ctx.restore(); return w; }
  function rrect(x, y, w, h, r) { ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r); ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath(); }
  function glow(pts, color, w, a, blur, dash) {
    if (a <= 0.002 || pts.length < 2) return;
    ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = color; ctx.lineWidth = w; ctx.lineCap = "round"; ctx.lineJoin = "round";
    if (dash) ctx.setLineDash(dash);
    if (blur) { ctx.shadowColor = color; ctx.shadowBlur = blur; }
    ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]); ctx.stroke(); ctx.restore();
  }
  function dot(x, y, r, color, a, blur = 0) { ctx.save(); ctx.globalAlpha = a; ctx.fillStyle = color; if (blur) { ctx.shadowColor = color; ctx.shadowBlur = blur; } ctx.beginPath(); ctx.arc(x, y, r, 0, TWO_PI); ctx.fill(); ctx.restore(); }
  // ---- expressions: [ "text", {f:[num, den]}, ... ] centred at (cx, cy); returns the width. Fractions have a bar and two lines.
  function expr(items, cx, cy, size, color, a = 1, o = {}) {
    const gap = size * 0.22, fs = size * 0.74;
    const ws = items.map((it) => (typeof it === "string" ? tw(it, size, { upright: true }) : Math.max(tw(it.f[0], fs, { upright: true }), tw(it.f[1], fs, { upright: true })) + size * 0.3));
    const total = ws.reduce((s, w) => s + w, 0) + gap * (items.length - 1);
    let x = o.align === "left" ? cx : cx - total / 2;
    items.forEach((it, i) => {
      const w = ws[i];
      if (typeof it === "string") txt(it, x + w / 2, cy, size, it === "=" || /^[-+×−]/.test(it) ? (o.opColor || color) : color, a, { upright: true, noRec: true });
      else {
        const c = it.color || color;
        txt(it.f[0], x + w / 2, cy - fs * 0.62, fs, c, a, { upright: true, noRec: true });
        txt(it.f[1], x + w / 2, cy + fs * 0.62, fs, c, a, { upright: true, noRec: true });
        ctx.save(); ctx.globalAlpha = a; ctx.strokeStyle = c; ctx.lineWidth = Math.max(3, size * 0.06); ctx.lineCap = "round";
        ctx.beginPath(); ctx.moveTo(x + size * 0.06, cy); ctx.lineTo(x + w - size * 0.06, cy); ctx.stroke(); ctx.restore();
      }
      x += w + gap;
    });
    rec(items.map((it) => (typeof it === "string" ? it : it.f.join("/"))).join(" "), (o.align === "left" ? cx + total / 2 : cx), cy, total, size * 2 * 0.9);
    TB[TB.length - 1].ex = true;
    return total;
  }
  // ---- header (opening punch: big in frame 0, settles in 0.4 s, swells back at the end of the loop so the seam is closed)
  function drawHeader(t) {
    const p = t < 1 ? 1 + 0.1 * (1 - backOut(t / 0.42, 2.2)) : 1 + 0.1 * ez((t - (DUR - 0.5)) / 0.5) * (t > DUR - 0.5 ? 1 : 0);
    const q = 1 + (p - 1) * 2;
    const yT = opt.titleY || 122, yS = opt.subY || 196;
    ctx.save(); ctx.translate(540, yT); ctx.scale(p, p); ctx.translate(-540, -yT);
    txt(opt.title, 540, yT, opt.titleSize || 80, RED, 1, { bold: true, shadow: "rgba(255,0,68,.25)", scale: p });
    ctx.restore();
    ctx.save(); ctx.translate(540, yS); ctx.scale(q, q); ctx.translate(-540, -yS);
    txt(opt.sub, 540, yS, opt.subSize || 38, PURPLE, 1, { scale: q });
    ctx.restore();
  }
  function drawWash(t) {
    if (opt.noWash) return;
    const a = t < 1 ? 0.16 * (1 - ez(t / 0.45)) : 0.16 * ez((t - (DUR - 0.5)) / 0.5) * (t > DUR - 0.5 ? 1 : 0);
    if (a <= 0.001) return;
    ctx.save(); ctx.globalAlpha = a * 6.25;
    const g = ctx.createRadialGradient(540, 420, 0, 540, 420, 1100); g.addColorStop(0, "rgba(255,0,68,.16)"); g.addColorStop(0.55, "rgba(176,38,255,.10)"); g.addColorStop(1, "rgba(0,136,255,0)");
    ctx.fillStyle = g; ctx.fillRect(0, 0, 1080, 1920); ctx.restore();
  }
  // ---- banner: stages [{ t0, l1, l2, c2, big }]; the outgoing text is gone before the incoming one appears
  function drawBanner(t) {
    const B = opt.banner, S = opt.stages;
    let i = 0; for (let k = 0; k < S.length; k++) if (t >= S[k].t0) i = k;
    const cur = S[i], prev = i > 0 ? S[i - 1] : S[S.length - 1];
    const u = i > 0 ? t - cur.t0 : t - cur.t0 + 1e9;
    const cy = B.y + B.h / 2;
    const draw = (st, a, dy) => {
      ctx.save(); ctx.translate(0, dy);
      if (st.big) { txt(st.l1, 540, B.y + B.h * 0.31, 30, "rgba(20,33,61,.84)", a); txt(st.l2, 540, B.y + B.h * 0.71, st.size2 || 56, st.c2, a, { bold: true }); }
      else { txt(st.l1, 540, B.y + B.h * 0.31, 30, "rgba(20,33,61,.84)", a); txt(st.l2, 540, B.y + B.h * 0.71, st.size2 || 42, st.c2, a); }
      ctx.restore();
    };
    const dOut = clamp(u / 0.15), v = u - 0.15;
    if (dOut < 1) draw(prev, 1 - dOut, -26 * ez(dOut));
    if (v > 0) draw(cur, ez(v / 0.25), 40 * (1 - backOut(v / 0.65, 1.9)));
  }
  let cur = 0;
  function run(content) {
    function draw(t) {
      TB.length = 0;
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0); ctx.clearRect(0, 0, 1080, 1920);
      drawHeader(t); content(t); drawBanner(t);
      txt("@MAE.Academy", 540, opt.handleY || 1838, opt.handleSize || 30, `rgba(20,33,61,${opt.handleAlpha || 0.45})`, 1);
      drawWash(t);
    }
    window.__SCHED = { DUR }; window.__draw = draw;
    window.__timelines = window.__timelines || {}; window.__timelines["main"] = tl;
    window.addEventListener("hf-seek", (ev) => { cur = ev.detail.time; draw(cur); });
    const fonts = ["italic 40px KaTeX_Main", "40px KaTeX_Main", "bold italic 40px KaTeX_Main", "bold 40px KaTeX_Main", "italic 40px KaTeX_Math"];
    Promise.all(fonts.map((f) => document.fonts.load(f))).then(() => draw(cur));
    draw(0);
  }
  return { RED, BLUE, PURPLE, INK, BT, DUR, TWO_PI, clamp, ez, seg, lerp, backOut, hexA, mix, txt, tw, rec, rrect, glow, dot, expr, ctx, tl, ft, run };
}
