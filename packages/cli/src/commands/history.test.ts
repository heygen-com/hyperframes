// @vitest-environment node
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  watch,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAdaptorServer } from "@hono/node-server";
import {
  createStudioApi,
  fileContentVersion,
  openProjectHistory,
  type StudioApiAdapter,
} from "@hyperframes/studio-server";
import { runCommand } from "citty";
import { Hono } from "hono";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { pathArg } from "../utils/shellArg.js";
import { consumeCommandResult } from "../utils/commandResult.js";
import { withCliWrites } from "../utils/cliWrites.js";
import {
  historyDeps,
  withOwner,
  withPreviewCommit,
  withReader,
  writeTurn,
  type Turn,
} from "../utils/historyOwner.js";
import historyCommand from "./history.js";

/** History's clock, a day ahead of the file system's, so each write is dated by the mtime it is stamped with. */
const clock = { at: 0 };
/** Child CLIs wait for the held history past the 5 s default: a busy machine can start the second one later. */
const PATIENT_OWNER = resolve(fileURLToPath(import.meta.url), "..", "historyOwnerWait.fixture.ts");
const advance = (ms: number) => void (clock.at += ms);

const tracked = vi.hoisted(() => [] as Array<{ action: string; via: string }>);
vi.mock("../telemetry/events.js", () => ({
  trackHistoryAction: (props: { action: string; via: string }) => tracked.push(props),
}));

