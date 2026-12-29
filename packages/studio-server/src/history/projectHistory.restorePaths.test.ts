// @vitest-environment node
import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { START } from "./historyLog";
import {
  agent,
  caseInsensitive,
  change,
  createHistoryHarness,
  refused,
  you,
} from "./__fixtures__/projectHistoryHarness";

// Holds the first copy of every .bin file, so a test can restore while the starting copy is being saved.
const firstCopy = vi.hoisted(() => ({ held: null as Promise<void> | null }));
vi.mock("./blobStore", async (importOriginal) => {
  const real = await importOriginal<typeof import("./blobStore")>();
  return {
    ...real,
    openBlobStore: async (dir: string) => {
      const store = await real.openBlobStore(dir);
      return {
        ...store,
        put: (async (path, ...rest) => {
          if (path.endsWith(".bin")) await firstCopy.held;
          return store.put(path, ...rest);
        }) satisfies typeof store.put,
      };
    },
  };
});

const { project, open, reset } = createHistoryHarness();
afterEach(async () => {
  firstCopy.held = null;
  await reset();
});

const HOOK = "compositions/hook.html";
const SCORE = "compositions/score.html";

/** Two rounds over two scenes; round 2 also adds a scene. */
async function film(options = {}) {
  const made = await project({ "index.html": "I", [HOOK]: "hook 0", [SCORE]: "score 0" }, options);
  const { history, write } = made;
  const round1 = await change(history, agent, "Round 1", () => {
    write(HOOK, "hook 1");
    write(SCORE, "score 1");
  });
  const round2 = await change(history, agent, "Round 2", () => {
    write(HOOK, "hook 2");
    write(SCORE, "score 2");
    write("compositions/close.html", "close 2");
  });
  return { ...made, round1, round2 };
}

