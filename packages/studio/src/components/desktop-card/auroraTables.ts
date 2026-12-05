// Pre-baked faithful aurora lookup tables for the install pill and Catalog upsell card.

const STEPS = 400;

type KnotTable = ReadonlyArray<readonly number[]>;

const SURF: KnotTable = [
  [0, 0.392, 0.012, -0.002],
  [0.04, 0.406, 0.013, -0.005],
  [0.08, 0.481, 0.008, -0.013],
  [0.12, 0.536, 0.004, -0.022],
  [0.16, 0.587, -0.002, -0.043],
  [0.2, 0.609, -0.008, -0.059],
  [0.24, 0.614, -0.01, -0.067],
  [0.28, 0.597, -0.012, -0.062],
  [0.32, 0.564, -0.014, -0.047],
  [0.36, 0.494, -0.013, -0.034],
  [0.4, 0.434, -0.016, -0.03],
  [0.44, 0.374, -0.023, -0.021],
  [0.48, 0.344, -0.035, -0.013],
  [0.52, 0.33, -0.054, -0.01],
  [0.56, 0.324, -0.061, -0.004],
  [0.6, 0.334, -0.065, 0.003],
  [0.64, 0.382, -0.066, -0.007],
  [0.68, 0.403, -0.053, -0.002],
  [0.72, 0.406, -0.039, 0.009],
  [0.76, 0.397, -0.041, 0.029],
  [0.8, 0.382, -0.05, 0.041],
  [0.84, 0.371, -0.056, 0.051],
  [0.88, 0.38, -0.051, 0.055],
  [0.92, 0.414, -0.038, 0.049],
  [0.96, 0.463, -0.025, 0.038],
  [1, 0.477, -0.023, 0.035],
];

const PALETTE_FAITHFUL: { core: KnotTable; edge: KnotTable; mid: KnotTable } = {
  core: [
    [0, 192, 112, 45],
    [0.05, 178, 96, 14],
    [0.1, 176, 118, 10],
    [0.14, 177, 142, 24],
    [0.17, 172, 164, 48],
    [0.21, 152, 170, 60],
    [0.25, 136, 174, 76],
    [0.31, 114, 176, 90],
    [0.38, 96, 173, 112],
    [0.45, 40, 166, 126],
    [0.53, 28, 156, 152],
    [0.61, 8, 148, 176],
    [0.66, 104, 114, 182],
    [0.69, 146, 94, 178],
    [0.73, 162, 68, 176],
    [0.78, 168, 40, 173],
    [0.83, 156, 14, 174],
    [0.88, 136, 8, 176],
    [0.93, 104, 5, 170],
    [0.97, 96, 20, 172],
    [1, 118, 50, 186],
  ],
  edge: [
    [0, 72, 22, 52],
    [0.33, 70, 24, 54],
    [0.37, 14, 52, 60],
    [0.42, 5, 32, 64],
    [0.62, 5, 32, 64],
    [0.66, 30, 24, 76],
    [0.7, 42, 14, 70],
    [1, 38, 14, 72],
  ],
  mid: [
    [0, 0.5, 0.42, 0.05],
    [0.3, 0.55, 0.5, 0.2],
    [0.38, 0.5, 0.52, 0.5],
    [0.62, 0.5, 0.55, 0.55],
    [0.68, 0.72, 0.72, 0.72],
    [1, 0.72, 0.72, 0.72],
  ],
};

const SIGMA: KnotTable = [
  [0, 0.05],
  [0.1, 0.05],
  [0.13, 0.09],
  [0.19, 0.09],
  [0.22, 0.045],
  [0.33, 0.05],
  [0.37, 0.1],
  [0.42, 0.17],
  [0.6, 0.17],
  [0.64, 0.07],
  [0.68, 0.05],
  [1, 0.05],
];

const LAMBDA: KnotTable = [
  [0, 0.2],
  [0.06, 0.17],
  [0.12, 0.12],
  [0.18, 0.1],
  [0.3, 0.09],
  [0.45, 0.1],
  [0.62, 0.1],
  [0.7, 0.13],
  [0.78, 0.15],
  [0.86, 0.22],
  [0.93, 0.26],
  [1, 0.22],
];

const HOLD: KnotTable = [
  [0, 0.03],
  [0.86, 0.03],
  [0.92, 0.1],
  [1, 0.1],
];

