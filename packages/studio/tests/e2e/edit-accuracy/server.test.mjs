import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { startServer, stopServer } from "./case.mjs";

// Stands in for the CLI when the asked-for port is busy: it binds another port and announces that one.
const FAKE_CLI = `
if (process.env.HYPERFRAMES_PREVIEW_HOST !== "127.0.0.1") { console.error("unexpected preview host"); process.exit(1); }
const server = require("node:http").createServer((req, res) => res.end("[]"));
server.listen(0, "127.0.0.1", () => console.log("Studio: http://127.0.0.1:" + server.address().port));
`;

describe("starting the bench's Studio server", () => {
  it("serves on the port the server bound, not the one asked for", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-bench-server-"));
    const cli = join(root, "cli.cjs");
    writeFileSync(cli, FAKE_CLI);
    const asked = 1;
    vi.stubEnv("HYPERFRAMES_PREVIEW_HOST", "::1");
    let child;
    try {
      const served = await startServer(cli, root, asked, [], root);
      child = served.child;
      const { port } = served;
      expect(port).not.toBe(asked);
      expect((await fetch(`http://127.0.0.1:${port}/api/projects`)).ok).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      if (child) await stopServer(child);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("asks with the key the printed link carries", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-bench-server-"));
    const cli = join(root, "cli.cjs");
    const key = `9999999999.${"a".repeat(32)}`;
    writeFileSync(
      cli,
      `const server = require("node:http").createServer((req, res) => {
  res.statusCode = req.headers["x-hyperframes-studio-key"] === "${key}" ? 200 : 401;
  res.end("[]");
});
server.listen(0, "127.0.0.1", () =>
  console.log("Studio: http://localhost:" + server.address().port + "/?hf_key=${key}#project/case"));
`,
    );
    const served = await startServer(cli, root, 1, [], root);
    try {
      expect(served.key).toBe(key);
    } finally {
      await stopServer(served.child);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "runs one server under the case's HOME when PATH's node is a HOME-keyed shim",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "hf-bench-server-"));
      const shims = join(root, "shims");
      mkdirSync(shims);
      const shim = join(shims, "node");
      writeFileSync(
        shim,
        `#!/bin/sh\n[ "$HOME" = "${homedir()}" ] || { echo "shim: no node under HOME=$HOME" >&2; exit 126; }\nexec "${process.execPath}" "$@"\n`,
      );
      chmodSync(shim, 0o755);
      const cli = join(root, "cli.cjs");
      const starts = join(root, "starts");
      writeFileSync(
        cli,
        `require("node:fs").appendFileSync(${JSON.stringify(starts)}, process.env.HOME + "\\n");\n${FAKE_CLI}`,
      );
      const caseHome = join(root, "home");
      const path = process.env.PATH;
      process.env.PATH = `${shims}${delimiter}${path}`;
      let child;
      try {
        ({ child } = await startServer(cli, root, 1, [], caseHome));
        expect(readFileSync(starts, "utf8").trim().split("\n")).toEqual([caseHome]);
      } finally {
        process.env.PATH = path;
        if (child) await stopServer(child);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe.skipIf(process.platform === "win32")("stopping the bench's Studio process group", () => {
  it("does not wait for a second exit after the server died by signal", async () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 123,
      exitCode: null,
      signalCode: "SIGTERM",
    });
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      const stopping = stopServer(child);
      expect(kill).not.toHaveBeenCalled();
      await stopping;
    } finally {
      child.emit("exit");
      kill.mockRestore();
    }
  });

  it.each([false, true])("cleans up the shutdown timer (stuck server: %s)", async (stuck) => {
    const child = Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null });
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    vi.useFakeTimers();
    try {
      const stopped = vi.fn();
      const stopping = stopServer(child).then(stopped);
      expect(kill).toHaveBeenCalledWith(-child.pid, "SIGTERM");
      if (stuck) {
        await vi.advanceTimersByTimeAsync(4999);
        expect(kill).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(kill).toHaveBeenLastCalledWith(-child.pid, "SIGKILL");
      }
      expect(stopped).not.toHaveBeenCalled();
      child.emit("exit");
      await stopping;
      expect(kill).toHaveBeenCalledTimes(stuck ? 2 : 1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      kill.mockRestore();
    }
  });
});
