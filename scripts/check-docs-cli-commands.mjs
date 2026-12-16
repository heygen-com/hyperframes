// Every CLI command must be listed in "Find your command" in docs/packages/cli.mdx, so a new command
// cannot ship undocumented (media-use and usage did). Commands are read from cli.ts's commandLoaders.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function checkDocsCliCommands(cliSource, docsText) {
  const start = cliSource.indexOf("const commandLoaders = {");
  if (start === -1) {
    throw new Error("cli.ts no longer declares `const commandLoaders = { ... };`");
  }
  const end = cliSource.indexOf("\n};", start);
  if (end === -1) {
    throw new Error("cli.ts no longer declares `const commandLoaders = { ... };`");
  }
  const commands = [...cliSource.slice(start, end).matchAll(/^ {2}"?([a-z][a-z-]*)"?:/gm)].map(
    (m) => m[1],
  );
  if (commands.length === 0) {
    throw new Error("cli.ts no longer declares `const commandLoaders = { ... };`");
  }

  const from = docsText.indexOf("## Find your command");
  if (from === -1) {
    throw new Error('docs/packages/cli.mdx is missing "## Find your command"');
  }
  const nextHeading = docsText.indexOf("\n## ", from + 1);
  const finder = nextHeading === -1 ? docsText.slice(from) : docsText.slice(from, nextHeading);
  const missing = commands.filter((command) => !finder.includes(`\`${command}\``));
  return { commands, missing };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const { commands, missing } = checkDocsCliCommands(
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
