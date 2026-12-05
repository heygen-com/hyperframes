// Times bundleToSingleHtml on the encoded-filename project and logs every synchronous fs call over 200 ms.
// usage (from packages/core): node --import tsx ../../.github/probe/bundlerTiming.mts <iterations> <label>
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [iterations = "100", label = "run"] = process.argv.slice(2);
const SLOW_CALL_MS = Number(process.env.SLOW_CALL_MS ?? 200);
const timed = [
  "readFileSync",
  "statSync",
  "lstatSync",
  "existsSync",
  "openSync",
  "fstatSync",
  "realpathSync",
  "readdirSync",
  "writeFileSync",
  "mkdirSync",
  "mkdtempSync",
  "rmSync",
] as const;
const fsAny = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
for (const name of timed) {
  const orig = fsAny[name];
  const wrapped = (...args: unknown[]) => {
    const t = performance.now();
    try {
      return orig(...args);
    } finally {
      const ms = performance.now() - t;
      if (ms > SLOW_CALL_MS)
        console.log(`SLOW ${label} ${name} ${ms.toFixed(0)}ms ${String(args[0])}`);
    }
  };
  Object.assign(wrapped, orig);
  fsAny[name] = wrapped;
}
const nativeRealpath = fs.realpathSync.native;
fs.realpathSync.native = ((p: fs.PathLike, o?: unknown) => {
  const t = performance.now();
  try {
    return nativeRealpath(p, o as never);
  } finally {
    const ms = performance.now() - t;
    if (ms > SLOW_CALL_MS)
      console.log(`SLOW ${label} realpathSync.native ${ms.toFixed(0)}ms ${String(p)}`);
  }
}) as typeof fs.realpathSync.native;
syncBuiltinESMExports();
console.warn = () => {};

const { bundleToSingleHtml } = await import("../../packages/core/src/compiler/htmlBundler.ts");

const FILES: Record<string, string> = {
  "index.html":
    '<html><head><link rel="stylesheet" href="style%2520%23.css?cache=1"></head><body><main data-composition-id="root" data-width="320" data-height="180"><img src="image%2520%23.png#view"><div data-composition-id="scene" data-composition-src="scene%20.html" data-start="0" data-duration="1"></div></main><script src="app%2520%23.js?cache=1"></script></body></html>',
  "style%20#.css": '@import "base%2520%23.css"; .image {background:url(image%2520%23.png)}',
  "base%20#.css": ".decoded-import { color: blue; }",
  "image%20#.png": "encoded image witness",
  "app%20#.js": "window.encodedScriptWitness = true;",
  "scene%20.html":
    '<template><div data-composition-id="scene" data-width="320" data-height="180"><p>raw composition witness</p></div></template>',
};

const times: number[] = [];
for (let i = 0; i < Number(iterations); i++) {
  const t0 = performance.now();
  const dir = fs.mkdtempSync(join(tmpdir(), "hf-bundler-timing-"));
  for (const [rel, content] of Object.entries(FILES))
    fs.writeFileSync(join(dir, rel), content, "utf-8");
  const t1 = performance.now();
  await bundleToSingleHtml(dir);
  const t2 = performance.now();
  fs.rmSync(dir, { recursive: true, force: true });
  const total = performance.now() - t0;
  times.push(total);
  if (total > 1000)
    console.log(
      `STALL ${label} iter=${i} total=${total.toFixed(0)}ms write=${(t1 - t0).toFixed(0)} bundle=${(t2 - t1).toFixed(0)} rm=${(performance.now() - t2).toFixed(0)}`,
    );
}
times.sort((a, b) => a - b);
const q = (p: number) => times[Math.min(times.length - 1, Math.floor(times.length * p))].toFixed(0);
console.log(
  `SUMMARY ${label} n=${times.length} p50=${q(0.5)}ms p95=${q(0.95)}ms p99=${q(0.99)}ms max=${q(1)}ms`,
);
