#!/usr/bin/env node
// Rewrites browserTimings.json, the seconds the Studio test shards pack browser files by, as each file's median over
// the given logs of CI's "Test (studio n/3)" jobs: bun run --cwd packages/studio test:browser-timings -- <job.log...>
import { readFileSync } from "node:fs";
import { writeMedianTimings } from "./packByTime.mjs";

const LINE = /\s[✓❯×]\s+browser\s+(\S+\.browser\.test\.ts)\s+\(\d+ tests?[^)]*\)\s+(\d+)ms/;
const seconds = new Map();
for (const file of process.argv.slice(2))
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = LINE.exec(line);
    if (m) seconds.set(m[1], [...(seconds.get(m[1]) ?? []), Number(m[2]) / 1000]);
  }

writeMedianTimings(seconds, new URL("browserTimings.json", import.meta.url));
