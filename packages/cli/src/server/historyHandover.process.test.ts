import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request, type OutgoingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  historyReleaseProof,
  historyUndoProof,
  studioKeyHeaders,
} from "@hyperframes/core/preview-proof";
import {
  HISTORY_START,
  openProjectHistory,
  recordedHistoryDir,
  type ProjectHistory,
} from "@hyperframes/studio-server/history";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { waitForTestCondition } from "../utils/processTestUtils.js";

// The built CLI to run, and an older published one; this process plays the other app.
const CLI = process.env.HF_HANDOVER_CLI;
const OLD_CLI = process.env.HF_HANDOVER_OLD_CLI;
const LIMIT_MS = 90_000;
const ROUNDS = 3;
const holderFixture = join(dirname(fileURLToPath(import.meta.url)), "historyHolder.fixture.ts");

const cleanup: Array<() => unknown> = [];
let projectDir: string;
let historyRoot: string;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "hf-handover-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 20 }));
  projectDir = join(root, "film");
  historyRoot = join(root, "history");
  mkdirSync(projectDir);
  writeFileSync(join(projectDir, "index.html"), "A");
});

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const read = (path = "index.html") => readFileSync(join(projectDir, path), "utf-8");

function run(args: string[]): { child: ChildProcess; output: () => string } {
  const child = spawn(process.execPath, args, {
    env: {
      ...process.env,
      HYPERFRAMES_HISTORY_ROOT: historyRoot,
      HYPERFRAMES_NO_TELEMETRY: "1",
      HYPERFRAMES_NO_UPDATE_CHECK: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  cleanup.push(() => kill(child));
  return { child, output: () => output };
}

async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise((done) => child.once("close", done));
  child.kill("SIGKILL");
  await ended;
}

async function printed(output: () => string, shape: RegExp): Promise<string> {
  await waitForTestCondition(() => shape.test(output()), 60_000).catch(() => {
    throw new Error(`Never printed ${shape}: ${output()}`);
  });
  return shape.exec(output())?.[1] ?? "";
}

interface Reply {
  status: number;
  body: Record<string, unknown>;
  endpoint: { address: string; port: number };
}

function send(
  port: number,
  method: string,
  path: string,
  body: object | string = "",
  headers: OutgoingHttpHeaders = {},
): Promise<Reply> {
  return new Promise((done, fail) => {
    const asked = request({ host: "127.0.0.1", port, method, path, headers }, (response) => {
      const { remoteAddress = "", remotePort = 0 } = response.socket;
      let text = "";
      response.on("data", (chunk) => (text += chunk));
      response.on("error", fail);
      response.on("end", () => {
        const endpoint = { address: remoteAddress, port: remotePort };
        done({ status: response.statusCode ?? 0, body: parsed(text), endpoint });
      });
    });
    asked.on("error", fail);
    asked.end(typeof body === "string" ? body : JSON.stringify(body));
  });
}

function parsed(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

async function startPreview(cli = CLI) {
  const { child, output } = run([
    cli ?? "",
    "preview",
    projectDir,
    "--foreground",
    "--force-new",
    "--json",
    "--no-open",
  ]);
  const port = Number(await printed(output, /"port":\s*(\d+)/));
  const api = (method: string, path: string, body?: object | string, headers = {}) =>
    send(port, method, `/api/projects/film/${path}`, body, {
      ...(typeof body === "object" && { "content-type": "application/json" }),
      ...studioKeyHeaders(),
      ...headers,
    });
  const ask = (body: object) =>
    send(port, "POST", "/__hyperframes_history/release", body, {
      "x-hyperframes-release": "1",
      "content-type": "application/json",
    });
  const askUndo = (body: object) =>
    send(port, "POST", "/__hyperframes_history/undo", body, {
      "x-hyperframes-history-undo": "1",
      "content-type": "application/json",
    });
  const historyId = async () => {
    const home = await recordedHistoryDir(projectDir, historyRoot);
    if (!home) throw new Error("the project has no history yet");
    return basename(home);
  };
  return {
    child,
    port,
    ask,
    askUndo,
    create: (path: string, content: string) =>
      api("PUT", `files/${path}`, content, { "if-none-match": "*" }),
    async edit(content: string, label: string, path = "index.html") {
      const current = await api("PUT", `files/${path}`, content);
      const saved = await api("PUT", `files/${path}`, content, {
        "if-match": String(current.body.currentVersion),
      });
      expect(saved.status).toBe(200);
      const claimed = await api("POST", "history/claim", { label, paths: [path] });
      expect(claimed.status).toBe(200);
    },
    undo: () => api("POST", "history/step", { direction: "back" }),
    list: () => api("GET", "history"),
    state: () => api("GET", "history/state"),
    async release(holderPid = child.pid ?? 0) {
      const named = { historyId: await historyId(), holderPid };
      const first = await ask(named);
      const challenge = String(first.body.challenge);
      const proof = historyReleaseProof({ ...named, challenge }, first.endpoint);
      return (await ask({ ...named, challenge, proof })).body;
    },
    async undoNamed(entryId: string) {
      const named = { historyId: await historyId(), holderPid: child.pid ?? 0, entryId };
      const first = await askUndo(named);
      const challenge = String(first.body.challenge);
      const proof = historyUndoProof({ ...named, challenge }, first.endpoint);
      return askUndo({ ...named, challenge, proof });
    },
    async stepIds(): Promise<Record<string, string>> {
      const { entries } = (await api("GET", "history")).body as {
        entries: Array<{ id: string; label: string }>;
      };
      return Object.fromEntries(entries.map((entry) => [entry.label, entry.id]));
    },
    openTab: () =>
      new Promise<void>((opened, fail) => {
        const headers = studioKeyHeaders();
        const tab = request(
          { host: "127.0.0.1", port, path: "/api/events", headers },
          (response) => {
            response.on("error", () => {});
            response.resume();
            opened();
          },
        );
        tab.on("error", fail).end();
        cleanup.push(() => tab.destroy());
      }),
  };
}

const otherApp = () => openProjectHistory({ projectDir, historyRoot });

async function holder(): Promise<number | null> {
  const home = await recordedHistoryDir(projectDir, historyRoot);
  try {
    return Number.parseInt(readFileSync(join(home ?? "", "owner.pid"), "utf-8"), 10);
  } catch {
    return null;
  }
}

async function logRecords(): Promise<Array<{ type: string; entry?: { id: string } }>> {
  const home = await recordedHistoryDir(projectDir, historyRoot);
  const lines = readFileSync(join(home ?? "", "log.jsonl"), "utf-8")
    .split("\n")
    .filter(Boolean);
  return lines.map((line) => JSON.parse(line));
}

function expectLogMatchesDisk(history: ProjectHistory): void {
  const onDisk = Object.fromEntries(
    readdirSync(projectDir)
      .filter((path) => /\.(txt|html)$/.test(path))
      .map((path) => [path, createHash("sha256").update(read(path)).digest("hex")]),
  );
  const files = history.peek(history.list().at(-1)?.id ?? HISTORY_START);
  expect(files).toMatchObject(onDisk);
  expect(Object.keys(files ?? {}).filter((path) => !(path in onDisk))).toEqual([]);
}

describe.skipIf(!CLI)("a project's history handed to another app and back", () => {
  it(
    "has one writer at a time, and keeps every save made through the preview meanwhile",
    async () => {
      const preview = await startPreview();
      await preview.create("notes-0.txt", "0");
      const saved = ["notes-0.txt"];
      let stopped = false;
      const saving = (async () => {
        for (let i = 1; !stopped; i += 1) {
          const path = `notes-${i}.txt`;
          if ((await preview.create(path, String(i))).status < 300) saved.push(path);
          await new Promise((settle) => setTimeout(settle, 600));
        }
      })();
      const whileHeld: Array<number | null> = [];
      for (let round = 0; round < ROUNDS; round += 1) {
        await waitForTestCondition(
          async () => (await preview.release()).outcome === "released",
          30_000,
        );
        const other = await otherApp();
        const window = await other.beginWindow({ kind: "agent", name: "Other" }, `Round ${round}`);
        writeFileSync(join(projectDir, "other.txt"), String(round));
        const before = saved.length;
        await waitForTestCondition(async () => {
          whileHeld.push(await holder());
          return saved.length > before + 1;
        }, 30_000);
        await window.close();
        await preview.release(process.pid);
        await other.close();
        await waitForTestCondition(async () => (await holder()) === preview.child.pid, 30_000);
      }
      stopped = true;
      await saving;
      expect(new Set(whileHeld)).toEqual(new Set([process.pid]));

      await waitForTestCondition(
        async () => (await preview.release()).outcome === "released",
        30_000,
      );
      const history = await otherApp();
      cleanup.push(() => history.close());
      const recorded = new Set(
        history.list().flatMap((entry) => entry.files.map((file) => file.path)),
      );
      for (const [i, path] of saved.entries()) expect([path, read(path)]).toEqual([path, `${i}`]);
      expect(saved.slice(1).filter((path) => !recorded.has(path))).toEqual([]);
      const ids = (await logRecords()).flatMap((record) =>
        record.type === "entry" && record.entry ? [record.entry.id] : [],
      );
      expect(new Set(ids).size).toBe(ids.length);
      expectLogMatchesDisk(history);
    },
    LIMIT_MS,
  );

  it(
    "undoes in the preview after every round trip, and says where it waits meanwhile",
    async () => {
      const preview = await startPreview();
      await preview.openTab();
      for (let round = 1; round <= ROUNDS; round += 1) {
        await preview.edit(`B${round}`, `Edit ${round}`);
        expect(await preview.release()).toMatchObject({ outcome: "released" });
        const other = await otherApp();
        const window = await other.beginWindow({ kind: "agent", name: "Other" }, `Run ${round}`);
        writeFileSync(join(projectDir, "other.txt"), `run ${round}`);
        await window.close();
        expect((await preview.undo()).status).toBe(409);

        const waiting = join(historyRoot, other.projectId, "waiting");
        const file = join(waiting, `${preview.child.pid}.json`);
        await waitForTestCondition(() => existsSync(file), 10_000);
        expect(readdirSync(waiting)).toEqual([basename(file)]);
        expect(JSON.parse(readFileSync(file, "utf-8"))).toMatchObject({
          protocol: 1,
          pid: preview.child.pid,
          url: expect.stringContaining(`:${preview.port}/api/projects/film/history`),
        });
        expect(await preview.release(process.pid)).toEqual({
          protocol: 1,
          outcome: "not_holder",
          reclaims: true,
        });
        await other.close();

        expect((await preview.undo()).body).toMatchObject({ ok: true });
        expect([read(), read("other.txt")]).toEqual(["A", `run ${round}`]);
        await waitForTestCondition(() => !existsSync(file), 10_000);
      }
    },
    LIMIT_MS,
  );

  it(
    "takes the history back at once when the other app gives it back with a plain history read, and a state read never takes it",
    async () => {
      const preview = await startPreview();
      await preview.openTab();
      await preview.edit("B", "Edit");
      expect(await preview.release()).toMatchObject({ outcome: "released" });
      const other = await otherApp();
      expect((await preview.list()).status).toBe(404);
      expect((await preview.state()).body).toEqual({ state: "held" });
      await other.close();

      expect((await preview.state()).body).toMatchObject({ state: "free" });
      expect(await holder()).toBeNull();
      const file = join(historyRoot, other.projectId, "waiting", `${preview.child.pid}.json`);
      expect(existsSync(file)).toBe(true);
      expect(await preview.release(process.pid)).toMatchObject({ reclaims: true });

      expect((await preview.list()).status).toBe(200);
      expect(await holder()).toBe(preview.child.pid);
      await waitForTestCondition(() => !existsSync(file), 10_000);
    },
    LIMIT_MS,
  );

  it(
    "takes the history back when the other app is killed while it holds it",
    async () => {
      const preview = await startPreview();
      await preview.edit("B", "Edit");
      expect(await preview.release()).toMatchObject({ outcome: "released" });
      const other = run(["--import", "tsx", holderFixture, projectDir, historyRoot]);
      await printed(other.output, /(holding)/);
      await preview.release(other.child.pid);
      expect((await preview.undo()).status).toBe(409);
      await kill(other.child);
      await waitForTestCondition(async () => (await preview.undo()).status === 200, 60_000);
      expect(read()).toBe("A");
    },
    LIMIT_MS,
  );

  it(
    "lets the other app take over a preview killed while it finishes a save",
    async () => {
      const preview = await startPreview();
      await preview.edit("B", "Edit");
      const unfinished = request({
        host: "127.0.0.1",
        port: preview.port,
        method: "PUT",
        path: "/api/projects/film/files/late.txt",
        headers: { ...studioKeyHeaders(), "if-none-match": "*", "content-length": "4" },
      });
      unfinished.on("error", () => {});
      await new Promise((sent) => unfinished.write("la", sent));
      const answer = preview.release().catch(() => "gone");
      await new Promise((settle) => setTimeout(settle, 1_000));
      expect(await holder()).toBe(preview.child.pid);
      await kill(preview.child);
      expect(await answer).toBe("gone");

      const other = await otherApp();
      cleanup.push(() => other.close());
      expect(other.list().map((entry) => entry.label)).toEqual(["Edit"]);
      await logRecords();
      expectLogMatchesDisk(other);
    },
    LIMIT_MS,
  );

  it(
    "keeps the history in the preview again when nobody takes it",
    async () => {
      const preview = await startPreview();
      await preview.edit("B", "Edit");
      expect(await preview.release()).toMatchObject({ outcome: "released" });
      expect((await preview.undo()).status).toBe(409);
      expect(await holder()).toBeNull();
      await waitForTestCondition(async () => (await preview.undo()).status === 200, 40_000);
      expect([read(), await holder()]).toEqual(["A", preview.child.pid]);
    },
    LIMIT_MS,
  );

  it(
    "undoes exactly the one step another app names, and changes nothing when it refuses",
    async () => {
      writeFileSync(join(projectDir, "notes.html"), "N");
      const preview = await startPreview();
      await preview.edit("B", "Edit page");
      await preview.edit("N2", "Edit notes", "notes.html");
      const undone = await preview.undoNamed((await preview.stepIds())["Edit page"]!);
      expect([undone.status, undone.body]).toEqual([
        200,
        { protocol: 1, outcome: "undone", entryId: expect.any(String) },
      ]);
      expect([read(), read("notes.html")]).toEqual(["A", "N2"]);

      const redone = await preview.undoNamed(String(undone.body.entryId));
      expect([redone.status, redone.body.outcome]).toEqual([200, "undone"]);
      expect([read(), read("notes.html")]).toEqual(["B", "N2"]);

      await preview.edit("C", "Edit page again");
      await preview.edit("D", "Edit page once more");
      const steps = Object.keys(await preview.stepIds()).length;
      const refused = await preview.undoNamed((await preview.stepIds())["Edit page again"]!);
      expect([refused.status, refused.body]).toEqual([
        409,
        { protocol: 1, outcome: "not_undone", reason: "not_newest" },
      ]);
      expect([read(), read("notes.html")]).toEqual(["D", "N2"]);
      expect(Object.keys(await preview.stepIds())).toHaveLength(steps);
    },
    LIMIT_MS,
  );

  it.skipIf(!OLD_CLI)(
    "an older preview answers that it knows no such request, and takes no lock for it",
    async () => {
      await (await otherApp()).close();
      const preview = await startPreview(OLD_CLI);
      expect((await preview.ask({ historyId: "any", holderPid: 1 })).status).toBe(404);
      expect((await preview.askUndo({ historyId: "any", holderPid: 1, entryId: "x" })).status).toBe(
        404,
      );
      expect(await holder()).not.toBe(preview.child.pid);
    },
    LIMIT_MS,
  );

  it.skipIf(!OLD_CLI)(
    "an older CLI, which sends no Studio key, is refused by the preview and changes nothing",
    async () => {
      const preview = await startPreview();
      await preview.edit("B", "Edit");
      await preview.release();
      const other = await otherApp();
      cleanup.push(() => other.close());
      const undo = run([OLD_CLI ?? "", "history", "undo", "--dir", projectDir]);
      const code = await new Promise((done) => undo.child.once("close", done));
      expect([code === 0, undo.output()]).toEqual([
        false,
        expect.stringContaining("answers only the link hyperframes preview printed"),
      ]);
      expect(read()).toBe("B");
    },
    LIMIT_MS,
  );
});
