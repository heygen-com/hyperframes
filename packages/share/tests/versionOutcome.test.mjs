import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, truncate, writeFile, rm } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_REVIEW_EXPORT_BYTES, ReviewFailed, addVersion, bindShareHost } from "../src/index.mjs";

const BYTES = 5;
const READY = {
  status: "ready",
  video_id: "video",
  version_id: "version",
  exported_at: "2026-12-01T00:00:00Z",
};
const refuses = (error) => ({
  createExport: async () => {
    throw error;
  },
});

async function project(t, { size = BYTES, rendered = "rendered" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "share-outcome-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, ".hyperframes"));
  const file = join(dir, ".hyperframes/video.mp4");
  await writeFile(file, "");
  await truncate(file, size);
  bindShareHost({
    normalize: realpathSync,
    channelSite: "https://hyperframes.dev",
    projectFingerprint: async () => "rendered",
    latestExportFile: () => ({ path: file, fingerprint: rendered, id: "r1" }),
  });
  return async (request = {}) => {
    const heard = [];
    const sentence = await addVersion({
      projectPath: dir,
      title: "Video",
      projectId: "project",
      probe: async () => ({ width: 100, height: 100, duration: 1 }),
      client: {
        createExport: async () => READY,
        project: async () => ({ latest_ready_version_id: READY.version_id }),
      },
      onAttempt: () => heard.push("attempt"),
      onOutcome: (outcome) => heard.push(outcome),
      ...request,
    });
    return { heard, sentence };
  };
}

test("a version that goes up is one attempt and one ready outcome", async (t) => {
  const add = await project(t);
  assert.deepEqual((await add()).heard, [
    "attempt",
    { status: "ready", first: true, bytes: BYTES },
  ]);
  assert.deepEqual((await add()).heard, [], "the same export again sends nothing");
});

const beforeSending = [
  ["an export older than the project", "export_required", undefined, { rendered: "older" }, {}],
  [
    "a file over the limit",
    "export_too_large",
    MAX_REVIEW_EXPORT_BYTES + 1,
    { size: MAX_REVIEW_EXPORT_BYTES + 1 },
    {},
  ],
  ["a file that is no video", "unreadable", BYTES, {}, { probe: async () => null }],
  [
    "a video that is too long",
    "export_too_long",
    BYTES,
    {},
    { probe: async () => ({ width: 100, height: 100, duration: 30 * 60 + 1 }) },
  ],
  ["source that changed", "source_changed", BYTES, {}, { requireSource: true }],
  ["a project without a page", "no_link", BYTES, {}, { projectId: null }],
];
for (const [name, reason, bytes, files, request] of beforeSending)
  test(`${name} is a failed outcome without an attempt`, async (t) => {
    const { heard, sentence } = await (await project(t, files))(request);
    assert.deepEqual(heard, [{ status: "failed", reason, bytes }]);
    assert.ok(sentence);
  });

test("a refusal names the server's reason, any other error is other", async (t) => {
  for (const [error, reason] of [
    [new ReviewFailed(403, "feature_unavailable"), "feature_unavailable"],
    [new Error("socket closed"), "other"],
  ]) {
    const { heard } = await (await project(t))({ client: refuses(error) });
    assert.deepEqual(heard, ["attempt", { status: "failed", reason, bytes: BYTES }]);
  }
});

test("a video the server rejects after the upload names that reason", async (t) => {
  const client = {
    createExport: async () => ({
      ...READY,
      status: "failed",
      version_id: null,
      error: { reason: "content_rejected" },
    }),
  };
  const { heard } = await (await project(t))({ client });
  assert.deepEqual(heard, [
    "attempt",
    { status: "failed", reason: "content_rejected", bytes: BYTES },
  ]);
});

test("a kept upload with other source is a failed outcome without an attempt", async (t) => {
  const add = await project(t);
  await add({ client: refuses(new Error("socket closed")) });
  const { heard } = await add({
    requireSource: true,
    filesForExport: async () => ({ snapshot_id: "s1" }),
  });
  assert.deepEqual(heard, [{ status: "failed", reason: "source_changed", bytes: BYTES }]);
});

test("a run that breaks before the upload is one failed outcome", async (t) => {
  const { heard } = await (
    await project(t)
  )({
    probe: async () => {
      throw new Error("no probe");
    },
  });
  assert.deepEqual(heard, [{ status: "failed", reason: "other", bytes: undefined }]);
});

test("a video still being checked has no outcome, and the run that finds it ready has one", async (t) => {
  const add = await project(t);
  const checking = { ...READY, status: "processing", version_id: null };
  const client = { createExport: async () => checking, readExport: async () => checking };
  assert.deepEqual((await add({ client, open: () => false, allowPending: true })).heard, [
    "attempt",
  ]);
  const { heard } = await add({ client: { readExport: async () => READY } });
  assert.deepEqual(heard, ["attempt", { status: "ready", first: true, bytes: BYTES }]);
});

test("a later throw in the same run never adds a second outcome", async (t) => {
  const { heard } = await (
    await project(t)
  )({
    onAdded: () => {
      throw new Error("host");
    },
  });
  assert.deepEqual(heard, ["attempt", { status: "ready", first: true, bytes: BYTES }]);
});

test("a hook that throws or is undefined leaves the upload as it is", async (t) => {
  t.mock.method(console, "error", () => {});
  const throws = () => {
    throw new Error("host");
  };
  const rejects = async () => throws();
  for (const hook of [throws, rejects, undefined]) {
    const add = await project(t);
    assert.equal((await add({ onAttempt: hook, onOutcome: hook })).sentence, null);
    const failed = await (await project(t))({ onOutcome: hook, probe: async () => null });
    assert.match(failed.sentence, /Couldn't read this video/);
  }
});

test("a body the host cannot extend is a failed outcome without an attempt", async (t) => {
  const { heard } = await (
    await project(t)
  )({
    extendExportBody: () => {
      throw new Error("host");
    },
  });
  assert.deepEqual(heard, [{ status: "failed", reason: "other", bytes: undefined }]);
});

test("a version whose state cannot be saved is a failed outcome without an attempt", async (t) => {
  const { heard } = await (
    await project(t)
  )({
    extendExportBody: async (_, { projectPath }) => {
      await mkdir(join(projectPath, ".hyperframes/review-export.json/x"), { recursive: true });
    },
  });
  assert.deepEqual(heard, [{ status: "failed", reason: "other", bytes: undefined }]);
});
