// MAGNET IN A PIPE: full-frame three.js (PBR copper, acrylic, brand colours) under a thin 2D caption layer. All numbers come from build.mjs (asserted physics).
import * as THREE from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
const { T, MOTION, NUM, RINGS, DIR, GEO } = window.__CFG;
const V = CV({ title: "", sub: "", titleSize: 50, titleY: 285, banner: { x: 0, y: 1000, w: 1080, h: 10 }, stages: [{ t0: 0, l1: "", l2: "" }], handleY: 1476, handleAlpha: 0.5, handleSize: 34 });
const { RED, BLUE, PURPLE, clamp, ez, seg, lerp, txt, rrect, ctx } = V;
const DUR = V.DUR, INK = "rgba(20,33,61,.94)", U = { upright: true, bold: true };
const HZ = MOTION.hz, smp = (a, t) => { const x = clamp(t, 0, DUR) * HZ, i = Math.min(a.length - 2, Math.floor(x)), f = x - i; return a[i] * (1 - f) + a[i + 1] * f; };
// ---------------------------------------------------------------- three.js
const DPR = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
const gl = document.getElementById("gl");
const renderer = new THREE.WebGLRenderer({ canvas: gl, antialias: window.devicePixelRatio < 1.5, alpha: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(DPR); renderer.setSize(1080, 1920, false); renderer.setClearColor(0x000000, 0);
renderer.outputColorSpace = THREE.SRGBColorSpace; renderer.toneMapping = THREE.NeutralToneMapping; renderer.toneMappingExposure = 1.0;
const pmrem = new THREE.PMREMGenerator(renderer);
const scene = new THREE.Scene(); scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.03).texture; scene.environmentIntensity = 1.5;
const col = (h) => new THREE.Color(h);
const M = {
  copper: new THREE.MeshPhysicalMaterial({ color: col("#f0a068"), metalness: 1, roughness: 0.28, clearcoat: 0.3, clearcoatRoughness: 0.3, envMapIntensity: 2.4, side: THREE.DoubleSide }),
  section: new THREE.MeshPhysicalMaterial({ color: col("#ffd2ad"), metalness: 0.3, roughness: 0.4, side: THREE.DoubleSide }),
  acrylic: new THREE.MeshPhysicalMaterial({ color: col("#9cc4ff"), metalness: 0, roughness: 0.04, clearcoat: 1, clearcoatRoughness: 0.03, transparent: true, opacity: 0.4, side: THREE.DoubleSide, depthWrite: false, envMapIntensity: 1.6 }),
  rimA: new THREE.MeshPhysicalMaterial({ color: col("#eaf4ff"), metalness: 0, roughness: 0.1, clearcoat: 1, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false }),
  north: new THREE.MeshPhysicalMaterial({ color: col("#ff0a4a"), metalness: 0.35, roughness: 0.2, clearcoat: 1, clearcoatRoughness: 0.08 }),
  south: new THREE.MeshPhysicalMaterial({ color: col("#f4f7ff"), metalness: 0.45, roughness: 0.2, clearcoat: 1, clearcoatRoughness: 0.1, envMapIntensity: 1.6 }),
  ring: new THREE.MeshStandardMaterial({ color: col("#2b3558"), metalness: 0.8, roughness: 0.3 }), foot: new THREE.MeshPhysicalMaterial({ color: col("#cdd6f0"), metalness: 0.4, roughness: 0.3, clearcoat: 0.6 }),
  base: new THREE.MeshPhysicalMaterial({ color: col("#f1f4fd"), metalness: 0.15, roughness: 0.38, clearcoat: 0.8, clearcoatRoughness: 0.2 }),
  pin: new THREE.MeshStandardMaterial({ color: col("#cfd6ea"), metalness: 0.9, roughness: 0.2, transparent: true }),
};
const glowMat = (hex) => new THREE.MeshBasicMaterial({ color: col(hex), transparent: true, depthWrite: false });
const lathe = (pts, seg, p0, pl) => new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), seg, p0, pl);
const mesh = (g, m, x = 0, y = 0, z = 0) => { const o = new THREE.Mesh(g, m); o.position.set(x, y, z); return o; };
const { RI, RO, RM, LM, LT, YB, YH, YR } = GEO, WALLMID = 0.5 * (RI + RO);
function shell(grp, mat, secMat, p0, pl) {                                              // thick-walled tube segment (phi from p0 for pl), top rim at y = 0, bottom at y = -LT
  const full = pl > 6.2, sg = full ? 72 : 36;
  grp.add(mesh(lathe([[RO, -LT], [RO, 0]], sg, p0, pl), mat), mesh(lathe([[RI, -LT], [RI, 0]], sg, p0, pl), mat), mesh(lathe([[RI, 0], [RO, 0]], sg, p0, pl), mat), mesh(lathe([[RI, -LT], [RO, -LT]], sg, p0, pl), mat));
  if (!full) for (const ph of [p0, p0 + pl]) { const q = mesh(new THREE.PlaneGeometry(RO - RI, LT), secMat); q.position.set(WALLMID * Math.sin(ph), -LT / 2, WALLMID * Math.cos(ph)); q.rotation.y = ph - Math.PI / 2; grp.add(q); }
}
const XP = -2.0, XC = 2.0;                                                              // plastic (left), copper (right)
const plastic = new THREE.Group(); plastic.position.x = XP; shell(plastic, M.acrylic, M.acrylic, 0, Math.PI * 2); scene.add(plastic);
const copper = new THREE.Group(); copper.position.x = XC; scene.add(copper);
const cBack = new THREE.Group(), cFront = new THREE.Group(); copper.add(cBack, cFront);
shell(cBack, M.copper, M.section, Math.PI / 2, Math.PI);
const frontMat = M.copper.clone(); frontMat.transparent = true; const frontSec = M.section.clone(); frontSec.transparent = true;
shell(cFront, frontMat, frontSec, -Math.PI / 2, Math.PI);
// base plate and feet
scene.add(mesh(new THREE.BoxGeometry(8.4, 1.3, 3.6), M.base, 0, YB - 0.65, 0));
for (const x of [XP, XC]) scene.add(mesh(new THREE.CylinderGeometry(RO + 0.18, RO + 0.18, 0.18, 48), M.foot, x, YB + 0.09, 0));
// magnets
function magnet() { const g = new THREE.Group(); g.add(mesh(new THREE.CylinderGeometry(RM, RM, LM / 2 - 0.01, 48), M.north, 0, LM / 4 + 0.005, 0), mesh(new THREE.CylinderGeometry(RM, RM, LM / 2 - 0.01, 48), M.south, 0, -LM / 4 - 0.005, 0), mesh(new THREE.CylinderGeometry(RM + 0.01, RM + 0.01, 0.02, 48), M.ring)); return g; }
const magP = magnet(), magC = magnet(); scene.add(magP, magC);
// holding pins (they let go at the release)
const pinP = mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.5, 16), M.pin.clone()), pinC = mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.5, 16), M.pin.clone()); scene.add(pinP, pinC);
// eddy-current rings (+ moving arrowheads) inside the copper tube, and the two force arrows
const RC = [col("#b026ff"), col("#1f9bff")];                                            // counter-clockwise (above the magnet) / clockwise (below), seen from above
const rings = [];
for (const k of [0, 1]) for (const side of [1, -1]) {
  const sense = side > 0 ? DIR.up : DIR.dn, mat = glowMat(sense > 0 ? "#b026ff" : "#1f9bff"), r = mesh(new THREE.TorusGeometry(0.72, 0.085, 14, 72), mat); r.rotation.x = Math.PI / 2; copper.add(r);
  const cones = []; for (let i = 0; i < (k === 0 ? 6 : 0); i++) { const c = mesh(new THREE.ConeGeometry(0.17, 0.42, 14), glowMat(sense > 0 ? "#8a1fe0" : "#0a66d6")); copper.add(c); cones.push(c); }
  rings.push({ k, side, sense, r, mat, cones, w: RINGS[k].w, z: RINGS[k].z });
}
function arrow(hex) { const g = new THREE.Group(), m = new THREE.MeshBasicMaterial({ color: col(hex), transparent: true }); const sh = mesh(new THREE.CylinderGeometry(0.075, 0.075, 1, 14), m), hd = mesh(new THREE.ConeGeometry(0.2, 0.42, 18), m); g.add(sh, hd); g.userData = { sh, hd, m }; copper.add(g); return g; }
const arUp = arrow("#ff0a4a"), arDn = arrow("#0a84ff");
function setArrow(a, y0, len, dir, alpha) {                                              // from y0 along dir (+1 up, -1 down), total length len (head included)
  const { sh, hd, m } = a.userData; a.visible = alpha > 0.003 && len > 0.06; m.opacity = alpha; if (!a.visible) return;
  const hl = Math.min(0.42, len * 0.4), sl = Math.max(0.01, len - hl);
  sh.scale.y = sl; sh.position.y = y0 + (dir * sl) / 2; hd.scale.y = hl / 0.42; hd.position.y = y0 + dir * (sl + hl / 2); hd.rotation.x = dir > 0 ? 0 : Math.PI;
}
// impact shock ring on the base under the plastic tube
const shock = mesh(new THREE.RingGeometry(0.9, 1.0, 64), glowMat("#ff4d86")); shock.rotation.x = -Math.PI / 2; shock.position.set(XP, YB + 0.22, 0); scene.add(shock);
// lights
scene.add(new THREE.HemisphereLight(0xffffff, 0xd8d0ff, 0.55));
const key = new THREE.DirectionalLight(0xffffff, 1.9); key.position.set(-6, 14, 14); scene.add(key);
const rim = new THREE.DirectionalLight(0xbfd8ff, 1.0); rim.position.set(9, 4, -8); scene.add(rim);
const cam = new THREE.PerspectiveCamera(28, 1080 / 1920, 0.5, 400);
// ---------------------------------------------------------------- camera: cinematic path
const K0 = -0.7, CYB = -48.4, CYE = -47.4, rad = Math.PI / 180;
const ph = (t) => Math.sin((2 * Math.PI * t) / DUR);
function camState(t) {
  const yp = smp(MOTION.yP, t), yc = smp(MOTION.yC, t);
  let cy = K0, D = 26, az = 9 * rad, cx = 0;
  if (t >= T.rel) {                                                                      // whip down with the plastic magnet, hold at the base, tilt up to the copper magnet
    const wd = seg(t, T.rel + 0.04, T.rel + 0.2), cyP = Math.max(CYB, yp - 1.5);
    cy = lerp(K0, cyP, wd);
    const wu = seg(t, 1.7, 2.5); cy = lerp(cy, yc, wu);
    D = lerp(26, 13, seg(t, 2.2, 3.4)); az = lerp(9 * rad, -14 * rad, seg(t, 2.2, 4.6)); cx = lerp(0, XC, seg(t, 2.2, 3.4));
    const we = seg(t, T.cland + 0.25, T.cland + 1.7); cy = lerp(cy, CYE, we); D = lerp(D, 38, we); az = lerp(az, 10 * rad, we); cx = lerp(cx, 0, we);
    az += 16 * rad * seg(t, T.cland + 1.7, T.close0) * (1 - seg(t, T.close0, T.close0 + 0.5)); const wb = seg(t, T.close0 + 0.5, DUR - 0.1); cy = lerp(cy, K0, wb); D = lerp(D, 26, wb); az = lerp(az, 9 * rad, wb); cx = lerp(cx, 0, wb);
  }
  const sh = Math.exp(-Math.max(0, t - T.land) / 0.09) * (t >= T.land && t < T.land + 0.6 ? 1 : 0) * Math.sin(70 * (t - T.land)) * 0.13;   // short shake at the impact
  az += 6 * rad * ph(t) * (t < 3 || t > DUR - 1.2 ? 1 : 0.3); D += 0.6 * ph(t);
  return { cy: cy + sh, D, az, cx, el: 5 * rad };
}
function applyCam(t) {
  const c = camState(t);
  cam.position.set(c.cx + c.D * Math.sin(c.az) * Math.cos(c.el), c.cy + c.D * Math.sin(c.el), c.D * Math.cos(c.az) * Math.cos(c.el));
  cam.lookAt(c.cx, c.cy, 0); cam.updateMatrixWorld(); cam.updateProjectionMatrix();
}
const proj = (x, y, z = 0) => { const v = new THREE.Vector3(x, y, z).project(cam); return [((v.x + 1) / 2) * 1080, ((1 - v.y) / 2) * 1920]; };
// ring phase (accumulated, so the motion is a pure function of t)
const PH = [0]; for (let n = 1; n <= DUR * HZ; n++) PH.push(PH[n - 1] + (5.5 / HZ) * MOTION.vC[n]);
// ---------------------------------------------------------------- state at time t
function place(t) {
  const yp = smp(MOTION.yP, t), yc = smp(MOTION.yC, t), swapped = t >= T.swap;
  magP.position.set(XP, swapped ? YH : yp, 0); magC.position.set(XC, swapped ? YH : yc, 0);
  const hold = swapped ? YH : yc;
  // pins: up and away at the release, back down after the swap
  const pa = swapped ? seg(t, T.swap + 0.1, DUR - 0.2) : 1 - seg(t, T.rel, T.rel + 0.18);
  for (const [p, x] of [[pinP, XP], [pinC, XC]]) { p.position.set(x, YH + 0.5 + 0.25 + (1 - pa) * 7, 0); p.material.opacity = swapped ? pa : pa; p.visible = pa > 0.01; }
  // the copper tube opens (front half slides toward the camera and dissolves), closes before the loop
  const open = Math.max(0, seg(t, T.open0, T.open1) - seg(t, T.close0, T.close1));
  cFront.position.z = 4 * open; const fo = Math.max(0, 1 - 2.2 * open); frontMat.opacity = fo; frontSec.opacity = fo; cFront.visible = fo > 0.01;
  // eddy rings follow the copper magnet; strength follows its speed
  const vn = smp(MOTION.vC, t), rv = Math.max(0, seg(t, T.rings0, T.rings1) - seg(t, T.cland - 0.15, T.cland + 0.25) - seg(t, T.close0, T.close0 + 0.4)) * Math.min(1, vn * 1.0);
  const phs = PH[Math.min(PH.length - 1, Math.round(t * HZ))];
  for (const R of rings) {
    const y = yc + R.side * R.z, a = rv * Math.min(1, 0.25 + 0.85 * R.w);
    R.r.position.set(0, y, 0); R.mat.opacity = a * 0.95; R.r.visible = a > 0.01; R.r.scale.setScalar(1);
    R.r.scale.z = 1; for (let i = 0; i < R.cones.length; i++) {
      const s = R.sense, th = (i * Math.PI) / 3 - s * phs * (0.6 + 0.7 * R.w) , rr = 0.72, c = R.cones[i];
      c.position.set(rr * Math.cos(th), y, rr * Math.sin(th)); c.material.opacity = a; c.visible = a > 0.01;
      const tan = new THREE.Vector3(s * Math.sin(th), 0, -s * Math.cos(th)); c.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), tan);
    }
  }
  // force arrows: weight m g (down) and drag k v (up), equal at the terminal speed (|F_drag| / m g = v / v_t)
  const aa = seg(t, T.arr0, T.arr1) * (1 - seg(t, T.cland - 0.1, T.cland + 0.3)) * (1 - seg(t, T.close0, T.close0 + 0.3)), L = 0.7;
  setArrow(arUp, yc + LM / 2 + 0.12, L * vn, 1, aa); setArrow(arDn, yc - LM / 2 - 0.12, L, -1, aa);
  // impact ring
  const u = (t - T.land) / 0.5; shock.visible = u >= 0 && u < 1; if (shock.visible) { shock.scale.setScalar(0.9 + 3.2 * ez(u)); shock.material.opacity = 0.9 * (1 - u); }
}
// ---------------------------------------------------------------- 2D layer
const pill = (x, y, w, h, a) => { ctx.save(); ctx.globalAlpha = a; rrect(x - w / 2, y - h / 2, w, h, h / 2); ctx.fillStyle = "rgba(255,255,255,.80)"; ctx.shadowColor = "rgba(70,80,170,.25)"; ctx.shadowBlur = 24; ctx.fill(); ctx.shadowBlur = 0; ctx.lineWidth = 3; ctx.strokeStyle = "rgba(255,255,255,.95)"; ctx.stroke(); ctx.restore(); };
const veil = (a) => { if (a <= 0.003) return; ctx.save(); ctx.globalAlpha = a; const g = ctx.createLinearGradient(0, 0, 0, 660); g.addColorStop(0, "rgba(247,245,255,.55)"); g.addColorStop(0.22, "rgba(247,245,255,.86)"); g.addColorStop(0.7, "rgba(247,245,255,.74)"); g.addColorStop(1, "rgba(247,245,255,0)"); ctx.fillStyle = g; ctx.fillRect(0, 0, 1080, 660); ctx.restore(); };
// caption beats (outgoing gone before the incoming one appears)
const CAPS = [
  { a: 0, b: T.rel + 1.0, l1: "Why is it", l2: "falling so slowly?", c2: RED, size: 100 },
  { a: 2.5, b: 4.3, l1: "A moving magnet", l2: "makes eddy currents", c2: PURPLE, size: 76 },
  { a: 4.45, b: 6.7, l1: "Their field pushes back", l2: "on the magnet", c2: RED, size: 76 },
  { a: 6.85, b: T.close0 - 0.1, l1: "Drag k·v equals weight m·g", l2: "so v stays constant: " + NUM.vt.toFixed(2) + " m/s", c2: BLUE, size: 62, l1s: 62 },
  { a: DUR - 1.0, b: DUR + 1, l1: "Why is it", l2: "falling so slowly?", c2: RED, size: 100 },
];
const capA = (c, t) => seg(t, c.a, c.a + 0.22) * (1 - seg(t, c.b - 0.14, c.b));
const capAlpha = (c, i, t) => (i === 0 ? 1 - seg(t, c.b - 0.14, c.b) : i === CAPS.length - 1 ? seg(t, c.a, c.a + 0.5) : capA(c, t));   // the hook is fully shown at frame 0
const capsAlpha = (t) => Math.max(...CAPS.map((c, i) => capAlpha(c, i, t)));
function drawCaps(t) {
  CAPS.forEach((c, i) => {
    const a = capAlpha(c, i, t); if (a <= 0.003) return;
    txt(c.l1, 540, 324, c.l1s || c.size, INK, a, U); txt(c.l2, 540, 324 + (c.l1s || c.size) * 1.32, c.size, c.c2, a, { ...U, shadow: "rgba(255,0,68,.18)" });
  });
}
function drawPills(t) {
  const cnt = clamp(t - T.rel, 0, 1e9), xl = 270, xr = 810, y = 1372;
  let sL, sR, aL = 1, aR = 1;
  if (t < T.rel) { sL = "plastic"; sR = "copper"; }
  else if (t >= T.swap) { sL = "plastic"; sR = "copper"; aL = aR = seg(t, T.swap + 0.2, T.swap + 0.7); }
  else { sL = "plastic " + Math.min(cnt, T.land - T.rel).toFixed(2) + " s"; sR = "copper " + Math.min(cnt, T.cland - T.rel).toFixed(2) + " s"; aL = aR = (t > T.close0 ? 1 - seg(t, T.close0, T.close0 + 0.4) : 1); }
  const w = (s) => V.tw(s, 54, U) + 64;
  [[sL, xl, aL], [sR, xr, aR]].forEach(([s, x, a]) => { if (a > 0.003) { pill(x, y, Math.max(w(s), 300), 92, a); txt(s, x, y, 54, INK, a, U); } });
}
function drawForceLabels(t) {
  const aa = seg(t, T.arr0, T.arr1) * (1 - seg(t, T.cland - 0.1, T.cland + 0.3)) * (1 - seg(t, T.close0, T.close0 + 0.3)); if (aa <= 0.003) return;
  const yc = smp(MOTION.yC, t), vn = smp(MOTION.vC, t);
  const [xa, yu] = proj(XC, yc + LM / 2 + 0.12 + 0.35 * vn), [, yd] = proj(XC, yc - LM / 2 - 0.12 - 0.35), lx = Math.min(944, xa + 330);
  txt("k·v", lx, yu, 66, RED, aa, U); txt("m·g", lx, yd, 66, BLUE, aa, U);
}
V.run((t) => {
  if (t >= DUR) t -= DUR;
  place(t); applyCam(t); renderer.render(scene, cam); renderer.getContext().finish();
  veil(capsAlpha(t)); drawCaps(t); drawPills(t); drawForceLabels(t);
});
