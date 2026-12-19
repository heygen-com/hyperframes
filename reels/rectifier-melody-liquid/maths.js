// Shared maths of the film: loaded by build.mjs (asserted) and inlined into the page (drawn). Pure functions of the time.
// A 3-phase fully controlled bridge (6 thyristors, resistive load, firing angle alpha <= 60 degrees: continuous output).
// Phase voltages v_k = sin(theta - 120 k deg), k = a, b, c, theta = w t. Thyristors: T1 a+, T2 c-, T3 b+, T4 a-, T5 c+, T6 b-.
// T_n is fired n * 60 deg after T1, and T1 at 30 deg + alpha (alpha counted from the natural point). Between the firing of T_n and T_(n+1)
// the pair (top, bottom) conducts and v_o = v_top - v_bottom (a line voltage).
// oxlint-disable-next-line no-unused-vars
var MM = (function () {
  const DUR = 18.0;
  const TWO_PI = 2 * Math.PI;
  const D2R = Math.PI / 180;
  const ez = (x) => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, x)))) / 2;
  const ss = (x) => {
    const u = Math.min(1, Math.max(0, x));
    return u * u * (3 - 2 * u);
  };
  const wrap = (t) => ((t % DUR) + DUR) % DUR;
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
  // ------------------------------------------------------------ the supply (50 Hz shown 150 times slower: one cycle in 3 s)
  const CYCLE = 3.0;
  const CYCLES = DUR / CYCLE; // 6
  const OMEGA = TWO_PI / CYCLE;
  const F_REAL = 50;
  const SLOW = F_REAL * CYCLE; // 150
  const PH_NAMES = ["a", "b", "c"];
  const theta = (t) => OMEGA * wrap(t); // the supply phase, 0 .. 6 turns over the film
  const vph = (k, th) => Math.sin(th - k * 120 * D2R); // phase voltage (amplitude 1)
  // ------------------------------------------------------------ the firing angle: the load of the film
  const ALPHA_KEYS = [
    [0, 0],
    [10.6, 0],
    [13.2, 60],
    [14.0, 60],
    [16.4, 0],
    [DUR, 0],
  ];
  const alphaDeg = (t) => kf(t, ALPHA_KEYS);
  // ------------------------------------------------------------ the conduction pairs
  const TOP_PH = [0, 0, 1, 1, 2, 2]; // phase of the upper conducting thyristor in segment s
  const BOT_PH = [1, 2, 2, 0, 0, 1]; // phase of the lower conducting thyristor
  const TOP_T = [0, 0, 2, 2, 4, 4]; // index (0-based) of the upper thyristor: T1 T1 T3 T3 T5 T5
  const BOT_T = [5, 1, 1, 3, 3, 5]; // lower: T6 T2 T2 T4 T4 T6
  const FIRED = [0, 1, 2, 3, 4, 5]; // the thyristor fired at the start of segment s: T1 .. T6
  // segment of the output at the supply phase th (rad) for the firing angle al (deg): 0..5, plus the position inside it
  const seg = (th, al) => {
    let u = (th / D2R - 30 - al) % 360;
    if (u < 0) u += 360;
    return [Math.floor(u / 60) % 6, (u % 60) / 60];
  };
  const vo = (th, al) => {
    const s = seg(th, al)[0];
    return vph(TOP_PH[s], th) - vph(BOT_PH[s], th);
  };
  // closed form of the average (amplitude 1): (3 sqrt(3) / pi) cos(alpha)
  const VDC = (al) => ((3 * Math.sqrt(3)) / Math.PI) * Math.cos(al * D2R);
  // the six line voltages as sinusoids (for the faint lines): pair s
  const vLine = (s, th) => vph(TOP_PH[s], th) - vph(BOT_PH[s], th);
  // ------------------------------------------------------------ the gate pulses: T_n fires when w t = 30 + 60 n + alpha(t) (degrees)
  const pulseTime = (n) => {
    let lo = 0,
      hi = DUR + 1;
    const f = (t) => OMEGA * t - (30 + 60 * n + alphaDeg(t)) * D2R;
    for (let i = 0; i < 80; i++) {
      const m = (lo + hi) / 2;
      if (f(m) < 0) lo = m;
      else hi = m;
    }
    return (lo + hi) / 2;
  };
  const PULSES = [];
  for (let n = 0; n < 6 * CYCLES; n++)
    PULSES.push({ t: pulseTime(n), thy: n % 6, cyc: Math.floor(n / 6), n });
  // ------------------------------------------------------------ the music: an original six-note hook, one note per thyristor
  // D major pentatonic arch: D F# A B A F#; chords D Bm G A G A (the last A leads back to the D at the start)
  const MEL = [587.33, 739.99, 880.0, 987.77, 880.0, 739.99];
  const NOTE_NAMES = ["D", "F#", "A", "B", "A", "F#"];
  const CHORDS = ["D", "Bm", "G", "A", "G", "A"];
  // ------------------------------------------------------------ the stages (caption swaps) and the windows of the overlays
  const SWAPS = [
    [3.5, 2],
    [7.25, 3],
    [11.0, 4],
    [16.5, 1],
  ];
  const WIN = {
    ticks: [3.9, 7.2], // gate-pulse labels T1..T6 with their notes
    line: [7.7, 10.8], // the faint line voltages and the bracket "6 humps"
    alpha: [11.3, 16.2], // the angle alpha and the average
  };
  return {
    DUR,
    TWO_PI,
    D2R,
    ez,
    ss,
    wrap,
    kf,
    CYCLE,
    CYCLES,
    OMEGA,
    F_REAL,
    SLOW,
    PH_NAMES,
    theta,
    vph,
    ALPHA_KEYS,
    alphaDeg,
    TOP_PH,
    BOT_PH,
    TOP_T,
    BOT_T,
    FIRED,
    seg,
    vo,
    VDC,
    vLine,
    pulseTime,
    PULSES,
    MEL,
    NOTE_NAMES,
    CHORDS,
    SWAPS,
    WIN,
  };
})();
