import assert from "node:assert/strict";
import fs, {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readJsonRecord, SharingStateError } from "../src/storage.mjs";

async function project(t) {
  const root = await mkdtemp(join(tmpdir(), "share-state-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, metadata: join(root, ".hyperframes") };
}

test("only genuinely missing review state uses the empty record", async (t) => {
  const { metadata } = await project(t);
  const file = join(metadata, "review.json");
  assert.equal(await readJsonRecord(file), null);
  await mkdir(metadata);
  assert.equal(await readJsonRecord(file), null);
  await mkdir(file);
  await assert.rejects(readJsonRecord(file), SharingStateError);
});

test("review state requires a real metadata directory even when the record is missing", async (t) => {
  const { root, metadata } = await project(t);
  const empty = join(root, "empty");
  await mkdir(empty);
  await symlink(empty, metadata, "junction");
  await assert.rejects(readJsonRecord(join(metadata, "review.json")), SharingStateError);
  await writeFile(join(empty, "review.json"), "{}");
  await assert.rejects(readJsonRecord(join(metadata, "review.json")), SharingStateError);
});

test("review metadata files must be regular entries", async (t) => {
  const { metadata } = await project(t);
  await mkdir(metadata);
  const actual = join(metadata, "ordinary.json");
  for (const name of ["review.json", "review-export.json", "review.switch.json"]) {
    const file = join(metadata, name);
    await symlink(actual, file, "file");
    await assert.rejects(readJsonRecord(file), SharingStateError);
  }
  await writeFile(actual, '{"value":1}');
  assert.deepEqual(await readJsonRecord(actual), { value: 1 });
  await assert.rejects(readJsonRecord(join(metadata, "review.json")), SharingStateError);
});

test("a project opened through a directory alias can read its own regular metadata", async (t) => {
  const { root } = await project(t);
  const dir = join(root, "project");
  await mkdir(join(dir, ".hyperframes"), { recursive: true });
  await writeFile(join(dir, ".hyperframes", "review.json"), '{"value":2}');
  const alias = join(root, "alias");
  await symlink(dir, alias, "junction");
  assert.deepEqual(await readJsonRecord(join(alias, ".hyperframes", "review.json")), { value: 2 });
});

test("a review record with a second hard link is unreadable", async (t) => {
  const { metadata } = await project(t);
  await mkdir(metadata);
  const file = join(metadata, "review.json");
  await writeFile(file, "{}");
  await link(file, join(metadata, "second-name"));
  await assert.rejects(readJsonRecord(file), SharingStateError);
});

for (const timing of ["before open", "after open", "every time"]) {
  test(`review state handles atomic replacement ${timing}`, async (t) => {
    const { metadata } = await project(t);
    await mkdir(metadata);
    const file = join(await realpath(metadata), "review.json");
    await writeFile(file, '{"generation":0}');
    const originalOpen = fs.open;
    let saves = 0;
    let reads = 0;
    const save = async () => {
      const next = join(metadata, "next.json");
      await writeFile(next, JSON.stringify({ generation: ++saves }));
      await rename(next, file);
    };
    t.mock.method(fs, "open", async (name, flags) => {
      if (name === file && timing === "before open" && !saves) await save();
      const handle = await originalOpen(name, flags);
      if (name === file) {
        if (timing === "every time" || (timing === "after open" && !saves)) await save();
        const read = handle.readFile.bind(handle);
        handle.readFile = (...args) => {
          reads++;
          return read(...args);
        };
      }
      return handle;
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    assert.deepEqual(await readJsonRecord(file), { generation: timing === "before open" ? 1 : 0 });
    assert.equal(saves, 1);
    assert.equal(reads, 1);
  });
}

for (const timing of ["before open", "after open", "with its directory"]) {
  test(`a journal removed ${timing} returns the missing-record fallback`, async (t) => {
    const { metadata } = await project(t);
    await mkdir(metadata);
    const file = join(await realpath(metadata), "review.switch.json");
    await writeFile(file, "{}");
    const originalOpen = fs.open;
    t.mock.method(fs, "open", async (name, flags) => {
      if (name === file && timing === "before open") await rm(file);
      if (name === file && timing === "with its directory") await rm(metadata, { recursive: true });
      const handle = await originalOpen(name, flags);
      if (name === file && timing === "after open") await rm(file);
      return handle;
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    assert.equal(await readJsonRecord(file), null);
  });
}
