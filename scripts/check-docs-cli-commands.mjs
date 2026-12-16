// Every CLI command must be listed in "Find your command" in docs/packages/cli.mdx, so a new command
// cannot ship undocumented (media-use and usage did). Commands are read from cli.ts's commandLoaders.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function findMissingDocsCliCommands(cli, docs) {
  const start = cli.indexOf("const commandLoaders = {");
  if (start === -1)
    throw new Error("cli.ts no longer declares `const commandLoaders = { ... };`");
  const end = cli.indexOf("\n};", start);
  if (end === -1)
    throw new Error("cli.ts no longer closes `const commandLoaders = { ... };`");
  const commands = [...cli.slice(start, end).matchAll(/^ {2}"?([a-z][a-z-]*)"?:/gm)].map(
    (m) => m[1],
  );
  if (commands.length === 0)
    throw new Error("cli.ts no longer declares `const commandLoaders = { ... };`");

  const from = docs.indexOf("## Find your command");
  if (from === -1)
    throw new Error('docs/packages/cli.mdx no longer has a "## Find your command" section');
  const nextSection = docs.indexOf("\n## ", from + 1);
  const finder = nextSection === -1 ? docs.slice(from) : docs.slice(from, nextSection);
  const missing = commands.filter((command) => !finder.includes(`\`${command}\``));

  return { commands, missing };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const { commands, missing } = findMissingDocsCliCommands(
    read("packages/cli/src/cli.ts"),
    read("docs/packages/cli.mdx"),
  );

  if (missing.length > 0) {
    console.error(
      `Add these commands to "Find your command" in docs/packages/cli.mdx, with a section: ${missing.join(", ")}`,
    );
    process.exit(1);
  }
  console.log(`All ${commands.length} CLI commands are listed in the docs.`);
}
