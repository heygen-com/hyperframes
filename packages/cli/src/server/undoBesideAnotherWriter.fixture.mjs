import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Makes one file after another until its stdin ends, naming each on stdout once it is on disk.
const folder = process.argv[2] ?? "";
let next = 0;
const writing = setInterval(() => {
  const name = `theirs-${next}.txt`;
  writeFileSync(join(folder, name), `theirs ${next}`);
  process.stdout.write(`${name}\n`);
  next += 1;
}, 10);
process.stdin.resume().on("end", () => clearInterval(writing));