const DEPTH: KnotTable = [
  [0, 0.99, 0.002, 0.05],
  [0.014, 0.99, 0.002, 0.05],
  [0.037, 1.787, -0.041, 0.008],
  [0.059, 1.489, -0.063, 0.053],
  [0.082, 1.107, -0.042, 0.07],
  [0.105, 0.864, 0.058, 0.021],
  [0.127, 0.465, 0.04, 0.106],
  [0.15, 0.3, 0.271, -0.009],
  [0.172, 0.304, 0.287, 0.073],
  [0.195, 0.505, 0.328, 0.125],
  [0.218, 0.409, 0.398, 0.105],
  [0.24, 0.78, 0.983, 0.132],
  [0.263, 0.843, 0.641, 0.302],
  [0.4, 1, 0.475, 0.111],
  [0.5, 1, 0.354, -0.029],
  [0.6, 1, 0.232, -0.169],
  [0.737, 0.803, 0.066, -0.36],
  [0.76, 0.878, -0.115, -0.286],
  [0.782, 0.849, -0.218, -0.222],
  [0.805, 0.901, -0.231, -0.224],
  [0.828, 0.904, -0.121, -0.289],
  [0.85, 1.018, -0.158, -0.226],
  [0.873, 1.137, -0.135, -0.219],
  [0.895, 1.121, -0.077, -0.229],
  [0.918, 1.264, -0.082, -0.154],
  [0.941, 1.332, -0.026, -0.179],
  [0.963, 1.067, 0.08, -0.15],
  [0.986, 1.05, 0.228, -0.284],
  [1, 1.05, 0.228, -0.284],
];

const PHI: KnotTable = [
  [0, 0.05],
  [0.33, 0.055],
  [0.4, 0.06],
  [0.62, 0.06],
  [0.68, 0.035],
  [1, 0.035],
];

export const smoothStep = (a: number, b: number, x: number): number => {
  const k = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return k * k * (3 - 2 * k);
};

function buildFineTable(table: KnotTable, blur: number): Float32Array[] {
  const n = table[0]!.length - 1;
  const raw: number[][] = [];
  for (let i = 0, j = 0; i <= STEPS; i++) {
    const u = i / STEPS;
    while (j < table.length - 2 && u > table[j + 1]![0]!) j++;
    const a = table[j]!;
    const b = table[j + 1]!;
    const k = Math.min(1, Math.max(0, (u - a[0]!) / (b[0]! - a[0]!)));
    raw.push(Array.from({ length: n }, (_, c) => a[c + 1]! + k * (b[c + 1]! - a[c + 1]!)));
  }
  const s = blur * STEPS;
  const r = Math.ceil(3 * s);
  const ker: number[] = [];
  for (let k = -r; k <= r; k++) ker.push(Math.exp(-0.5 * (k / s) ** 2));
  return raw.map((_, i) => {
    const out = new Float32Array(n);
    let ws = 0;
    for (let k = 0; k < ker.length; k++) {
      const w = ker[k]!;
      const src = raw[Math.min(STEPS, Math.max(0, i + k - r))]!;
      ws += w;
      for (let c = 0; c < n; c++) out[c] = out[c]! + w * src[c]!;
    }
    for (let c = 0; c < n; c++) out[c] = out[c]! / ws;
    return out;
  });
}

export function sampleTable(fine: Float32Array[], u: number, out: number[]): number[] {
  const x = Math.min(STEPS, Math.max(0, u * STEPS));
  const i = Math.min(STEPS - 1, Math.floor(x));
  const k = x - i;
  const a = fine[i]!;
  const b = fine[i + 1]!;
  for (let c = 0; c < out.length; c++) out[c] = a[c]! + k * (b[c]! - a[c]!);
  return out;
}

interface AuroraTables {
  surf: Float32Array[];
  sigma: Float32Array[];
  lambda: Float32Array[];
  hold: Float32Array[];
  depth: Float32Array[];
  phi: Float32Array[];
  core: Float32Array[];
  edge: Float32Array[];
  mid: Float32Array[];
}

let cachedTables: AuroraTables | null = null;

export function getAuroraTables(): AuroraTables {
  if (!cachedTables) {
    cachedTables = {
      surf: buildFineTable(SURF, 0.018),
      sigma: buildFineTable(SIGMA, 0.03),
      lambda: buildFineTable(LAMBDA, 0.03),
      hold: buildFineTable(HOLD, 0.03),
      depth: buildFineTable(DEPTH, 0.03),
      phi: buildFineTable(PHI, 0.03),
      core: buildFineTable(PALETTE_FAITHFUL.core, 0.02),
      edge: buildFineTable(PALETTE_FAITHFUL.edge, 0.02),
      mid: buildFineTable(PALETTE_FAITHFUL.mid, 0.02),
    };
  }
  return cachedTables;
}
