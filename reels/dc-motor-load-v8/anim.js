// DC MOTOR v4: full-bleed 3D (three.js, PBR + soft shadows) under a 2D overlay (dials, equations, pills). Physics and numbers come from build.mjs (simulation).
import * as THREE from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
const { T, GEO, CAP, CAPS, SIM, HZ, DOTS } = window.__CFG;
const V = CV({ title: "SAME MOTOR. ADD A LOAD.", sub: "", titleSize: 50, titleY: 285, banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1482, handleAlpha: 1, handleSize: 34 });
const { RED, BLUE, PURPLE, clamp, ez, seg, tw, txt, ctx, rrect } = V;
const DUR = V.DUR, INK = "rgba(20,33,61,.92)", DARK = "#14213D", U = { upright: true, bold: true };
const smp = (a, t) => { const x = t * HZ, i = Math.min(a.length - 2, Math.floor(x)), f = x - i; return a[i] * (1 - f) + a[i + 1] * f; };
const W0 = SIM.W[0][0];
// ================= layout (1080 x 1920 CSS px): two rows, 3D on the left, instruments on the right
const VPY = 318, VPW = 1080, VPH = 742;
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
M.housing.side = THREE.DoubleSide;
const AX = (g) => { g.rotateZ(-Math.PI / 2); return g; };
const mesh = (g, m, x = 0, y = 0, z = 0) => { const o = new THREE.Mesh(g, m); o.position.set(x, y, z); o.castShadow = true; o.receiveShadow = true; return o; };
function lathe(pts, seg = 96, p0 = 0, pl = Math.PI * 2) { return AX(new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), seg, p0, pl)); }
const RW = 1.22, WT = 0.26, WX = 2.0;
const WIRE = {
  r: new THREE.CatmullRomCurve3([new THREE.Vector3(-1.9, 0.4, 0.05), new THREE.Vector3(-2.5, 0.42, 0.2), new THREE.Vector3(-3.0, 0.25, 0.8), new THREE.Vector3(-3.5, -0.2, 1.3)]),
  b: new THREE.CatmullRomCurve3([new THREE.Vector3(-1.9, -0.4, 0.05), new THREE.Vector3(-2.5, -0.5, 0.0), new THREE.Vector3(-3.0, -0.75, 0.55), new THREE.Vector3(-3.5, -1.0, 1.0)]),
};
class Helix extends THREE.Curve { constructor(x0, x1, r, turns, ph) { super(); Object.assign(this, { x0, x1, r, turns, ph }); } getPoint(u, t = new THREE.Vector3()) { const a = this.ph + u * this.turns * 2 * Math.PI; return t.set(this.x0 + (this.x1 - this.x0) * u, this.r * Math.cos(a), this.r * Math.sin(a)); } }
function letter(ch, colr) { const c = document.createElement("canvas"); c.width = c.height = 128; const x = c.getContext("2d"); x.fillStyle = colr; x.beginPath(); x.arc(64, 64, 58, 0, 7); x.fill(); x.fillStyle = "#fff"; x.font = "bold 84px sans-serif"; x.textAlign = "center"; x.textBaseline = "middle"; x.fillText(ch, 64, 70); const tx = new THREE.CanvasTexture(c); tx.colorSpace = THREE.SRGBColorSpace; const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tx, transparent: true, depthTest: false, toneMapped: false })); s.scale.set(0.8, 0.8, 1); return s; }
function motor() {
  const scene = new THREE.Scene(); scene.environment = envTex; scene.environmentIntensity = 0.95;
  const G = new THREE.Group(); scene.add(G);
  const pr = []; const y0 = -1.7, y1 = 1.05; pr.push([0, y0], [0.9, y0], [0.97, y0 + 0.05], [1, y0 + 0.14]);
  [-1.2, -0.75, -0.3, 0.15].forEach((c) => { pr.push([1, c - 0.1], [0.96, c - 0.07], [0.96, c + 0.07], [1, c + 0.1]); });
  pr.push([1, y1 - 0.14], [0.97, y1 - 0.05], [0.9, y1], [0, y1]);
  const top = new THREE.Group(), bot = new THREE.Group(); G.add(top, bot);
  top.add(mesh(lathe(pr, 64, Math.PI, Math.PI), M.housing)); bot.add(mesh(lathe(pr, 64, 0, Math.PI), M.housing));
  top.add(mesh(new THREE.CylinderGeometry(0.15, 0.15, 0.2, 24), M.dark, -0.95, 1.07, 0), mesh(new THREE.CylinderGeometry(0.1, 0.1, 0.06, 24), M.steel, -0.95, 1.2, 0));
  bot.add(mesh(new THREE.CylinderGeometry(0.15, 0.15, 0.2, 24), M.dark, -0.95, -1.07, 0), mesh(new THREE.CylinderGeometry(0.1, 0.1, 0.06, 24), M.steel, -0.95, -1.2, 0));
  G.add(mesh(lathe([[0, 1.02], [1.06, 1.02], [1.1, 1.08], [1.1, 1.24], [1.02, 1.32], [0.92, 1.33], [0, 1.33]]), M.bell));
  G.add(mesh(lathe([[0, -1.92], [0.72, -1.92], [0.92, -1.8], [1.0, -1.7], [1.0, -1.66], [0, -1.66]]), M.rear));
  for (let k = 0; k < 4; k++) { const a = Math.PI / 4 + (k * Math.PI) / 2; G.add(mesh(AX(new THREE.CylinderGeometry(0.075, 0.075, 0.07, 20)), M.steel, 1.34, 0.86 * Math.cos(a), 0.86 * Math.sin(a))); }
  [0.4, -0.4].forEach((yy) => G.add(mesh(AX(new THREE.CylinderGeometry(0.1, 0.1, 0.22, 20)), M.steel, -1.92, yy, 0.05)));
  G.add(mesh(new THREE.TubeGeometry(WIRE.r, 48, 0.055, 12), M.wireR)); G.add(mesh(new THREE.TubeGeometry(WIRE.b, 48, 0.055, 12), M.wireB));
  G.add(mesh(AX(new THREE.CylinderGeometry(0.16, 0.16, 1.5, 32)), M.steel, 2.05, 0, 0)); G.add(mesh(AX(new THREE.CylinderGeometry(0.27, 0.27, 0.12, 32)), M.steel, 1.4, 0, 0));
  const arm = new THREE.Group(); G.add(arm);
  const coilM = [];
  // armature as in a real DC motor: shaft, slotted laminated core (6 slots), lap-wound coils lying in opposite slots with end-turns, 8-segment commutator
  arm.add(mesh(AX(new THREE.CylinderGeometry(0.16, 0.16, 3.3, 24)), M.steel, -0.3, 0, 0));
  { const R = 0.58, RI = 0.36, HA = 0.16, pts = [], N = 6, arcPts = (r, a0, a1, n) => Array.from({ length: n + 1 }, (_, q) => [r * Math.cos(a0 + ((a1 - a0) * q) / n), r * Math.sin(a0 + ((a1 - a0) * q) / n)]);
    for (let s = 0; s < N; s++) { const ac = (s * 2 * Math.PI) / N, an = ((s + 1) * 2 * Math.PI) / N; pts.push(...arcPts(R, ac + HA, an - HA, 8)); pts.push(...arcPts(RI, an - HA, an + HA, 2).map((p, q) => (q === 0 ? p : p))); pts.push([R * Math.cos(an + HA), R * Math.sin(an + HA)]); }
    const cs = new THREE.Shape(); pts.forEach((p, q) => (q ? cs.lineTo(p[0], p[1]) : cs.moveTo(p[0], p[1]))); cs.closePath();
    const cg = new THREE.ExtrudeGeometry(cs, { depth: 1.5, bevelEnabled: false }); cg.translate(0, 0, -0.75); cg.rotateY(Math.PI / 2); cg.translate(-0.3, 0, 0); arm.add(mesh(cg, M.dark));
    for (let k = 0; k < 13; k++) arm.add(mesh(AX(new THREE.CylinderGeometry(0.585, 0.585, 0.012, 48)), M.steel, -1.05 + k * 0.1225, 0, 0));
    const P = (th, x, rr = 0.51) => new THREE.Vector3(x, rr * Math.sin(th), -rr * Math.cos(th));
    const coilM0 = [M.red, M.purple || M.bell, M.blue].map((m) => { const c = m.clone(); c.emissive = m.color.clone(); c.emissiveIntensity = 0; return c; });
    coilM0.forEach((m, k) => { const th = (k * 2 * Math.PI) / N + (Math.PI / N) * 0, tb = th + Math.PI, off = (k - 1) * 0.16;
      const perp = (th2) => new THREE.Vector3(0, Math.cos(th2) * off, Math.sin(th2) * off);
      const cp = [P(th, 0.62), P(th, -0.3), P(th, -1.12), P(th, -1.12).lerp(P(tb, -1.12), 0.5).add(new THREE.Vector3(-0.2, 0, 0)).add(perp(th)), P(tb, -1.12), P(tb, -0.3), P(tb, 0.62), P(th, 0.62).lerp(P(tb, 0.62), 0.5).add(new THREE.Vector3(0.2, 0, 0)).add(perp(th))];
      arm.add(mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(cp, true, "centripetal"), 260, 0.055, 10, true), m)); coilM.push(m); });
  }
  arm.add(mesh(AX(new THREE.CylinderGeometry(0.3, 0.3, 0.28, 32)), M.dark, -1.42, 0, 0));
  for (let q = 0; q < 8; q++) arm.add(mesh(AX(new THREE.CylinderGeometry(0.345, 0.345, 0.28, 6, 1, false, (q * Math.PI) / 4 + 0.07, Math.PI / 4 - 0.14)), M.steel, -1.42, 0, 0));
  [1, -1].forEach((s) => { G.add(mesh(new THREE.BoxGeometry(0.3, 0.24, 0.2), M.dark, -1.42, s * 0.46, 0)); G.add(mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.4, 10), M.steel, -1.42, s * 0.7, 0)); });
  const mg = (a0) => { const sh = new THREE.Shape(); const ri = 0.7, ro = 0.93, da = 0.55; sh.absarc(0, 0, ro, -da, da, false); sh.absarc(0, 0, ri, da, -da, true); const g = new THREE.ExtrudeGeometry(sh, { depth: 1.5, bevelEnabled: false, curveSegments: 20 }); g.translate(0, 0, -0.75); g.rotateZ(a0); g.rotateY(Math.PI / 2); return g; };
  const magN = mesh(mg(0), M.red, -0.35, 0, 0), magS = mesh(mg(Math.PI), M.blue, -0.35, 0, 0); G.add(magN, magS);
  const tagN = letter("N", "#ff1f55"), tagS = letter("S", "#1d8cff"); scene.add(tagN, tagS);
  const fieldM = new THREE.MeshBasicMaterial({ color: col("#b026ff"), transparent: true, opacity: 0, toneMapped: false, depthWrite: false });
  const field = new THREE.Group(); G.add(field);
  [-0.95, -0.55, -0.15, 0.25].forEach((x) => [1, -1].forEach((s) => { const c = new THREE.QuadraticBezierCurve3(new THREE.Vector3(x, s * 0.55, -0.72), new THREE.Vector3(x, s * 1.45, 0), new THREE.Vector3(x, s * 0.55, 0.72)); field.add(new THREE.Mesh(new THREE.TubeGeometry(c, 30, 0.014, 8), fieldM)); }));
  const wheel = new THREE.Group(); wheel.position.set(WX, 0, 0); G.add(wheel);
  for (let i = 0; i < 12; i++) wheel.add(mesh(AX(new THREE.CylinderGeometry(RW, RW, WT, 6, 1, false, (i * Math.PI) / 6, Math.PI / 6)), i % 2 ? M.blue : M.red));
  [-1, 1].forEach((s) => { const g = new THREE.TorusGeometry(RW, 0.035, 12, 120); g.rotateY(Math.PI / 2); wheel.add(mesh(g, M.steel, s * WT / 2, 0, 0)); });
  wheel.add(mesh(AX(new THREE.CylinderGeometry(0.36, 0.36, WT + 0.16, 40)), M.steel, 0.03, 0, 0));
  for (let k = 0; k < 6; k++) { const a = (k * Math.PI) / 3; wheel.add(mesh(AX(new THREE.CylinderGeometry(0.04, 0.04, 0.05, 12)), M.dark, WT / 2 + 0.07, 0.24 * Math.cos(a), 0.24 * Math.sin(a))); }
  const sh = new THREE.Shape(); const bw = 7.2, bd = 2.5, r = 0.35, hx = bw / 2, hz = bd / 2;
  sh.moveTo(-hx + r, -hz); sh.lineTo(hx - r, -hz); sh.quadraticCurveTo(hx, -hz, hx, -hz + r); sh.lineTo(hx, hz - r); sh.quadraticCurveTo(hx, hz, hx - r, hz); sh.lineTo(-hx + r, hz); sh.quadraticCurveTo(-hx, hz, -hx, hz - r); sh.lineTo(-hx, -hz + r); sh.quadraticCurveTo(-hx, -hz, -hx + r, -hz);
  const bg = new THREE.ExtrudeGeometry(sh, { depth: 0.16, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.04, bevelSegments: 4, curveSegments: 16 }); bg.rotateX(Math.PI / 2);
  G.add(mesh(bg, M.base, 0.3, -1.28, 0));
  [[-1.1, 0.7], [0.45, 0.7]].forEach(([x, w]) => G.add(mesh(new THREE.BoxGeometry(w * 0.45, 0.3, 1.5), M.base, x, -1.1, 0)));
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), new THREE.ShadowMaterial({ opacity: 0.2, color: 0x2a1a66 })); ground.rotation.x = -Math.PI / 2; ground.position.y = -1.5; ground.receiveShadow = true; scene.add(ground);
  const key = new THREE.DirectionalLight(0xffffff, 2.2); key.position.set(-4, 9, 6); key.castShadow = true; key.shadow.mapSize.set(2048, 2048); key.shadow.radius = 5; key.shadow.bias = -0.0004;
  Object.assign(key.shadow.camera, { left: -8, right: 8, top: 8, bottom: -8, near: 1, far: 34 }); scene.add(key);
  const rim = new THREE.DirectionalLight(0xc9b8ff, 1.0); rim.position.set(6, 3, -5); scene.add(rim);
  const dotM = [new THREE.MeshBasicMaterial({ color: col("#ff8aa8"), toneMapped: false }), new THREE.MeshBasicMaterial({ color: col("#8fd0ff"), toneMapped: false })];
  const dots = [[], []]; for (let w = 0; w < 2; w++) for (let i = 0; i < DOTS; i++) { const d = new THREE.Mesh(new THREE.SphereGeometry(0.095, 16, 12), dotM[w]); scene.add(d); dots[w].push(d); }
  const brake = { pads: [] };
  G.add(mesh(new THREE.BoxGeometry(0.42, 3.9, 0.2), M.dark, WX, 0, -0.95));
  [1, -1].forEach((s) => {
    G.add(mesh(new THREE.BoxGeometry(0.42, 0.22, 0.95), M.dark, WX, s * 1.85, -0.5));
    const pad = new THREE.Group(); const body = mesh(new THREE.BoxGeometry(0.4, 0.22, 0.62), M.dark); const face = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.07, 0.56), new THREE.MeshStandardMaterial({ color: col("#6b2a3d"), roughness: 0.5, emissive: col("#ff0044"), emissiveIntensity: 0 }));
    face.position.y = -s * 0.145; pad.add(body, face); G.add(pad); pad.position.x = WX;
    const piston = mesh(new THREE.CylinderGeometry(0.07, 0.07, 1, 16), M.steel); piston.position.set(WX, 0, -0.2); G.add(piston); brake.pads.push({ s, pad, piston, face });
  });
  return { scene, G, wheel, arm, dots, brake, top, magN, magS, tagN, tagS, fieldM, coilM };
}
const MO = motor();
function place(t) {
  const w = smp(SIM.W[1], t), rot = smp(SIM.VA[1], t), cph = smp(SIM.CP[1], t), I = smp(SIM.I[1], t), E = smp(SIM.E[1], t), TL = smp(SIM.TL[1], t), mo = MO;
  mo.wheel.rotation.x = rot; mo.arm.rotation.x = rot;
  [0, 1].forEach((k) => mo.dots[k].forEach((d, i) => { const u = ((((i / DOTS) + (k === 0 ? cph : -cph)) % 1) + 1) % 1; d.position.copy((k === 0 ? WIRE.r : WIRE.b).getPoint(u)); const e = Math.min(1, u / 0.1, (1 - u) / 0.1); d.scale.setScalar(0.35 + 0.65 * e * (0.55 + 0.45 * clamp(I / 8))); }));
  const lf = clamp((TL - 0.02) / 0.78), gl2 = Math.max(lf, t < T.rel0 ? 0.85 * ez((t - T.appr) / 0.5) : 0), gap = 0.34 * (1 - gl2);
  mo.brake.pads.forEach(({ s, pad, piston, face }) => { const py = s * (RW + gap + 0.11); pad.position.y = py; const ay = s * 1.74, len = Math.abs(ay - py); piston.scale.set(1, len, 1); piston.position.y = (ay + py) / 2; face.material.emissiveIntensity = 0.9 * lf; });
  const ex = ez(seg(t, 6.45, 7.35)) * (1 - ez(seg(t, 9.95, 10.85)));
  mo.top.position.y = 1.7 * ex; mo.top.rotation.z = 0.1 * ex; mo.magN.position.z = -0.35 * ex; mo.magS.position.z = 0.35 * ex;
  mo.tagN.position.set(-0.35, 0.1, -1.55 - 0.1 * ex); mo.tagS.position.set(-0.35, 0.1, 1.55 + 0.1 * ex); mo.tagN.material.opacity = mo.tagS.material.opacity = clamp(ex * 1.4);
  mo.fieldM.opacity = 0.4 * ex * (0.55 + 0.45 * E / 12);
  mo.coilM.forEach((m) => { m.emissiveIntensity = 0.25 * (I / 8) + 0.25 * ex * (E / 12); });
}
const KEYS = [[0, 0.95, 0.34, 10.4, 0.3, -0.3, 0], [1, 0.85, 0.31, 10.6, 0.6, -0.25, 0], [1.6, 0.6, 0.28, 10.0, 1.0, -0.1, 0], [2.5, 0.45, 0.3, 10.0, 0.9, -0.1, 0], [3.4, -0.85, 0.27, 8.8, -1.3, 0.1, 0.3], [4.6, -1.0, 0.3, 9.0, -1.3, 0.1, 0.3],
  [5.15, 0.1, 0.38, 11.0, 0.3, -0.3, 0], [6.55, 0.9, 0.5, 10.6, -0.2, 0.3, 0], [8.05, 0.3, 0.58, 10.0, -0.2, 0.35, 0], [9.55, -0.5, 0.56, 9.8, -0.3, 0.3, 0], [10.85, -1.05, 0.28, 6.0, -1.6, 0.1, 0.3], [12.85, -0.95, 0.3, 6.3, -1.5, 0.1, 0.3],
  [14.35, -0.1, 0.4, 10.8, 0.3, -0.3, 0], [16.05, 0.6, 0.36, 10.2, 0.3, -0.3, 0], [17.05, 0.75, 0.26, 7.6, 1.9, 0, 0], [19.15, 0.95, 0.3, 7.2, 1.9, 0, 0], [20.55, 0.9, 0.34, 10.4, 0.5, -0.3, 0]];
