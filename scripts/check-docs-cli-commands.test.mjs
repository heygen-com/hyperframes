import { strict as assert } from "node:assert";
import { test } from "node:test";
import { checkDocsCliCommands } from "./check-docs-cli-commands.mjs";

const cli = [
  "const commandLoaders = {",
  "  init: loadInit,",
  '  "media-use": loadMedia,',
  "};",
  "const other = {",
  "  unrelated: true,",
  "};",
].join("\n");

test("accepts bare and quoted command names in the final finder section", () => {
  const docs = "## Find your command\nUse `init` or `media-use`";
  assert.deepEqual(checkDocsCliCommands(cli, docs), {
    commands: ["init", "media-use"],
    missing: [],
  });
});

test("reports a command mentioned only outside the finder", () => {
  const docs = "`media-use`\n## Find your command\n`init`\n## Details\n`media-use`";
  assert.deepEqual(checkDocsCliCommands(cli, docs).missing, ["media-use"]);
});

test("rejects a missing finder even if commands appear elsewhere", () => {
  assert.throws(
    () => checkDocsCliCommands(cli, "## Other\n`init` `media-use`"),
    /Find your command/,
  );
});

test("rejects missing, empty and unterminated commandLoaders blocks", () => {
  for (const source of [
    "const renamed = {\n  init: loadInit,\n};",
    "const commandLoaders = {\n};",
    "const commandLoaders = {\n  init: loadInit,\n",
  ]) {
    assert.throws(
      () => checkDocsCliCommands(source, "## Find your command\n`init`"),
      /commandLoaders/,
    );
  }
});
