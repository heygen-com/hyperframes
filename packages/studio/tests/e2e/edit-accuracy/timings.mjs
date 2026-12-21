#!/usr/bin/env node
// Rewrites timings.json, the seconds `shardCases` packs shards by, as each case's median over the given first runs
// of merge-queue shards: bun run --cwd packages/studio test:edit-accuracy:timings -- <run1/results.json...>
import { readFileSync } from "node:fs";
import { writeMedianTimings } from "../../packByTime.mjs";

const seconds = new Map();
for (const file of process.argv.slice(2))
  for (const c of JSON.parse(readFileSync(file, "utf8")).cases)
    seconds.set(c.id, [...(seconds.get(c.id) ?? []), c.seconds]);

writeMedianTimings(seconds, new URL("timings.json", import.meta.url));
