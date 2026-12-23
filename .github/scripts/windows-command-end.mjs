// How long commands take, and how long after their last output they end.
import { spawn } from "node:child_process";

const [label, cli, cwd, film, longestAllowed] = process.argv.slice(2);
const RUNS = 5;
const commands = {
  lint: ["lint", film],
  check: ["check", film],
  render: ["render", film, "--quality", "draft", "--output", "out/end.mp4"],
};

function run(args) {
  return new Promise((resolve) => {
    const start = performance.now();
    let last = start;
    const child = spawn(process.execPath, [cli, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", () => (last = performance.now()));
    child.once("exit", (code) => {
      const end = performance.now();
      resolve({ code, total: end - start, tail: end - last });
    });
  });
}

const median = (values) =>
  Math.round(values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]);
for (const [name, args] of Object.entries(commands)) {
  const runs = [];
  for (let i = 0; i < RUNS; i++) runs.push(await run(args));
  const tails = runs.map((r) => r.tail);
  const failed = runs.some((r) => r.code !== 0);
  if (longestAllowed && (failed || Math.max(...tails) > Number(longestAllowed)))
    process.exitCode = 1;
  console.log(
    `${label}: ${name} exit=${runs[0].code} total median ${median(runs.map((r) => r.total))} ms, ` +
      `end after last output median ${median(tails)} ms, longest ${Math.round(Math.max(...tails))} ms`,
  );
}
