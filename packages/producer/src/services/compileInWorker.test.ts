import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { build, type BuildOptions } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKERS } from "../../buildEntries.mjs";
import { AssetMediaTypeMismatchError } from "./assetMediaType.js";
import { compileForRenderInWorker, drainIdleCompileWorkers } from "./compileInWorker.js";
import { scratchOutputOf } from "./compileScratch.js";
import { RenderInputs } from "./render/renderInputs.js";
import { compileForRender } from "./htmlCompiler.js";
import { extractSafeRenderErrorMetadata, ownerFilesField } from "../server.js";

const FAKE = resolve(import.meta.dirname, "__fixtures__/compileWorkerFake.mjs");
const REAL = resolve(import.meta.dirname, "__fixtures__/compileWorkerTs.mjs");

/** As build.mjs builds a worker, but with this repo's own packages inside: here they are sources, not the built files they are when installed. */
const WORKER_BUILD: BuildOptions = {
  absWorkingDir: resolve(import.meta.dirname, "../.."),
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  logLevel: "error",
  plugins: [
    {
      name: "leave-out-dependencies",
      setup: ({ onResolve, resolve: find }) =>
        onResolve({ filter: /^[^./]/ }, async ({ path, pluginData, ...from }) => {
          const ours = from.kind === "entry-point" || path.startsWith("@hyperframes/");
          if (ours || pluginData === "found") return null;
          const found = await find(path, { ...from, pluginData: "found" });
          return { path: found.path, external: true };
        }),
    },
  ],
};

