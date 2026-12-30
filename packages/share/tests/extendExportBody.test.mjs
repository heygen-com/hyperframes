import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addVersion, bindShareHost, pendingReviewExport, ReviewFailed } from "../src/index.mjs";

const site = "https://hyperframes.dev";
const probe = async () => ({ width: 1920, height: 1080, duration: 1 });
const ready = {
  status: "ready",
  video_id: "video-1",
  version_id: "version-1",
  exported_at: "2026-11-04T00:00:00Z",
};

async function project(t) {
  const dir = await mkdtemp(join(tmpdir(), "hf-share-extend-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const metadata = join(dir, ".hyperframes");
  await mkdir(metadata);
  await writeFile(join(metadata, "video.mp4"), "video");
  await writeFile(
    join(metadata, "review.json"),
    JSON.stringify({ studioProjectId: "studio", projectId: "review-project", opened: true }),
  );
  bindShareHost({
    normalize: realpathSync,
    channelSite: site,
    signinSites: [site],
    projectFingerprint: async () => "rendered",
    latestExportFile: () => ({
      path: join(metadata, "video.mp4"),
      fingerprint: "rendered",
      id: "render",
    }),
  });
  return { dir, stateFile: join(metadata, "review-export.json") };
}

/** A create that fails once as unanswered, so the body stays pending, then succeeds. */
function flakyClient(sends) {
  return {
    createExport: async (_id, body) => {
      sends.push(body);
      if (sends.length === 1) throw new ReviewFailed(503, "unavailable");
      return ready;
    },
  };
}

test("without the hook the body has only the core fields", async (t) => {
  const { dir } = await project(t);
  const sends = [];
  const client = { createExport: async (_id, body) => (sends.push(body), ready) };
  assert.equal(await addVersion({ projectPath: dir, title: "Video", client, probe }), null);
  assert.equal(sends.length, 1);
  assert.deepEqual(Object.keys(sends[0]).sort(), [
    "client_operation_id",
    "coordinate_height",
    "coordinate_width",
    "duration_seconds",
    "local_upload",
    "render_settings",
    "source_fingerprint",
    "source_revision_id",
    "title_snapshot",
  ]);
});

test("the hook runs once on a new body and its fields are sent and stored", async (t) => {
  const { dir, stateFile } = await project(t);
  const sends = [];
  const calls = [];
  const extendExportBody = async (body, context) => {
    calls.push({ body, context });
    body.title_snapshot = "mutated copy";
    return { host_note: { a: 1 } };
  };
  const client = {
    createExport: async (_id, body) => {
      sends.push(body);
      throw new ReviewFailed(503, "unavailable");
    },
  };
  await addVersion({ projectPath: dir, title: "Video", client, probe, extendExportBody });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].context, {
    projectPath: calls[0].context.projectPath,
    projectId: "review-project",
  });
  assert.equal(calls[0].body.client_operation_id, sends[0].client_operation_id);
  assert.equal(sends[0].title_snapshot, "Video");
  assert.deepEqual(sends[0].host_note, { a: 1 });
  const stored = JSON.parse(await readFile(stateFile, "utf8")).pending.body;
  assert.deepEqual(stored.host_note, { a: 1 });
});

test("a replay resends the stored body byte for byte and does not call the hook again", async (t) => {
  const { dir } = await project(t);
  const sends = [];
  let calls = 0;
  const extendExportBody = async () => (calls++, { host_note: "once" });
  const request = {
    projectPath: dir,
    title: "Video",
    client: flakyClient(sends),
    probe,
    extendExportBody,
  };
  assert.match(await addVersion(request), /Try again/);
  assert.notEqual(await pendingReviewExport(dir), null);
  // The saved operation is read back from disk each run, as after a restart.
  assert.equal(await addVersion(request), null);
  assert.equal(calls, 1);
  assert.equal(sends.length, 2);
  assert.equal(JSON.stringify(sends[1]), JSON.stringify(sends[0]));
});

test("the hook cannot override core fields", async (t) => {
  const { dir } = await project(t);
  const sends = [];
  const client = { createExport: async (_id, body) => (sends.push(body), ready) };
  const extendExportBody = async () => ({
    client_operation_id: "forged",
    title_snapshot: "forged",
    local_upload: { size_bytes: 0 },
    source_fingerprint: "forged",
    host_note: "kept",
  });
  await addVersion({ projectPath: dir, title: "Video", client, probe, extendExportBody });
  assert.notEqual(sends[0].client_operation_id, "forged");
  assert.equal(sends[0].title_snapshot, "Video");
  assert.equal(sends[0].local_upload.content_type, "video/mp4");
  assert.equal(sends[0].source_fingerprint, "rendered");
  assert.equal(sends[0].host_note, "kept");
});

test("undefined and null results leave the body unchanged", async (t) => {
  for (const result of [undefined, null]) {
    const { dir } = await project(t);
    const sends = [];
    const client = { createExport: async (_id, body) => (sends.push(body), ready) };
    const extendExportBody = async () => result;
    assert.equal(
      await addVersion({ projectPath: dir, title: "Video", client, probe, extendExportBody }),
      null,
    );
    assert.equal(Object.keys(sends[0]).length, 9);
  }
});

