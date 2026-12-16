import { strict as assert } from "node:assert";
import { test } from "node:test";

import { findMissingDocsCliCommands } from "./check-docs-cli-commands.mjs";

const CLI_SOURCE = `
const commandLoaders = {
  render: () => import("./commands/render.js"),
  "media-use": () => import("./commands/media-use.js"),
};
`;

const DOCS_SOURCE = `
# CLI

## Find your command

- \`render\` — Render a video
- \`media-use\` — Inspect media usage

## Other section
`;

test("passes when all commands in commandLoaders are documented", () => {
  const result = findMissingDocsCliCommands(CLI_SOURCE, DOCS_SOURCE);
  assert.deepEqual(result.commands, ["render", "media-use"]);
  assert.deepEqual(result.missing, []);
});

test("reports a missing command", () => {
  const docsMissing = DOCS_SOURCE.replace("- `media-use` — Inspect media usage\n", "");
  const result = findMissingDocsCliCommands(CLI_SOURCE, docsMissing);
  assert.deepEqual(result.missing, ["media-use"]);
});

test("fails loudly when commandLoaders is missing from CLI source", () => {
  assert.throws(
    () => findMissingDocsCliCommands("export const cli = {};", DOCS_SOURCE),
    /commandLoaders/,
  );
});