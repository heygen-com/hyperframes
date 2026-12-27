import { strict as assert } from "node:assert";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { withReservedFile, withReservedFileSync } from "./manifest.mjs";

function projectWithBusyFile(t, busyPath = "markerPath", failures = 1, code = "EBUSY") {
  const project = fs.mkdtempSync(join(tmpdir(), "mu-reservation-"));
  const remove = fs.rmSync;
  const state = { project, attempts: 0, removals: 0, pauses: [] };
  t.mock.method(Atomics, "wait", (_array, _index, _value, delay) => state.pauses.push(delay));
  t.mock.method(fs, "rmSync", (path, options) => {
    if (path === state.fullPath) state.removals++;
    if (path === state[busyPath] && ++state.attempts <= failures) {
      throw Object.assign(new Error("file busy"), { code });
    }
    return remove(path, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    remove(project, { recursive: true, force: true });
  });
  return state;
}

for (const [name, reserve] of [
  ["preset", (dir, write) => withReservedFileSync(dir, "grade", ".cube", write)],
  ["download", (dir, write) => withReservedFile(dir, "video", ".mp4", async (r) => write(r))],
]) {
  describe(name, () => {
    test("keeps the finished file and retries only the busy marker", async (t) => {
      const state = projectWithBusyFile(t);
      const neighbor = await reserve(state.project, (file) => {
        fs.writeFileSync(file.fullPath, "neighbor");
        return file;
      });
      let result;
      let writes = 0;
      try {
        const saved = await reserve(state.project, (file) => {
          writes++;
          result = file;
          Object.assign(state, file);
          fs.writeFileSync(file.fullPath, "complete");
          return result;
        });
        assert.equal(saved, result);
      } finally {
        assert.equal(fs.existsSync(state.fullPath), true, "finished file was removed");
      }
      assert.equal(fs.readFileSync(state.fullPath, "utf8"), "complete");
      assert.equal(fs.readFileSync(neighbor.fullPath, "utf8"), "neighbor");
      assert.equal(writes, 1);
      assert.equal(state.removals, 0);
      assert.equal(state.attempts, 2);
      assert.equal(fs.existsSync(state.markerPath), false);
    });

    for (const busyPath of ["markerPath", "fullPath"]) {
      for (const outcome of ["null", "error"]) {
        test(`discards partial bytes on ${outcome} with a busy ${busyPath}`, async (t) => {
          const state = projectWithBusyFile(t, busyPath);
          const error = new Error("write failed");
          const save = async () =>
            reserve(state.project, (file) => {
              Object.assign(state, file);
              fs.writeFileSync(file.fullPath, "partial");
              if (outcome === "error") throw error;
              return null;
            });
          if (outcome === "error") await assert.rejects(save, (reason) => reason === error);
          else assert.equal(await save(), null);
          assert.equal(state.attempts, 2);
          assert.equal(state.removals, busyPath === "fullPath" ? 2 : 1);
          assert.equal(fs.existsSync(state.fullPath), false);
          assert.equal(fs.existsSync(state.markerPath), false);
        });
      }
    }

    for (const code of ["EBUSY", "EPERM", "EACCES"]) {
      test(`a short Windows ${code} hold clears before rollback gives up`, async (t) => {
        const state = projectWithBusyFile(t, "fullPath", 3, code);
        t.mock.property(process, "platform", "win32");
        const result = await reserve(state.project, (file) => {
          Object.assign(state, file);
          fs.writeFileSync(file.fullPath, "partial");
          return null;
        });
        assert.equal(result, null);
        assert.deepEqual(state.pauses, [10, 20, 40]);
        assert.equal(fs.existsSync(state.fullPath), false);
        assert.equal(fs.existsSync(state.markerPath), false);
      });
    }

    for (const outcome of ["null", "error"]) {
      test(`a permanent lock after ${outcome} releases the marker and identifies the partial`, async (t) => {
        const state = projectWithBusyFile(t, "fullPath", Infinity);
        const save = async () =>
          reserve(state.project, (file) => {
            Object.assign(state, file);
            fs.writeFileSync(file.fullPath, "short");
            if (outcome === "error") throw new Error("short write");
            return null;
          });
        await assert.rejects(save, (error) => {
          assert.ok(error.message.includes(state.localPath), error.message);
          assert.match(error.message, /file busy/);
          if (outcome === "error") assert.match(error.message, /short write/);
          return true;
        });
        assert.equal(fs.existsSync(state.markerPath), false);
        assert.equal(fs.readFileSync(state.fullPath, "utf8"), "short");
      });
    }

    test("keeps the file when the marker stays busy after the retry", async (t) => {
      const state = projectWithBusyFile(t, "markerPath", Infinity);
      const saved = await reserve(state.project, (file) => {
        Object.assign(state, file);
        fs.writeFileSync(file.fullPath, "complete");
        return file;
      });
      assert.equal(saved.fullPath, state.fullPath);
      assert.equal(state.removals, 0);
      assert.deepEqual(state.pauses, [10, 20, 40, 80, 160, 320, 640]);
      assert.equal(state.attempts, state.pauses.length + 1);
      assert.equal(fs.readFileSync(state.fullPath, "utf8"), "complete");
    });
  });
}
