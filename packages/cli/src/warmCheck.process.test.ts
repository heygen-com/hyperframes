import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { expect, it, type TestContext } from "vitest";
import {
  type OwnedTestProcess,
  stopTestProcesses,
  testOwnedDescendants,
  testOwnedProcessesGone,
  testProcessIsAlive,
  waitForTestCondition,
} from "./utils/processTestUtils.js";
import { Frame, encodeFrame, frameReader, warmCheckEndpoint } from "./warmCheckProtocol.js";

const here = dirname(fileURLToPath(import.meta.url));
const CHECK_ARGS = ["--json", "--no-browser-gpu", "--samples=1", "--no-cache"];
const CHROME = /chrom/i;

type Cleanup = TestContext["onTestFinished"];

function temporary(onCleanup: Cleanup, prefix: string, base = tmpdir()): string {
  const dir = mkdtempSync(join(base, prefix));
  onCleanup(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

function privateEnv(onCleanup: Cleanup): Record<string, string> {
  const base = temporary(onCleanup, "hfw-", process.platform === "win32" ? tmpdir() : "/tmp");
  return {
    ...(process.env as Record<string, string>),
    HYPERFRAMES_NO_TELEMETRY: "1",
    DO_NOT_TRACK: "1",
    ...(process.platform === "win32" ? { LOCALAPPDATA: base } : { XDG_RUNTIME_DIR: base }),
  };
}

function toolContext(path: string): string {
  return JSON.stringify({
    version: 1,
    capabilities: { events: { transport: { type: "ndjson-file", path } } },
  });
}

function project(onCleanup: Cleanup, hang = false): string {
  const dir = temporary(onCleanup, "hf-warm-check-");
  mkdirSync(join(dir, "compositions"));
  const scene = hang
    ? `<div data-composition-id="hang" data-composition-src="compositions/hang.html" data-start="0" data-duration="1"></div>`
    : `<p style="color:#fff;background:#000">Warm</p>`;
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html><body>
<div data-composition-id="main" data-width="320" data-height="180" data-duration="1">${scene}</div>
<script>window.__timelines.main={duration:()=>1,seek:()=>{},pause:()=>{}};</script></body></html>`,
  );
  writeFileSync(
    join(dir, "compositions/hang.html"),
    `<template id="hang"><div data-composition-id="hang"><div id="box" style="width:1px;height:1px"></div>
<script>const el=document.getElementById("box");while(el.offsetWidth<2){el.style.height="1px";}</script>
</div></template>`,
  );
  return dir;
}

function run(onCleanup: Cleanup, args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, ["--import", "tsx", ...args], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.on("data", (data: Buffer) => (stdout += data.toString()));
  let stderr = "";
  child.stderr.on("data", (data: Buffer) => (stderr += data.toString()));
  const done = new Promise<number | null>((resolve) => child.once("close", resolve));
  onCleanup(() => stopTestProcesses(child, []));
  return { child, done, stdout: () => stdout, stderr: () => stderr };
}

async function warmProcess(
  onCleanup: Cleanup,
  dir: string,
  env: Record<string, string>,
  idleMs = 60_000,
  args = ["check", dir, ...CHECK_ARGS],
) {
  const warm = run(onCleanup, [join(here, "warmCheck.ts"), String(idleMs), ...args], env);
  const pid = warm.child.pid!;
  const warmAlive = () => warm.child.exitCode === null && warm.child.signalCode === null;
  let chrome: OwnedTestProcess[] = [];
  const cleared = new Set<number>();
  // Query descendants only while `warm.child` is still alive: after exit, Windows may reuse `pid`
  // or leave unrelated orphans pointing at it. Recorded Chrome entries keep start times so teardown
  // never kills a reused PID even on failure paths.
  onCleanup(async () => {
    const targets = new Map<number, OwnedTestProcess>();
    for (const entry of [...chrome, ...(warmAlive() ? await testOwnedDescendants(pid) : [])]) {
      if (!cleared.has(entry.pid)) targets.set(entry.pid, entry);
    }
    return stopTestProcesses(warm.child, [...targets.values()]);
  });
  await waitForTestCondition(async () => {
    if (!warmAlive()) return false;
    chrome = await testOwnedDescendants(pid, CHROME);
    return chrome.length > 0;
  }, 30_000);
  const serving = () =>
    existsSync(join(dir, ".hyperframes")) && readdirSync(join(dir, ".hyperframes")).length > 0;
  const chromeGone = async () => {
    const gone = await testOwnedProcessesGone(chrome);
    if (gone) {
      for (const entry of chrome) cleared.add(entry.pid);
    }
    return gone;
  };
  return { ...warm, pid, chromeGone, serving };
}

/** Two waits, so a failure's line says which of the two stayed. */
async function stoppedWithItsChrome(warm: Awaited<ReturnType<typeof warmProcess>>) {
  await waitForTestCondition(() => !testProcessIsAlive(warm.pid), 30_000);
  await waitForTestCondition(() => warm.chromeGone(), 30_000);
}

function client(
  onCleanup: Cleanup,
  dir: string,
  env: Record<string, string>,
  args = ["check", dir, ...CHECK_ARGS],
) {
  return run(onCleanup, [join(here, "warmCheckClient.fixture.ts"), ...args], env);
}

function findings(json: string) {
  const report = JSON.parse(json.slice(json.indexOf("{"))) as { saved?: unknown };
  delete report.saved;
  return report;
}

function forgedRequest(env: Record<string, string>, dir: string): Promise<Frame[]> {
  return new Promise((resolve, reject) => {
    const seen: Frame[] = [];
    const socket = connect(warmCheckEndpoint(env)!.address, () => {
      socket.write(encodeFrame(Frame.Hello, "nonce"));
      const request = { argv: ["check", dir], script: "x", cwd: dir, envDigest: "x", proof: "x" };
      socket.write(encodeFrame(Frame.Request, JSON.stringify(request)));
    });
    socket.on(
      "data",
      frameReader((type) => seen.push(type)),
    );
    socket.on("error", reject);
    socket.on("close", () => resolve(seen));
  });
}

/** `hungUp` turns true once a client's connection has closed and every frame it sent has been read. */
function impostor(onCleanup: Cleanup, address: string, reply?: Buffer) {
  const frames: Frame[] = [];
  const seen = { frames, hungUp: false };
  const server = createServer((socket) => {
    socket.on("close", () => (seen.hungUp = true));
    socket.on(
      "data",
      frameReader((type) => {
        frames.push(type);
        if (reply) socket.write(reply);
      }),
    );
    socket.on("error", () => {});
  });
  onCleanup(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return new Promise<typeof seen>((resolve) => server.listen(address, () => resolve(seen)));
}

it.concurrent("serves a check that prints what a cold check prints, then exits with its Chrome", async ({
  onTestFinished,
}) => {
  const env = privateEnv(onTestFinished);
  const dir = project(onTestFinished);
  const warm = await warmProcess(onTestFinished, dir, env);
  const served = client(onTestFinished, dir, env);
  expect(await served.done).toBe(0);
  await stoppedWithItsChrome(warm);

  const cold = run(onTestFinished, [join(here, "cli.ts"), "check", dir, ...CHECK_ARGS], env);
  expect(await cold.done, `${cold.stdout()}\n${cold.stderr()}`).toBe(0);
  expect(findings(served.stdout())).toEqual(findings(cold.stdout()));
}, 150_000);

it.concurrent("serves a check and only warns if the new events file cannot be written", async ({
  onTestFinished,
}) => {
  const dir = project(onTestFinished);
  const previous = join(dir, "previous.ndjson");
  const env = { ...privateEnv(onTestFinished), HF_TOOL_CONTEXT: toolContext(previous) };
  const warm = await warmProcess(onTestFinished, dir, env);
  const next = { ...env, HF_TOOL_CONTEXT: toolContext(join(dir, "missing", "events.ndjson")) };
  const served = client(onTestFinished, dir, next, ["check", dir, ...CHECK_ARGS, "--snapshots"]);
  expect(await served.done, served.stderr()).toBe(0);
  expect(served.stdout()).not.toContain("NOT SERVED");
  expect(served.stderr()).toContain("HF_TOOL_CONTEXT events could not be written");
  await stoppedWithItsChrome(warm);
  expect(existsSync(previous)).toBe(false);
}, 150_000);

it.concurrent("keeps waiting after a connection that sends no request, then serves", async ({
  onTestFinished,
}) => {
  const env = privateEnv(onTestFinished);
  const dir = project(onTestFinished);
  const warm = await warmProcess(onTestFinished, dir, env);
  await new Promise<void>((resolve) => {
    const probe = connect(warmCheckEndpoint(env)!.address, () => probe.destroy());
    probe.once("close", () => resolve());
  });
  const served = client(onTestFinished, dir, env);
  expect(await served.done).toBe(0);
  expect(served.stdout()).not.toContain("NOT SERVED");
  await stoppedWithItsChrome(warm);
}, 150_000);

it.concurrent("takes its Chrome with it when the warm process is killed", async ({
  onTestFinished,
}) => {
  const warm = await warmProcess(
    onTestFinished,
    project(onTestFinished),
    privateEnv(onTestFinished),
  );
  warm.child.kill("SIGKILL");
  await waitForTestCondition(() => warm.chromeGone(), 30_000);
}, 150_000);

it.concurrent("stops with its Chrome when the client is killed mid-check", async ({
  onTestFinished,
}) => {
  const env = privateEnv(onTestFinished);
  const dir = project(onTestFinished, true);
  const warm = await warmProcess(onTestFinished, dir, env);
  const served = client(onTestFinished, dir, env);
  await waitForTestCondition(warm.serving, 30_000);
  served.child.kill("SIGKILL");
  await stoppedWithItsChrome(warm);
}, 150_000);

it.skipIf(process.platform === "win32").concurrent(
  "stops when its client closes before Chrome is ready",
  async ({ onTestFinished }) => {
    const dir = project(onTestFinished);
    const browser = join(temporary(onTestFinished, "hf-waiting-"), "chrome-waiting");
    // Keep the browser pipe open without replying. EOF follows the warm process exiting.
    writeFileSync(browser, "#!/bin/sh\ncat <&3 >/dev/null\n", { mode: 0o755 });
    const env = { ...privateEnv(onTestFinished), HYPERFRAMES_BROWSER_PATH: browser };
    const warm = await warmProcess(onTestFinished, dir, env);
    const callers = [client(onTestFinished, dir, env), client(onTestFinished, dir, env)];
    // One decline establishes that the other client owns the pending launch.
    const declined = await Promise.race(
      callers.map(async (call) => {
        await call.done;
        return call;
      }),
    );
    expect(declined.stdout()).toBe("NOT SERVED\n");
    const owner = callers.find((call) => call !== declined)!;
    expect(owner.child.kill("SIGKILL")).toBe(true);
    await waitForTestCondition(() => !testProcessIsAlive(warm.pid), 5_000);
    await stoppedWithItsChrome(warm);
    expect(warm.serving()).toBe(false);
  },
  60_000,
);

it.concurrent("exits with its Chrome after its idle window", async ({ onTestFinished }) => {
  const warm = await warmProcess(
    onTestFinished,
    project(onTestFinished),
    privateEnv(onTestFinished),
    10_000,
  );
  await stoppedWithItsChrome(warm);
}, 150_000);

// The wrapper's name does not match CHROME, so only the real Chrome it starts 3 s late counts as started.
it.skipIf(process.platform === "win32").concurrent(
  "keeps its whole idle window for after a slow Chrome has started",
  async ({ onTestFinished }) => {
    const { ensureBrowser } = await import("./browser/manager.js");
    const real = (await ensureBrowser()).executablePath;
    const slow = join(temporary(onTestFinished, "hf-slow-browser-"), "slow-browser");
    writeFileSync(slow, `#!/bin/sh\nsleep 3\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const env = { ...privateEnv(onTestFinished), HYPERFRAMES_BROWSER_PATH: slow };
    const warm = await warmProcess(onTestFinished, project(onTestFinished), env, 1_000);
    await stoppedWithItsChrome(warm);
  },
  60_000,
);

it.concurrent("declines a client whose environment differs, and exits for the new one", async ({
  onTestFinished,
}) => {
  const env = privateEnv(onTestFinished);
  const dir = project(onTestFinished);
  const warm = await warmProcess(onTestFinished, dir, env);
  const declined = client(onTestFinished, dir, { ...env, HF_WARM_TEST_EXTRA: "1" });
  expect(await declined.done).toBe(0);
  expect(declined.stdout()).toBe("NOT SERVED\n");
  await stoppedWithItsChrome(warm);
}, 150_000);

it.concurrent("leaves a second client to run cold while it serves the first", async ({
  onTestFinished,
}) => {
  const dir = project(onTestFinished, true);
  const env = {
    ...privateEnv(onTestFinished),
    HF_TOOL_CONTEXT: toolContext(join(dir, "original.ndjson")),
  };
  const warm = await warmProcess(onTestFinished, dir, env);
  const first = client(onTestFinished, dir, {
    ...env,
    HF_TOOL_CONTEXT: toolContext(join(dir, "first.ndjson")),
  });
  await waitForTestCondition(warm.serving, 30_000);
  expect(await forgedRequest(env, dir)).toEqual([Frame.Proof, Frame.Declined]);
  const second = client(onTestFinished, dir, {
    ...env,
    HF_TOOL_CONTEXT: toolContext(join(dir, "second.ndjson")),
  });
  expect(await second.done).toBe(0);
  expect(second.stdout()).toBe("NOT SERVED\n");
  expect(existsSync(join(dir, "second.ndjson"))).toBe(false);
  first.child.kill("SIGKILL");
  await stoppedWithItsChrome(warm);
}, 150_000);

it.concurrent("declines a request whose proof is wrong, then still serves a genuine client", async ({
  onTestFinished,
}) => {
  const env = privateEnv(onTestFinished);
  const dir = project(onTestFinished);
  const warm = await warmProcess(onTestFinished, dir, env);
  expect(await forgedRequest(env, dir)).toEqual([Frame.Proof, Frame.Declined]);
  expect(testProcessIsAlive(warm.pid)).toBe(true);
  const served = client(onTestFinished, dir, env);
  expect(await served.done).toBe(0);
  expect(served.stdout()).not.toContain("NOT SERVED");
  await stoppedWithItsChrome(warm);
}, 150_000);

it.concurrent("sends an impostor that cannot prove the token nothing but its nonce, and runs cold", async ({
  onTestFinished,
}) => {
  const env = privateEnv(onTestFinished);
  const forged = encodeFrame(Frame.Proof, JSON.stringify({ proof: "0".repeat(64), nonce: "n" }));
  const seen = await impostor(onTestFinished, warmCheckEndpoint(env)!.address, forged);
  const cold = client(onTestFinished, project(onTestFinished), env);
  expect(await cold.done).toBe(0);
  expect(cold.stdout()).toContain("NOT SERVED");
  // The client can give up and exit before this process reads its nonce: wait for the hang-up, not the exit.
  await waitForTestCondition(() => seen.hungUp, 10_000);
  expect(seen.frames).toEqual([Frame.Hello]);
}, 150_000);

it.concurrent("gives up on a silent impostor and runs cold, having sent only its nonce", async ({
  onTestFinished,
}) => {
  const env = privateEnv(onTestFinished);
  const seen = await impostor(onTestFinished, warmCheckEndpoint(env)!.address);
  const cold = client(onTestFinished, project(onTestFinished), env);
  expect(await cold.done).toBe(0);
  expect(cold.stdout()).toContain("NOT SERVED");
  // The client can give up and exit before this process reads its nonce: wait for the hang-up, not the exit.
  await waitForTestCondition(() => seen.hungUp, 10_000);
  expect(seen.frames).toEqual([Frame.Hello]);
}, 150_000);

function paintedProject(onCleanup: Cleanup, colour: string): string {
  const dir = temporary(onCleanup, "hf-warm-snapshot-");
  writeFileSync(join(dir, "style.css"), `#fill{width:320px;height:180px;background:${colour}}`);
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body>
<div data-composition-id="main" data-width="320" data-height="180" data-duration="1"><div id="fill"></div></div>
<script>window.__timelines.main={duration:()=>1,seek:()=>{},pause:()=>{}};</script></body></html>`,
  );
  return dir;
}

async function snapshotColour(onCleanup: Cleanup, dir: string, env: Record<string, string>) {
  const out = temporary(onCleanup, "hf-warm-snapshot-out-");
  const args = ["snapshot", dir, "--no-browser-gpu", "--frames", "1", "--output", out];
  const served = client(onCleanup, dir, env, args);
  expect(await served.done, served.stderr()).toBe(0);
  expect(served.stdout()).not.toContain("NOT SERVED");
  const frame = readdirSync(out).find((name) => /^frame-.*\.png$/.test(name));
  const { data } = await sharp(join(out, frame!)).raw().toBuffer({ resolveWithObject: true });
  return [...data.subarray(0, 3)];
}

const SNAPSHOT_WARM_ARGS = (dir: string) => ["snapshot", dir, "--no-browser-gpu"];

// fails without the fix: changing only the events file sent the next snapshot down the cold path.
it.concurrent("serves a snapshot with a new events file and leaves the old file alone", async ({
  onTestFinished,
}) => {
  const dir = paintedProject(onTestFinished, "#ff0000");
  const previous = join(dir, "previous.ndjson");
  const current = join(dir, "current.ndjson");
  const env = { ...privateEnv(onTestFinished), HF_TOOL_CONTEXT: toolContext(previous) };
  const warm = await warmProcess(onTestFinished, dir, env, 60_000, SNAPSHOT_WARM_ARGS(dir));
  const next = { ...env, HF_TOOL_CONTEXT: toolContext(current) };
  expect(await snapshotColour(onTestFinished, dir, next)).toEqual([255, 0, 0]);
  await stoppedWithItsChrome(warm);
  expect(existsSync(previous)).toBe(false);
  const [frame = ""] = (await readFile(current, "utf8")).split("\n");
  expect(JSON.parse(frame)).toMatchObject({
    type: "artifact.created",
    command: "snapshot",
    artifact: { role: "frame" },
  });
}, 150_000);

// fails without the fix: a warm snapshot showed project files as they were when its process started.
it.concurrent("serves snapshots that show a project edit made after the warm process started", async ({
  onTestFinished,
}) => {
  const env = privateEnv(onTestFinished);
  const dir = paintedProject(onTestFinished, "#ff0000");
  const first = await warmProcess(onTestFinished, dir, env, 60_000, SNAPSHOT_WARM_ARGS(dir));
  expect(await snapshotColour(onTestFinished, dir, env)).toEqual([255, 0, 0]);
  await waitForTestCondition(() => !testProcessIsAlive(first.pid), 30_000);

  await warmProcess(onTestFinished, dir, env, 60_000, SNAPSHOT_WARM_ARGS(dir));
  writeFileSync(join(dir, "style.css"), "#fill{width:320px;height:180px;background:#0000ff}");
  expect(await snapshotColour(onTestFinished, dir, env)).toEqual([0, 0, 255]);
}, 150_000);

// fails without the fix: the warm process waited for Chrome to close before it answered.
it.skipIf(process.platform === "win32").concurrent(
  "answers a snapshot before its Chrome has closed, then exits with that Chrome",
  async ({ onTestFinished }) => {
    const { ensureBrowser } = await import("./browser/manager.js");
    const real = (await ensureBrowser()).executablePath;
    const held = temporary(onTestFinished, "hf-chrome-held-");
    const release = join(held, "release");
    const browser = join(held, "chrome-held");
    writeFileSync(
      browser,
      `#!/bin/sh\n'${real}' "$@" &\nwhile [ ! -e '${release}' ]; do sleep 0.05; done\n`,
      { mode: 0o755 },
    );
    const env = { ...privateEnv(onTestFinished), HYPERFRAMES_BROWSER_PATH: browser };
    const dir = paintedProject(onTestFinished, "#ff0000");
    const warm = await warmProcess(onTestFinished, dir, env, 60_000, SNAPSHOT_WARM_ARGS(dir));
    const out = temporary(onTestFinished, "hf-warm-snapshot-out-");
    const served = client(onTestFinished, dir, env, [
      "snapshot",
      dir,
      "--no-browser-gpu",
      "--at",
      "0",
      "--keep",
      "--output",
      out,
    ]);
    expect(await served.done, served.stderr()).toBe(0);
    expect(served.stdout()).not.toContain("NOT SERVED");
    expect(readdirSync(out).some((name) => name.endsWith(".png"))).toBe(true);
    expect(await warm.chromeGone()).toBe(false);
    writeFileSync(release, "");
    await stoppedWithItsChrome(warm);
  },
  150_000,
);

// fails without the fix: a warm snapshot kept using the Chrome build it started with after Chrome changed.
it.skipIf(process.platform === "win32").concurrent(
  "declines a snapshot once Chrome has changed, and exits for a fresh process",
  async ({ onTestFinished }) => {
    const { ensureBrowser } = await import("./browser/manager.js");
    const real = (await ensureBrowser()).executablePath;
    const browser = join(temporary(onTestFinished, "hf-browser-build-"), "browser-build");
    writeFileSync(browser, `#!/bin/sh\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const env = { ...privateEnv(onTestFinished), HYPERFRAMES_BROWSER_PATH: browser };
    const dir = paintedProject(onTestFinished, "#ff0000");
    const warm = await warmProcess(onTestFinished, dir, env, 60_000, SNAPSHOT_WARM_ARGS(dir));
    writeFileSync(browser, `#!/bin/sh\n# next build\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const declined = client(onTestFinished, dir, env, ["snapshot", dir, "--no-browser-gpu"]);
    expect(await declined.done).toBe(0);
    expect(declined.stdout()).toBe("NOT SERVED\n");
    await stoppedWithItsChrome(warm);
  },
  60_000,
);
