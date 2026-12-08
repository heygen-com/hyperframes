import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { channelsIn } from "./kit.js";

it("reads a channel's component folders and fonts from the channels folder, so the folder can ship anywhere", () => {
  const dir = mkdtempSync(join(tmpdir(), "channels-"));
  const channel = {
    id: "a",
    selectable: true,
    style: { font_files: ["fonts/a.woff2"] },
    components: [
      { id: "c", folder: "packs/x/c" },
      { id: "d", folder: "/abs/d" },
    ],
  };
  writeFileSync(join(dir, "channels.json"), JSON.stringify({ channels: [channel] }));
  const [read] = channelsIn(dir);
  expect(read?.components.map((c) => c.folder)).toEqual([join(dir, "packs/x/c"), "/abs/d"]);
  expect(read?.style?.font_files).toEqual([join(dir, "fonts/a.woff2")]);
});
