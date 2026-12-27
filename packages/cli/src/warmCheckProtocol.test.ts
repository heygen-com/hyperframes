import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  Frame,
  encodeFrame,
  envDigest,
  frameForwarder,
  frameReader,
  matchingWarmEnvironment,
  parseWarmServerArgs,
  warmCheckDirectory,
  warmCheckEndpoint,
  warmServerArgs,
} from "./warmCheckProtocol.js";

const TOKEN = "a".repeat(64);

function base(): string {
  const dir = mkdtempSync("/tmp/hfw-proto-");
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe.skipIf(process.platform === "win32")("the warm check endpoint", () => {
  it("lives in a private directory it creates, with a private token", () => {
    const runtime = base();
    const endpoint = warmCheckEndpoint({ XDG_RUNTIME_DIR: runtime });
    expect(endpoint?.address.startsWith(join(runtime, "hyperframes-warm"))).toBe(true);
    expect(endpoint?.token).toMatch(/^[0-9a-f]{64}$/);
    expect(warmCheckEndpoint({ XDG_RUNTIME_DIR: runtime })).toEqual(endpoint);
  });

  // fails without the fix: a snapshot could reach a warm process left by another command or CLI version.
  it("gives each command and CLI version its own socket in the same private directory", () => {
    const env = { XDG_RUNTIME_DIR: base() };
    const check = warmCheckEndpoint(env)!;
    const snapshot = warmCheckEndpoint(env, "snapshot")!;
    expect(snapshot.address.startsWith(join(env.XDG_RUNTIME_DIR, "hyperframes-warm"))).toBe(true);
    expect(snapshot.token).toBe(check.token);
    expect(snapshot.address).not.toBe(check.address);
    expect(warmCheckEndpoint(env, "snapshot", "0.0.0-other")!.address).not.toBe(snapshot.address);
  });

  it("refuses a directory others can write to, or one that is a symlink", () => {
    const open = base();
    mkdirSync(join(open, "hyperframes-warm"));
    chmodSync(join(open, "hyperframes-warm"), 0o777);
    expect(warmCheckDirectory({ XDG_RUNTIME_DIR: open })).toBeUndefined();
    expect(warmCheckEndpoint({ XDG_RUNTIME_DIR: open })).toBeUndefined();

    const linked = base();
    symlinkSync(base(), join(linked, "hyperframes-warm"));
    expect(warmCheckEndpoint({ XDG_RUNTIME_DIR: linked })).toBeUndefined();
  });

  it("refuses a token file others can read, or one that is a symlink", () => {
    const readable = base();
    mkdirSync(join(readable, "hyperframes-warm"), { mode: 0o700 });
    writeFileSync(join(readable, "hyperframes-warm", "token"), TOKEN, { mode: 0o644 });
    expect(warmCheckEndpoint({ XDG_RUNTIME_DIR: readable })).toBeUndefined();

    const linked = base();
    mkdirSync(join(linked, "hyperframes-warm"), { mode: 0o700 });
    const elsewhere = join(base(), "token");
    writeFileSync(elsewhere, TOKEN, { mode: 0o600 });
    symlinkSync(elsewhere, join(linked, "hyperframes-warm", "token"));
    expect(warmCheckEndpoint({ XDG_RUNTIME_DIR: linked })).toBeUndefined();
  });
});

describe("envDigest", () => {
  it("ignores the shell's per-command variables and unset values", () => {
    expect(envDigest(TOKEN, { A: "1", _: "/x", PWD: "/a", B: undefined })).toBe(
      envDigest(TOKEN, { A: "1", _: "/y", OLDPWD: "/b" }),
    );
  });

  it("tells apart any added, removed or changed variable, and other tokens", () => {
    const digest = envDigest(TOKEN, { A: "1" });
    expect(envDigest(TOKEN, { A: "2" })).not.toBe(digest);
    expect(envDigest(TOKEN, { A: "1", B: "1" })).not.toBe(digest);
    expect(envDigest(TOKEN, {})).not.toBe(digest);
    expect(envDigest("b".repeat(64), { A: "1" })).not.toBe(digest);
  });
});

describe("matchingWarmEnvironment", () => {
  const previous = resolve("previous.ndjson");
  const current = resolve("current-$&.ndjson");
  const env = (path: string, extra: Record<string, unknown> = {}) => {
    const capabilities = { ...extra, events: { transport: { type: "ndjson-file", path } } };
    return { HF_TOOL_CONTEXT: JSON.stringify({ version: 1, capabilities }, null, 2) };
  };
  const request = { eventsPath: current, envDigest: envDigest(TOKEN, env(current)) };

  it("allows a new destination and preserves the declaration's formatting", () => {
    const other = { "project-lock": { waitMs: 100 }, future: { x: 1 } };
    const start = env(previous, other);
    const next = env(current, other);
    const changed = { eventsPath: current, envDigest: envDigest(TOKEN, next) };
    expect(matchingWarmEnvironment(TOKEN, start, changed)).toEqual(next);
    expect(start).toEqual(env(previous, other));
  });

  it("declines a different lock, review, unknown capability or environment variable", () => {
    for (const start of [
      env(previous, { "project-lock": { waitMs: 100 } }),
      env(previous, { "check-review": { inspect: true } }),
      env(previous, { future: true }),
      ...[
        "HYPERFRAMES_BROWSER_PATH",
        "PRODUCER_HEADLESS_SHELL_PATH",
        "NODE_OPTIONS",
        "PATH",
        "HTTPS_PROXY",
        "SHLVL",
        "OTHER",
      ].map((key) => ({ ...env(previous), [key]: "1" })),
    ]) {
      expect(matchingWarmEnvironment(TOKEN, start, request)).toBeUndefined();
    }
  });

  it("requires an existing declaration and the exact requested absolute path", () => {
    for (const start of [{}, { HF_TOOL_CONTEXT: "{" }, env("relative.ndjson")]) {
      expect(matchingWarmEnvironment(TOKEN, start, request)).toBeUndefined();
    }
    const relative = "relative.ndjson";
    for (const invalid of [
      { envDigest: request.envDigest },
      { ...request, eventsPath: previous },
      { eventsPath: relative, envDigest: envDigest(TOKEN, env(relative)) },
    ]) {
      expect(matchingWarmEnvironment(TOKEN, env(previous), invalid)).toBeUndefined();
    }
  });

  it("declines a change to a matching string outside the events transport", () => {
    const start = env(previous, { other: previous });
    const changed = env(previous, { other: current });
    const mismatch = { eventsPath: current, envDigest: envDigest(TOKEN, changed) };
    expect(matchingWarmEnvironment(TOKEN, start, mismatch)).toBeUndefined();
  });
});

describe("frames", () => {
  it("decodes frames however the bytes are split", () => {
    const bytes = Buffer.concat([
      encodeFrame(Frame.Stdout, "héllo"),
      encodeFrame(Frame.Exit, "0"),
      encodeFrame(Frame.Stderr, Buffer.alloc(0)),
    ]);
    const seen: [number, string][] = [];
    const read = frameReader((type, body) => seen.push([type, body.toString()]));
    for (const byte of bytes) expect(read(Buffer.from([byte]))).toBe(true);
    expect(seen).toEqual([
      [Frame.Stdout, "héllo"],
      [Frame.Exit, "0"],
      [Frame.Stderr, ""],
    ]);
  });

  it("stops reading at a frame that claims more than the cap", () => {
    const head = Buffer.alloc(5);
    head.writeUInt8(Frame.Stdout, 0);
    head.writeUInt32BE(0xffffffff, 1);
    const read = frameReader(() => {
      throw new Error("no frame expected");
    });
    expect(read(head)).toBe(false);
    expect(read(encodeFrame(Frame.Exit, "0"))).toBe(false);
  });
});

describe("frameForwarder", () => {
  it("hands every write to the socket before returning, so ending the socket loses none", () => {
    const sent: Buffer[] = [];
    const write = frameForwarder({ write: (chunk: Buffer) => sent.push(chunk) > 0 }, Frame.Stdout);
    write("one ");
    write(Buffer.from("two "));
    write("thrée", "utf8");
    const seen: string[] = [];
    frameReader((_type, body) => seen.push(body.toString()))(Buffer.concat(sent));
    expect(seen).toEqual(["one ", "two ", "thrée"]);
  });
});

// fails without the fix: a caller running several renders at once could not tell whose warm check server was whose.
describe("the warm server's command line", () => {
  it("names the caller's owner and hands the check its own args back", () => {
    const argv = warmServerArgs("snapshot", ["--json", "./film"], { HYPERFRAMES_OWNER: "run-7" });
    expect(argv).toContain("--hyperframes-owner=run-7");
    expect(parseWarmServerArgs(argv)).toEqual({
      idleMs: 300_000,
      command: "snapshot",
      commandArgs: ["--json", "./film"],
    });
  });

  it("names no owner when the caller sets none or one that is not a plain id", () => {
    for (const owner of [undefined, "", "a b", "x".repeat(65)])
      expect(warmServerArgs("check", ["."], { HYPERFRAMES_OWNER: owner })).toEqual([
        "300000",
        "check",
        ".",
      ]);
  });
});
