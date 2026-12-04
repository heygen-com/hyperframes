// fallow-ignore-file unused-file
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

// The ready file is created empty and filled half a second later, as a slow disk can show it.
const writeFileSync = fs.writeFileSync;
fs.writeFileSync = ((path, data, options) => {
  if (String(path).endsWith("ready.json")) {
    writeFileSync(path, "");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  writeFileSync(path, data, options);
}) as typeof fs.writeFileSync;
syncBuiltinESMExports();