afterEach(() => {
  tracked.length = 0;
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Where this machine's history keeps each agent's last turn for the project in `dir`. */
function keptLastTurns(dir: string): string {
  const id = readFileSync(join(dir, ".hyperframes", "history-id"), "utf-8").trim();
  return join(historyDeps.historyRoot, id, "cli-last-turns.json");
}

/** The drive stamps the turn marker by the same clock as the project's files: here, the test's. */
function stampTurnMarker(dir: string) {
  const marker = join(dir, ".hyperframes", "history-turn.json");
  if (!existsSync(marker)) return;
  const id = readFileSync(join(dir, ".hyperframes", "history-id"), "utf-8").trim();
  const kept = join(historyDeps.historyRoot, id, "cli-turn.json");
  if (!existsSync(kept)) return;
  const { writtenAt } = JSON.parse(readFileSync(kept, "utf-8")) as { writtenAt?: number };
  if (writtenAt) utimesSync(marker, writtenAt / 1000, writtenAt / 1000);
}

/** A project of index.html "A" and notes.html "N", its history kept in a temp root, no preview running. */
function project(name = "film") {
  const dir = join(tempDir("hf-history-cli-"), name);
  mkdirSync(dir);
  writeFileSync(join(dir, "index.html"), "A");
  writeFileSync(join(dir, "notes.html"), "N");
  historyDeps.historyRoot = tempDir("hf-history-cli-root-");
  historyDeps.findServer = async () => null;
  historyDeps.turnIdleMs = 60_000;
  historyDeps.ownerWaitMs = undefined;
  clock.at = Date.now() + 86_400_000;
  historyDeps.now = () => clock.at;
  const write = (path: string, text: string) => {
    writeFileSync(join(dir, path), text);
    utimesSync(join(dir, path), clock.at / 1000, clock.at / 1000);
  };
  const read = (path: string) => readFileSync(join(dir, path), "utf-8");
  const files = () => [read("index.html"), read("notes.html")];
  async function hf(...args: string[]) {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await runCommand(historyCommand, { rawArgs: [...args, "--dir", dir] });
      stampTurnMarker(dir);
      const out = log.mock.calls.map((call) => call.join(" ")).join("\n");
      const err = error.mock.calls.map((call) => call.join(" ")).join("\n");
      return { out, err, code: consumeCommandResult().exitCode };
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  }
  const json = async (...args: string[]) => JSON.parse((await hf(...args, "--json")).out);
  /** One agent turn that writes `path`. */
  async function turn(name: string, label: string, path: string, text: string) {
    await hf("begin", "--who", name, "--label", label);
    write(path, text);
    return (await json("end")).entry;
  }
  return { dir, write, read, files, hf, json, turn };
}

/** A running preview over the project's history, as `hyperframes preview` serves it. */
async function preview(dir: string) {
  const history = await openProjectHistory({
    projectDir: dir,
    historyRoot: historyDeps.historyRoot,
    now: () => historyDeps.now(),
    quietMs: 20,
  });
  const adapter = {
    listProjects: () => [],
    resolveProject: (id: string) => (id === "demo" ? { id, dir } : null),
    history: () => history,
  } as unknown as StudioApiAdapter;
  const server = createAdaptorServer({
    fetch: new Hono().route("/api", createStudioApi(adapter)).fetch,
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  onTestFinished(async () => {
    server.close();
    await history.close();
  });
  const { port } = server.address() as AddressInfo;
  historyDeps.findServer = async () =>
    ({
      port,
      host: "127.0.0.1",
      projectName: "demo",
      projectDir: dir,
      version: "test",
      pid: null,
    }) as never;
  return history;
}

async function turnCutByStudio(
  dir: string,
  write: (path: string, text: string) => void,
  hf: (...args: string[]) => Promise<unknown>,
) {
  const held = await preview(dir);
  const studio = { kind: "person", name: "You" } as const;
  await hf("begin", "--who", "claude", "--label", "Retitle");
  write("index.html", "A2");
  await held.claim(studio, "Nothing", []); // a claim scans first: the agent's write is seen
  write("index.html", "A3");
  await held.claim(studio, "Dragged Title", ["index.html"], {
    overwrote: { "index.html": fileContentVersion("A2") },
  });
  return held;
}

describe.each(["direct", "preview"])("hyperframes history (%s)", (mode) => {
  async function setup() {
    const p = project();
    await p.hf(); // the first open records the baseline
    const held = mode === "preview" ? await preview(p.dir) : null;
    /** A person's edit, taken in as preview's file watcher would; resolves when history records it. */
    async function personWrites(path: string, text: string) {
      p.write(path, text);
      if (!held) return;
      const recorded = new Promise<void>((done) => {
        const stop = held.onEntry((entry) => {
          if (entry.files.some((file) => file.path === path)) done(stop());
        });
      });
      held.noteChange(path);
      await recorded;
    }
    /** Preview takes in an agent's write when its watcher reports it, as a scan does here. */
    const agentWrites = async (path: string, text: string) => {
      p.write(path, text);
      await held?.claim({ kind: "person", name: "You" }, "scan", []);
    };
    return { ...p, personWrites, agentWrites, held };
  }

  it("keeps a pending edit when the next treatment is undone", async () => {
    const { dir, write, read, held } = await setup();
    write("index.html", "X");
    held?.noteChange("index.html");
    await withCliWrites(dir, "media-treatment", () => write("index.html", "B"), {
      path: "index.html",
      version: fileContentVersion("X"),
    });
    await withOwner(dir, async (owner) => {
      await owner.checkpoint();
      const entry = (await owner.list()).find(
        (item) => item.label === "hyperframes media-treatment",
      );
      expect(entry).toBeDefined();
      const result = await owner.undo(entry!.id, { kind: "person", name: "You" });
      expect(result.ok).toBe(true);
    });
    expect(read("index.html")).toBe("X");
  });

  it.runIf(mode === "preview")(
    "keeps recording when the CLI cannot create its local lock",
    async () => {
      const { dir, write, held } = await setup();
      writeFileSync(join(historyDeps.historyRoot, held!.projectId, "cli-write"), "unavailable");
      await withCliWrites(dir, "media-treatment", () => write("index.html", "B"), {
        path: "index.html",
        version: fileContentVersion("A"),
      });
      await withOwner(dir, async (owner) => {
        await owner.checkpoint();
        expect((await owner.list()).map((item) => item.label)).toEqual([
          "hyperframes media-treatment",
        ]);
      });
    },
  );

  it.runIf(mode === "preview")(
    "still closes the window if the preview commit lock times out",
    async () => {
      const { dir, write } = await setup();
      await withOwner(dir, async (other) => {
        const close = await other.window("hyperframes timeline move");
        write("notes.html", "moved");
        historyDeps.ownerWaitMs = 0;
        await withPreviewCommit(dir, close);
        expect((await other.list()).map((item) => item.label)).toEqual([
          "hyperframes timeline move",
        ]);
      });
    },
  );

  it.runIf(mode === "preview")("leaves a concurrent command's write alone on refusal", async () => {
    const { dir, write } = await setup();
    await withOwner(dir, async (other) => {
      const close = await other.window("hyperframes timeline move");
      try {
        const save = withCliWrites(
          dir,
          "media-treatment",
          () => {
            write("index.html", "moved");
            throw new Error("stale");
          },
          { path: "index.html", version: fileContentVersion("A") },
        );
        await expect(save).rejects.toThrow("stale");
      } finally {
        await close();
      }
      expect((await other.list()).map((item) => item.label)).toEqual(["hyperframes timeline move"]);
    });
  });

  it.runIf(mode === "preview").each(["early", "late", "checkpoint"] as const)(
    "keeps a treatment separate from a concurrent command (close order: %s)",
    async (order) => {
      const { dir, write, read } = await setup();
      await withOwner(dir, async (other) => {
        const close = await other.window("hyperframes timeline move");
        let closing: Promise<void> | undefined;
        const moveAndClose = () => {
          write("notes.html", "moved");
          return order === "checkpoint" ? other.checkpoint().then(close) : close();
        };
        try {
          await withCliWrites(
            dir,
            "media-treatment",
            () => {
              write("index.html", "B");
              if (order !== "late") closing = moveAndClose();
            },
            {
              path: "index.html",
              version: fileContentVersion("A"),
            },
          );
        } finally {
          await (closing ?? moveAndClose());
        }
        await other.checkpoint();
        const log = await other.list();
        const move = log.find((item) => item.label === "hyperframes timeline move");
        expect(move?.files.map((file) => file.path)).toEqual(["notes.html"]);
        expect(
          log
            .find((item) => item.label === "hyperframes media-treatment")
            ?.files.map((file) => file.path),
        ).toEqual(["index.html"]);
        expect((await other.undo(move!.id, { kind: "person", name: "You" })).ok).toBe(true);
        expect(read("notes.html")).toBe("N");
        expect(read("index.html")).toBe("B");
      });
    },
  );

  it.each([true, false])(
    "only records a completed page write under the command (saved: %s)",
    async (saved) => {
      const { dir, write } = await setup();
      const task = withCliWrites(
        dir,
        "media-treatment",
        () => {
          write(saved ? "notes.html" : "index.html", "outside");
          if (!saved) throw new Error("stale");
          write("index.html", "B");
        },
        { path: "index.html", version: fileContentVersion("A") },
      );
      if (saved) await task;
      else await expect(task).rejects.toThrow("stale");
      const log = await withOwner(dir, async (owner) => {
        await owner.checkpoint();
        return owner.list();
      });
      const changes = Object.fromEntries(
        log.map((entry) => [entry.label, entry.files.map((file) => file.path)]),
      );
      expect(changes["Changed outside the app"]).toEqual([saved ? "notes.html" : "index.html"]);
      expect(changes["hyperframes media-treatment"]).toEqual(saved ? ["index.html"] : undefined);
    },
  );

  it("refuses an empty start restore with exit 2 and leaves files intact", async () => {
    const p = project();
    rmSync(join(p.dir, "index.html"));
    rmSync(join(p.dir, "notes.html"));
    const history = await openProjectHistory({
      projectDir: p.dir,
      historyRoot: historyDeps.historyRoot,
      now: () => clock.at,
    });
    p.write("index.html", "A");
    p.write("notes.html", "N");
    await history.close();
    if (mode === "preview") await preview(p.dir);
    const result = await p.hf("restore", "start");
    expect(result.code).toBe(2);
    expect(result.err).toBe(
      "Restoring this point would remove every file in this project, so nothing was changed.",
    );
    expect(p.files()).toEqual(["A", "N"]);
  });

  it("an agent's labelled turn, a person's edit after it: --since shows both, undo of the turn keeps the edit", async () => {
    const { json, hf, turn, personWrites, files } = await setup();
    const startedAt = new Date(clock.at - 1).toISOString();
    await turn("claude", "Bigger title", "index.html", "A2");
    await personWrites("notes.html", "N2");

    const both = (await json("--since", startedAt)).entries;
    expect(both.map((entry: { who: object; files: string[] }) => [entry.who, entry.files])).toEqual(
      [
        [{ kind: "outside", name: "Outside" }, ["notes.html"]],
        [{ kind: "agent", name: "claude" }, ["index.html"]],
      ],
    );
    const mine = (await json("--since", "mine", "--who", "claude")).entries;
    expect(mine).toMatchObject([{ who: { name: "Outside" }, files: ["notes.html"] }]);

    const undo = await hf("undo", "--who", "claude");
    expect(undo.code, undo.err).toBe(0);
    expect(files()).toEqual(["A", "N2"]);
    expect(tracked.map((event) => event.via)).toContain(mode);
    expect(tracked.map((event) => event.action)).toEqual(
      expect.arrayContaining(["begin", "end", "list", "undo"]),
    );
  });

  it("a turn left open ends after the idle limit: a person's later edit stays theirs through undo of the turn", async () => {
    const { agentWrites, hf, personWrites, files } = await setup();
    historyDeps.turnIdleMs = 300;
    await hf("begin", "--who", "claude", "--label", "Retitle");
    await agentWrites("index.html", "A2");
    // Long past the limit: preview's real timer may fire before or after the edit, and neither may take it in.
    advance(60_000);
    await personWrites("notes.html", "N2");

    const undo = await hf("undo", "--who", "claude");
    expect(undo.code, undo.err).toBe(0);
    expect(files()).toEqual(["A", "N2"]);
  });

  it("a turn with a long label and agent name still ends and undoes as that agent's", async () => {
    const { write, json, hf, files } = await setup();
    const name = "agent-".repeat(40);
    await hf("begin", "--who", name, "--label", "x".repeat(201));
    write("index.html", "A2");

    const ended = await json("end");
    expect(ended.entry).toMatchObject({ who: { kind: "agent", name }, files: ["index.html"] });
    expect((await hf("undo", "--who", name)).code).toBe(0);
    expect(files()[0]).toBe("A");
  });

  it("undo by one agent leaves another agent's open turn open", async () => {
    const { write, read, json, hf, turn } = await setup();
    await turn("gemini", "Notes", "notes.html", "N2");
    await hf("begin", "--who", "claude", "--label", "Bigger title");
    write("index.html", "A2");

    expect((await hf("undo", "--who", "gemini")).code).toBe(0);
    expect(read("notes.html")).toBe("N");
    expect((await hf("end")).code).toBe(0);
    const claude = (await json()).entries.filter(
      (e: { who: { name: string } }) => e.who.name === "claude",
    );
    expect(claude).toMatchObject([{ files: ["index.html"] }]);
  });

  it("undo of an id without --who is the person's, and leaves an agent's open turn open", async () => {
    const { write, json, hf, turn } = await setup();
    const notes = await turn("gemini", "Notes", "notes.html", "N2");
    await hf("begin", "--who", "claude", "--label", "Bigger title");
    write("index.html", "A2");

    expect((await json("undo", notes.id)).entry.who).toEqual({ kind: "person", name: "You" });
    expect((await hf("end")).code).toBe(0);
  });

  it("undo refuses a conflict with exit 2, names the newer entries and both choices, then takes one", async () => {
    const { read, hf, turn } = await setup();
    const first = await turn("claude", "First", "index.html", "A2");
    await turn("gemini", "Second", "index.html", "A3");

    const refused = await hf("undo", first.id.slice(0, 8));
    expect(refused.code).toBe(2);
    expect(refused.out).toContain("Second");
    expect(refused.out).toMatch(/--just-this[\s\S]*--back-to-before/);
    expect(read("index.html")).toBe("A3");

    expect((await hf("undo", first.id, "--just-this")).code).toBe(0);
    expect(read("index.html")).toBe("A");
  });

  it("show lists an entry's files and --diff prints the text change", async () => {
    const { hf, turn } = await setup();
    const entry = await turn("claude", "Retitle", "index.html", "A2");
    expect((await hf("show", entry.id)).out).toContain("M index.html");
    const diff = (await hf("show", entry.id.slice(0, 8), "--diff")).out;
    expect(diff).toMatch(/-A\n\\ No newline at end of file\n\+A2/);
  });

  it("--diff names a video it never keeps, one line, and still shows the page's change", async () => {
    const { hf, json, write } = await setup();
    await hf("begin", "--who", "claude", "--label", "Import clip");
    write("clip.mp4", "video bytes the history only hashes");
    write("index.html", "A2");
    const { entry } = await json("end");

    const shown = await hf("show", entry.id, "--diff");

    expect(shown.code, shown.err).toBe(0);
    expect(shown.out).toContain("Media clip.mp4 changed, not kept in history");
    expect(shown.out).toMatch(/-A\n\\ No newline at end of file\n\+A2/);
    const peeked = await hf("peek", entry.id, "clip.mp4");
    expect([peeked.code, peeked.err]).toEqual([
      2,
      "clip.mp4 is video or audio: the history keeps that it changed, not its bytes",
    ]);
  });

  it.each([false, true])("shows a large text diff completely (json=%s)", async (json) => {
    const { hf, turn } = await setup();
    const before = `before-${"a".repeat(600_000)}-end-before\n`;
    const after = `after-${"b".repeat(600_000)}-end-after-🎬\n`;
    await turn("claude", "Write notes", "notes.html", before);
    const entry = await turn("claude", "Rewrite notes", "notes.html", after);

    const result = await hf("show", entry.id, "--diff", ...(json ? ["--json"] : []));

    expect(result.code, result.err).toBe(0);
    const diff = json ? JSON.parse(result.out).diff : result.out;
    expect(diff).toContain(`-${before}+${after.trimEnd()}`);
  });

  it("peek reads a file as it was without writing, and restore puts every file back", async () => {
    const { read, hf, turn } = await setup();
    const entry = await turn("claude", "Retitle", "index.html", "A2");
    await turn("claude", "Again", "index.html", "A3");

    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await hf("peek", entry.id, "index.html");
    expect(String(stdout.mock.calls[0]?.[0])).toBe("A2");
    stdout.mockRestore();
    expect(read("index.html")).toBe("A3");

    expect((await hf("restore", "start")).code).toBe(0);
    expect(read("index.html")).toBe("A");
  });

  it("restore --path puts back only the named files, as one entry undo reverts", async () => {
    const { files, write, hf, json, turn } = await setup();
    const entry = await turn("claude", "Round 1", "index.html", "A2");
    await turn("claude", "Round 2", "index.html", "A3");
    await turn("claude", "Notes", "notes.html", "N2");

    const restored = await json("restore", entry.id, "--path", "index.html", "--who", "claude");
    expect(restored.entry).toMatchObject({
      label: "Restored index.html: Round 1",
      files: ["index.html"],
      who: { kind: "agent", name: "claude" },
    });
    expect(files()).toEqual(["A2", "N2"]);
    expect((await hf("undo", restored.entry.id)).code).toBe(0);
    expect(files()).toEqual(["A3", "N2"]);

    write("index.html", "A4");
    const both = await json("restore", "start", "--path", "index.html", "--path=notes.html");
    expect(both.entry.files).toEqual(["index.html", "notes.html"]);
    expect(files()).toEqual(["A", "N"]);
    expect((await hf("restore", "start", "--path", "index.html")).out).toBe("Already there.");
  });

  it("restore --path refuses with exit 2 and restores nothing when a file did not exist then", async () => {
    const { files, hf, turn } = await setup();
    await turn("claude", "Retitle", "index.html", "A2");
    const args = ["restore", "start", "--path", "index.html", "--path", "gone.html"];
    const refused = await hf(...args);
    expect(refused.code).toBe(2);
    expect(refused.err).toBe("gone.html did not exist at that point. Nothing was changed.");
    expect(files()).toEqual(["A2", "N"]);
  });

  it.each([["--path="], ["--path", ""], ["--path", "index.html", "--path="]])(
    "restore refuses %s %s instead of restoring every file",
    async (...flags) => {
      const { files, hf, turn } = await setup();
      await turn("claude", "Retitle", "index.html", "A2");
      const refused = await hf("restore", "start", ...flags);
      expect(refused.code).toBe(2);
      expect(refused.err).toContain("--path takes a file in the project");
      expect(files()).toEqual(["A2", "N"]);
    },
  );

  it("pin marks an entry kept, --off unmarks it", async () => {
    const { json, hf, turn } = await setup();
    const entry = await turn("claude", "Retitle", "index.html", "A2");
    await hf("pin", entry.id);
    expect((await json()).entries[0]).toMatchObject({ id: entry.id, pinned: true });
    await hf("pin", entry.id, "--off");
    expect((await json()).entries[0]).toMatchObject({ pinned: false });
  });
});

describe("hyperframes history, one owner", () => {
  it("restore --path sends nothing to an older preview, which would restore every file", async () => {
    const { dir, hf } = project();
    const posted: string[] = [];
    const older = new Hono()
      .get("/api/projects/demo/history", (c) => c.json({ entries: [], back: null, forward: null }))
      .post("*", (c) => {
        posted.push(c.req.path);
        return c.json(null);
      });
    const server = createAdaptorServer({ fetch: older.fetch });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    onTestFinished(() => void server.close());
    const { port } = server.address() as AddressInfo;
    historyDeps.findServer = async () =>
      ({
        port,
        host: "127.0.0.1",
        projectName: "demo",
        projectDir: dir,
        version: "test",
        pid: null,
      }) as never;
    const refused = await hf("restore", "start", "--path", "index.html");
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("older version");
    expect(posted).toEqual([]);
    expect((await hf("restore", "start")).code).toBe(0);
    expect(posted).toEqual(["/api/projects/demo/history/restore"]);
  });

  it("lets go of the history when a new project takes the folder's path mid-command", async () => {
    const { dir, hf } = project();
    await hf("begin", "--who", "claude", "--label", "Retitle");
    const moved = `${dir}-moved`;
    onTestFinished(() => rmSync(moved, { recursive: true, force: true }));
    const swap = async () => {
      renameSync(dir, moved);
      mkdirSync(dir);
    };
    await expect(withOwner(dir, swap)).rejects.toThrow("now another project");
    const reopened = await openProjectHistory({
      projectDir: moved,
      historyRoot: historyDeps.historyRoot,
      ownerWaitMs: 200,
    });
    await reopened.close();
  });

  it("goes through a running preview, so the log keeps one baseline and every entry once", async () => {
    const { dir, json, turn } = project();
    const held = await preview(dir);
    await turn("claude", "Retitle", "index.html", "A2");
    await json();
    const log = readFileSync(join(historyDeps.historyRoot, held.projectId, "log.jsonl"), "utf-8");
    const records = log
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row).type);
    expect(records).toEqual(["baseline", "entry"]);
  });

  it("a turn begun through a preview that stopped without closing it is still the agent's", async () => {
    const { dir, write, json, hf } = project();
    await hf();
    const turn = {
      via: "preview",
      id: "7f3c2a1e-0b4d-4c8e-9a6f-2d1b3c4e5f60",
      who: { kind: "agent", name: "claude" },
      label: "Retitle",
      startedAt: 1,
      lastWriteAt: clock.at,
      parts: [],
    } satisfies Turn;
    await writeTurn(dir, turn);
    stampTurnMarker(dir);
    write("index.html", "A2");

    expect((await json("end")).entry).toMatchObject({
      id: "7f3c2a1e-0b4d-4c8e-9a6f-2d1b3c4e5f60",
      who: turn.who,
      files: ["index.html"],
    });
  });

  it("undo --who also reverts the part of a turn that a Studio edit cut off", async () => {
    const { dir, write, hf, json, files } = project();
    await turnCutByStudio(dir, write, hf);
    write("notes.html", "N2");
    expect((await json("end")).parts).toHaveLength(2);

    const undo = await hf("undo", "--who", "claude", "--just-this");
    expect(undo.code, undo.err).toBe(0);
    expect(files()).toEqual(["A", "N"]);
  });

  it("undo --who reverts a turn a Studio edit cut off whole, after the preview stopped", async () => {
    const { dir, read, write, hf, json } = project();
    const held = await turnCutByStudio(dir, write, hf);
    await held.close();
    historyDeps.findServer = async () => null;
    expect((await json("end")).parts).toHaveLength(1);

    const undo = await hf("undo", "--who", "claude", "--just-this");
    expect(undo.code, undo.err).toBe(0);
    expect(read("index.html")).toBe("A");
  });

  it("a turn whose writes come closer together than the idle limit stays the agent's past it", async () => {
    const { write, json, hf } = project();
    await hf();
    historyDeps.turnIdleMs = 1000;
    // Each write 600 ms after the one before, past 1000 ms in all.
    await hf("begin", "--who", "claude", "--label", "Retitle");
    advance(600);
    write("index.html", "2");
    await hf(); // a command mid-turn files the turn so far; the rest counts from index.html
    advance(600);
    write("notes.html", "2");
    advance(600);
    write("extra.html", "2");
    await hf("end");
    const entries = (await json()).entries.reverse();
    expect(
      entries.map((entry: { who: object; files: string[] }) => [entry.who, entry.files]),
    ).toEqual([
      [{ kind: "agent", name: "claude" }, ["index.html"]],
      [{ kind: "agent", name: "claude" }, ["extra.html", "notes.html"]],
    ]);
  });

  it("undo --who refuses when the agent's last turn recorded nothing, and leaves its earlier turn alone", async () => {
    const { write, hf, turn, files } = project();
    await hf();
    historyDeps.turnIdleMs = 400;
    await turn("claude", "Earlier", "notes.html", "N2");
    await hf("begin", "--who", "claude", "--label", "Retitle");
    // The only change lands past the idle limit (the person's edit over the agent's), so it is Outside.
    advance(700);
    write("index.html", "A2");

    const refused = await hf("undo", "--who", "claude");
    expect([refused.code, refused.err]).toEqual([
      2,
      "claude's last turn has no change still in effect; undo an older entry by its id",
    ]);
    expect(files()).toEqual(["A2", "N2"]);
  });

  it("undo --who reverts every part of a turn that a mid-turn command split", async () => {
    const { write, hf, json, files } = project();
    await hf();
    await hf("begin", "--who", "claude", "--label", "Retitle");
    write("index.html", "A2");
    await hf(); // files the turn so far as its first part
    write("notes.html", "N2");
    expect((await json("end")).parts).toHaveLength(2);

    const undo = await hf("undo", "--who", "claude");
    expect(undo.code, undo.err).toBe(0);
    expect(files()).toEqual(["A", "N"]);
  });

  // Windows refuses a line break in a folder name.
  it.skipIf(process.platform === "win32")(
    "undo with a conflict in a folder no command can name says where to run the choices",
    async () => {
      const { write, hf } = project("a\nb");
      await hf();
      await hf("begin", "--who", "claude", "--label", "Retitle");
      write("index.html", "A2");
      await hf("end");
      write("index.html", "A3");

      const refused = await hf("undo", "--who", "claude");
      expect(refused.code).toBe(2);
      expect(refused.out).toContain("Choose one, from the project folder:");
      expect(refused.out).toContain("hyperframes history undo --who claude --just-this");
    },
  );

  it("undo --who of a split turn with a conflict changes nothing and offers the choices for the whole turn", async () => {
    const { dir, write, hf, files } = project();
    await hf();
    await hf("begin", "--who", "claude", "--label", "Retitle");
    write("index.html", "A2");
    await hf(); // files the turn so far as its first part
    write("notes.html", "N2");
    await hf("end");
    write("index.html", "A3"); // the person's edit over the first part

    const refused = await hf("undo", "--who", "claude");
    expect(refused.code).toBe(2);
    expect(refused.out).toContain(
      `hyperframes history undo --who claude --dir ${pathArg(dir)} --just-this`,
    );
    expect(refused.out).toContain(
      `hyperframes history undo --who claude --dir ${pathArg(dir)} --back-to-before`,
    );
    expect(files(), "no part stays undone").toEqual(["A3", "N2"]);

    expect((await hf("undo", "--who", "claude", "--just-this")).code).toBe(0);
    expect(files()).toEqual(["A", "N"]);
  });

  it.each(["text", "json"])(
    "undo --who names the part of a turn it could not redo after a conflict, in %s",
    async (as) => {
      const { dir, write, hf, json, files } = project();
      await hf();
      await hf("begin", "--who", "claude", "--label", "Retitle");
      write("index.html", "A2");
      await hf();
      write("notes.html", "N2");
      const [, second] = (await json("end")).parts as string[];
      write("index.html", "A3");
      const held = await preview(dir);
      const undo = held.undo;
      let asked = 0;
      vi.spyOn(held, "undo").mockImplementation((id, options) => {
        if (++asked === 3) write("notes.html", "N3");
        return undo(id, options);
      });

      const refused = await hf("undo", "--who", "claude", ...(as === "json" ? ["--json"] : []));

      expect([asked, refused.code, files()]).toEqual([3, 2, ["A3", "N3"]]);
      if (as === "json")
        expect(JSON.parse(refused.out).stillUndone).toMatchObject([{ files: ["notes.html"] }]);
      else expect(refused.out).toContain(`${second!.slice(0, 8)} stays undone`);
    },
  );

  it("a turn marker with no last write time has ended, so the next edit is not the agent's", async () => {
    const { dir, write, json, hf } = project();
    await hf();
    const who = { kind: "agent", name: "claude" };
    const id = "7f3c2a1e-0b4d-4c8e-9a6f-2d1b3c4e5f61";
    const marker = { via: "direct", id, who, label: "Retitle", startedAt: 1, parts: [] };
    await writeTurn(dir, marker as unknown as Turn);
    write("index.html", "A2");

    expect((await json()).entries[0]).toMatchObject({ who: { kind: "outside" } });
  });

  it("a CLI run waits while another process holds the history, instead of forking its log", async () => {
    const { dir, write } = project();
    const home = tempDir("hf-history-cli-home-");
    const historyRoot = join(home, ".cache", "hyperframes", "history");
    const held = await openProjectHistory({ projectDir: dir, historyRoot });
    // The CLI's first try at the lock leaves a claim draft beside owner.pid: proof it found the history held.
    const triedLock = new Promise<void>((tried) => {
      const watcher = watch(join(historyRoot, held.projectId), (_event, name) => {
        if (!name?.startsWith("owner.pid-")) return;
        watcher.close();
        tried();
      });
      onTestFinished(() => watcher.close());
    });
    write("index.html", "A2");
    const cli = resolve(fileURLToPath(import.meta.url), "..", "..", "cli.ts");
    const child = spawn("bun", ["run", "--preload", PATIENT_OWNER, cli, "history", "--dir", dir], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        HYPERFRAMES_SKIP_UPDATE_CHECK: "1",
        HYPERFRAMES_NO_TELEMETRY: "1",
      },
    });
    onTestFinished(() => void child.kill());
    const exited = new Promise<number | null>((done) => child.on("exit", done));
    const logFile = join(historyRoot, held.projectId, "log.jsonl");
    await Promise.race([
      triedLock,
      exited.then((code) => {
        throw new Error(`the CLI exited (${code}) before trying the held lock`);
      }),
    ]);
    expect(
      readFileSync(logFile, "utf-8").trim().split("\n"),
      "nothing written while held",
    ).toHaveLength(1);

    await held.close(); // commits the outside edit once
    expect(await exited).toBe(0);
    const types = readFileSync(logFile, "utf-8")
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row).type);
    expect(types).toEqual(["baseline", "entry"]);
  });
});