// closed path: the keys repeat shifted by DUR, the last segment returns to key 0 (az .95, el .34, d 11.5)
const NK = KEYS.length, KK = (j) => { const w = Math.floor(j / NK), q = KEYS[((j % NK) + NK) % NK]; return [q[0] + w * DUR, ...q.slice(1)]; };
function camVec(t) {
  let i = 0; while (KK(i + 1)[0] <= t) i++;
  const k0 = KK(i), k1 = KK(i + 1), km = KK(i - 1), kp = KK(i + 2), h = k1[0] - k0[0], u = (t - k0[0]) / h, u2 = u * u, u3 = u2 * u, out = [];
  for (let c = 1; c < 7; c++) { const m0 = ((k1[c] - km[c]) / (k1[0] - km[0])) * h, m1 = ((kp[c] - k0[c]) / (kp[0] - k0[0])) * h; out.push((2 * u3 - 3 * u2 + 1) * k0[c] + (u3 - 2 * u2 + u) * m0 + (-2 * u3 + 3 * u2) * k1[c] + (u3 - u2) * m1); }
  return out;
}
const CAM = new THREE.PerspectiveCamera(28, VPW / VPH, 0.4, 80);
function camera(t) {
  const [az, el, d, tx, ty, tz] = camVec(t), tgt = new THREE.Vector3(tx, ty, tz);
  CAM.position.set(tgt.x + d * Math.sin(az) * Math.cos(el), tgt.y + d * Math.sin(el), tgt.z + d * Math.cos(az) * Math.cos(el)); CAM.lookAt(tgt); return CAM;
}
function render3d(t) {
  renderer.setScissorTest(false); renderer.clear(); renderer.setScissorTest(true);
  place(t); const vy = 1920 - (VPY + VPH); renderer.setViewport(0, vy, VPW, VPH); renderer.setScissor(0, vy, VPW, VPH); renderer.render(MO.scene, camera(t)); renderer.getContext().finish();
}
const hl = (t, a, b) => seg(t, a - 0.1, a + 0.1) * (1 - seg(t, b - 0.1, b + 0.1));
function rowHl(r, t) { if (r === 0) return hl(t, T.slow, T.emf); if (r === 1) return Math.max(hl(t, 1.5, 3.2), hl(t, T.cur, T.less), hl(t, T.tq, DUR + 1)); if (r === 2) return Math.max(hl(t, T.emf, T.cur), hl(t, T.less, T.tq)); return hl(t, T.tq, DUR + 1); }
function ring(x, y, w, h, a, K) { if (a < 0.003) return; ctx.save(); ctx.globalAlpha = a * K * 0.9; ctx.strokeStyle = RED; ctx.lineWidth = 5; ctx.fillStyle = "rgba(255,0,68,.08)"; rrect(x, y, w, h, 22); ctx.fill(); ctx.stroke(); ctx.restore(); }
const CX = [164, 382, 600, 868], BW = [204, 200, 204, 292];
function cells(t, K) {
  const w = smp(SIM.W[1], t), I = smp(SIM.I[1], t), E = smp(SIM.E[1], t), TL = smp(SIM.TL[1], t), lf = clamp((TL - 0.02) / 0.78);
  const items = [["Speed", Math.round((w * 60) / (2 * Math.PI)) + " rpm", w / W0, BLUE], ["Current", I.toFixed(1) + " A", I / 8, RED], ["Back-EMF", E.toFixed(1) + " V", E / 12, PURPLE], ["Load torque", Math.max(TL, 0.02).toFixed(2) + " N·m", TL / 0.8, BLUE]];
  items.forEach(([lab, val, fr, color], k) => {
    const x = CX[k];
    ring(x - BW[k] / 2, 1062, BW[k], 152, rowHl(k, t), K);
    txt(lab, x, 1086, 36, DARK, K, U); txt(val, x, 1130, 44, color, K, U);
    ctx.save(); ctx.fillStyle = "rgba(20,33,61,.12)"; rrect(x - 90, 1156, 180, 8, 4); ctx.fill(); ctx.fillStyle = color; rrect(x - 90, 1156, Math.max(8, 180 * clamp(fr)), 8, 4); ctx.fill(); ctx.restore();
  });
  txt(TL > 0.0205 ? "load + friction" : "friction only", CX[3], 1186, 38, DARK, K, U);
}
const EQ1 = 1250, EQ2 = 1318;
const IS = [[-1, "Same motor  ·  same 12 V", "k = 0.1 V·s/rad  ·  R = 0.5 Ω", DARK], [T.emf - 0.1, "E = k · ω", "11.9 V  →  8.0 V", PURPLE], [T.cur, "I = (V − E) / R", "(12 − 8.0) / 0.5 = 8.0 A", RED], [T.less, "E ↓   →   I ↑", "0.2 A  →  8.0 A   (×40)", RED],
  [T.tq, "T = k · I   (steady state)", "0.1 × 8.0 = 0.80 N·m", BLUE], [T.dem, "I = T / k", "0.80 / 0.1 = 8.0 A", RED], [T.rel0 + 0.05, "Load off   →   I ↓", "0.02 / 0.1 = 0.2 A", BLUE]];
