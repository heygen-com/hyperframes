import { createRequire } from "node:module";
import path from "node:path";
import fs from "node:fs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const dir = path.dirname(new URL(import.meta.url).pathname);
fs.mkdirSync(path.join(dir, "out"), { recursive: true });
const b = await chromium.launch();
const p = await b.newPage({ viewport: { width: 1080, height: 1350 }, deviceScaleFactor: 1 });
for (const n of [1, 2]) {
  await p.goto("file://" + path.join(dir, `slide${n}.html`));
  await p.evaluate(() => document.fonts.ready);
  await p.waitForTimeout(400);
  await p.screenshot({ path: path.join(dir, `out/slide${n}.jpg`), type: "jpeg", quality: 92 });
}
await b.close();
