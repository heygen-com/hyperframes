import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { checkDocsCliCommands } from "./check-docs-cli-commands.mjs";

const SAMPLE_CLI = `
const commandLoaders = {
  render: () => import("./commands/render.js"),
  "media-use": () => import("./commands/mediaUse.js"),
  check: () => import("./commands/check.js"),
};
`;

const SAMPLE_DOCS = `
# CLI

## Find your command

- \`render\` — render video
- \`media-use\` — resolve media
- \`check\` — inspect composition

## Next section
`;

test("passes when every CLI command is listed in Find your command", () => {
  const result = checkDocsCliCommands(SAMPLE_CLI, SAMPLE_DOCS);
  assert.deepEqual(result.commands, ["render", "media-use", "check"]);
  assert.deepEqual(result.missing, []);
});

test("reports commands missing from Find your command", () => {
  const docsMissingCheck = SAMPLE_DOCS.replace("- `check` — inspect composition\n", "");
  const result = checkDocsCliCommands(SAMPLE_CLI, docsMissingCheck);
  assert.deepEqual(result.missing, ["check"]);
});

test("fails loudly when commandLoaders is missing from cli.ts", () => {
  assert.throws(
    () => checkDocsCliCommands("export const commands = {};", SAMPLE_DOCS),
    /commandLoaders/,
  );
});

test("real repo CLI commands are all documented", () => {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const result = checkDocsCliCommands(
    read("packages/cli/src/cli.ts"),
    read("docs/packages/cli.mdx"),
  );
  assert.ok(result.commands.length > 0);
  assert.deepEqual(result.missing, []);
});
