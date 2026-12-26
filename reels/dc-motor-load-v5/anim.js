// DC MOTOR v4: full-bleed 3D (three.js, PBR + soft shadows) under a 2D overlay (dials, equations, pills). Physics and numbers come from build.mjs (simulation).
import * as THREE from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
const { T, GEO, CAP, CAPS, SIM, HZ, DOTS } = window.__CFG;
const V = CV({ title: "SAME MOTOR. ADD A LOAD.", sub: "", titleSize: 54, titleY: 285, banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1482, handleAlpha: 1, handleSize: 34 });
const { RED, BLUE, PURPLE, clamp, ez, seg, tw, txt, ctx, rrect } = V;
const DUR = V.DUR, INK = "rgba(20,33,61,.92)", DARK = "#14213D", U = { upright: true, bold: true };
const smp = (a, t) => { const x = t * HZ, i = Math.min(a.length - 2, Math.floor(x)), f = x - i; return a[i] * (1 - f) + a[i + 1] * f; };
const W0 = SIM.W[0][0];
// ================= layout (1080 x 1920 CSS px): two rows, 3D on the left, instruments on the right
const ROW = [{ y0: 325 }, { y0: 745 }], VPW = 640, VPH = 420;
// ================= three.js
const DPR = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
const gl = document.getElementById("gl");
const renderer = new THREE.WebGLRenderer({ canvas: gl, antialias: true, alpha: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(DPR); renderer.setSize(1080, 1920, false); renderer.setClearColor(0x000000, 0);
renderer.outputColorSpace = THREE.SRGBColorSpace; renderer.toneMapping = THREE.NeutralToneMapping; renderer.toneMappingExposure = 1.0;
renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap; renderer.autoClear = false; renderer.setScissorTest(true);
const pmrem = new THREE.PMREMGenerator(renderer);
const envTex = pmrem.fromScene(new RoomEnvironment(), 0.03).texture;
const col = (h) => new THREE.Color(h);
const M = {
  housing: new THREE.MeshPhysicalMaterial({ color: col("#eef2fb"), metalness: 0.55, roughness: 0.3, clearcoat: 1, clearcoatRoughness: 0.12, envMapIntensity: 1.1 }),
  bell: new THREE.MeshPhysicalMaterial({ color: col("#a24dff"), metalness: 0.65, roughness: 0.24, clearcoat: 0.8, clearcoatRoughness: 0.1 }),
  rear: new THREE.MeshPhysicalMaterial({ color: col("#2f93ff"), metalness: 0.6, roughness: 0.26, clearcoat: 0.8, clearcoatRoughness: 0.1 }),
  steel: new THREE.MeshStandardMaterial({ color: col("#dfe4ee"), metalness: 1, roughness: 0.18 }),
  dark: new THREE.MeshStandardMaterial({ color: col("#4a5470"), metalness: 0.7, roughness: 0.35 }),
  red: new THREE.MeshPhysicalMaterial({ color: col("#ff1f55"), metalness: 0.15, roughness: 0.22, clearcoat: 1, clearcoatRoughness: 0.08 }),
  blue: new THREE.MeshPhysicalMaterial({ color: col("#1d8cff"), metalness: 0.15, roughness: 0.22, clearcoat: 1, clearcoatRoughness: 0.08 }),
  base: new THREE.MeshPhysicalMaterial({ color: col("#cfd6ea"), metalness: 0.3, roughness: 0.45, clearcoat: 0.5 }),
  wireR: new THREE.MeshStandardMaterial({ color: col("#ff2a5f"), roughness: 0.4 }), wireB: new THREE.MeshStandardMaterial({ color: col("#2a90ff"), roughness: 0.4 }),
};
const AX = (g) => { g.rotateZ(-Math.PI / 2); return g; };                     // geometry built along Y -> along X
const mesh = (g, m, x = 0, y = 0, z = 0) => { const o = new THREE.Mesh(g, m); o.position.set(x, y, z); o.castShadow = true; o.receiveShadow = true; return o; };
function lathe(pts, seg = 96) { return AX(new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), seg)); }
const RW = 1.22, WT = 0.26, WX = 2.0;                                           // flywheel radius, thickness, x position
const WIRE = {
  r: new THREE.CatmullRomCurve3([new THREE.Vector3(-1.9, 0.4, 0.05), new THREE.Vector3(-2.5, 0.42, 0.2), new THREE.Vector3(-3.0, 0.25, 0.8), new THREE.Vector3(-3.5, -0.2, 1.3)]),
  b: new THREE.CatmullRomCurve3([new THREE.Vector3(-1.9, -0.4, 0.05), new THREE.Vector3(-2.5, -0.5, 0.0), new THREE.Vector3(-3.0, -0.75, 0.55), new THREE.Vector3(-3.5, -1.0, 1.0)]),
};
function motor(withBrake) {
  const scene = new THREE.Scene(); scene.environment = envTex; scene.environmentIntensity = 0.95;
  const G = new THREE.Group(); scene.add(G);
  // housing: chamfered can with four grooves
  const pr = []; const y0 = -1.7, y1 = 1.05; pr.push([0, y0], [0.9, y0], [0.97, y0 + 0.05], [1, y0 + 0.14]);
  [[-1.2], [-0.75], [-0.3], [0.15]].forEach(([c]) => { pr.push([1, c - 0.1], [0.96, c - 0.07], [0.96, c + 0.07], [1, c + 0.1]); });
  pr.push([1, y1 - 0.14], [0.97, y1 - 0.05], [0.9, y1], [0, y1]); G.add(mesh(lathe(pr), M.housing));
  // end bells
  G.add(mesh(lathe([[0, 1.02], [1.06, 1.02], [1.1, 1.08], [1.1, 1.24], [1.02, 1.32], [0.92, 1.33], [0, 1.33]]), M.bell));
  G.add(mesh(lathe([[0, -1.92], [0.72, -1.92], [0.92, -1.8], [1.0, -1.7], [1.0, -1.66], [0, -1.66]]), M.rear));
  for (let k = 0; k < 4; k++) { const a = Math.PI / 4 + (k * Math.PI) / 2; G.add(mesh(AX(new THREE.CylinderGeometry(0.075, 0.075, 0.07, 20)), M.steel, 1.34, 0.86 * Math.cos(a), 0.86 * Math.sin(a))); }
  // brush caps (top and bottom), terminals
  [1, -1].forEach((s) => { G.add(mesh(new THREE.CylinderGeometry(0.15, 0.15, 0.2, 24), M.dark, -0.95, s * 1.07, 0)); G.add(mesh(new THREE.CylinderGeometry(0.1, 0.1, 0.06, 24), M.steel, -0.95, s * 1.2, 0)); });
  [[0.4, M.wireR], [-0.4, M.wireB]].forEach(([yy, m]) => G.add(mesh(AX(new THREE.CylinderGeometry(0.1, 0.1, 0.22, 20)), M.steel, -1.92, yy, 0.05)));
  G.add(mesh(new THREE.TubeGeometry(WIRE.r, 48, 0.055, 12), M.wireR)); G.add(mesh(new THREE.TubeGeometry(WIRE.b, 48, 0.055, 12), M.wireB));
  // shaft, collar, key
  G.add(mesh(AX(new THREE.CylinderGeometry(0.16, 0.16, 1.5, 32)), M.steel, 2.05, 0, 0)); G.add(mesh(AX(new THREE.CylinderGeometry(0.27, 0.27, 0.12, 32)), M.steel, 1.4, 0, 0));
  G.add(mesh(new THREE.BoxGeometry(0.5, 0.05, 0.1), M.dark, 1.75, 0.17, 0));
  // flywheel: 12 coloured wedges + polished rim + hub; spins about X
  const wheel = new THREE.Group(); wheel.position.set(WX, 0, 0); G.add(wheel);
  for (let i = 0; i < 12; i++) wheel.add(mesh(AX(new THREE.CylinderGeometry(RW, RW, WT, 6, 1, false, (i * Math.PI) / 6, Math.PI / 6)), i % 2 ? M.blue : M.red));
  [-1, 1].forEach((s) => wheel.add(mesh(AX(new THREE.TorusGeometry(RW, 0.035, 12, 120)).rotateX(0), M.steel, s * WT / 2, 0, 0)));
  wheel.children.slice(-2).forEach((o) => { o.geometry = new THREE.TorusGeometry(RW, 0.035, 12, 120); o.geometry.rotateY(Math.PI / 2); });
  wheel.add(mesh(AX(new THREE.CylinderGeometry(0.36, 0.36, WT + 0.16, 40)), M.steel, 0.03, 0, 0));
  for (let k = 0; k < 6; k++) { const a = (k * Math.PI) / 3; wheel.add(mesh(AX(new THREE.CylinderGeometry(0.04, 0.04, 0.05, 12)), M.dark, WT / 2 + 0.07, 0.24 * Math.cos(a), 0.24 * Math.sin(a))); }
  // base plate and saddles
  const sh = new THREE.Shape(); const bw = 7.2, bd = 2.5, r = 0.35; const hx = bw / 2, hz = bd / 2;
  sh.moveTo(-hx + r, -hz); sh.lineTo(hx - r, -hz); sh.quadraticCurveTo(hx, -hz, hx, -hz + r); sh.lineTo(hx, hz - r); sh.quadraticCurveTo(hx, hz, hx - r, hz); sh.lineTo(-hx + r, hz); sh.quadraticCurveTo(-hx, hz, -hx, hz - r); sh.lineTo(-hx, -hz + r); sh.quadraticCurveTo(-hx, -hz, -hx + r, -hz);
  const bg = new THREE.ExtrudeGeometry(sh, { depth: 0.16, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.04, bevelSegments: 4, curveSegments: 16 }); bg.rotateX(Math.PI / 2);
  const base = mesh(bg, M.base, 0.3, -1.28, 0); G.add(base);
  [[-1.1, 0.7], [0.45, 0.7]].forEach(([x, w]) => G.add(mesh(new THREE.BoxGeometry(w * 0.45, 0.3, 1.5), M.base, x, -1.1, 0)));
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.ShadowMaterial({ opacity: 0.2, color: 0x2a1a66 })); ground.rotation.x = -Math.PI / 2; ground.position.y = -1.5; ground.receiveShadow = true; scene.add(ground);
  const key = new THREE.DirectionalLight(0xffffff, 2.2); key.position.set(-4, 9, 6); key.castShadow = true; key.shadow.mapSize.set(2048, 2048); key.shadow.radius = 5; key.shadow.bias = -0.0004;
  Object.assign(key.shadow.camera, { left: -7, right: 7, top: 7, bottom: -7, near: 1, far: 30 }); scene.add(key);
  const rim = new THREE.DirectionalLight(0xc9b8ff, 1.0); rim.position.set(6, 3, -5); scene.add(rim);
  // electrons: bright dots flowing along the wires (red in, blue out)
  const dotM = [new THREE.MeshBasicMaterial({ color: col("#ff8aa8"), toneMapped: false }), new THREE.MeshBasicMaterial({ color: col("#8fd0ff"), toneMapped: false })];
  const dots = [[], []]; for (let w = 0; w < 2; w++) for (let i = 0; i < DOTS; i++) { const d = new THREE.Mesh(new THREE.SphereGeometry(0.095, 16, 12), dotM[w]); scene.add(d); dots[w].push(d); }
  // brake: pads on pistons, crimson friction faces that heat up
  const brake = { pads: [], gloss: [] };
  if (withBrake) {
    const bar = mesh(new THREE.BoxGeometry(0.42, 3.9, 0.2), M.dark, WX, 0, -0.95); G.add(bar);
    [1, -1].forEach((s) => {
      const arm = mesh(new THREE.BoxGeometry(0.42, 0.22, 0.95), M.dark, WX, s * 1.85, -0.5); G.add(arm);
      const pad = new THREE.Group(); const body = mesh(new THREE.BoxGeometry(0.4, 0.22, 0.62), M.dark); const face = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.07, 0.56), new THREE.MeshStandardMaterial({ color: col("#6b2a3d"), roughness: 0.5, emissive: col("#ff0044"), emissiveIntensity: 0 }));
      face.position.y = -s * 0.145; pad.add(body, face); G.add(pad); pad.position.x = WX;
      const piston = mesh(new THREE.CylinderGeometry(0.07, 0.07, 1, 16), M.steel); piston.position.set(WX, 0, -0.2); G.add(piston);
      brake.pads.push({ s, pad, piston, face });
    });
  }
  return { scene, G, wheel, dots, brake };
}
const MOT = [motor(false), motor(true)];
function place(mo, side, t) {
  const w = smp(SIM.W[side], t), rot = smp(SIM.VA[side], t), cph = smp(SIM.CP[side], t), I = smp(SIM.I[side], t), TL = smp(SIM.TL[side], t);
  mo.wheel.rotation.x = rot;
  [0, 1].forEach((k) => mo.dots[k].forEach((d, i) => {
    const u0 = ((i / DOTS) + (k === 0 ? cph : -cph)) % 1, u = (u0 + 1) % 1; d.position.copy((k === 0 ? WIRE.r : WIRE.b).getPoint(u));
    const e = Math.min(1, u / 0.1, (1 - u) / 0.1); d.scale.setScalar(0.35 + 0.65 * e * (0.55 + 0.45 * clamp(I / 8)));
  }));
  if (side === 1) {
    const lf = clamp((TL - 0.02) / 0.78), gl2 = Math.max(lf, t < T.rel0 ? 0.85 * ez((t - T.appr) / 0.5) : 0), gap = 0.34 * (1 - gl2);
    mo.brake.pads.forEach(({ s, pad, piston, face }) => { const py = s * (RW + gap + 0.11); pad.position.y = py; const ay = s * 1.74, len = Math.abs(ay - py); piston.scale.set(1, len, 1); piston.position.y = (ay + py) / 2; face.material.emissiveIntensity = 0.9 * lf; });
  }
}
function camera(t, side) {
  const az = 0.95 + 0.2 * Math.sin((2 * Math.PI * t) / DUR), el = 0.36 + 0.05 * Math.cos((4 * Math.PI * t) / DUR), d = 12.6, tgt = new THREE.Vector3(0.3, -0.8, 0);
  const cam = new THREE.PerspectiveCamera(27, VPW / VPH, 0.5, 60);
  cam.position.set(tgt.x + d * Math.sin(az) * Math.cos(el), tgt.y + d * Math.sin(el), tgt.z + d * Math.cos(az) * Math.cos(el)); cam.lookAt(tgt); return cam;
}
function render3d(t) {
  renderer.setScissorTest(false); renderer.clear(); renderer.setScissorTest(true);
  [0, 1].forEach((s) => { place(MOT[s], s, t); const vy = 1920 - (ROW[s].y0 + VPH); renderer.setViewport(0, vy, VPW, VPH); renderer.setScissor(0, vy, VPW, VPH); renderer.render(MOT[s].scene, camera(t, s)); });
  renderer.getContext().finish();
}
// ================= instruments (2D overlay)
const hl = (t, a, b) => seg(t, a - 0.1, a + 0.1) * (1 - seg(t, b - 0.1, b + 0.1));
function rowHl(r, t) { if (r === 0) return hl(t, T.slow, T.emf); if (r === 1) return Math.max(hl(t, 1.5, 3.2), hl(t, T.cur, T.less), hl(t, T.tq, DUR + 1)); if (r === 2) return Math.max(hl(t, T.emf, T.cur), hl(t, T.less, T.tq)); return hl(t, T.tq, DUR + 1); }
function ring(x, y, w, h, a, K) { if (a < 0.003) return; ctx.save(); ctx.globalAlpha = a * K * 0.9; ctx.strokeStyle = RED; ctx.lineWidth = 5; ctx.fillStyle = "rgba(255,0,68,.07)"; rrect(x, y, w, h, 22); ctx.fill(); ctx.stroke(); ctx.restore(); }
function dial(cx, cy, r, frac, color, big, unit, K, label) {
  txt(label, cx, cy - r - 34, 40, DARK, K, U);
  ctx.save(); ctx.lineCap = "round"; ctx.lineWidth = 17; ctx.strokeStyle = "rgba(20,33,61,.11)"; ctx.beginPath(); ctx.arc(cx, cy, r, 0.75 * Math.PI, 2.25 * Math.PI); ctx.stroke();
  ctx.shadowColor = color; ctx.shadowBlur = 16; ctx.strokeStyle = color; ctx.beginPath(); ctx.arc(cx, cy, r, 0.75 * Math.PI, 0.75 * Math.PI + 1.5 * Math.PI * Math.max(0.012, clamp(frac))); ctx.stroke(); ctx.restore();
  ctx.save(); ctx.strokeStyle = "rgba(20,33,61,.55)"; ctx.lineWidth = 4; ctx.lineCap = "butt"; ctx.beginPath(); ctx.moveTo(cx + (r - 16) * Math.cos(0.75 * Math.PI), cy + (r - 16) * Math.sin(0.75 * Math.PI)); ctx.lineTo(cx + (r + 16) * Math.cos(0.75 * Math.PI), cy + (r + 16) * Math.sin(0.75 * Math.PI)); ctx.stroke(); ctx.restore();
  const a = 0.75 * Math.PI + 1.5 * Math.PI * clamp(frac); ctx.save(); ctx.fillStyle = "#fff"; ctx.strokeStyle = color; ctx.lineWidth = 5; ctx.beginPath(); ctx.arc(cx + r * Math.cos(a), cy + r * Math.sin(a), 9, 0, 7); ctx.fill(); ctx.stroke(); ctx.restore();
  txt(big, cx, cy - 15, 46, DARK, K, U); txt(unit, cx, cy + 36, 38, DARK, K, U);
}
function panel(side, t, K) {
  const y0 = ROW[side].y0, w = smp(SIM.W[side], t), I = smp(SIM.I[side], t), E = smp(SIM.E[side], t), TL = smp(SIM.TL[side], t), lf = clamp((TL - 0.02) / 0.78);
  txt(side === 0 ? "NO LOAD" : "ADD A LOAD", 60, y0 + 48, 40, side === 0 ? BLUE : RED, K, { upright: true, bold: true, align: "left" });
  const cy = y0 + 182, c1 = 745, c2 = 925, R = 76;
  ring(c1 - R - 12, cy - R - 66, 2 * R + 24, 2 * R + 90, rowHl(0, t), K); ring(c2 - R - 12, cy - R - 66, 2 * R + 24, 2 * R + 90, rowHl(1, t), K);
  dial(c1, cy, R, w / W0, BLUE, String(Math.round((w * 60) / (2 * Math.PI))), "rpm", K, "Speed");
  dial(c2, cy, R, I / 8, RED, I.toFixed(1), "A", K, "Current");
  ring(655, y0 + 280, 365, 60, rowHl(2, t), K); ring(655, y0 + 340, 365, 84, rowHl(3, t), K);
  const L = { upright: true, bold: true, align: "left" }, Rr = { upright: true, bold: true, align: "right" };
  txt("Back-EMF", 664, y0 + 310, 38, DARK, K, L); txt(E.toFixed(1) + " V", 1012, y0 + 310, 38, PURPLE, K, Rr);
  txt("Load torque", 664, y0 + 362, 38, DARK, K, L); txt(Math.max(TL, 0.02).toFixed(2), 1012, y0 + 362, 38, BLUE, K, Rr);
  txt(side === 0 || lf < 0.5 ? "friction only" : "load + friction", 838, y0 + 402, 38, DARK, K, U);
}
// ================= equations (no card: type on the field, a hairline above)
const IS = [[-1, "Same motor  ·  same 12 V", "k = 0.1 V·s/rad  ·  R = 0.5 Ω", DARK], [T.emf - 0.1, "E = k · ω", "11.9 V  →  8.0 V", PURPLE], [T.cur, "I = (V − E) / R", "(12 − 8.0) / 0.5 = 8.0 A", RED], [T.less, "E ↓   →   I ↑", "0.2 A  →  8.0 A   (×40)", RED],
  [T.tq, "T = k · I   (steady state)", "0.1 × 8.0 = 0.80 N·m", BLUE], [T.dem, "I = T / k", "0.80 / 0.1 = 8.0 A", RED], [T.rel0 + 0.05, "Load off   →   I ↓", "0.02 / 0.1 = 0.2 A", BLUE]];
