import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { studioKeyHeaders } from "@hyperframes/core/preview-proof";
import { readProjectHistory, type HistoryEntry } from "@hyperframes/studio-server/history";
import { afterEach, describe, expect, it } from "vitest";
import { waitForTestCondition } from "../utils/processTestUtils.js";

// The built CLI to run, and a published one that must still read the log it leaves.
const CLI = process.env.HF_UNDO_CLI ?? "";
const PUBLISHED_CLI = process.env.HF_UNDO_PUBLISHED_CLI ?? "";
const WRITER = fileURLToPath(new URL("./undoBesideAnotherWriter.fixture.mjs", import.meta.url));
const EDITED = Array.from({ length: 200 }, (_, i) => `edited-${i}.txt`);
const MADE = Array.from({ length: 200 }, (_, i) => `made-${i}.txt`);
const WHO = { kind: "agent", name: "Agent" };

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = new Promise((done) => child.once("close", done));
  child.kill("SIGKILL");
  await ended;
}

function start(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, args, { env, stdio: "pipe" });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  cleanup.push(() => kill(child));
  return { child, output: () => output };
}

async function startPreview(projectDir: string, env: NodeJS.ProcessEnv) {
  const flags = ["--foreground", "--force-new", "--json", "--no-open"];
  const { output } = start([CLI, "preview", projectDir, ...flags], env);
  const port = () => /"port":\s*(\d+)/.exec(output())?.[1];
  await waitForTestCondition(() => port() !== undefined, 60_000).catch(() => {
    throw new Error(`The preview never said its port: ${output()}`);
  });
  return async (path: string, body: object = {}) => {
    const response = await fetch(`http://127.0.0.1:${port()}/api/projects/film/history${path}`, {
      method: "POST",
      headers: { ...studioKeyHeaders(), "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const answer = await response.json();
    expect([path, response.status, answer.error]).toEqual([path, 200, undefined]);
    return answer;
  };
}

function startWriter(projectDir: string, env: NodeJS.ProcessEnv) {
  const { child, output } = start([WRITER, projectDir], env);
  const reported = () => output().split("\n").slice(0, -1);
  return {
    reported,
    async stop() {
      const ended = new Promise((done) => child.once("close", done));
      child.stdin.end();
      await ended;
    },
  };
}

describe.skipIf(!CLI)("an undo in the preview while another process writes", () => {
  it("neither records nor removes a file the other process made, and its redo leaves them all", async () => {
    const root = mkdtempSync(join(tmpdir(), "hf-undo-beside-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 20 }));
    const projectDir = join(root, "film");
    const historyRoot = join(root, "history");
    const env = {
      ...process.env,
      HYPERFRAMES_HISTORY_ROOT: historyRoot,
      HYPERFRAMES_NO_TELEMETRY: "1",
      HYPERFRAMES_NO_UPDATE_CHECK: "1",
      HYPERFRAMES_NO_PREVIEW_DISCOVERY: "1",
    };
    const write = (path: string, text: string) => writeFileSync(join(projectDir, path), text);
    const read = (path: string) => readFileSync(join(projectDir, path), "utf-8");
    mkdirSync(projectDir);
    write("index.html", "<p>film</p>");
    for (const path of EDITED) write(path, "before");
    const post = await startPreview(projectDir, env);
    const { windowId } = await post("/window", { who: WHO, label: "Turn" });
    for (const path of [...EDITED, ...MADE]) write(path, "after");
    const turn: HistoryEntry = (await post(`/window/${windowId}/close`)).entry;
    expect(turn.files).toHaveLength(400);

    const writer = startWriter(projectDir, env);
    await waitForTestCondition(() => writer.reported().length > 20, 30_000);
    const undoWhileTheyWrite = async (entryId: string): Promise<HistoryEntry> => {
      const before = writer.reported().length;
      const { ok, entry } = await post("/undo", { entryId, who: WHO });
      expect([ok, writer.reported().length > before]).toEqual([true, true]);
      return entry;
    };
    const undone = await undoWhileTheyWrite(turn.id);
    const redone = await undoWhileTheyWrite(undone.id);
    await writer.stop();
    await post("/checkpoint");

    const ownPaths = [...EDITED, ...MADE].sort();
    for (const entry of [undone, redone])
      expect(entry.files.map((file) => file.path).sort()).toEqual(ownPaths);
    const theirs = writer.reported();
    for (const [i, path] of theirs.entries())
      expect([path, read(path)]).toEqual([path, `theirs ${i}`]);

    const onDisk = Object.fromEntries(
      readdirSync(projectDir)
        .filter((path) => /\.(txt|html)$/.test(path))
        .map((path) => [path, createHash("sha256").update(read(path)).digest("hex")]),
    );
    const log = await readProjectHistory({ projectDir, historyRoot });
    const last = log.list().at(-1)?.id ?? "";
    expect(log.peek(last)).toMatchObject(onDisk);
    expect(Object.keys(log.peek(last) ?? {}).filter((path) => !(path in onDisk))).toEqual([]);

    if (!PUBLISHED_CLI) return;
    const asked = ["history", "peek", last, "--dir", projectDir, "--json"];
    const answer = execFileSync(process.execPath, [PUBLISHED_CLI, ...asked], {
      env,
      encoding: "utf-8",
      maxBuffer: Infinity,
    });
    expect(JSON.parse(answer).files).toMatchObject(onDisk);
  }, 180_000);
});
