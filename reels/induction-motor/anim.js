// Timeline for "INDUCTION MOTOR" (30.0 s, a seamless loop).
// A three.js scene (the motor, its parts, the winding currents, the rotating field, the bars) drawn from the time alone (hf-seek protocol) on a WebGL canvas,
// with a 2D overlay (labels, scope, readouts) on top; the captions are GSAP. The shared maths is MM (maths.js).
(function () {
  const CFG = window.__CFG;
  const { DUR, SWAPS, PA } = CFG;
  const M = MM;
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
  let curBanner = "#bn1",
    curCount = "#cn1",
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
    ft(curForm, { opacity: 1 }, { opacity: 0, duration: 0.15, ease: "power1.in" }, t);
    ft(n, { opacity: 0 }, { opacity: 1, duration: 0.2, ease: "power1.out" }, t + 0.16);
    curForm = n;
  }
  for (const [t, g] of SWAPS) {
    hit(t, "click", "#bn" + g);
    bnSwap("#bn" + g, t);
    const tc = Math.round((t + 0.2) * 10) / 10;
    hit(tc, "snap", "#cn" + g);
    cswap("#cn" + g, tc);
    fswap("#f" + g, tc);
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

  const rect = (x0, y0, x1, y1, color, width, alpha, blur, dash) =>
    line(
      [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
        [x0, y0],
      ],
      color,
      width,
      alpha,
      blur,
      dash,
    );
  const glyphL = (str, x, y, size, color, a) => {
    ctx.save();
    ctx.globalAlpha = a;
    ctx.fillStyle = color;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.font = `italic ${size}px KaTeX_Math`;
    ctx.fillText(str, x, y);
    ctx.restore();
  };
  const smoothstep = M.ss;
  const winf = (t, a, b, r = 0.3) => smoothstep((t - a) / r) * smoothstep((b - t) / r);

  // ================================================================ the 3D scene
  const T = THREE;
  const glc = document.getElementById("gl");
  const renderer = new T.WebGLRenderer({
    canvas: glc,
    antialias: true,
    alpha: true,
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(DPR);
  renderer.setSize(PA[2], PA[3], false);
  renderer.setClearColor(0x000000, 0);
  const scene = new T.Scene();
  const camera3 = new T.PerspectiveCamera(28, PA[2] / PA[3], 0.1, 100);
  scene.add(new T.AmbientLight(0xffffff, 0.9));
  const key = new T.DirectionalLight(0xffffff, 2.6);
  key.position.set(3, 7, 5);
  scene.add(key);
  const rim = new T.DirectionalLight(0x0088ff, 1.6);
  rim.position.set(-5, 2, -4);
  scene.add(rim);
  const fill = new T.DirectionalLight(0xff0044, 0.7);
  fill.position.set(4, -4, 3);
  scene.add(fill);
  const COL = {
    red: new T.Color(0xff0044),
    blue: new T.Color(0x0088ff),
    purple: new T.Color(0xb026ff),
    white: new T.Color(0xffffff),
  };
  const PHC = [COL.red, COL.blue, COL.purple];
  const iron = () =>
    new T.MeshStandardMaterial({ color: 0x8a90a4, metalness: 0.45, roughness: 0.5 });
  const steel = () =>
    new T.MeshStandardMaterial({ color: 0xc4c9d8, metalness: 0.6, roughness: 0.35 });
  const dark = () =>
    new T.MeshStandardMaterial({ color: 0x3b4054, metalness: 0.4, roughness: 0.6 });
  const edgeLines = (geo, op = 0.3, ang = 30) =>
    new T.LineSegments(
      new T.EdgesGeometry(geo, ang),
      new T.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: op }),
    );
  const D2R = Math.PI / 180;
  const polar = (r, phi, y) => new T.Vector3(r * Math.cos(phi), y, -r * Math.sin(phi));
  // extrude a shape (drawn in x, y) along the world y axis (depth), centred on y = 0
  const extrudeY = (shape, depth, curve = 48) => {
    const g = new T.ExtrudeGeometry(shape, { depth, bevelEnabled: false, curveSegments: curve });
    g.rotateX(-Math.PI / 2);
    g.translate(0, -depth / 2, 0);
    return g;
  };
  const discShape = (ro, ri) => {
    const s = new T.Shape();
    s.absarc(0, 0, ro, 0, TWO_PI, false);
    if (ri > 0) {
      const h = new T.Path();
      h.absarc(0, 0, ri, 0, TWO_PI, true);
      s.holes.push(h);
    }
    return s;
  };
  const addMesh = (parent, geo, mat, edges = 0) => {
    const m = new T.Mesh(geo, mat);
    parent.add(m);
    if (edges) parent.add(edgeLines(geo, edges));
    return m;
  };

  // ---- stator: laminated core with 12 slots, conductors and end turns
  const gStator = new T.Group();
  scene.add(gStator);
  {
    const R0 = 0.6,
      R1 = 0.8,
      hw = 0.075;
    const s = new T.Shape();
    s.absarc(0, 0, 1.0, 0, TWO_PI, false);
    const h = new T.Path();
    const pts = [];
    for (let j = 0; j < 12; j++) {
      const th = M.slotAngle(j),
        d0 = Math.asin(hw / R0),
        d1 = Math.asin(hw / R1);
      pts.push([R0, th - d0], [R1, th - d1], [R1, th + d1], [R0, th + d0]);
      const nx = M.slotAngle((j + 1) % 12) - (j === 11 ? -TWO_PI : 0) - d0;
      for (let q = 1; q <= 3; q++) pts.push([R0, th + d0 + ((nx - (th + d0)) * q) / 4]);
    }
    pts.forEach(([r, a], i) =>
      i === 0
        ? h.moveTo(r * Math.cos(a), r * Math.sin(a))
        : h.lineTo(r * Math.cos(a), r * Math.sin(a)),
    );
    h.closePath();
    s.holes.push(h);
    const geo = extrudeY(s, 0.9);
    addMesh(gStator, geo, iron(), 0.4);
  }
  const condMat = PHC.map(
    (c) =>
      new T.MeshStandardMaterial({
        color: c,
        emissive: c,
        emissiveIntensity: 0.3,
        metalness: 0.2,
        roughness: 0.5,
      }),
  );
  const cones = [];
  for (let j = 0; j < 12; j++) {
    const sl = M.SLOT[j],
      th = M.slotAngle(j);
    const cyl = new T.Mesh(new T.CylinderGeometry(0.036, 0.036, 1.3, 12), condMat[sl.phase]);
    cyl.position.copy(polar(0.7, th, 0));
    gStator.add(cyl);
    const cone = new T.Mesh(
      new T.ConeGeometry(0.075, 0.2, 12),
      new T.MeshBasicMaterial({ color: PHC[sl.phase], side: T.DoubleSide, transparent: true }),
    );
    cone.position.copy(polar(0.7, th, 0.62));
    gStator.add(cone);
    cones.push(cone);
  }
  const coilCurves = []; // {curve, k, dir}: the path of the current of every coil end (dir +1 on top, -1 at the bottom)
  const apex = [null, null, null]; // top end-turn apex of the first coil of each phase (for the labels)
  for (let j = 0; j < 12; j++) {
    const sl = M.SLOT[j];
    if (sl.sign < 0) continue;
    const k = sl.phase,
      idx = [...Array(12).keys()]
        .filter((q) => M.SLOT[q].phase === k && M.SLOT[q].sign > 0)
        .indexOf(j);
    for (const side of [1, -1]) {
      const th1 = M.slotAngle(j),
        rr = 0.9 + 0.025 * idx,
        yy = 0.66 + 0.06 * k + 0.03 * idx;
      const pts = [polar(0.7, th1, 0.62 * side), polar(rr - 0.05, th1, (yy - 0.04) * side)];
      for (let q = 0; q <= 18; q++) {
        const f = q / 18,
          ang = th1 + side * Math.PI * f;
        pts.push(polar(rr, ang, (yy + 0.08 * Math.sin(Math.PI * f)) * side));
      }
      pts.push(
        polar(rr - 0.05, th1 + side * Math.PI, (yy - 0.04) * side),
        polar(0.7, th1 + Math.PI, 0.62 * side),
      );
      const curve = new T.CatmullRomCurve3(pts);
      coilCurves.push({ curve, k, dir: side });
      gStator.add(new T.Mesh(new T.TubeGeometry(curve, 90, 0.022, 6), condMat[k]));
      if (side === 1 && idx === 0) apex[k] = polar(rr, th1 + Math.PI / 2, yy + 0.08);
    }
  }

  // ---- rotor: core, cage (20 bars + 2 end rings), shaft; every part sits in a parent (offset) holding a spinning child
  const gRotor = new T.Group();
  scene.add(gRotor);
  const mk = () => {
    const par = new T.Group(),
      spin = new T.Group();
    par.add(spin);
    gRotor.add(par);
    return [par, spin];
  };
  const [gCoreP, coreSpin] = mk();
  const [gCageP, cageSpin] = mk();
  const [gShaftP, shaftSpin] = mk();
  addMesh(coreSpin, new T.CylinderGeometry(0.575, 0.575, 0.9, 64), steel(), 0.3);
  const ringShape = discShape(0.575, 0.44);
  for (const y of [-0.5, 0.5]) {
    const m = new T.Mesh(
      extrudeY(ringShape, 0.07),
      new T.MeshStandardMaterial({ color: 0xd4d8e4, metalness: 0.7, roughness: 0.3 }),
    );
    m.position.y = y;
    cageSpin.add(m);
  }
  const barGeo = new T.CylinderGeometry(0.034, 0.034, 1.16, 10);
  const bars = new T.InstancedMesh(barGeo, new T.MeshBasicMaterial({ color: 0xffffff }), M.NBAR);
  cageSpin.add(bars);
  const tmpM = new T.Matrix4(),
    tmpC = new T.Color();
  for (let b = 0; b < M.NBAR; b++) {
    const ph = ((b + 0.5) * TWO_PI) / M.NBAR;
    tmpM.makeTranslation(0.545 * Math.cos(ph), 0, -0.545 * Math.sin(ph));
    bars.setMatrixAt(b, tmpM);
  }
  bars.instanceMatrix.needsUpdate = true;
  const mark = new T.Mesh(
    new T.BoxGeometry(0.46, 0.014, 0.034),
    new T.MeshBasicMaterial({ color: 0xffffff }),
  );
  mark.position.set(0.3, 0.64, 0);
  cageSpin.add(mark);
  // the shaft: lower half fixed, upper half (the free end) shrinks while the motor runs so that it does not hide the bars
  const shaftUp = new T.Group();
  shaftSpin.add(shaftUp);
  const keyBar = new T.Mesh(
    new T.BoxGeometry(0.05, 0.5, 0.05),
    new T.MeshBasicMaterial({ color: 0xffffff }),
  );
  keyBar.position.set(0.14, 1.65, 0);
  shaftUp.add(keyBar);
  const keyBar2 = keyBar.clone();
  keyBar2.position.set(0.14, -1.65, 0);
  shaftSpin.add(keyBar2);
  const shLo = addMesh(shaftSpin, new T.CylinderGeometry(0.14, 0.14, 1.9, 32), steel(), 0.25);
  shLo.position.y = -0.95;
  const shUp = addMesh(shaftUp, new T.CylinderGeometry(0.14, 0.14, 1.9, 32), steel(), 0.25);
  shUp.position.y = 0.95;
  for (const [par, y] of [
    [shaftSpin, -1.5],
    [shaftUp, 1.5],
  ]) {
    const r = new T.Mesh(
      new T.TorusGeometry(0.145, 0.012, 8, 32),
      new T.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.5 }),
    );
    r.rotation.x = Math.PI / 2;
    r.position.y = y;
    par.add(r);
  }

  // ---- housing: frame with fins and a terminal box, two end shields with a hub
  const gFrame = new T.Group(),
    gTop = new T.Group(),
    gBot = new T.Group();
  scene.add(gFrame, gTop, gBot);
  addMesh(gFrame, extrudeY(discShape(1.1, 1.02), 1.8), dark(), 0.25);
  for (let q = 0; q < 28; q++) {
    const a = (q * TWO_PI) / 28;
    const fin = new T.Mesh(new T.BoxGeometry(0.1, 1.7, 0.03), dark());
    fin.position.copy(polar(1.14, a, 0));
    fin.rotation.y = a;
    gFrame.add(fin);
  }
  const tbox = new T.Mesh(new T.BoxGeometry(0.34, 0.5, 0.5), dark());
  tbox.position.set(1.32, 0.0, 0);
  gFrame.add(tbox);
  const tcap = new T.Mesh(
    new T.BoxGeometry(0.36, 0.04, 0.52),
    new T.MeshStandardMaterial({ color: 0x0088ff, emissive: 0x0088ff, emissiveIntensity: 0.5 }),
  );
  tcap.position.set(1.32, 0.27, 0);
  gFrame.add(tcap);
  for (const [g, sgn] of [
    [gTop, 1],
    [gBot, -1],
  ]) {
    const sh = new T.Mesh(extrudeY(discShape(1.1, 0.17), 0.3), dark());
    sh.position.y = 1.05 * sgn;
    g.add(sh);
    const el_ = edgeLines(sh.geometry, 0.25);
    el_.position.set(0, 1.05 * sgn, 0);
    g.add(el_);
    const hub = new T.Mesh(new T.CylinderGeometry(0.34, 0.34, 0.14, 40, 1, true), dark());
    const hubTop = new T.Mesh(extrudeY(discShape(0.34, 0.17), 0.14), steel());
    hubTop.position.y = (1.2 + 0.07) * sgn;
    g.add(hubTop);
    hub.visible = false;
    for (let q = 0; q < 8; q++) {
      const a = (q * TWO_PI) / 8;
      const bolt = new T.Mesh(new T.CylinderGeometry(0.045, 0.045, 0.06, 10), steel());
      bolt.position.copy(polar(0.93, a, 1.22 * sgn));
      g.add(bolt);
    }
  }

  // ---- the field: a ring of bars around the gap (red = flux out of the rotor, blue = into it), flux loops, phase arrows, force cones
  const NR = 72;
  const ringBars = new T.InstancedMesh(
    new T.BoxGeometry(1, 0.03, 0.04),
    new T.MeshBasicMaterial({ color: 0xffffff, transparent: true }),
    NR,
  );
  scene.add(ringBars);
  const loops = [0.2, 0.45, -0.2, -0.45].map((s) => {
    const N = 80;
    const geo = new T.BufferGeometry();
    geo.setAttribute("position", new T.BufferAttribute(new Float32Array(N * 3), 3));
    const ln = new T.Line(
      geo,
      new T.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.8 }),
    );
    ln.frustumCulled = false;
    scene.add(ln);
    const dots = [0, 1, 2].map(() => {
      const d = new T.Mesh(
        new T.SphereGeometry(0.035, 10, 10),
        new T.MeshBasicMaterial({ color: 0xffffff, transparent: true }),
      );
      scene.add(d);
      return d;
    });
    return { s, N, ln, dots };
  });
  const mkArrow = (color) => {
    const g = new T.Group();
    const sh = new T.Mesh(
      new T.CylinderGeometry(0.022, 0.022, 1, 10).translate(0, 0.5, 0),
      new T.MeshBasicMaterial({ color, transparent: true }),
    );
    const cn = new T.Mesh(
      new T.ConeGeometry(0.07, 0.16, 14).translate(0, 0.08, 0),
      new T.MeshBasicMaterial({ color, transparent: true }),
    );
    g.add(sh, cn);
    g.userData = { sh, cn };
    scene.add(g);
    return g;
  };
  const Y3 = new T.Vector3(0, 1, 0);
  const setArrow = (g, from, vec, alpha) => {
    const len = vec.length();
    g.visible = alpha > 0.01 && len > 0.02;
    if (!g.visible) return;
    g.position.copy(from);
    g.quaternion.setFromUnitVectors(Y3, vec.clone().multiplyScalar(1 / len));
    const hl = Math.min(0.16, len * 0.5);
    g.userData.sh.scale.set(1, Math.max(0.001, len - hl), 1);
    g.userData.cn.position.y = len - hl;
    g.userData.cn.scale.set(hl / 0.16, hl / 0.16, hl / 0.16);
    g.userData.sh.material.opacity = alpha;
    g.userData.cn.material.opacity = alpha;
  };
  const phArrows = PHC.map((c) => mkArrow(c));
  const sumArrow = mkArrow(0xffffff);
  const forceCones = new T.InstancedMesh(
    new T.ConeGeometry(0.04, 1, 10).translate(0, 0.5, 0),
    new T.MeshBasicMaterial({ color: 0xffffff, transparent: true }),
    M.NBAR,
  );
  scene.add(forceCones);

  // moving dots on the coils: the current is an alternating flow, so the charge slides to and fro by the integral of i = A sin(wt - alpha)
  const NDOT = 4;
  const dots = new T.InstancedMesh(
    new T.SphereGeometry(0.05, 10, 10),
    new T.MeshBasicMaterial({ color: 0xffffff }),
    coilCurves.length * NDOT,
  );
  scene.add(dots);
  coilCurves.forEach((c, i) => {
    for (let q = 0; q < NDOT; q++) dots.setColorAt(i * NDOT + q, PHC[c.k]);
  });
  dots.instanceColor.needsUpdate = true;
  const dotPts = coilCurves.map((c) => c.curve.getSpacedPoints(120));
  // ================================================================ the scene as a function of time
  const cur = { p: M.parts(0) };
  const lerp3 = (a, b, f) => a.clone().lerp(b, f);
  function updateScene(t) {
    const x = M.wrap(t);
    const p = M.parts(x);
    cur.p = p;
    gTop.position.y = p.top;
    gBot.position.y = p.bot;
    gFrame.position.y = p.frame;
    gRotor.position.y = p.rotorDy;
    gCoreP.position.x = p.coreDx;
    gCageP.position.x = p.cageDx;
    gShaftP.position.y = p.shaftDy;
    const th = M.thetaR(x);
    coreSpin.rotation.y = th;
    cageSpin.rotation.y = th;
    shaftSpin.rotation.y = th;
    // windings glow with the current of their phase; the cones show its direction in every slot
    for (let k = 0; k < 3; k++) condMat[k].emissiveIntensity = 0.12 + 0.95 * Math.abs(M.iPh(x, k));
    for (let j = 0; j < 12; j++) {
      const sl = M.SLOT[j],
        i = sl.sign * M.iPh(x, sl.phase);
      cones[j].scale.set(1, i >= 0 ? Math.max(0.05, Math.abs(i)) : -Math.max(0.05, Math.abs(i)), 1);
      cones[j].material.opacity = 0.35 + 0.65 * Math.abs(i);
    }
    shaftUp.scale.y =
      1 - 0.82 * smoothstep((x - M.TT.RUN_ON) / 1.2) * (1 - smoothstep((x - M.TT.RUN_OFF) / 1.2));
    // the bars: colour = direction of the current, strength = size (only while the motor runs and the cage is home)
    const run = smoothstep((x - M.TT.RUN_ON) / 1.2) * (1 - smoothstep((x - M.TT.RUN_OFF) / 1.2));
    for (let b = 0; b < M.NBAR; b++) {
      const i = M.iBar(x, b) * run;
      const base = tmpC.setRGB(0.66, 0.69, 0.78);
      const col = (i >= 0 ? COL.red : COL.blue).clone().multiplyScalar(0.25 + 0.75 * Math.abs(i));
      const c = base.clone().lerp(col, Math.min(1, Math.abs(i) * 1.15));
      bars.setColorAt(b, c);
    }
    bars.instanceColor.needsUpdate = true;
    // the ring of B bars (only in the stages that talk about the field)
    const aF = winf(x, M.WIN.rotf[0], M.WIN.slip[1], 0.5);
    ringBars.visible = aF > 0.01;
    ringBars.material.opacity = 0.9 * aF;
    if (ringBars.visible) {
      for (let q = 0; q < NR; q++) {
        const ph = (q * TWO_PI) / NR,
          B = M.Bgap(x, ph) / 1.5,
          len = Math.max(0.004, 0.28 * Math.abs(B)),
          rc = 0.5875 + (B >= 0 ? len / 2 : -len / 2);
        tmpM.makeRotationY(ph);
        tmpM.scale(new T.Vector3(len, 1, 1));
        tmpM.setPosition(rc * Math.cos(ph), 0.64, -rc * Math.sin(ph));
        ringBars.setMatrixAt(q, tmpM);
        ringBars.setColorAt(q, B >= 0 ? COL.red : COL.blue);
      }
      ringBars.instanceMatrix.needsUpdate = true;
      ringBars.instanceColor.needsUpdate = true;
    }
    // flux loops through the rotor and round the stator yoke, turning with the field
    const aL = winf(x, M.WIN.rotf[0], M.WIN.rotf[1] + 0.4, 0.4);
    const thF = M.thetaF(x);
    for (const lp of loops) {
      lp.ln.visible = aL > 0.01;
      lp.dots.forEach((d) => (d.visible = aL > 0.01));
      if (aL <= 0.01) continue;
      lp.ln.material.opacity = 0.8 * aL;
      const rho = 0.9,
        s = lp.s,
        L = Math.sqrt(rho * rho - s * s),
        del = Math.asin(s / rho);
      const pts = [];
      const n1 = 28,
        n2 = lp.N - n1;
      const du = [Math.cos(thF), Math.sin(thF)],
        nu = [-Math.sin(thF), Math.cos(thF)];
      for (let q = 0; q < n1; q++) {
        const lam = -L + (2 * L * q) / (n1 - 1);
        pts.push([s * nu[0] + lam * du[0], s * nu[1] + lam * du[1]]);
      }
      const a0 = thF + del,
        a1 = s > 0 ? thF + Math.PI - del : thF - Math.PI - del;
      for (let q = 0; q < n2; q++) {
        const f = (q + 1) / n2,
          a = a0 + (a1 - a0) * f;
        pts.push([rho * Math.cos(a), rho * Math.sin(a)]);
      }
      // the line is drawn chord (-L .. +L) then the arc from +L round to -L: the points above are in that order
      const pa = lp.ln.geometry.attributes.position;
      pts.forEach(([u, v], q) => pa.setXYZ(q, u, 0.68, -v));
      pa.needsUpdate = true;
      lp.dots.forEach((d, k) => {
        const f = (((x / 2.4 + k / 3) % 1) + 1) % 1,
          q = Math.min(lp.N - 1, Math.floor(f * (lp.N - 1)));
        d.position.set(pts[q][0], 0.7, -pts[q][1]);
        d.material.opacity = aL;
      });
    }
    // phase arrows: one per winding on its own axis (stage 7), added tip to tail (stage 8), then the sum alone (it is the rotating field)
    const aAx = winf(x, M.TT.S7, M.WIN.slip[1] + 0.2, 0.35);
    const merge = M.ez((x - M.TT.S8) / 1.2);
    const fade = 1 - smoothstep((x - M.WIN.rotf[1]) / 0.6);
    const U = 0.6;
    let tipPos = new T.Vector3(0, 1.05, 0);
    const origin = new T.Vector3(0, 1.05, 0);
    for (let k = 0; k < 3; k++) {
      const i = M.iPh(x, k) * U,
        v = polar(Math.abs(i), M.ALPHA[k] + (i < 0 ? Math.PI : 0), 0);
      const from = lerp3(origin, tipPos, merge);
      setArrow(phArrows[k], from, v, aAx * fade);
      tipPos = from.clone().add(v);
    }
    const sumV = polar(1.5 * U, thF, 0);
    setArrow(sumArrow, origin, sumV, aAx * smoothstep((x - (M.TT.S8 + 1.0)) / 0.8));
    // force cones on the bars (stage 10): along the motion of the field, length ~ i_b * B
    const aFo = winf(x, M.TT.S10, M.TT.S11, 0.4);
    forceCones.visible = aFo > 0.01;
    forceCones.material.opacity = aFo;
    if (forceCones.visible) {
      for (let b = 0; b < M.NBAR; b++) {
        const ph = M.barAngle(x, b),
          f = M.fBar(x, b),
          len = 0.05 + 0.34 * f;
        const tang = new T.Vector3(-Math.sin(ph), 0, -Math.cos(ph));
        const q = new T.Quaternion().setFromUnitVectors(Y3, tang);
        const pos = polar(0.545, ph, 0.74);
        tmpM.compose(pos, q, new T.Vector3(1, len, 1));
        forceCones.setMatrixAt(b, tmpM);
      }
      forceCones.instanceMatrix.needsUpdate = true;
    }
    // the current dots (stages with the three currents)
    const aD = winf(x, M.WIN.ph[0] - 0.1, M.WIN.rotf[1], 0.5);
    dots.visible = aD > 0.01;
    if (dots.visible) {
      coilCurves.forEach((c, i) => {
        const cur_ = M.iPh(x, c.k),
          sw = 0.075 * Math.sin(M.WS * M.wrap(x) - M.ALPHA[c.k]) * c.dir;
        for (let q = 0; q < NDOT; q++) {
          const u = Math.min(0.99, Math.max(0.01, 0.12 + (0.76 * q) / (NDOT - 1) + sw));
          const p = dotPts[i][Math.round(u * 120)];
          const s = aD * (0.45 + 0.9 * Math.abs(cur_));
          tmpM.compose(p, new T.Quaternion(), new T.Vector3(s, s, s));
          dots.setMatrixAt(i * NDOT + q, tmpM);
        }
      });
      dots.instanceMatrix.needsUpdate = true;
    }
    // the camera
    const [az, el, d, ty, vo] = M.camera(x);
    const a = az * D2R,
      e = el * D2R;
    camera3.position.set(
      d * Math.cos(e) * Math.sin(a),
      ty + d * Math.sin(e),
      d * Math.cos(e) * Math.cos(a),
    );
    camera3.lookAt(0, ty, 0);
    camera3.setViewOffset(PA[2], PA[3], 0, vo, PA[2], PA[3]);
    camera3.updateMatrixWorld(true);
    camera3.updateProjectionMatrix();
    renderer.render(scene, camera3);
  }
  const proj = (v) => {
    const q = v.clone().project(camera3);
    return [PA[0] + (q.x * 0.5 + 0.5) * PA[2], PA[1] + (-q.y * 0.5 + 0.5) * PA[3]];
  };

  // ================================================================ the overlay: labels with leader lines, the scope, the readouts
  const P = (r, phi, y) => new T.Vector3(r * Math.cos(phi), y, -r * Math.sin(phi));
  const W = M.WIN;
  const LABELS = [
    // taking it apart
    {
      txt: "END SHIELD",
      col: WHITE,
      win: W.parts,
      at: () => new T.Vector3(1.1, 1.05 + cur.p.top, 0),
      dx: 70,
      dy: -26,
    },
    {
      txt: "FRAME",
      col: WHITE,
      win: W.parts,
      at: () => new T.Vector3(1.14, cur.p.frame, 0),
      dx: 80,
      dy: -6,
    },
    {
      txt: "STATOR",
      col: PURPLE,
      win: W.parts,
      at: () => new T.Vector3(1.0, 0, 0),
      dx: 80,
      dy: 12,
    },
    {
      txt: "ROTOR",
      col: RED,
      win: W.parts,
      at: () => new T.Vector3(0.58, cur.p.rotorDy, 0),
      dx: 80,
      dy: 0,
    },
    {
      txt: "END SHIELD",
      col: WHITE,
      win: W.parts,
      at: () => new T.Vector3(1.1, -1.05 + cur.p.bot, 0),
      dx: 70,
      dy: 20,
    },
    {
      txt: "SHAFT",
      col: WHITE,
      win: W.parts,
      at: () => new T.Vector3(0.14, -1.3 + cur.p.rotorDy, 0),
      dx: -90,
      dy: 10,
    },
    // the stator
    {
      txt: "LAMINATED IRON CORE",
      col: WHITE,
      win: W.stator,
      at: () => P(0.95, -0.5, 0.45),
      dx: 90,
      dy: 40,
    },
    {
      txt: "SLOT",
      col: WHITE,
      win: W.stator,
      at: () => P(0.7, M.slotAngle(6), 0.45),
      dx: -80,
      dy: 50,
    },
    { txt: "WINDING a", col: RED, win: W.stator, at: () => apex[0], dx: -30, dy: -50 },
    { txt: "WINDING b", col: BLUE, win: W.stator, at: () => apex[1], dx: 40, dy: -50 },
    { txt: "WINDING c", col: PURPLE, win: W.stator, at: () => apex[2], dx: 70, dy: -20 },
    // the rotor
    {
      txt: "SHAFT",
      col: WHITE,
      win: W.rotor,
      at: () => new T.Vector3(0.14, -1.0 + cur.p.rotorDy + cur.p.shaftDy, 0),
      dx: 0,
      dy: 70,
    },
    {
      txt: "IRON CORE",
      col: WHITE,
      win: W.rotor,
      at: () => new T.Vector3(-0.5 + cur.p.coreDx, 0.1 + cur.p.rotorDy, 0.3),
      dx: -70,
      dy: -40,
    },
    {
      txt: "BARS + END RINGS = CAGE",
      col: RED,
      win: W.rotor,
      at: () => new T.Vector3(0.6 + cur.p.cageDx, -0.45 + cur.p.rotorDy, 0.1),
      dx: 30,
      dy: 90,
    },
    // it has no wire
    {
      txt: "NO WIRE TO THE ROTOR",
      col: BLUE,
      win: W.noconn,
      at: () => new T.Vector3(0.45, 0.62, -0.1),
      dx: 130,
      dy: -190,
    },
    // the three windings
    { txt: "PHASE a", col: RED, win: W.ph, at: () => apex[0], dx: -30, dy: -60 },
    { txt: "PHASE b", col: BLUE, win: W.ph, at: () => apex[1], dx: 40, dy: -60 },
    { txt: "PHASE c", col: PURPLE, win: W.ph, at: () => apex[2], dx: 70, dy: -30 },
    // the arrows
    ...[0, 1, 2].map((k) => ({
      txt: "B" + M.PHASE_NAMES[k],
      col: [RED, BLUE, PURPLE][k],
      win: W.axes,
      at: () => P(0.7, M.ALPHA[k], 1.05),
      dx: 38 * Math.cos(M.ALPHA[k]),
      dy: -38 * Math.sin(M.ALPHA[k]),
    })),
    {
      txt: "ROTATING FIELD",
      col: WHITE,
      win: W.rotf,
      at: () => P(0.9, M.thetaF(cur.t), 1.05),
      dx: 70,
      dy: -40,
    },
    {
      txt: "N",
      col: RED,
      win: W.rotf,
      at: () => P(1.1, M.thetaF(cur.t), 0.7),
      dx: 0,
      dy: 0,
      big: true,
    },
    {
      txt: "S",
      col: BLUE,
      win: W.rotf,
      at: () => P(1.1, M.thetaF(cur.t) + Math.PI, 0.7),
      dx: 0,
      dy: 0,
      big: true,
    },
    {
      txt: "FIELD",
      col: WHITE,
      win: W.slip,
      at: () => P(0.9, M.thetaF(cur.t), 1.05),
      dx: 60,
      dy: -30,
    },
    {
      txt: "ROTOR MARK",
      col: WHITE,
      win: W.slip,
      at: () => P(0.62, M.thetaR(cur.t), 0.66),
      dx: -60,
      dy: 50,
    },
  ];
  cur.t = 0;
  function drawLabels(t) {
    for (const L of LABELS) {
      const a = winf(t, L.win[0], L.win[1], 0.35);
      if (a < 0.01) continue;
      const v = L.at();
      const [sx, sy] = proj(v);
      const tx_ = sx + L.dx,
        ty_ = sy + L.dy;
      if (!L.big) {
        line(
          [
            [sx, sy],
            [tx_, ty_],
          ],
          WHITE,
          1.5,
          0.55 * a,
          0,
        );
        dot(sx, sy, 4, WHITE, a, 0);
      }
      const size = L.big ? 44 : 22;
      ctx.save();
      ctx.font = `italic ${size}px KaTeX_Math`;
      const wd = ctx.measureText(L.txt).width;
      ctx.restore();
      const lx = L.big ? tx_ - wd / 2 : L.dx >= 0 ? tx_ + 4 : tx_ - wd - 4;
      glyphL(
        L.txt,
        Math.max(PA[0] + 14, Math.min(PA[0] + PA[2] - 14 - wd, lx)),
        ty_,
        size,
        L.col,
        a,
      );
    }
  }
  function drawScope(t) {
    const a = winf(t, W.scope[0], W.scope[1], 0.5);
    if (a < 0.01) return;
    const X0 = 140,
      X1 = 800,
      Y0 = 1042,
      AMP = 50;
    ctx.save();
    ctx.globalAlpha = 0.92 * a;
    ctx.fillStyle = "#0A0A10";
    ctx.beginPath();
    ctx.roundRect(PA[0] + 14, 962, PA[2] - 28, 156, 22);
    ctx.fill();
    ctx.restore();
    rect(PA[0] + 14, 962, PA[0] + PA[2] - 14, 1118, WHITE, 1.2, 0.14 * a, 0);
    glyphL("THE THREE CURRENTS vs " + "wt", 118, 982, 20, WHITE, a);
    glyphL("50 HZ SHOWN 100 TIMES SLOWER", 600, 982, 18, WHITE, 0.7 * a);
    line(
      [
        [X0, Y0],
        [X1, Y0],
      ],
      WHITE,
      1.5,
      0.3 * a,
      0,
    );
    for (let q = 0; q <= 3; q++) {
      const xx = X0 + ((X1 - X0) * q) / 3;
      line(
        [
          [xx, Y0 - AMP - 6],
          [xx, Y0 + AMP + 6],
        ],
        WHITE,
        1,
        0.14 * a,
        0,
      );
      numText(String(q * 120), "°", xx, Y0 + AMP + 18, 17, WHITE, 0.7 * a);
    }
    const cols = [RED, BLUE, PURPLE];
    for (let k = 0; k < 3; k++) {
      const pts = [];
      for (let q = 0; q <= 120; q++) {
        const th = (TWO_PI * q) / 120;
        pts.push([X0 + ((X1 - X0) * q) / 120, Y0 - AMP * Math.cos(th - M.ALPHA[k])]);
      }
      line(pts, cols[k], 3, 0.9 * a, 8);
    }
    const ph = M.wrap(t) * M.WS;
    const fr = (((ph / TWO_PI) % 1) + 1) % 1,
      cx = X0 + (X1 - X0) * fr;
    line(
      [
        [cx, Y0 - AMP - 8],
        [cx, Y0 + AMP + 8],
      ],
      WHITE,
      2,
      0.9 * a,
      6,
    );
    for (let k = 0; k < 3; k++) {
      const v = M.iPh(t, k);
      dot(cx, Y0 - AMP * v, 6.5, cols[k], a, 12);
      numText(
        (v >= 0 ? "+" : "-") + Math.abs(v).toFixed(2),
        "",
        826,
        1010 + 30 * k,
        20,
        cols[k],
        a,
        "left",
      );
      glyph("i" + M.PHASE_NAMES[k], 855, 1010 + 30 * k, 20, cols[k], a);
    }
  }
  function drawLegend(t) {
    const a = winf(t, W.bars[0], W.force[1], 0.4);
    if (a < 0.01) return;
    dot(PA[0] + 40, PA[1] + 44, 9, RED, a, 10);
    glyphL("CURRENT TOWARD YOU", PA[0] + 58, PA[1] + 44, 20, WHITE, a);
    dot(PA[0] + 40, PA[1] + 76, 9, BLUE, a, 10);
    glyphL("CURRENT AWAY FROM YOU", PA[0] + 58, PA[1] + 76, 20, WHITE, a);
    const af = winf(t, W.force[0], W.force[1], 0.4);
    if (af > 0.01) {
      glyphL("WHITE CONES: FORCE ON EACH BAR", PA[0] + 28, PA[1] + 108, 20, WHITE, af);
    }
  }
  function drawSlipNumber(t) {
    const a = winf(t, W.slip[0], W.slip[1], 0.4);
    if (a < 0.01) return;
    const lag = (((((M.thetaF(t) - M.thetaR(t)) * 180) / Math.PI) % 360) + 360) % 360;
    glyphL("FIELD AHEAD OF THE ROTOR MARK BY", PA[0] + 28, PA[1] + 44, 20, WHITE, a);
    numText(String(Math.round(lag)), "°", PA[0] + 28, PA[1] + 80, 34, PURPLE, a, "left");
  }
  function drawReadouts() {
    numText(String(M.NS_RPM), " rpm", 240, 1226, 46, WHITE, 1);
    numText(String(Math.round(M.N_RPM)), " rpm", 540, 1226, 46, RED, 1);
    numText((M.SLIP * 100).toFixed(1), "%", 840, 1226, 46, PURPLE, 1);
  }
  // the chain of cause and effect, lit step by step (the film has no voice: the picture has to carry it)
  const CHAIN = [
    ["3 CURRENTS", RED, [M.TT.S6, M.TT.S7]],
    ["ROTATING FIELD", BLUE, [M.TT.S7, M.TT.S9]],
    ["BAR CURRENTS", PURPLE, [M.TT.S9, M.TT.S10]],
    ["FORCE", RED, [M.TT.S10, M.TT.S11]],
    ["ROTOR TURNS", BLUE, [M.TT.S11, M.TT.S1]],
  ];
  function drawChain(t) {
    const a = winf(t, M.WIN.scope[0], M.TT.S1 - 0.3, 0.4);
    if (a < 0.01) return;
    ctx.save();
    ctx.font = "italic 23px KaTeX_Math";
    const ws = CHAIN.map((c) => ctx.measureText(c[0]).width + 30),
      gap = 30,
      total = ws.reduce((p, q) => p + q, 0) + gap * (CHAIN.length - 1);
    ctx.restore();
    let x0 = 540 - total / 2;
    const cy = 292;
    CHAIN.forEach(([txt, col, [s0, s1]], i) => {
      const done = smoothstep((t - s1) / 0.5),
        on = Math.max(0, smoothstep((t - s0) / 0.5) - done);
      const al = a * (0.4 + 0.6 * on + 0.35 * done);
      ctx.save();
      ctx.globalAlpha = al * (0.1 + 0.25 * on);
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.roundRect(x0, cy - 20, ws[i], 40, 20);
      ctx.fill();
      ctx.restore();
      ctx.save();
      ctx.globalAlpha = al;
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.5 + 1.5 * on;
      if (on > 0.01) {
        ctx.shadowColor = col;
        ctx.shadowBlur = 14 * on;
      }
      ctx.beginPath();
      ctx.roundRect(x0, cy - 20, ws[i], 40, 20);
      ctx.stroke();
      ctx.restore();
      glyphL(txt, x0 + 15, cy, 23, WHITE, al);
      if (i < CHAIN.length - 1) {
        const ax = x0 + ws[i] + 6;
        line(
          [
            [ax, cy],
            [ax + gap - 12, cy],
          ],
          WHITE,
          2,
          a * 0.7,
          0,
        );
        line(
          [
            [ax + gap - 20, cy - 6],
            [ax + gap - 12, cy],
            [ax + gap - 20, cy + 6],
          ],
          WHITE,
          2,
          a * 0.7,
          0,
        );
      }
      x0 += ws[i] + gap;
    });
  }
  function draw(t) {
    cur.t = M.wrap(t);
    updateScene(t);
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.clearRect(0, 0, 1080, 1920);
    ctx.save();
    ctx.beginPath();
    ctx.rect(PA[0] + 2, PA[1] + 2, PA[2] - 4, PA[3] - 4);
    ctx.clip();
    drawLabels(cur.t);
    drawScope(cur.t);
    drawLegend(cur.t);
    drawSlipNumber(cur.t);
    ctx.restore();
    drawChain(cur.t);
    drawReadouts();
  }

  window.__state = (t) => ({ cam: M.camera(t) });
  window.__SCHED = { DUR };
  window.__draw = draw;
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = tl;
  window.addEventListener("hf-seek", (ev) => draw(ev.detail.time));
  draw(0);
})();
