import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ execFileSync: vi.fn(), spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ ...native, default: native }));

import { runNpm } from "./optionalPackages.js";
import { stoppableExecFile } from "./stoppableExecFile.js";

function exitingChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 1234,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  setImmediate(() => {
    child.stdout.end();
    child.stderr.end();
    child.emit("close", 0, null);
  });
  return child;
}

const hidden = expect.objectContaining({ windowsHide: true });

beforeEach(() => {
  native.execFileSync.mockReset();
  native.spawn.mockReset().mockImplementation(exitingChild);
});

describe("shared child-process helpers", () => {
  it("installs an optional package with npm's console hidden", async () => {
    await runNpm(["install", "example"]);
    expect(native.spawn).toHaveBeenCalledTimes(1);
    expect(native.spawn.mock.calls[0]?.[2]).toEqual(hidden);
  });

  it("hides a stoppable child's console with or without a stop signal", async () => {
    await stoppableExecFile("tool", ["a"], { stdio: "ignore", timeout: 5_000, signal: undefined });
    await stoppableExecFile("tool", ["b"], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5_000,
      signal: new AbortController().signal,
    });
    expect(native.execFileSync.mock.calls[0]?.[2]).toEqual(hidden);
    expect(native.spawn.mock.calls[0]?.[2]).toEqual(hidden);
  });
});
