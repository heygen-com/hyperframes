import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bindShareHost } from "../src/index.mjs";
import {
  reconnectReviewFolder,
  reviewProjectId,
  setReviewFolderPolicy,
} from "../src/reviewShare.mjs";

const site = "https://hyperframes.dev";

/** A folder holding a finished share's record, as a copied or moved project brings it. */
async function sharedFolder(t) {
  const dir = await mkdtemp(join(tmpdir(), "hf-share-folder-policy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.after(() => setReviewFolderPolicy(null));
  await mkdir(join(dir, ".hyperframes"));
  const file = join(dir, ".hyperframes", "review.json");
  await writeFile(
    file,
    JSON.stringify({ studioProjectId: "studio", projectId: "project", opened: true }),
  );
  bindShareHost({ normalize: realpathSync, channelSite: site });
  return {
    dir,
    record: async () => JSON.parse(await readFile(file, "utf8")),
    files: () => readdir(join(dir, ".hyperframes")),
  };
}

const unconfirmed = { sign: async (dir) => `proof:${dir}`, verified: async () => false };

test("with no folder policy a shared folder keeps its review and Share asks nothing", async (t) => {
  const folder = await sharedFolder(t);
  const before = await folder.record();
  let asked = 0;
  await reconnectReviewFolder(folder.dir, async () => (asked++, "connect"));
  assert.equal(asked, 0);
  assert.deepEqual(await folder.record(), before);
  assert.equal(await reviewProjectId(folder.dir), "project");
});

test("a folder whose proof does not match is held from its review until Share connects it", async (t) => {
  const folder = await sharedFolder(t);
  setReviewFolderPolicy(unconfirmed);
  assert.equal(await reviewProjectId(folder.dir), null, "no comments feed before it is connected");
  const asked = [];
  await reconnectReviewFolder(folder.dir, async (id) => (asked.push(id), "connect"));
  assert.deepEqual(asked, ["project"]);
  assert.equal((await folder.record()).folderProof, `proof:${folder.dir}`);
  assert.equal(await reviewProjectId(folder.dir), "project");
  await reconnectReviewFolder(folder.dir, async () =>
    assert.fail("a connected folder is not asked again"),
  );
});

test("Share's Separate sets the old record aside, and closing the question changes nothing", async (t) => {
  const folder = await sharedFolder(t);
  setReviewFolderPolicy(unconfirmed);
  await assert.rejects(
    reconnectReviewFolder(folder.dir, async () => "cancel"),
    {
      status: 409,
      reason: "review_folder_unconfirmed",
    },
  );
  assert.equal((await folder.record()).folderProof, undefined);
  await reconnectReviewFolder(folder.dir, async () => "separate");
  const files = await folder.files();
  assert.ok(!files.includes("review.json"));
  assert.ok(files.some((name) => /^review\.previous-.+\.json$/.test(name)));
  assert.equal(await reviewProjectId(folder.dir), null);
});
