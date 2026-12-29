// Every CLI command must be listed in "Find your command" in docs/packages/cli.mdx, so a new command
// cannot ship undocumented (media-use and usage did). Commands are read from cli.ts's commandLoaders.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function checkDocsCliCommands(cliSource, docsText) {
  const block = /^const commandLoaders = \{([\s\S]*?)^\};/m.exec(cliSource);
  const commands = [...(block?.[1] ?? "").matchAll(/^ {2}"?([a-z][a-z-]*)"?:/gm)].map(
    (match) => match[1],
  );
  if (commands.length === 0)
    throw new Error("cli.ts no longer declares `const commandLoaders = { ... };`");

  const finder = docsText
    .split(/^## /m)
    .slice(1)
    .find((section) => /^Find your command[ \t]*\r?\n/.test(section));
  if (!finder) throw new Error('Missing "Find your command" section in docs/packages/cli.mdx');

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
    process.exitCode = 1;
  } else {
    console.log(`All ${commands.length} CLI commands are listed in the docs.`);
  }
}
