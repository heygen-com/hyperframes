import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HISTORY_HELD_ELSEWHERE, openProjectHistory } from "@hyperframes/studio-server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPreviewHistory, type PreviewHistory } from "./previewHistory.js";

const url = "http://127.0.0.1:4001/api/projects/p/history";
const cleanup: Array<() => unknown> = [];
let projectDir: string;
let historyRoot: string;
let preview: PreviewHistory;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const root = mkdtempSync(join(tmpdir(), "hf-preview-holder-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  projectDir = mkdtempSync(join(root, "project-"));
  historyRoot = join(root, "history");
  writeFileSync(join(projectDir, "index.html"), "A");
  preview = createPreviewHistory({ projectDir, historyRoot, ownerUrl: () => url });
  cleanup.push(() => preview.close());
});

afterEach(async () => {
  vi.useRealTimers();
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function handedToThisProcess() {
  const history = await preview.get();
  if (!history || history === HISTORY_HELD_ELSEWHERE) throw new Error("the preview has no history");
  const { projectId } = history;
  expect(await preview.release({ historyId: projectId, holderPid: process.pid })).toMatchObject({
    outcome: "released",
  });
  const other = await openProjectHistory({ projectDir, historyRoot, ownerWaitMs: 0 });
  cleanup.push(() => other.close());
  vi.advanceTimersByTime(15_000);
  expect(await preview.state()).toEqual({ state: "held" });
  const lock = join(historyRoot, projectId, "owner.pid");
  return (pid = process.pid) => {
    writeFileSync(lock, String(pid));
    writeFileSync(`${lock}.start`, `${pid}\nThu Jan  1 00:00:00 1970`);
  };
}

it.skipIf(process.platform === "win32")(
  "trusts the next holder's pid for 30 s after the reservation, then finds its pid now runs another process",
  async () => {
    const startNoLongerMatches = await handedToThisProcess();
    startNoLongerMatches();
    vi.advanceTimersByTime(29_999);
    expect(await preview.state()).toEqual({ state: "held" });
    vi.advanceTimersByTime(1);
    expect(await preview.state()).toMatchObject({ state: "free" });
  },
);

it.skipIf(process.platform === "win32")(
  "judges a lock that names another live pid within the 30 s",
  async () => {
    const startNoLongerMatches = await handedToThisProcess();
    startNoLongerMatches(process.ppid);
    expect(await preview.state()).toMatchObject({ state: "free" });
  },
);
