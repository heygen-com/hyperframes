// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createStudioApi } from "./createStudioApi";
import { stubAdapter } from "./routes/stubAdapter.test-helpers";

it("asks the host before a write opens the history, names a claim, and says when each ended", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-begin-write-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "index.html"), "A");
  const heard: string[] = [];
  const app = createStudioApi({
    ...stubAdapter(dir),
    history: () => {
      heard.push("history");
      return null;
    },
    beginWrite: async (kind) => {
      heard.push(`${kind} began`);
      return () => heard.push(`${kind} ended`);
    },
  });
  const send = (method: string, path: string) =>
    app.request(`http://localhost/projects/demo/${path}`, { method });

  await send("GET", "history");
  expect(heard.splice(0)).toEqual(["history"]);
  await send("DELETE", "files/index.html");
  expect([heard.at(0), heard.at(1), heard.at(-1)]).toEqual([
    "write began",
    "history",
    "write ended",
  ]);
  heard.splice(0);
  await send("POST", "history/claim");
  expect([heard.at(0), heard.at(1), heard.at(-1)]).toEqual([
    "claim began",
    "history",
    "claim ended",
  ]);
});
