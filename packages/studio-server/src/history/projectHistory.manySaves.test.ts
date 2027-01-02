// @vitest-environment node
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearFileWriteReceipt,
  fileContentVersion,
  recordFileWriteReceipt,
} from "../helpers/fileVersion";
import { agent, createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness";
import type { ProjectHistory } from "./projectHistory";

vi.mock("../helpers/projectSignature", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../helpers/projectSignature")>()),
  affectsProjectSignature: () => true,
}));

const { project, reset } = createHistoryHarness();
afterEach(reset);

vi.setConfig({ testTimeout: 60_000 });
const MORE_THAN_REMEMBERED = 4_200;
const hashOf = (text: string) => fileContentVersion(text).slice(8, -1);

async function pageProject(options = {}) {
  const opened = await project({ "index.html": "A", "other.css": "kept" }, options);
  return {
    ...opened,
    /** Each save names bytes the history already keeps, so thousands of them write nothing to disk. */
    saveOften: (count: number) => {
      const page = join(opened.projectDir, "index.html");
      for (let i = 0; i < count; i++) {
        const save = { version: fileContentVersion(`save ${i}`), writeToken: "tab" };
        recordFileWriteReceipt(page, { ...save, path: "index.html", overwrote: "kept" });
        clearFileWriteReceipt(page, save.version, save.writeToken);
      }
    },
  };
}

const claimOver = (history: ProjectHistory, version: string) =>
  history.claim(you, "Edited", ["index.html"], {
    overwrote: { "index.html": fileContentVersion(version) },
  });

const steps = (history: ProjectHistory) =>
  history.list().map((entry) => {
    const files = entry.files.map(({ before, after }) => [before, after]);
    return [entry.label, ...files];
  });

describe("a file saved many times while a step is open", () => {
  it("an edit is still cut from the other writer's change after 100 saves", async () => {
    const { history, write, saveOften } = await pageProject();
    const window = await history.beginWindow(agent, "Agent turn");
    write("index.html", "B");
    await history.claim(you, "Look", []);
    saveOften(100);
    write("index.html", "C");
    await claimOver(history, "B");
    await window.close();
    expect(steps(history)).toEqual([
      ["Agent turn", [hashOf("A"), hashOf("B")]],
      ["Edited", [hashOf("B"), hashOf("C")]],
    ]);
  });

  it("a change stays where it is when the version named was forgotten", async () => {
    const { history, write, saveOften } = await pageProject();
    const window = await history.beginWindow(agent, "Agent turn");
    write("index.html", "B");
    await history.claim(you, "Look", []);
    saveOften(MORE_THAN_REMEMBERED);
    write("index.html", "C");
    expect(await claimOver(history, "B")).toBeNull();
    await window.close();
    expect(steps(history)).toEqual([["Agent turn", [hashOf("A"), hashOf("C")]]]);
  });

  it.each([you, agent])(
    "a change that started at the version named is filed even when that version was forgotten ($kind's step)",
    async (who) => {
      const { history, write, saveOften } = await pageProject();
      const window = await history.beginWindow(who, "Open step");
      saveOften(MORE_THAN_REMEMBERED);
      write("index.html", "C");
      await claimOver(history, "A");
      await window.close();
      expect(steps(history)).toEqual([["Edited", [hashOf("A"), hashOf("C")]]]);
    },
  );

  it.each(["a step ends", "a change from outside is filed"])(
    "what was forgotten no longer counts once %s and nothing is open",
    async (end) => {
      const { history, write, saveOften } = await pageProject({ quietMs: 1 });
      const filed = new Promise((resolve) => history.onEntry(resolve));
      const window = end === "a step ends" ? await history.beginWindow(agent, "First") : null;
      saveOften(MORE_THAN_REMEMBERED);
      write("index.html", "B");
      history.noteChange("index.html");
      await window?.close();
      await filed;
      const next = await history.beginWindow(agent, "Second");
      write("index.html", "C");
      await claimOver(history, "never seen");
      await next.close();
      expect(steps(history).at(-1)).toEqual(["Edited", [hashOf("B"), hashOf("C")]]);
    },
  );
});
