import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { openProjectHistory } from "./projectHistory";
import { afterEach, expect, it } from "vitest";
import { createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness";

const { project, reset, tempDir } = createHistoryHarness();
afterEach(reset);

it("reports progress within a video and accumulates only this history's bytes across files", async () => {
  const totals: number[] = [];
  const other: number[] = [];
  const a = await project({}, { onHashProgress: (bytes: number) => totals.push(bytes) });
  const b = await project({}, { onHashProgress: (bytes: number) => other.push(bytes) });
  const first = await a.history.beginWindow(you, "Import");
  const second = await b.history.beginWindow(you, "Edit");
  const video = Buffer.alloc(2 * 1024 * 1024 + 7, 3);
  const sound = Buffer.alloc(1001, 7);
  a.write("a.mp4", video);
  a.write("b.wav", sound);
  b.write("title.txt", "title");
  const [entry] = await Promise.all([first.close(), second.close()]);
  expect(totals.some((n) => n > sound.length && n < video.length)).toBe(true);
  expect(totals.every((n, i) => n > (totals[i - 1] ?? 0))).toBe(true);
  expect(totals.at(-1)).toBe(video.length + sound.length);
  expect(other).toEqual([5]);
  const edit = await b.history.beginWindow(you, "Replace title");
  const prior = other.at(-1)!;
  const image = Buffer.alloc(150_001, 5);
  b.write("title.txt", image);
  await edit.close();
  expect(other.at(-1)).toBe(prior + image.length);
  expect(entry?.files.find((file) => file.path === "a.mp4")?.after).toBe(
    createHash("sha256").update(video).digest("hex"),
  );
});

it.each(["throws", "rejects", "rejects in another realm"])(
  "keeps a history step undoable when its progress listener %s",
  async (failure) => {
    let reported = false;
    const { history, write, has } = await project(
      {},
      {
        onHashProgress: () => {
          reported = true;
          if (failure === "rejects in another realm")
            return runInNewContext("Promise.reject(new Error('listener failed'))");
          if (failure === "rejects") return Promise.reject(new Error("listener rejected"));
          throw new Error("listener failed");
        },
      },
    );
    const step = await history.beginWindow(you, "Import");
    write("clip.mp4", Buffer.alloc(200_000, 42));
    const entry = await step.close();
    expect(reported).toBe(true);
    expect(await history.undo(entry!.id, { who: you })).toMatchObject({ ok: true });
    expect(has("clip.mp4")).toBe(false);
  },
);

it("leaves the project available if reading the progress option fails", async () => {
  const options = {
    projectDir: tempDir("hf-progress-project-"),
    historyRoot: tempDir("hf-progress-history-"),
    ownerWaitMs: 0,
  };
  await expect(
    openProjectHistory({
      ...options,
      get onHashProgress(): never {
        throw new Error("unavailable listener");
      },
    }),
  ).rejects.toThrow("unavailable listener");
  const reopened = await openProjectHistory(options);
  await reopened.close();
});
