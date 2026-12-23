// Whether what a node process starts on Windows ends with it on a hard kill, with no helper process.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const [mode, chrome, ffmpeg] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (mode === "parent") {
  const dir = mkdtempSync(join(tmpdir(), "job-"));
  const c = spawn(
    chrome,
    [
      `--user-data-dir=${dir}`,
      "--remote-debugging-port=0",
      "--no-first-run",
      "--headless=new",
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  const f = spawn(
    ffmpeg,
    ["-v", "error", "-re", "-f", "lavfi", "-i", "testsrc=d=600", "-f", "null", "-"],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  console.log(JSON.stringify({ chrome: c.pid, ffmpeg: f.pid }));
  await sleep(600000);
} else {
  const list = () =>
    execFileSync("tasklist", ["/FO", "CSV", "/NH"], { encoding: "utf8" })
      .split(/\r?\n/)
      .map((l) => l.split('","').map((c) => c.replaceAll('"', "")))
      .filter((r) => /chrome|ffmpeg/i.test(r[0] ?? ""))
      .map((r) => `${r[0]}:${r[1]}`);
  for (let i = 0; i < 5; i++) {
    const before = list();
    const p = spawn(process.execPath, [process.argv[1], "parent", chrome, ffmpeg], {
      stdio: ["ignore", "pipe", "inherit"],
      detached: i % 2 === 1,
      windowsHide: true,
    });
    await new Promise((r) => p.stdout.once("data", r));
    await sleep(5000);
    const running = list().filter((x) => !before.includes(x));
    process.kill(p.pid, "SIGKILL");
    const left = [];
    for (const wait of [300, 1200, 3500]) {
      await sleep(wait);
      left.push(list().filter((x) => running.includes(x)).length);
    }
    console.log(
      `hard kill ${i + 1} detached parent=${i % 2 === 1}: running ${running.length} (${running.map((r) => r.split(":")[0]).join(" ")}), left after 0.3/1.5/5 s: ${left.join("/")}`,
    );
  }
}