function info(t, K) {
  ctx.save(); ctx.globalAlpha = 0.5 * K; const g = ctx.createLinearGradient(60, 0, 1020, 0); g.addColorStop(0, "rgba(255,0,68,0)"); g.addColorStop(0.2, RED); g.addColorStop(0.5, PURPLE); g.addColorStop(0.8, BLUE); g.addColorStop(1, "rgba(0,136,255,0)"); ctx.fillStyle = g; ctx.fillRect(60, 1180, 960, 4); ctx.restore();
  for (let i = 0; i < IS.length; i++) {
    const s = IS[i], nx = i + 1 < IS.length ? IS[i + 1][0] : 1e9, a = i === 0 ? 1 : seg(t, s[0], s[0] + 0.16) * (t < nx - 0.1 ? 1 : 1 - seg(t, nx - 0.1, nx));
    if (t >= s[0] && t < nx || (i === 0 && t < nx)) { const al = a * K; if (al > 0.003) { txt(s[1], 540, 1232, 56, s[3], al, U); txt(s[2], 540, 1302, 50, DARK, al, U); } }
  }
}
// ================= captions
const KEY = { "load.": RED, "load": RED, "jump.": RED, "Same": PURPLE, "motor.": PURPLE, "12": BLUE, "slower": PURPLE, "back-EMF": PURPLE, "back-EMF,": PURPLE, "current": RED, "current:": RED, "Torque": BLUE, "more": RED, "k": BLUE };
const CS = 48, PADX = 44;
function captions(t) {
  let k = -1; for (let j = 0; j < CAPS.length; j++) if (t >= CAPS[j][1] && t < (j + 1 < CAPS.length && CAPS[j + 1][1] - CAPS[j][2] < 0.6 ? CAPS[j + 1][1] : CAPS[j][2] + 0.04)) k = j;
  if (k < 0) return;
  const [s, a, b] = CAPS[k], nextGap = k + 1 < CAPS.length ? CAPS[k + 1][1] - b : 9;
  const pillIn = (k > 0 && a - CAPS[k - 1][2] < 0.6) ? 1 : seg(t, a, a + 0.12), pillOut = nextGap < 0.6 ? 1 : 1 - seg(t, b - 0.04, b + 0.04);
  const pa = pillIn * pillOut, ta = seg(t, a, a + 0.1) * (nextGap < 0.6 ? 1 : pillOut), dy = 8 * (1 - ez(clamp((t - a) / 0.18)));
  const ccx = CAP.x + CAP.w / 2, ccy = CAP.y + CAP.h / 2;
  ctx.save(); ctx.globalAlpha = pa * 0.92; ctx.fillStyle = "rgba(255,255,255,.95)"; ctx.shadowColor = "rgba(20,33,61,.14)"; ctx.shadowBlur = 20; rrect(CAP.x, CAP.y, CAP.w, CAP.h, 36); ctx.fill(); ctx.restore();
  ctx.save(); ctx.globalAlpha = pa * 0.55; ctx.strokeStyle = RED; ctx.lineWidth = 3; rrect(CAP.x, CAP.y, CAP.w, CAP.h, 36); ctx.stroke(); ctx.restore();
  const words = s.split(" "); let size = CS, Wd;
  for (;;) { const sp = tw(" ", size, U); Wd = words.reduce((w, x) => w + tw(x, size, U), 0) + sp * (words.length - 1); if (Wd <= CAP.w - 2 * PADX || size <= 34) break; size -= 2; }
  const sp = tw(" ", size, U); let x = ccx - Wd / 2;
  words.forEach((wd) => { const c = KEY[wd] || INK; txt(wd, x, ccy + 2 + dy, size, c, ta, { upright: true, bold: true, align: "left" }); x += tw(wd, size, U) + sp; });
}
V.run((t) => {
  if (t >= DUR) t -= DUR;                                              // t = DUR is frame 0 (the state is periodic)
  const K = 1 - seg(t, DUR - 0.06, DUR);                               // all text fades in the last 60 ms; frame 0 text is fully on
  render3d(t);
  [0, 1].forEach((s) => panel(s, t, K)); info(t, K); captions(t);
  ctx.save(); ctx.globalAlpha = 0.18; ctx.fillStyle = DARK; ctx.fillRect(60, 745, 960, 2); ctx.restore();
});
window.__draw && window.__draw(0);
