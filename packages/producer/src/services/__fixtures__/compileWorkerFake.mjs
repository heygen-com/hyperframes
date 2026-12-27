// Stands in for compileWorker.ts. workerData.projectDir picks the behaviour: "hang" spins in one
// synchronous pass and never answers, "typed" fails with a typed producer error, "child" starts a
// long-running child writing a temp file in downloadDir, reports both as the real worker does, then hangs.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

if (workerData.projectDir === "child") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const output = join(workerData.downloadDir, "clip.webm.tmp-1-2");
  writeFileSync(output, "partial");
  writeFileSync(join(workerData.downloadDir, "child.pid"), String(child.pid));
  parentPort.postMessage({ type: "child", pid: child.pid, output });
  // A second child names a file outside the compile's folders, which the parent must leave alone.
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(join(workerData.downloadDir, "other.pid"), String(other.pid));
  const outside = join(dirname(workerData.downloadDir), "outside.webm.tmp-1-2");
  parentPort.postMessage({ type: "child", pid: other.pid, output: outside });
  // Lets the message reach the parent before this thread stops answering.
  setTimeout(() => {
    for (;;);
  }, 50);
} else if (workerData.projectDir === "hang") {
  for (;;);
} else if (workerData.projectDir === "typed") {
  parentPort.postMessage({
    type: "error",
    error: {
      name: "CompositionTooLargeError",
      message: "too large",
      props: {
        code: "COMPOSITION_TOO_LARGE",
        owner: "user",
        retryable: false,
        publicMetadata: { bytes: 2, limitBytes: 1 },
      },
    },
  });
} else if (workerData.projectDir === "child-reusable") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(join(workerData.downloadDir, "child.pid"), String(child.pid));
  parentPort.postMessage({ type: "child", pid: child.pid });
  parentPort.postMessage({ type: "result", compiled: { html: "<p>ok</p>" }, reusable: true });
  parentPort.on("message", (msg) => {
    if (msg?.type === "compile") {
      parentPort.postMessage({
        type: "result",
        compiled: { html: "<p>reused</p>" },
        reusable: true,
      });
    }
  });
} else if (workerData.projectDir === "child-after-result") {
  parentPort.postMessage({ type: "result", compiled: { html: "<p>ok</p>" }, reusable: true });
  setTimeout(() => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    parentPort.postMessage({ type: "child", pid: child.pid });
    writeFileSync(join(workerData.downloadDir, "late.pid"), String(child.pid));
  }, 25);
  parentPort.on("message", () => {});
} else if (workerData.projectDir === "child-on-abort") {
  parentPort.on("message", () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    parentPort.postMessage({ type: "child", pid: child.pid });
    writeFileSync(join(workerData.downloadDir, "late.pid"), String(child.pid));
  });
} else if (workerData.projectDir.startsWith("child-then-")) {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(join(workerData.downloadDir, "crash.pid"), String(child.pid));
  parentPort.postMessage({ type: "child", pid: child.pid });
  setTimeout(() => {
    if (workerData.projectDir === "child-then-exit") process.exit(3);
    throw new Error("crashed");
  }, 50);
} else if (workerData.projectDir === "child-outlives-result") {
  const done = join(workerData.downloadDir, "done.txt");
  const write = `setTimeout(() => require("fs").writeFileSync(${JSON.stringify(done)}, "done"), 500)`;
  const child = spawn(process.execPath, ["-e", write], { stdio: "ignore" });
  parentPort.postMessage({ type: "child", pid: child.pid });
  child.once("exit", () => parentPort.postMessage({ type: "childExit", pid: child.pid }));
  parentPort.postMessage({ type: "result", compiled: { html: "<p>ok</p>" }, reusable: false });
} else if (workerData.projectDir === "die-on-reuse") {
  parentPort.postMessage({ type: "result", compiled: { html: "<p>first</p>" }, reusable: true });
  parentPort.on("message", (msg) => {
    if (msg?.type === "compile") process.exit(1);
  });
} else if (workerData.projectDir === "env-probe") {
  const answer = () =>
    parentPort.postMessage({
      type: "result",
      compiled: { html: process.env.HYPERFRAMES_GSAP_BASE_URL ?? "" },
      reusable: true,
    });
  answer();
  parentPort.on("message", (msg) => {
    if (msg?.type === "compile") answer();
  });
}