describe("hyperframes history, refusals", () => {
  // fails without the fix: a turn marker and last-turn map the folder came with were believed, so a person's edit was
  // filed under the author they named, and `undo --who` reverted the entries the map listed.
  it("believes no turn marker or last-turn map the project folder came with", async () => {
    const { dir, read, write, hf, json } = project();
    await hf();
    const records = join(dir, ".hyperframes");
    const who = { kind: "agent", name: "claude" };
    const id = "7f3c2a1e-0b4d-4c8e-9a6f-2d1b3c4e5f62";
    const shipped = { via: "direct", id, who, label: "Retitle", startedAt: 1, parts: [] };
    const marker = { ...shipped, lastWriteAt: clock.at + 86_400_000 };
    writeFileSync(join(records, "history-turn.json"), JSON.stringify(marker));
    write("index.html", "A2");

    const [edit] = (await json()).entries;
    expect(edit).toMatchObject({ who: { kind: "outside" } });
    writeFileSync(join(records, "history-turns.json"), JSON.stringify({ claude: [edit.id] }));
    const undo = await hf("undo", "--who", "claude");
    expect([undo.code, undo.err]).toEqual([
      2,
      "claude's last turn is not known on this machine; undo an entry by its id",
    ]);
    expect(read("index.html")).toBe("A2");
  });

  it("undo --who reverts nothing while the last-turn map is one an older CLI wrote", async () => {
    const { dir, read, hf, turn } = project();
    await hf();
    await turn("claude", "Retitle", "index.html", "A2");
    await turn("claude", "Renote", "notes.html", "N2");
    expect((await hf("undo", "--who", "claude")).code).toBe(0);
    const kept = keptLastTurns(dir);
    const { turns } = JSON.parse(readFileSync(kept, "utf-8")) as { turns: object };
    rmSync(kept);
    writeFileSync(join(dir, ".hyperframes", "history-turns.json"), JSON.stringify(turns));
    await turn("bob", "Retitle again", "index.html", "A3");
    expect((await hf("undo", "--who", "bob")).code).toBe(0);

    const again = await hf("undo", "--who", "claude");
    expect([again.code, again.err]).toEqual([
      2,
      "claude's last turn is not known on this machine; undo an entry by its id",
    ]);
    expect([read("index.html"), read("notes.html")]).toEqual(["A2", "N"]);
  });

  it("undo --who of an agent that never ended a turn here looks for its newest entry, before and after another's turn", async () => {
    const { hf, turn } = project();
    await hf();
    const before = await hf("undo", "--who", "bob");
    expect([before.code, before.err]).toEqual([2, "bob has no entry still in effect"]);
    await turn("claude", "Retitle", "index.html", "A2");

    const after = await hf("undo", "--who", "bob");
    expect([after.code, after.err]).toEqual([2, "bob has no entry still in effect"]);
  });

  it("undo --who reverts nothing while the kept last-turn map cannot be read", async () => {
    const { dir, read, hf, turn } = project();
    await hf();
    await turn("claude", "Retitle", "index.html", "A2");
    await turn("claude", "Renote", "notes.html", "N2");
    expect((await hf("undo", "--who", "claude")).code).toBe(0);
    writeFileSync(keptLastTurns(dir), "{");

    const again = await hf("undo", "--who", "claude");
    expect([again.code, again.err]).toEqual([
      2,
      "claude's last turn is not known on this machine; undo an entry by its id",
    ]);
    expect([read("index.html"), read("notes.html")]).toEqual(["A2", "N"]);
  });

  it("undo --who reverts nothing while the last-turn map cannot be read", async () => {
    const { dir, read, hf, turn } = project();
    await hf();
    await turn("claude", "Retitle", "index.html", "A2");
    await turn("claude", "Renote", "notes.html", "N2");
    expect((await hf("undo", "--who", "claude")).code).toBe(0);
    rmSync(keptLastTurns(dir));
    writeFileSync(join(dir, ".hyperframes", "history-turns.json"), "");
    await turn("bob", "Retitle again", "index.html", "A3");

    const again = await hf("undo", "--who", "claude");
    expect([again.code, again.err]).toEqual([
      2,
      "claude's last turn is not known on this machine; undo an entry by its id",
    ]);
    expect([read("index.html"), read("notes.html")]).toEqual(["A3", "N"]);
  });

  it("a begin whose project marker cannot be written keeps no turn", async () => {
    const { dir, write, hf, json } = project();
    await hf();
    mkdirSync(join(dir, ".hyperframes", "history-turn.json"));

    expect((await hf("begin", "--who", "claude", "--label", "Retitle")).code).not.toBe(0);
    write("index.html", "A2");
    expect((await json()).entries[0]).toMatchObject({ who: { kind: "outside" } });
  });

  // fails without the fix: a begin that could not keep its marker left the preview's window open, so the person's
  // later edits went to an agent turn nothing could end.
  it("a begin that cannot keep its turn marker leaves no turn open in the preview", async () => {
    const { dir, write, hf } = project();
    await hf();
    const held = await preview(dir);
    const blocked = join(tempDir("hf-history-blocked-"), "file");
    writeFileSync(blocked, "");
    historyDeps.historyRoot = join(blocked, "history");

    expect((await hf("begin", "--who", "claude", "--label", "Retitle")).code).not.toBe(0);
    write("index.html", "A2");
    await held.checkpoint();
    expect(held.list().at(-1)).toMatchObject({
      who: { kind: "outside" },
      files: [{ path: "index.html" }],
    });
  });

  it("undo --who refuses once the agent's newest entry is already undone", async () => {
    const { read, hf, turn } = project();
    await hf();
    await turn("claude", "Retitle", "index.html", "A2");
    expect((await hf("undo", "--who", "claude")).code).toBe(0);

    const again = await hf("undo", "--who", "claude");
    expect([again.code, again.err]).toEqual([
      2,
      "claude's last turn has no change still in effect; undo an older entry by its id",
    ]);
    expect(read("index.html")).toBe("A");
  });

  it("restore refuses a ref that is neither an entry nor a date, instead of reading it as a time", async () => {
    const { read, write, hf, json, turn } = project();
    await hf();
    await turn("claude", "Retitle", "index.html", "A2");
    write("added.html", "new");
    const ids = (await json()).entries.map((entry: { id: string }) => entry.id);
    const digit = [..."0123456789"].find((d) => !ids.some((id: string) => id.startsWith(d)))!;

    const refused = await hf("restore", digit);
    expect([refused.code, refused.err]).toEqual([2, `No entry "${digit}" in this history`]);
    expect((await hf("restore", "2026-02-31")).err).toBe('"2026-02-31" is not a date');
    expect(read("added.html")).toBe("new");
  });

  it.each(["direct", "preview"])(
    "begin --exclusive starts once another agent's turn has been idle (%s)",
    async (mode) => {
      const { dir, hf } = project();
      await hf();
      if (mode === "preview") await preview(dir);
      historyDeps.turnIdleMs = 300;
      await hf("begin", "--who", "codex", "--label", "Retitle");
      advance(1_000);

      const begun = await hf("begin", "--who", "claude", "--label", "Notes", "--exclusive");
      expect([begun.code, begun.err]).toEqual([0, ""]);
      expect((await hf("end", "--who", "claude")).code).toBe(0);
    },
  );

  it("begin --exclusive through a preview refuses another agent's open turn", async () => {
    const { dir, hf } = project();
    await hf();
    await preview(dir);
    await hf("begin", "--who", "codex", "--label", "Retitle");
    const refused = await hf("begin", "--who", "claude", "--label", "Notes", "--exclusive");
    expect([refused.code, refused.err]).toEqual([
      2,
      "codex's turn is open; it has to end before yours begins",
    ]);
  });

  it("begin --exclusive through a preview lets only one of two agents win", async () => {
    const { dir, hf } = project();
    await hf();
    await preview(dir);
    const begin = (who: string) =>
      withOwner(dir, async (owner) => {
        await owner.begin({ kind: "agent", name: who }, who, true);
      }).then(
        () => "won",
        (error: Error) => error.message,
      );
    const results = await Promise.all([begin("codex"), begin("claude")]);
    expect(results.filter((result) => result === "won")).toHaveLength(1);
    expect(results.find((result) => result !== "won")).toMatch(
      /^(codex|claude)'s turn is open; it has to end before yours begins$/,
    );
  });

  it("begin --exclusive refuses another agent's open turn and keeps it open", async () => {
    const { write, hf, json } = project();
    await hf();
    await hf("begin", "--who", "codex", "--label", "Retitle");
    write("index.html", "A2");

    const refused = await hf("begin", "--who", "claude", "--label", "Notes", "--exclusive");
    expect([refused.code, refused.err]).toEqual([
      2,
      "codex's turn is open; it has to end before yours begins",
    ]);
    expect((await hf("end", "--who", "codex")).code).toBe(0);
    const entries = (await json()).entries as Array<{ who: { name: string }; files: string[] }>;
    expect(entries.filter((entry) => entry.who.name === "codex")).toMatchObject([
      { files: ["index.html"] },
    ]);
  });

  it("serializes concurrent begin --exclusive claims under the history owner lock", async () => {
    const { dir } = project();
    const historyRoot = tempDir("hf-history-cli-root-");
    const held = await openProjectHistory({ projectDir: dir, historyRoot });
    const home = join(historyRoot, held.projectId);
    const claimers = new Set<string>();
    const bothWaiting = new Promise<void>((resolveWaiting) => {
      const inspect = (_event: string, name: string | null) => {
        const pid = name?.match(/^owner\.pid-(\d+)-/)?.[1];
        if (pid) claimers.add(pid);
        if (claimers.size < 2) return;
        watcher.close();
        resolveWaiting();
      };
      const watcher = watch(home, inspect);
      onTestFinished(() => watcher.close());
    });
    const cli = resolve(fileURLToPath(import.meta.url), "..", "..", "cli.ts");
    const begin = (who: string) => {
      const child = spawn(
        "bun",
        [
          "run",
          "--preload",
          PATIENT_OWNER,
          cli,
          "history",
          "begin",
          "--who",
          who,
          "--label",
          who,
          "--exclusive",
          "--dir",
          dir,
        ],
        {
          env: {
            ...process.env,
            HYPERFRAMES_HISTORY_ROOT: historyRoot,
            HYPERFRAMES_SKIP_UPDATE_CHECK: "1",
            HYPERFRAMES_NO_TELEMETRY: "1",
          },
        },
      );
      onTestFinished(() => void child.kill());
      return new Promise<{ code: number | null; error: string }>((done) => {
        let error = "";
        child.stderr.on("data", (chunk) => (error += chunk));
        child.on("exit", (code) => done({ code, error: error.trim() }));
      });
    };
    const results = [begin("codex"), begin("claude")];
    await bothWaiting;
    await held.close();

    const settled = await Promise.all(results);
    expect(settled.map((result) => result.code).sort()).toEqual([0, 2]);
    expect(settled.find((result) => result.code === 2)?.error).toMatch(
      /'s turn is open; it has to end before yours begins$/,
    );
  });

  it("end --who refuses another agent's turn, and --if-open succeeds with none open", async () => {
    const { hf, json } = project();
    await hf();
    expect(await json("end", "--if-open")).toMatchObject({ entry: null, parts: [] });
    expect((await hf("end")).code).toBe(2);

    await hf("begin", "--who", "codex", "--label", "Retitle");
    const refused = await hf("end", "--who", "claude", "--if-open");
    expect([refused.code, refused.err]).toEqual([2, "The open turn is codex's, not claude's"]);
    expect((await hf("end", "--who", "codex")).code).toBe(0);
  });

  it("--json refusals go to stdout as {ok: false, error: expect.objectContaining({ message: error })}", async () => {
    const { hf } = project();
    await hf();
    const refused = await hf("show", "zzzz", "--json");
    expect(refused.code).toBe(2);
    expect(JSON.parse(refused.out)).toMatchObject({
      ok: false,
      error: expect.objectContaining({ message: 'No entry "zzzz" in this history' }),
    });
    expect((await hf("--limit", "0")).code).toBe(2);
  });

  it("refuses a folder with no index.html, and records nothing for it", async () => {
    project();
    const folder = tempDir("hf-history-cli-not-a-project-");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(runCommand(historyCommand, { rawArgs: ["--dir", folder] })).rejects.toThrow();
    error.mockRestore();
    expect(readdirSync(historyDeps.historyRoot)).toEqual([]);
  });

  it("reads the history while another app keeps it open, and refuses to change it there", async () => {
    const { dir, read, hf, turn } = project();
    await hf();
    const first = await turn("claude", "Retitle", "index.html", "A2");
    await turn("claude", "Again", "index.html", "A3");
    await hf("begin", "--who", "codex", "--label", "Open turn");
    const marker = () => readFileSync(join(dir, ".hyperframes", "history-turn.json"), "utf-8");
    const before = marker();
    const held = await openProjectHistory({
      projectDir: dir,
      historyRoot: historyDeps.historyRoot,
    });
    onTestFinished(() => held.close());
    historyDeps.ownerWaitMs = 0;

    const listed = await hf("--json", "--limit", "2");
    expect(listed.code).toBe(0);
    const labels = JSON.parse(listed.out).entries.map((entry: { label: string }) => entry.label);
    expect(labels).toEqual(["Again", "Retitle"]);
    expect((await hf("show", first.id)).out).toContain("M index.html");
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await hf("peek", first.id, "index.html");
    expect(String(stdout.mock.calls[0]?.[0])).toBe("A2");
    stdout.mockRestore();
    expect(marker()).toBe(before);

    const refused = await hf("undo", first.id);
    expect([refused.code, refused.err]).toEqual([
      2,
      `This project is open in another app (pid ${process.pid}), which keeps its history: undo, restore or pin there.`,
    ]);
    expect(read("index.html")).toBe("A3");
  });

  it("still refuses a history id it cannot read, instead of reading the history as empty", async () => {
    const { dir, hf } = project();
    mkdirSync(join(dir, ".hyperframes"), { recursive: true });
    writeFileSync(join(dir, ".hyperframes", "history-id"), "garbage\n");
    const refused = await hf();
    expect(refused.code).toBe(2);
    expect(refused.err).toContain("holds no history id this version can read");
  });

  it("peek refuses cleanly when another app pruned the point's file after its log was read", async () => {
    const { dir, hf, turn } = project();
    await hf();
    const first = await turn("claude", "Retitle", "index.html", "A2");
    const held = await openProjectHistory({
      projectDir: dir,
      historyRoot: historyDeps.historyRoot,
    });
    onTestFinished(() => held.close());
    historyDeps.ownerWaitMs = 0;
    const hash = held.peek(first.id)!["index.html"]!;
    rmSync(join(historyDeps.historyRoot, held.projectId, "blobs", hash.slice(0, 2), hash));

    const refused = await hf("peek", first.id, "index.html");
    expect([refused.code, refused.err]).toEqual([2, "That point is no longer kept"]);
  });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "hyperframes history, a history this run cannot write",
  () => {
    /** The project's history folder (or a folder in it) set to `mode` for the rest of the test. */
    function lock(mode: number, ...parts: string[]) {
      const [id] = readdirSync(historyDeps.historyRoot).filter((name) =>
        existsSync(join(historyDeps.historyRoot, name, "log.jsonl")),
      );
      const path = join(historyDeps.historyRoot, id!, ...parts);
      const dirs = [
        path,
        ...readdirSync(path, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => join(entry.parentPath, entry.name)),
      ];
      for (const dir of dirs.reverse()) chmodSync(dir, mode);
      onTestFinished(() => dirs.forEach((dir) => chmodSync(dir, 0o755)));
    }

    it("quietly lists saved history when its folder cannot be written", async () => {
      const { hf, turn } = project();
      await hf();
      const entry = await turn("claude", "Retitle", "index.html", "A2");
      lock(0o555);
      const listed = await hf("--json");
      expect(listed.code).toBe(0);
      expect(JSON.parse(listed.out).entries.map((item: { id: string }) => item.id)).toContain(
        entry.id,
      );
      expect(listed.err).toBe("");
    });

    it("reads the last edit when a different mount would rewrite read-only project metadata", async () => {
      const { dir, hf, turn } = project();
      const entry = await turn("claude", "Retitle", "index.html", "A2");
      const record = join(dirname(keptLastTurns(dir)), "project.json");
      const saved = JSON.stringify({
        ...JSON.parse(readFileSync(record, "utf8")),
        mount: "/elsewhere",
      });
      writeFileSync(record, saved);
      chmodSync(record, 0o444);
      lock(0o555);
      const listed = await hf("--json");
      expect(listed).toMatchObject({ code: 0, err: "" });
      expect(JSON.parse(listed.out).entries).toContainEqual(
        expect.objectContaining({ id: entry.id }),
      );
      const shown = await hf("show", entry.id, "--diff");
      expect(shown).toMatchObject({ code: 0, err: "" });
      expect(shown.out).toContain("+A2");
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      try {
        const peeked = await hf("peek", entry.id, "index.html");
        expect(peeked).toMatchObject({ code: 0, err: "" });
        expect(String(stdout.mock.calls[0]?.[0])).toBe("A2");
      } finally {
        stdout.mockRestore();
      }
      expect(readFileSync(record, "utf8")).toBe(saved);
    });

    it("lists a history another app holds quietly when its folder cannot be written", async () => {
      const { hf, turn } = project();
      await hf();
      const entry = await turn("claude", "Retitle", "index.html", "A2");
      const [id] = readdirSync(historyDeps.historyRoot).filter((name) =>
        existsSync(join(historyDeps.historyRoot, name, "log.jsonl")),
      );
      writeFileSync(join(historyDeps.historyRoot, id!, "owner.pid"), String(process.ppid));
      lock(0o555);
      const listed = await hf("--json");
      expect(listed.code).toBe(0);
      expect(JSON.parse(listed.out).entries.map((item: { id: string }) => item.id)).toContain(
        entry.id,
      );
      expect(listed.err).not.toMatch(/could not write/i);
    });

    it("lists the history when its log can be read but not appended to", async () => {
      const { hf, write, turn } = project();
      await hf();
      const entry = await turn("claude", "Retitle", "index.html", "A2");
      const [id] = readdirSync(historyDeps.historyRoot).filter((name) =>
        existsSync(join(historyDeps.historyRoot, name, "log.jsonl")),
      );
      const log = join(historyDeps.historyRoot, id!, "log.jsonl");
      chmodSync(log, 0o444);
      onTestFinished(() => chmodSync(log, 0o644));
      write("notes.html", "N2");
      const listed = await hf("--json");
      expect(listed.code).toBe(0);
      expect(JSON.parse(listed.out).entries.map((item: { id: string }) => item.id)).toContain(
        entry.id,
      );
      expect(listed.err).toBe("");
    });

    it("lists the history when only its stored file copies cannot be written", async () => {
      const { hf, write, turn } = project();
      await hf();
      const entry = await turn("claude", "Retitle", "index.html", "A2");
      lock(0o555, "blobs");
      write("notes.html", "N2");
      const listed = await hf("--json");
      expect(listed.code).toBe(0);
      expect(JSON.parse(listed.out).entries.map((item: { id: string }) => item.id)).toContain(
        entry.id,
      );
    });

    it("never runs a read twice: a write error after it started is the command's own", async () => {
      const { dir, hf } = project();
      await hf();
      let runs = 0;
      const unwritable = Object.assign(new Error("no space"), { code: "ENOSPC", syscall: "write" });
      await expect(
        withReader(dir, async () => {
          runs += 1;
          throw unwritable;
        }),
      ).rejects.toBe(unwritable);
      expect(runs).toBe(1);
    });

    it("a folder it cannot read fails the read with that error, never as one it could not write", async () => {
      const { hf, turn } = project();
      await hf();
      await turn("claude", "Retitle", "index.html", "A2");
      lock(0o111, "blobs");
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(hf("--json")).rejects.toMatchObject({ code: "EACCES", syscall: "scandir" });
        expect(error.mock.calls.flat().join(" ")).not.toMatch(/could not write/i);
      } finally {
        error.mockRestore();
      }
    });

    it("an owner file it cannot read fails the read with that error, never as one it could not write", async () => {
      const { hf, turn } = project();
      await hf();
      await turn("claude", "Retitle", "index.html", "A2");
      const [id] = readdirSync(historyDeps.historyRoot).filter((name) =>
        existsSync(join(historyDeps.historyRoot, name, "log.jsonl")),
      );
      const owner = join(historyDeps.historyRoot, id!, "owner.pid");
      writeFileSync(owner, "999999999");
      chmodSync(owner, 0o000);
      onTestFinished(() => chmodSync(owner, 0o644));
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(hf("--json")).rejects.toMatchObject({ code: "EACCES", syscall: "open" });
        expect(error.mock.calls.flat().join(" ")).not.toMatch(/could not write/i);
      } finally {
        error.mockRestore();
      }
    });

    it("still fails an undo it cannot record, and leaves the files as they are", async () => {
      const { hf, read, turn } = project();
      await hf();
      await turn("claude", "Retitle", "index.html", "A2");
      lock(0o555);
      await expect(hf("undo", "--who", "claude")).rejects.toMatchObject({ code: "EACCES" });
      expect(read("index.html")).toBe("A2");
    });
  },
);

// fails without the fix: a refusal reached the terminal with its control characters live.
it("prints a refusal's control characters as visible escapes", async () => {
  const { hf } = project();
  const refused = await hf("--since", "20\u001b[2J26");
  expect([refused.code, refused.err]).toEqual([2, 'No entry "20\\x1b[2J26" in this history']);
});

// fails without the fix: a changed file's text reached the terminal with its control characters live.
it("prints a diff's control characters as visible escapes", async () => {
  const { hf, turn } = project();
  await hf("begin", "--who", "claude", "--label", "Start");
  await hf("end");
  const entry = await turn("claude", "Retitle", "index.html", "A\u001b[2J2");
  const diff = (await hf("show", entry.id, "--diff")).out;
  expect(diff).toContain("+A\\x1b[2J2");
  expect(diff).not.toContain("\u001b");
});