describe("restore of named files", () => {
  it("puts back one scene and leaves every other file, later ones too", async () => {
    const { history, read, round1 } = await film();
    const entry = await history.restore(round1.id, you, { paths: [SCORE] });
    expect(read(SCORE)).toBe("score 1");
    expect(read(HOOK)).toBe("hook 2");
    expect(read("compositions/close.html")).toBe("close 2");
    expect(entry).toMatchObject({
      who: you,
      label: `Restored ${SCORE}: Round 1`,
      restoredTo: round1.id,
      restoredPaths: [SCORE],
    });
    expect(entry!.files.map((file) => file.path)).toEqual([SCORE]);
    expect(history.list()).toHaveLength(3);
  });

  it("is one entry for several files, undone and redone as one", async () => {
    const { history, read } = await film();
    const scenes = () => [read(HOOK), read(SCORE)];
    const entry = await history.restore(START, you, { paths: [HOOK, SCORE, `./${HOOK}`] });
    expect(scenes()).toEqual(["hook 0", "score 0"]);
    expect(entry!.files).toHaveLength(2);
    const undone = await history.undo(entry!.id, { who: you });
    expect(scenes()).toEqual(["hook 2", "score 2"]);
    if (!undone.ok) throw new Error("the undo was refused");
    await history.undo(undone.entry!.id, { who: you });
    expect(scenes()).toEqual(["hook 0", "score 0"]);
  });

  it("survives a reopen, so a later point has the mix it made", async () => {
    const { history, round1, projectDir, historyRoot } = await film();
    const entry = await history.restore(round1.id, you, { paths: [SCORE] });
    await history.close();
    const reopened = await open(projectDir, historyRoot);
    expect(reopened.list().at(-1)).toMatchObject({ restoredPaths: [SCORE] });
    const files = reopened.peek(entry!.id)!;
    const text = async (path: string) => (await reopened.readBlob(files[path]!)).toString();
    expect([await text(HOOK), await text(SCORE)]).toEqual(["hook 2", "score 1"]);
  });

  it("files a pending edit first, so undoing the restore brings it back", async () => {
    const { history, write, read, round1 } = await film();
    write(SCORE, "unsaved work");
    const entry = await history.restore(round1.id, you, { paths: [SCORE] });
    expect(read(SCORE)).toBe("score 1");
    await history.undo(entry!.id, { who: you });
    expect(read(SCORE)).toBe("unsaved work");
  });

  it("brings back a scene deleted since, with its folder", async () => {
    const { history, projectDir, read, round2 } = await film();
    rmSync(join(projectDir, "compositions"), { recursive: true });
    await history.restore(round2.id, you, { paths: [SCORE] });
    expect(read(SCORE)).toBe("score 2");
    expect(readdirSync(join(projectDir, "compositions"))).toEqual(["score.html"]);
  });

  it("records nothing when the file already reads so", async () => {
    const { history, round2 } = await film();
    expect(await history.restore(round2.id, you, { paths: [SCORE] })).toBeNull();
    expect(history.list()).toHaveLength(2);
  });

  it.each([
    ["a file that did not exist then", "compositions/close.html", "did not exist at that point"],
    ["a folder", "compositions", "did not exist at that point"],
    ["a path outside the project", "../score.html", "is not a file inside the project"],
    ["the project folder", ".", "is not a file inside the project"],
  ])("refuses %s and restores none of the others", async (_, path, message) => {
    const { history, read, has, round1 } = await film();
    await expect(history.restore(round1.id, you, { paths: [SCORE, path] })).rejects.toMatchObject(
      refused("not_kept", message),
    );
    expect(read(SCORE)).toBe("score 2");
    expect(has("compositions/close.html")).toBe(true);
    expect(history.list()).toHaveLength(2);
  });

  it("refuses an empty list instead of restoring everything", async () => {
    const { history, read, round1 } = await film();
    await expect(history.restore(round1.id, you, { paths: [] })).rejects.toMatchObject(
      refused("not_kept", "No file was named"),
    );
    expect([read(HOOK), read(SCORE)]).toEqual(["hook 2", "score 2"]);
  });

  it("refuses a file Studio may not write instead of saying it is already there", async () => {
    const { history, write, read } = await project({ "index.html": "A", "AGENTS.md": "rules" });
    await change(history, agent, "Edit", () => {
      write("index.html", "B");
      write("AGENTS.md", "new rules");
    });
    const paths = ["index.html", "AGENTS.md"];
    await expect(history.restore(START, you, { paths })).rejects.toMatchObject(
      refused("not_kept", "Restore never writes AGENTS.md"),
    );
    expect([read("index.html"), read("AGENTS.md")]).toEqual(["B", "new rules"]);
  });

  it("restores a scene while another file's starting copy is still being saved, and refuses that file", async () => {
    let release = () => {};
    firstCopy.held = new Promise<void>((resolve) => (release = resolve));
    try {
      const { history, write, read } = await project({
        "index.html": "A",
        "clip.bin": Buffer.alloc(2 * 1024 ** 2, 7),
      });
      await change(history, you, "Edit", () => write("index.html", "B"));
      await expect(history.restore(START, you, { paths: ["clip.bin"] })).rejects.toMatchObject(
        refused("starting_copy_saving", "still being saved"),
      );
      await history.restore(START, you, { paths: ["index.html"] });
      expect(read("index.html")).toBe("A");
    } finally {
      release();
    }
  });

  it.runIf(caseInsensitive())(
    "replaces a file respelled since where case is one name",
    async () => {
      const { history, projectDir, read } = await film();
      const folder = join(projectDir, "compositions");
      renameSync(join(folder, "score.html"), join(folder, "Score.html"));
      await history.checkpoint();
      await history.restore(START, you, { paths: ["compositions/SCORE.html"] });
      expect(read(SCORE)).toBe("score 0");
      expect(readdirSync(folder).filter((name) => /score/i.test(name))).toHaveLength(1);
      expect(existsSync(join(folder, "hook.html"))).toBe(true);
    },
  );
});