const cleanups: Array<() => void> = [];
afterEach(async () => {
  await drainIdleCompileWorkers();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

describe("compileForRenderInWorker", () => {
  it("ends a compile stuck in a synchronous pass at its deadline, with a typed non-retryable error", async () => {
    const terminate = vi.spyOn(Worker.prototype, "terminate");
    cleanups.push(() => terminate.mockRestore());
    const began = performance.now();
    const error = await compileForRenderInWorker(
      "hang",
      "x.html",
      "d",
      {},
      {
        entry: FAKE,
        timeoutMs: 300,
      },
    ).catch((e: unknown) => e);
    expect(performance.now() - began).toBeLessThan(3_000);
    expect(extractSafeRenderErrorMetadata(error)).toEqual({
      errorCode: "COMPILE_TIMEOUT",
      errorOwner: "user",
      retryable: false,
      errorMetadata: { timeoutMs: 300 },
    });
    // The stuck thread itself ends, not only the promise.
    await vi.waitFor(() => expect(terminate).toHaveBeenCalled(), { timeout: 5_000 });
    await expect(terminate.mock.results[0]?.value).resolves.toBeTypeOf("number");
  });

  it("keeps the main thread answering /health while the compile is stuck", async () => {
    const server: Server = createServer((_req, res) => res.end("ok"));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    cleanups.push(() => server.close());
    const { port } = server.address() as AddressInfo;

    let settled = false;
    const compile = compileForRenderInWorker(
      "hang",
      "x.html",
      "d",
      {},
      {
        entry: FAKE,
        timeoutMs: 1_500,
      },
    ).catch(() => {});
    void compile.then(() => (settled = true));
    const health = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.text());
    expect(health).toBe("ok");
    expect(settled).toBe(false);
    await compile;
  });

  it("ends the compile with the render's abort reason when the render is cancelled", async () => {
    const controller = new AbortController();
    const reason = new Error("render cancelled");
    setTimeout(() => controller.abort(reason), 100);
    const began = performance.now();
    const error = await compileForRenderInWorker(
      "hang",
      "x.html",
      "d",
      { abortSignal: controller.signal },
      { entry: FAKE, timeoutMs: 10_000 },
    ).catch((e: unknown) => e);
    expect(error).toBe(reason);
    expect(performance.now() - began).toBeLessThan(3_000);
  });

  it("ends a stopped compile's child processes and removes their temp output, only inside its folders", async () => {
    const parent = mkdtempSync(join(tmpdir(), "hf-compile-child-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const dir = join(parent, "downloads");
    mkdirSync(dir);
    const outside = join(parent, "outside.webm.tmp-1-2");
    writeFileSync(outside, "not this compile's");
    const error = await compileForRenderInWorker(
      "child",
      "x.html",
      dir,
      {},
      {
        entry: FAKE,
        timeoutMs: 500,
      },
    ).catch((e: unknown) => e);
    expect(extractSafeRenderErrorMetadata(error)?.errorCode).toBe("COMPILE_TIMEOUT");
    // The thread never hears the abort, so the parent ends its children itself once the thread is gone.
    // Under plain node the thread's teardown then waits on them; vitest's own worker doesn't, so a zombie counts as ended.
    const running = (pidFile: string) =>
      spawnSync("ps", ["-o", "stat=", "-p", readFileSync(join(dir, pidFile), "utf8")], {
        encoding: "utf8",
      })
        .stdout.trim()
        .replace(/^Z.*/, "");
    await vi.waitFor(
      () => {
        expect(running("child.pid")).toBe("");
        expect(running("other.pid")).toBe("");
        expect(existsSync(join(dir, "clip.webm.tmp-1-2"))).toBe(false);
      },
      { timeout: 6_000, interval: 200 },
    );
    expect(existsSync(outside)).toBe(true);
  }, 15_000);

  it("counts only an ffmpeg run's own temp file as its scratch output", () => {
    const tmp = "/dl/clip.webm.tmp-42-3f2a9c1e-0b7d-4e55-9a1f-2c6d8e4b7a10";
    expect(scratchOutputOf("/usr/bin/ffmpeg", ["-i", "in.gif", tmp])).toBe(tmp);
    expect(scratchOutputOf("/opt/ffmpeg/bin/ffprobe", ["-i", tmp])).toBeUndefined();
    expect(scratchOutputOf("ffmpeg", ["-i", "in.gif", "/a.tmp-1-2/finished.webm"])).toBeUndefined();
  });

  it("keeps a typed compile error's code, owner, retryability and metadata across the thread", async () => {
    const error = await compileForRenderInWorker("typed", "x.html", "d", {}, { entry: FAKE }).catch(
      (e: unknown) => e,
    );
    expect(extractSafeRenderErrorMetadata(error)).toEqual({
      errorCode: "COMPOSITION_TOO_LARGE",
      errorOwner: "user",
      retryable: false,
      errorMetadata: { bytes: 2, limitBytes: 1 },
    });
  });

  it("brings a real compile's typed refusal back with its wire fields", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-compile-worker-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><head></head><body><main data-composition-id="main" data-start="0" data-width="320" data-height="180" data-duration="1">${"<i></i>".repeat(100_001)}</main></body></html>`,
    );
    const error = await compileForRenderInWorker(
      dir,
      join(dir, "index.html"),
      dir,
      {},
      {
        entry: REAL,
      },
    ).catch((e: unknown) => e);
    expect(extractSafeRenderErrorMetadata(error)).toMatchObject({
      errorCode: "COMPOSITION_TOO_LARGE",
      errorOwner: "user",
      retryable: false,
      errorMetadata: { exceeded: "elements" },
    });
  }, 60_000);

  it("brings a wrong-kind file back by name from a real compile, and keeps it out of the logged fields", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-compile-worker-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    writeFileSync(join(dir, "still.png"), Buffer.from(png, "base64"));
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><head></head><body><main data-composition-id="main" data-start="0" data-width="320" data-height="180" data-duration="1"><video id="v" src="still.png" data-start="0"></video></main></body></html>`,
    );
    const error = await compileForRenderInWorker(
      dir,
      join(dir, "index.html"),
      dir,
      {},
      { entry: REAL },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AssetMediaTypeMismatchError);
    expect((error as AssetMediaTypeMismatchError).files).toEqual([
      { path: "still.png", expected: "video", detected: "image" },
    ]);
    expect(JSON.stringify(Object.entries(error as Error))).not.toContain("still.png");
    expect(extractSafeRenderErrorMetadata(error)).toMatchObject({
      errorCode: "ASSET_MEDIA_TYPE_MISMATCH",
      retryable: false,
      errorMetadata: { mismatchedMediaTypes: [{ expected: "video", detected: "image" }] },
    });
  }, 60_000);

  // The package ships the worker as a bundle of its own, so its errors are not the parent's classes and cross as plain data.
  it("brings the owner's file back from the worker as the package builds it, with file names turned off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-compile-worker-"));
    cleanups.push(
      () => rmSync(dir, { recursive: true, force: true }),
      () => vi.unstubAllEnvs(),
    );
    const worker = WORKERS.find(({ outfile }) => basename(outfile) === "compileWorker.js")!;
    const entry = join(dir, "compileWorker.mjs");
    await build({ ...WORKER_BUILD, entryPoints: [worker.entry], outfile: entry });
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><head></head><body><main data-composition-id="main" data-start="0" data-width="320" data-height="180" data-duration="1"><div data-composition-src="scenes/hero shot.html"></div></main></body></html>`,
    );
    vi.stubEnv("PRODUCER_FILE_NAMES_IN_ERRORS", "false");
    const error = await compileForRenderInWorker(
      dir,
      join(dir, "index.html"),
      dir,
      {},
      { entry },
    ).catch((e: unknown) => e);
    expect(String(error)).toContain("- ….html: the file does not exist");
    expect(JSON.stringify(Object.entries(error as Error))).not.toContain("hero");
    expect(ownerFilesField(error)).toEqual({ ownerFiles: ["scenes/hero shot.html"] });
  }, 60_000);

  it("compiles a project on the real worker exactly as in-process", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-compile-worker-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "downloads"));
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><head></head><body>
<main data-composition-id="main" data-start="0" data-width="320" data-height="180" data-duration="1"><p>x</p></main>
</body></html>`,
    );
    const html = join(dir, "index.html");
    const downloads = join(dir, "downloads");
    const logged: string[] = [];
    const log = {
      error: (m: string) => logged.push(m),
      warn: (m: string) => logged.push(m),
      info: (m: string) => logged.push(m),
      debug: (m: string) => logged.push(m),
    };
    const inProcess = await compileForRender(dir, html, downloads, { log });
    const reads = new RenderInputs();
    const onWorker = await reads.run(() =>
      compileForRenderInWorker(dir, html, downloads, { log }, { entry: REAL }),
    );
    expect(reads.ids.has(null)).toBe(false);
    expect(reads.includesDestination(html)).toBe(true);
    expect(onWorker).toEqual(inProcess);
  }, 60_000);

  it("reuses one warm compile worker across consecutive clean compiles without respawning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-compile-warm-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "downloads"));
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><head></head><body>
<main data-composition-id="main" data-start="0" data-width="320" data-height="180" data-duration="1"><p>warm</p></main>
</body></html>`,
    );
    const html = join(dir, "index.html");
    const downloads = join(dir, "downloads");
    const postSpy = vi.spyOn(Worker.prototype, "postMessage");
    const unrefSpy = vi.spyOn(Worker.prototype, "unref");
    cleanups.push(() => {
      postSpy.mockRestore();
      unrefSpy.mockRestore();
    });

    const first = await compileForRenderInWorker(dir, html, downloads, {}, { entry: REAL });
    const compilePostsAfterFirst = postSpy.mock.calls.filter(
      ([msg]) => (msg as { type?: string })?.type === "compile",
    );
    expect(compilePostsAfterFirst).toHaveLength(0);
    expect(unrefSpy).toHaveBeenCalledTimes(1);

    const second = await compileForRenderInWorker(dir, html, downloads, {}, { entry: REAL });
    const compilePostsAfterSecond = postSpy.mock.calls.filter(
      ([msg]) => (msg as { type?: string })?.type === "compile",
    );
    expect(compilePostsAfterSecond).toHaveLength(1);
    expect(second).toEqual(first);
  }, 60_000);

  it("never reuses a worker that errored, spawning a fresh worker for the next compile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-compile-err-reuse-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "downloads"));
    const badHtml = join(dir, "bad.html");
    const goodHtml = join(dir, "good.html");
    writeFileSync(
      badHtml,
      `<!doctype html><html><head></head><body><main data-composition-id="main" data-start="0" data-width="320" data-height="180" data-duration="1">${"<i></i>".repeat(100_001)}</main></body></html>`,
    );
    writeFileSync(
      goodHtml,
      `<!doctype html><html><head></head><body><main data-composition-id="main" data-start="0" data-width="320" data-height="180" data-duration="1"><p>ok</p></main></body></html>`,
    );
    const postSpy = vi.spyOn(Worker.prototype, "postMessage");
    cleanups.push(() => postSpy.mockRestore());

    await expect(
      compileForRenderInWorker(dir, badHtml, join(dir, "downloads"), {}, { entry: REAL }),
    ).rejects.toThrow();
    const ok = await compileForRenderInWorker(
      dir,
      goodHtml,
      join(dir, "downloads"),
      {},
      { entry: REAL },
    );
    expect(ok.html).toContain("<p>ok</p>");
    const compilePosts = postSpy.mock.calls.filter(
      ([msg]) => (msg as { type?: string })?.type === "compile",
    );
    expect(compilePosts).toHaveLength(0);
  }, 60_000);

  it("does not keep the parent Node process alive while a warm compile worker is parked idle", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-compile-exit-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "downloads"));
    const html = join(dir, "index.html");
    const runner = join(dir, "run.mjs");
    writeFileSync(
      html,
      `<!doctype html><html><head></head><body><main data-composition-id="main" data-start="0" data-width="320" data-height="180" data-duration="1"><p>exit</p></main></body></html>`,
    );
    const tsxApiUrl = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm/api")).href;
    writeFileSync(
      runner,
      `import { register } from ${JSON.stringify(tsxApiUrl)};
register();
const { compileForRenderInWorker } = await import(${JSON.stringify(pathToFileURL(resolve(import.meta.dirname, "compileInWorker.ts")).href)});
const r = await compileForRenderInWorker(${JSON.stringify(dir)}, ${JSON.stringify(html)}, ${JSON.stringify(join(dir, "downloads"))}, {}, { entry: ${JSON.stringify(REAL)} });
if (!r.html.includes("<p>exit</p>")) process.exit(2);
`,
    );
    const began = performance.now();
    const child = spawnSync(process.execPath, [runner], {
      cwd: resolve(import.meta.dirname, "../.."),
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(child.stderr).toBe("");
    expect(child.status).toBe(0);
    // Must exit promptly after compile instead of waiting out the 60s idle TTL.
    expect(performance.now() - began).toBeLessThan(10_000);
  }, 20_000);

  it("kills leftover child processes from a clean reusable compile when drained and avoids reusing busy workers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-compile-parked-child-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const running = (pidFile: string) =>
      spawnSync("ps", ["-o", "stat=", "-p", readFileSync(join(dir, pidFile), "utf8")], {
        encoding: "utf8",
      })
        .stdout.trim()
        .replace(/^Z.*/, "");

    const first = await compileForRenderInWorker(
      "child-reusable",
      "x.html",
      dir,
      {},
      { entry: FAKE },
    );
    expect(first.html).toBe("<p>ok</p>");
    const pid = Number(readFileSync(join(dir, "child.pid"), "utf8"));
    cleanups.push(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    });

    // While the first compile's child is still alive, a second compile must not share its thread.
    const postSpy = vi.spyOn(Worker.prototype, "postMessage");
    cleanups.push(() => postSpy.mockRestore());
    const second = await compileForRenderInWorker("env-probe", "x.html", dir, {}, { entry: FAKE });
    expect(second.html).toBeTypeOf("string");
    const compilePosts = postSpy.mock.calls.filter(
      ([msg]) => (msg as { type?: string })?.type === "compile",
    );
    expect(compilePosts).toHaveLength(0);

    await drainIdleCompileWorkers();
    await vi.waitFor(() => expect(running("child.pid")).toBe(""), {
      timeout: 5_000,
      interval: 100,
    });
  }, 15_000);

  it("tracks and kills child processes spawned after a reusable compile has already returned", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-compile-late-child-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const running = (pidFile: string) =>
      spawnSync("ps", ["-o", "stat=", "-p", readFileSync(join(dir, pidFile), "utf8")], {
        encoding: "utf8",
      })
        .stdout.trim()
        .replace(/^Z.*/, "");

    await compileForRenderInWorker("child-after-result", "x.html", dir, {}, { entry: FAKE });
    await vi.waitFor(() => expect(existsSync(join(dir, "late.pid"))).toBe(true), {
      timeout: 5_000,
      interval: 25,
    });
    const pid = Number(readFileSync(join(dir, "late.pid"), "utf8"));
    cleanups.push(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    });

    await drainIdleCompileWorkers();
    await vi.waitFor(() => expect(running("late.pid")).toBe(""), { timeout: 5_000, interval: 100 });
  }, 15_000);

  // fails without the fix: the child's start is still unread when the worker is ended, so nothing kills it
  it.each(["child-after-result", "child-on-abort"])(
    "kills a child that starts just as its worker is ended (%s)",
    async (mode) => {
      const dir = mkdtempSync(join(tmpdir(), "hf-compile-ending-child-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const pidFile = join(dir, "late.pid");
      const controller = new AbortController();
      const options = { abortSignal: controller.signal };
      const compile = compileForRenderInWorker(mode, "x.html", dir, options, { entry: FAKE }).then(
        () => "compiled",
        (error: Error) => error.message,
      );
      const aborts = mode === "child-on-abort";
      if (aborts) controller.abort(new Error("cancelled"));
      else await compile;

      // Holds this thread, past the 2 s an aborted worker gets, so the child's message waits unread.
      // From a setImmediate, that worker's end is due before the message is read.
      await new Promise((next) => setImmediate(next));
      const heldFrom = performance.now();
      const childStarted = () => existsSync(pidFile) && readFileSync(pidFile, "utf8") !== "";
      while (!childStarted() || (aborts && performance.now() - heldFrom < 2_100));
      const pid = Number(readFileSync(pidFile, "utf8"));
      cleanups.push(() => {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      });

      expect(await compile).toBe(aborts ? "cancelled" : "compiled");
      if (!aborts) await drainIdleCompileWorkers();
      const state = () =>
        spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
      await vi.waitFor(() => expect(state()).toMatch(/^(Z.*)?$/), {
        timeout: 5_000,
        interval: 100,
      });
    },
    15_000,
  );

  // fails without the fix: a worker that ends by itself clears its list of children without a signal
  it.each([
    ["child-then-throw", "crashed"],
    ["child-then-exit", "The compile worker exited with code 3 before answering"],
  ])(
    "kills the running child of a worker that crashes while compiling (%s)",
    async (mode, said) => {
      const dir = mkdtempSync(join(tmpdir(), "hf-compile-crash-child-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const compile = compileForRenderInWorker(mode, "x.html", dir, {}, { entry: FAKE });
      await expect(compile).rejects.toThrow(said);
      const pid = Number(readFileSync(join(dir, "crash.pid"), "utf8"));
      cleanups.push(() => {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      });
      const state = () =>
        spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
      await vi.waitFor(() => expect(state()).toMatch(/^(Z.*)?$/), {
        timeout: 5_000,
        interval: 100,
      });
    },
    15_000,
  );

  it("lets a child still running after the result finish before its worker exits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-compile-healthy-child-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const mode = "child-outlives-result";
    await compileForRenderInWorker(mode, "x.html", dir, {}, { entry: FAKE });
    const done = join(dir, "done.txt");
    expect(existsSync(done)).toBe(false);
    await vi.waitFor(() => expect(existsSync(done)).toBe(true), { timeout: 5_000, interval: 50 });
  }, 15_000);

  it("retries once on a fresh worker when a parked warm worker exits before answering", async () => {
    const first = await compileForRenderInWorker(
      "die-on-reuse",
      "x.html",
      "d",
      {},
      { entry: FAKE },
    );
    expect(first.html).toBe("<p>first</p>");
    const second = await compileForRenderInWorker(
      "die-on-reuse",
      "x.html",
      "d",
      {},
      { entry: FAKE },
    );
    expect(second.html).toBe("<p>first</p>");
  }, 15_000);

  it("replaces a parked worker when process.env changes between compiles", async () => {
    const prev = process.env.HYPERFRAMES_GSAP_BASE_URL;
    cleanups.push(() => {
      if (prev === undefined) delete process.env.HYPERFRAMES_GSAP_BASE_URL;
      else process.env.HYPERFRAMES_GSAP_BASE_URL = prev;
    });
    process.env.HYPERFRAMES_GSAP_BASE_URL = "https://cdn-a.invalid";
    const first = await compileForRenderInWorker("env-probe", "x.html", "d", {}, { entry: FAKE });
    expect(first.html).toBe("https://cdn-a.invalid");

    process.env.HYPERFRAMES_GSAP_BASE_URL = "https://cdn-b.invalid";
    const second = await compileForRenderInWorker("env-probe", "x.html", "d", {}, { entry: FAKE });
    expect(second.html).toBe("https://cdn-b.invalid");
  }, 15_000);
});