function info(t, K) {
  ctx.save(); ctx.globalAlpha = 0.5 * K; const g = ctx.createLinearGradient(60, 0, 1020, 0); g.addColorStop(0, "rgba(255,0,68,0)"); g.addColorStop(0.2, RED); g.addColorStop(0.5, PURPLE); g.addColorStop(0.8, BLUE); g.addColorStop(1, "rgba(0,136,255,0)"); ctx.fillStyle = g; ctx.fillRect(60, 1218, 960, 4); ctx.restore();
  for (let i = 0; i < IS.length; i++) {
    const s = IS[i], nx = i + 1 < IS.length ? IS[i + 1][0] : 1e9, a = i === 0 ? 1 : seg(t, s[0], s[0] + 0.16) * (t < nx - 0.1 ? 1 : 1 - seg(t, nx - 0.1, nx));
    if (t >= s[0] && t < nx || (i === 0 && t < nx)) { const al = a * K; if (al > 0.003) { txt(s[1], 540, EQ1, 56, s[3], al, U); txt(s[2], 540, EQ2, 50, DARK, al, U); } }
  }
}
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
  if (t >= DUR) t -= DUR;
  const K = 1 - seg(t, DUR - 0.06, DUR);
  render3d(t); cells(t, K); info(t, K); captions(t);
});
window.__draw && window.__draw(0);
