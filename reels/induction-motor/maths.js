// Shared maths of the film: loaded by build.mjs (asserted) and inlined into the page (drawn). Pure functions of the time.
// Conventions: the motor axis is the world y axis. A point at polar angle phi (counter-clockwise seen from +y, looking down) and radius r is
// (r cos phi, y, -r sin phi). All angles of the machine (phase axes, slots, bars, the field) use that phi.
// oxlint-disable-next-line no-unused-vars
var MM = (function () {
  const DUR = 30.0;
  const TWO_PI = 2 * Math.PI;
  const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2;
  const ss = (x) => {
    const u = Math.min(1, Math.max(0, x));
    return u * u * (3 - 2 * u);
  };
  const wrap = (t) => ((t % DUR) + DUR) % DUR;
  // keyframes: [[t0, v0], [t1, v1], ...] with the first at 0 and the last at DUR (same value); a sine ease between neighbours
  const kf = (t, keys) => {
    const x = wrap(t);
    for (let i = 1; i < keys.length; i++) {
      if (x <= keys[i][0]) {
        const [a, va] = keys[i - 1],
          [b, vb] = keys[i];
        if (b === a) return vb;
        return va + (vb - va) * ez((x - a) / (b - a));
      }
    }
    return keys[keys.length - 1][1];
  };
  // ------------------------------------------------------------ the machine
  const F_SHOWN = 0.5; // Hz on the screen: 50 Hz slowed down 100 times
  const F_REAL = 50;
  const POLES = 2;
  const WS = TWO_PI * F_SHOWN; // synchronous angular speed of the field on the screen (rad/s)
  const NFIELD = F_SHOWN * DUR; // turns of the field in the film (15)
  const NROT = 14; // turns of the rotor in the film: the slip is 1/15
  const WR = (TWO_PI * NROT) / DUR;
  const SLIP = 1 - WR / WS;
  const NS_RPM = (120 * F_REAL) / POLES;
  const N_RPM = NS_RPM * (1 - SLIP);
  const ALPHA = [0, (2 * Math.PI) / 3, (4 * Math.PI) / 3]; // phase axes
  const PHASE_NAMES = ["a", "b", "c"];
  const iPh = (t, k) => Math.cos(WS * wrap(t) - ALPHA[k]);
  const thetaF = (t) => WS * wrap(t); // the angle of the rotating field
  const thetaR = (t) => WR * wrap(t); // the angle of the rotor
  // twelve slots at 15 + 30 j degrees; phase k puts its + side (current toward +y when i_k > 0) at alpha_k + 90 deg and its - side at alpha_k - 90 deg, +-15 deg
  const NSLOT = 12;
  const slotAngle = (j) => ((15 + 30 * j) * Math.PI) / 180;
  const angDiff = (a, b) => {
    let d = (a - b) % TWO_PI;
    if (d > Math.PI) d -= TWO_PI;
    if (d < -Math.PI) d += TWO_PI;
    return d;
  };
  const SLOT = []; // {phase, sign}
  for (let j = 0; j < NSLOT; j++) {
    let found = null;
    for (let k = 0; k < 3; k++)
      for (const s of [1, -1]) {
        const c = ALPHA[k] + (s * Math.PI) / 2;
        if (Math.abs(Math.abs(angDiff(slotAngle(j), c)) - Math.PI / 12) < 1e-9)
          found = { phase: k, sign: s };
      }
    SLOT.push(found);
  }
  // field at the centre from the 12 slot currents (thin wires): sum of I_j * (-(y x r_hat)) in the (u = x, v = -z) plane
  const fieldFromSlots = (t) => {
    let u = 0,
      v = 0;
    for (let j = 0; j < NSLOT; j++) {
      const I = SLOT[j].sign * iPh(t, SLOT[j].phase),
        th = slotAngle(j);
      u += I * Math.sin(th); // -(y x r_hat) = (sin th, 0, cos th) in (x, y, z); v = -z
      v += -I * Math.cos(th);
    }
    return [u, v];
  };
  // the sinusoidal flux density around the gap, from the three windings, and the closed form
  const Bgap = (t, th) => {
    let s = 0;
    for (let k = 0; k < 3; k++) s += iPh(t, k) * Math.cos(th - ALPHA[k]);
    return s;
  };
  // the cage: 20 bars. bar b sits at angle thetaR + b * 2pi/20 (+ half a pitch); emf and current follow the field it meets
  const NBAR = 20;
  const barAngle = (t, b) => thetaR(t) + ((b + 0.5) * TWO_PI) / NBAR;
  const iBar = (t, b) => Math.cos(thetaF(t) - barAngle(t, b)); // in phase with B at the bar (rotor reactance neglected: small at small slip)
  const fBar = (t, b) => iBar(t, b) * iBar(t, b); // force on the bar ~ i * B, always along the field's motion
  // ------------------------------------------------------------ the parts and how they come apart (y offsets in world units, x offsets)
  // everything comes apart at 0.5 s (hook): shields, frame, the rotor and its three pieces; at 3.2-4.4 s the housing goes further away for the close-ups
  const TOP = [
    [0, 0],
    [0.5, 0],
    [1.9, 2.8],
    [2.8, 2.8],
    [4.4, 11.0],
    [24.4, 11.0],
    [27.0, 0],
    [DUR, 0],
  ];
  const BOT = TOP.map(([t, v]) => [t, -v]);
  const FRAME = [
    [0, 0],
    [0.5, 0],
    [1.9, 1.8],
    [2.8, 1.8],
    [4.4, 9.0],
    [24.4, 9.0],
    [27.0, 0],
    [DUR, 0],
  ];
  const ROTOR_DY = [
    [0, 0],
    [0.5, 0],
    [1.9, -1.6],
    [10.6, -1.6],
    [12.0, 0],
    [DUR, 0],
  ];
  const SHAFT_DY = [
    [0, 0],
    [0.5, 0],
    [1.9, -1.0],
    [9.6, -1.0],
    [10.8, 0],
    [DUR, 0],
  ];
  const CAGE_DX = [
    [0, 0],
    [0.5, 0],
    [1.9, 1.3],
    [9.6, 1.3],
    [10.8, 0],
    [DUR, 0],
  ];
  const CORE_DX = [
    [0, 0],
    [0.5, 0],
    [1.9, -1.0],
    [9.6, -1.0],
    [10.8, 0],
    [DUR, 0],
  ];
  const parts = (t) => ({
    top: kf(t, TOP),
    bot: kf(t, BOT),
    frame: kf(t, FRAME),
    rotorDy: kf(t, ROTOR_DY),
    shaftDy: kf(t, SHAFT_DY),
    cageDx: kf(t, CAGE_DX),
    coreDx: kf(t, CORE_DX),
  });
  // y extents of the shells (assembled): top shield [0.9, 1.2], frame [-0.9, 0.9], stator [-0.45, 0.45], rotor core [-0.45, 0.45], bottom shield [-1.2, -0.9]
  const extents = (t) => {
    const p = parts(t);
    return {
      top: [0.9 + p.top, 1.2 + p.top],
      frame: [-0.9 + p.frame, 0.9 + p.frame],
      stator: [-0.45, 0.45],
      rotor: [-0.58 + p.rotorDy, 0.58 + p.rotorDy],
      bot: [-1.2 + p.bot, -0.9 + p.bot],
    };
  };
  // ------------------------------------------------------------ the camera: [azimuth deg, elevation deg, distance, target y, view offset px]
  const POSES = {
    W0: [35, 18, 9.0, 0.0, 0],
    X1: [50, 12, 15.0, -0.4, 0],
    ST: [30, 34, 6.2, 0.2, 0],
    RT: [20, 14, 7.8, -1.9, 0],
    OP1: [0, 84, 6.0, 0.2, 38],
    OP2: [22, 66, 6.2, 0.3, 38],
  };
  const HOLDS = [
    ["W0", 0, 0.4],
    ["X1", 2.0, 2.8],
    ["ST", 4.4, 6.2],
    ["RT", 7.4, 9.4],
    ["OP1", 12.4, 19.2],
    ["OP2", 20.2, 22.8],
    ["OP1", 23.6, 24.2],
    ["W0", 27.0, DUR],
  ];
  const MOVES = [
    ["W0", "X1", 0.4, 2.0],
    ["X1", "ST", 2.8, 4.4],
    ["ST", "RT", 6.2, 7.4],
    ["RT", "OP1", 9.4, 12.4],
    ["OP1", "OP2", 19.2, 20.2],
    ["OP2", "OP1", 22.8, 23.6],
    ["OP1", "W0", 24.2, 27.0],
  ];
  const baseCam = (t) => {
    const x = wrap(t);
    for (const [a, b, t0, t1] of MOVES)
      if (x >= t0 && x < t1) {
        const e = ez((x - t0) / (t1 - t0));
        return POSES[a].map((v, i) => v + (POSES[b][i] - v) * e);
      }
    for (const [p, t0, t1] of HOLDS) if (x >= t0 && x <= t1) return POSES[p].slice();
    throw new Error("no camera state at " + x);
  };
  // the scope panel needs room at the bottom: the view offset eases in and out with it
  const DRIFT = {
    aaz: 5.0,
    faz: 5,
    paz: 0.4,
    ael: 3.0,
    fel: 5,
    pel: 0.4 + Math.PI / 2,
    ad: 0.02,
    fd: 3,
    pd: 2.2,
  };
  const camera = (t) => {
    const b = baseCam(t),
      f = wrap(t) / DUR;
    return [
      b[0] + DRIFT.aaz * Math.sin(TWO_PI * DRIFT.faz * f + DRIFT.paz),
      b[1] + DRIFT.ael * Math.sin(TWO_PI * DRIFT.fel * f + DRIFT.pel),
      b[2] * (1 + DRIFT.ad * Math.sin(TWO_PI * DRIFT.fd * f + DRIFT.pd)),
      b[3],
      b[4],
    ];
  };
  // ------------------------------------------------------------ the stages (caption swaps) and the windows of the overlays
  // key instants (s): the stages of the film
  const TT = {
    S2: 0.8,
    S3: 3.6,
    S4: 6.8,
    S5: 10.0,
    S6: 12.6,
    S7: 15.6,
    S8: 17.8,
    S9: 20.2,
    S10: 22.0,
    S11: 23.8,
    S1: 26.4,
    RUN_ON: 11.4,
    RUN_OFF: 24.4,
  };
  const SWAPS = [
    [TT.S2, 2],
    [TT.S3, 3],
    [TT.S4, 4],
    [TT.S5, 5],
    [TT.S6, 6],
    [TT.S7, 7],
    [TT.S8, 8],
    [TT.S9, 9],
    [TT.S10, 10],
    [TT.S11, 11],
    [TT.S1, 1],
  ];
  const WIN = {
    parts: [1.0, 3.5],
    stator: [3.8, 6.6],
    rotor: [7.0, 9.8],
    noconn: [10.3, 12.4],
    scope: [12.8, 23.6],
    ph: [12.9, 15.4],
    axes: [15.8, 17.6],
    rotf: [18.0, 20.0],
    bars: [20.4, 21.8],
    force: [22.2, 23.6],
    slip: [24.0, 26.2],
  };
  return {
    DUR,
    TWO_PI,
    ez,
    ss,
    wrap,
    kf,
    F_SHOWN,
    F_REAL,
    POLES,
    WS,
    NFIELD,
    NROT,
    WR,
    SLIP,
    NS_RPM,
    N_RPM,
    ALPHA,
    PHASE_NAMES,
    iPh,
    thetaF,
    thetaR,
    NSLOT,
    slotAngle,
    angDiff,
    SLOT,
    fieldFromSlots,
    Bgap,
    NBAR,
    barAngle,
    iBar,
    fBar,
    parts,
    extents,
    POSES,
    HOLDS,
    MOVES,
    baseCam,
    DRIFT,
    camera,
    SWAPS,
    WIN,
    TT,
  };
})();
