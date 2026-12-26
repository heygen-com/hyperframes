import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { test } from "node:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFileLock } from "./config-lock.mjs";

function lockIn() {
  const dir = fs.mkdtempSync(join(tmpdir(), "hf-config-lock-"));
  return {
    lock: join(dir, "config.json.lock"),
    cleanup: () => fs.rmSync(dir, { recursive: true }),
  };
}

test("returns the task's result even when the lock cannot be released", () => {
  const { lock, cleanup } = lockIn();
  try {
    const refusing = {
      ...fs,
      rmSync(path, options) {
        if (path === lock) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        return fs.rmSync(path, options);
      },
    };
    assert.equal(
      withFileLock(lock, refusing, () => "saved"),
      "saved",
    );
  } finally {
    cleanup();
  }
});

test("refuses a lock left by a process that stopped, names it, and never removes it", () => {
  const { lock, cleanup } = lockIn();
  try {
    fs.writeFileSync(lock, "dead");
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, past, past);
    const started = Date.now();
    let ran = false;

    assert.throws(
      () => withFileLock(lock, fs, () => (ran = true)),
      (error) => error.code === "HF_SETTINGS_LOCKED" && error.message.includes(lock),
    );
    assert.ok(Date.now() - started < 1000);
    assert.equal(ran, false);
    assert.equal(fs.readFileSync(lock, "utf8"), "dead");
  } finally {
    cleanup();
  }
});

test("waits for a process that holds the lock, then takes it", async () => {
  const { lock, cleanup } = lockIn();
  try {
    const script = `
      const fs = require("fs");
      const lock = process.argv[1];
      fs.writeFileSync(lock, "other", { flag: "wx" });
      process.stdout.write("locked\\n");
      setTimeout(() => {
        fs.writeFileSync(lock + ".released", String(Date.now()));
        fs.rmSync(lock);
      }, 300);`;
    const other = spawn(process.execPath, ["-e", script, lock]);
    await new Promise((ready) => other.stdout.once("data", ready));

    const ranAt = withFileLock(lock, fs, () => Date.now());

    assert.ok(ranAt >= Number(fs.readFileSync(`${lock}.released`, "utf8")));
    await new Promise((exited) => other.once("exit", exited));
  } finally {
    cleanup();
  }
});

// fails without the fix: a lock older than 5 s was refused as left over even while its holder was still running
test("waits for a running holder even when its lock looks old", async () => {
  const { lock, cleanup } = lockIn();
  try {
    const script = `
      const fs = require("fs");
      const lock = process.argv[1];
      fs.writeFileSync(lock, process.pid + "-1-a", { flag: "wx" });
      const past = new Date(Date.now() - 60000);
      fs.utimesSync(lock, past, past);
      process.stdout.write("locked\\n");
      setTimeout(() => {
        fs.writeFileSync(lock + ".released", String(Date.now()));
        fs.rmSync(lock);
      }, 300);`;
    const other = spawn(process.execPath, ["-e", script, lock]);
    await new Promise((ready) => other.stdout.once("data", ready));

    const ranAt = withFileLock(lock, fs, () => Date.now());

    assert.ok(ranAt >= Number(fs.readFileSync(`${lock}.released`, "utf8")));
    await new Promise((exited) => other.once("exit", exited));
  } finally {
    cleanup();
  }
});

test("refuses an old lock whose holder has stopped, without waiting", async () => {
  const { lock, cleanup } = lockIn();
  try {
    const child = spawn(process.execPath, ["-e", ""]);
    await new Promise((exited) => child.once("exit", exited));
    fs.writeFileSync(lock, `${child.pid}-1-a`);
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, past, past);
    const started = Date.now();

    assert.throws(
      () => withFileLock(lock, fs, () => undefined),
      (error) => error.code === "HF_SETTINGS_LOCKED",
    );
    assert.ok(Date.now() - started < 1000);
    assert.equal(fs.readFileSync(lock, "utf8"), `${child.pid}-1-a`);
  } finally {
    cleanup();
  }
});

// fails without the fix: on Windows, opening a lock another process is deleting fails with EPERM, and the write failed
test("retries while another process's lock is still being deleted", () => {
  const { lock, cleanup } = lockIn();
  try {
    let refusals = 3;
    const deleting = {
      ...fs,
      openSync(path, flags) {
        if (path === lock && refusals-- > 0)
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        return fs.openSync(path, flags);
      },
    };
    assert.equal(
      withFileLock(lock, deleting, () => "saved"),
      "saved",
    );
  } finally {
    cleanup();
  }
});

test("gives up on a lasting EPERM with that error, not a locked message", () => {
  const { lock, cleanup } = lockIn();
  try {
    const denied = {
      ...fs,
      openSync(path, flags) {
        if (path === lock) throw Object.assign(new Error("EPERM: denied"), { code: "EPERM" });
        return fs.openSync(path, flags);
      },
    };
    const started = Date.now();
    assert.throws(
      () => withFileLock(lock, denied, () => undefined),
      (error) => error.code === "EPERM",
    );
    assert.ok(Date.now() - started < 3000);
  } finally {
    cleanup();
  }
});
