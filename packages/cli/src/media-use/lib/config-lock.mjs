// The one lock on ~/.hyperframes/config.json, for the CLI, its auto-update step and media-use. The auto-update step
// embeds this function's source, so it must use only its arguments and globals.
export function withFileLock(lockPath, fs, task) {
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const started = Date.now();
  let deniedSince;
  for (;;) {
    let fd;
    try {
      fd = fs.openSync(lockPath, "wx");
    } catch (error) {
      // Windows refuses to open a lock another process is still deleting (EPERM) for a moment; a lasting one is real.
      if (error.code === "EPERM" && Date.now() - (deniedSince ??= Date.now()) < 1000) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        continue;
      }
      if (error.code !== "EEXIST") throw error;
      deniedSince = undefined;
      // Never taken over. A lock whose holder still runs is waited for, however old it looks (a busy machine can
      // stall a holder past 5 s); one older than any hold whose holder stopped or is unknown is left for a person.
      let leftover = false;
      try {
        const holder = Number(fs.readFileSync(lockPath, "utf8").split("-")[0]);
        let running = false;
        if (Number.isInteger(holder) && holder > 0) {
          try {
            process.kill(holder, 0);
            running = true;
          } catch (probe) {
            running = probe.code === "EPERM";
          }
        }
        leftover = !running && Date.now() - fs.statSync(lockPath).mtimeMs > 5000;
      } catch {}
      if (leftover || Date.now() - started > 10000)
        throw Object.assign(
          new Error(
            `Settings are locked by another hyperframes process. If none is running, delete ${lockPath}`,
          ),
          { code: "HF_SETTINGS_LOCKED" },
        );
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      continue;
    }
    try {
      fs.writeSync(fd, token);
    } catch (error) {
      fs.rmSync(lockPath, { force: true });
      throw error;
    } finally {
      fs.closeSync(fd);
    }
    break;
  }
  try {
    return task();
  } finally {
    // No code removes another's lock, so release needs no check (only a person deleting a live one defeats it).
    try {
      fs.rmSync(lockPath);
    } catch {}
  }
}
