import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { brandProvider } from "./brand-provider.mjs";

for (const [name, eol] of [
  ["LF", "\n"],
  ["CRLF", "\r\n"],
]) {
  test(`reads brand tokens from a design file with ${name} line endings`, async () => {
    const projectDir = mkdtempSync(join(tmpdir(), "media-use-brand-"));
    try {
      const lines = ["---", 'primary: "#ff0000"', "font: Acme Sans", "---", "# Brand", ""];
      writeFileSync(join(projectDir, "frame.md"), lines.join(eol));

      const result = await brandProvider.search("brand", { projectDir });

      assert.deepEqual(result?.metadata.provenance, {
        file: "frame.md",
        colors: [{ name: "primary", hex: "#ff0000" }],
        font: "Acme Sans",
        logo: null,
      });
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
}