test("a hook that throws fails the export before anything is stored or sent, and the next run asks again", async (t) => {
  const { dir, stateFile } = await project(t);
  const sends = [];
  const client = { createExport: async (_id, body) => (sends.push(body), ready) };
  let calls = 0;
  const extendExportBody = async () => {
    if (++calls === 1) throw new Error("host not ready");
    return { host_note: "second" };
  };
  const request = { projectPath: dir, title: "Video", client, probe, extendExportBody };
  assert.match(await addVersion(request), /Try again/);
  assert.equal(sends.length, 0);
  assert.equal(await pendingReviewExport(dir), null);
  await assert.rejects(readFile(stateFile, "utf8"), { code: "ENOENT" });
  assert.equal(await addVersion(request), null);
  assert.equal(calls, 2);
  assert.equal(sends[0].host_note, "second");
});

test("a hook that returns a non-object fails the export", async (t) => {
  const { dir } = await project(t);
  const sends = [];
  const client = { createExport: async (_id, body) => (sends.push(body), ready) };
  const extendExportBody = async () => ["not", "an", "object"];
  assert.match(
    await addVersion({ projectPath: dir, title: "Video", client, probe, extendExportBody }),
    /Try again/,
  );
  assert.equal(sends.length, 0);
});

test("a video-only export ignores snapshot and from_review from the hook", async (t) => {
  const { dir, stateFile } = await project(t);
  const sends = [];
  const client = {
    createExport: async (_id, body) => {
      sends.push(body);
      throw new ReviewFailed(503, "unavailable");
    },
  };
  const extendExportBody = async () => ({
    snapshot: { space_id: "s", composition_id: "c", snapshot_id: "x" },
    from_review: "yes",
    host_note: "kept",
  });
  await addVersion({
    projectPath: dir,
    title: "Video",
    client,
    probe,
    omitSource: true,
    extendExportBody,
  });
  assert.equal(sends.length, 1);
  assert.equal("snapshot" in sends[0], false);
  assert.equal("from_review" in sends[0], false);
  assert.equal(sends[0].host_note, "kept");
  const stored = JSON.parse(await readFile(stateFile, "utf8")).pending.body;
  assert.equal("snapshot" in stored, false);
  assert.equal("from_review" in stored, false);
});

test("every ExportRequest key and prototype key is dropped even when the body lacks it", async (t) => {
  const types = await readFile(new URL("../src/types/reviewWire.d.ts", import.meta.url), "utf8");
  const block = /export interface ExportRequest \{([\s\S]*?)\n\}/.exec(types)?.[1] ?? "";
  const keys = [...block.matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1]);
  assert.ok(keys.includes("snapshot") && keys.length >= 11);
  const { dir } = await project(t);
  const sends = [];
  const client = { createExport: async (_id, body) => (sends.push(body), ready) };
  const injected = Object.fromEntries(keys.map((key) => [key, "INJECTED"]));
  const extendExportBody = async () =>
    JSON.parse(
      JSON.stringify({ ...injected, constructor: "x", host_note: "kept" }).replace(
        /\}$/,
        ',"__proto__":{"polluted":true}}',
      ),
    );
  await addVersion({
    projectPath: dir,
    title: "Video",
    client,
    probe,
    omitSource: true,
    extendExportBody,
  });
  const body = sends[0];
  for (const key of keys) assert.notEqual(body[key], "INJECTED", key);
  assert.equal(Object.hasOwn(body, "__proto__"), false);
  assert.equal(Object.hasOwn(body, "constructor"), false);
  assert.equal(Object.getPrototypeOf(body), Object.prototype);
  assert.equal(body.polluted, undefined);
  assert.equal(body.host_note, "kept");
});

test("oversized extras fail the export before anything is stored or sent", async (t) => {
  const { dir, stateFile } = await project(t);
  const sends = [];
  const client = { createExport: async (_id, body) => (sends.push(body), ready) };
  const big = async () => ({ host_note: "x".repeat(17 * 1024) });
  assert.match(
    await addVersion({ projectPath: dir, title: "Video", client, probe, extendExportBody: big }),
    /Try again/,
  );
  assert.equal(sends.length, 0);
  assert.equal(await pendingReviewExport(dir), null);
  await assert.rejects(readFile(stateFile, "utf8"), { code: "ENOENT" });
  assert.equal(await addVersion({ projectPath: dir, title: "Video", client, probe }), null);
  assert.equal(sends.length, 1);
});

test("a missing pending operation cannot start a new upload even without refusal text", async (t) => {
  const { dir } = await project(t);
  const sends = [];
  const failure = await addVersion({
    projectPath: dir,
    title: "Video",
    client: flakyClient(sends),
    probe,
    resumeOnly: { operationId: "original", refusal: "" },
  });
  assert.equal(sends.length, 0);
  assert.ok(failure);
  assert.equal(await pendingReviewExport(dir), null);
});
