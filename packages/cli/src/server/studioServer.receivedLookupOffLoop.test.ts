// @vitest-environment node
import fs, { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { recordReceivedFiles } from "../utils/privateProjectFile.js";
import { createStudioServer, type StudioServer } from "./studioServer.js";
import { cleanupStudioServerRoot, makeStudioServerRoot } from "./studioServerTestFixture.js";

let root = "";
let server: StudioServer | undefined;
const wake: (() => void)[] = [];

afterEach(async () => {
  for (const one of wake.splice(0)) one();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  if (server) await cleanupStudioServerRoot(server, root);
  server = undefined;
});

/** The held-drive pattern of studio-server's preview.offLoop.test.ts: async readdir on the project waits while held,
 * and every sync readdir on it is recorded. */
function heldListings(projectDir: string) {
  const onDrive = (path: unknown) => String(path).startsWith(projectDir);
  const drive = { held: false, syncListings: 0 };
  const readdirSync = fs.readdirSync as (...args: unknown[]) => unknown;
  vi.spyOn(fs, "readdirSync").mockImplementation(((path: unknown, ...rest: unknown[]) => {
    if (onDrive(path)) drive.syncListings++;
    return readdirSync(path, ...rest);
  }) as never);
  const readdir = fs.promises.readdir as (...args: unknown[]) => Promise<unknown>;
  vi.spyOn(fs.promises, "readdir").mockImplementation(((path: unknown, ...rest: unknown[]) =>
    drive.held && onDrive(path)
      ? new Promise((done) => wake.push(() => done(readdir(path, ...rest))))
      : readdir(path, ...rest)) as never);
  syncBuiltinESMExports();
  return drive;
}

function servedWithLink() {
  const fixture = makeStudioServerRoot("hf-received-lookup-");
  root = fixture.root;
  const projectDir = realpathSync(fixture.projectDir);
  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside", "pic.png"), "x");
  writeFileSync(join(projectDir, "index.html"), `<img src="shared.png">`);
  symlinkSync(join(root, "outside", "pic.png"), join(projectDir, "shared.png"));
  server = createStudioServer({
    projectDir,
    projectName: "film",
    historyRoot: join(root, "history"),
  });
  return { projectDir, app: server.app };
}

/** Asks for the linked picture while the project's listings are held, and whether Studio answered another request
 * meanwhile; the picture's answer comes once the listings are let go. */
async function askWhileHeld(app: StudioServer["app"], drive: { held: boolean }) {
  drive.held = true;
  let answered = false;
  const linked = Promise.resolve(app.request("/api/projects/film/preview/shared.png")).then(
    (res) => {
      answered = true;
      return res.status;
    },
  );
  const other = await app.request("/api/projects");
  for (let turn = 0; turn < 5; turn++) await new Promise((next) => setImmediate(next));
  const answeredHeld = answered;
  drive.held = false;
  for (const one of wake.splice(0)) one();
  return { otherStatus: other.status, answeredHeld, linkedStatus: await linked };
}

it("checks a received film with an empty cache without listing its folders on the event loop", async () => {
  const { projectDir, app } = servedWithLink();
  recordReceivedFiles(projectDir, ["index.html"]);
  const drive = heldListings(projectDir);
  const asked = await askWhileHeld(app, drive);
  expect(asked.otherStatus).toBe(200);
  expect(asked.answeredHeld).toBe(false);
  expect(asked.linkedStatus).toBe(404);
  expect(drive.syncListings).toBe(0);
});

it("checks it again after a record is written without listing its folders on the event loop", async () => {
  const { projectDir, app } = servedWithLink();
  expect((await app.request("/api/projects/film/preview/shared.png")).status).toBe(200);
  recordReceivedFiles(projectDir, ["index.html"]);
  const drive = heldListings(projectDir);
  const asked = await askWhileHeld(app, drive);
  expect(asked.otherStatus).toBe(200);
  expect(asked.answeredHeld).toBe(false);
  expect(asked.linkedStatus).toBe(404);
  expect(drive.syncListings).toBe(0);
});
