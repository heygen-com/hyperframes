import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_REVIEW_EXPORT_BYTES,
  ReviewFailed,
  addVersion,
  bindShareHost,
  versionSentence,
} from "../src/index.mjs";

const TOO_LARGE = versionSentence(new ReviewFailed(400, "export_too_large"));

async function addVideoOfSize(t, size) {
  const dir = await mkdtemp(join(tmpdir(), "share-size-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "video.mp4");
  await writeFile(file, "");
  await truncate(file, size);
  bindShareHost({
    normalize: realpathSync,
    projectFingerprint: async () => "rendered",
    latestExportFile: () => ({ path: file, fingerprint: "rendered", id: "r1" }),
  });
  const calls = [];
  const record = (name) => async () => {
    calls.push(name);
    return null;
  };
  const sentence = await addVersion({
    projectPath: dir,
    title: "Video",
    projectId: "project",
    probe: record("probe"),
    put: record("put"),
    client: { createExport: record("createExport") },
  });
  return { sentence, calls };
}

test("a video one byte over the limit is refused before it is probed or uploaded", async (t) => {
  assert.deepEqual(await addVideoOfSize(t, MAX_REVIEW_EXPORT_BYTES + 1), {
    sentence: TOO_LARGE,
    calls: [],
  });
});

test("a video of exactly the limit reaches the probe", async (t) => {
  const { sentence, calls } = await addVideoOfSize(t, MAX_REVIEW_EXPORT_BYTES);
  assert.deepEqual(calls, ["probe"]);
  assert.notEqual(sentence, TOO_LARGE);
});

test("the refusal names the limit in GB", () => {
  assert.ok(TOO_LARGE.includes(`over ${MAX_REVIEW_EXPORT_BYTES / 1024 ** 3} GB,`));
});
