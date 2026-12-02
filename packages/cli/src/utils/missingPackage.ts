import { c } from "../ui/colors.js";

/**
 * True only when `pkg` itself is absent. Node's message for a missing dependency of an
 * installed `pkg` also names `pkg` (in the importer path), so match the quoted specifier.
 */
export function isMissingPackageError(error: unknown, pkg: string): boolean {
  return (
    (error as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND" &&
    error instanceof Error &&
    error.message.includes(`Cannot find package '${pkg}'`)
  );
}

/**
 * True when this CLI runs through `npx hyperframes` or `npm exec hyperframes`. npm marks the
 * child with `npm_command=exec`; older npx points `npm_execpath` at its own script; and the
 * package itself sits in npm's `_npx` cache. A global install never reaches that cache, so
 * telling an npx user to `npm install -g` the missing package changes nothing.
 */
export function isNpxRun(
  env: NodeJS.ProcessEnv = process.env,
  entry: string | undefined = process.argv[1],
): boolean {
  if (env["npm_command"] === "exec") return true;
  const execPath = env["npm_execpath"]?.replaceAll("\\", "/");
  if (execPath && /(^|\/)npx(-cli\.js|\.cmd|\.js)?$/.test(execPath)) return true;
  return entry !== undefined && entry.replaceAll("\\", "/").includes("/_npx/");
}

export function missingPackageMessage(
  pkg: string,
  command: string,
  npx: boolean = isNpxRun(),
): string {
  const head = `${c.error(`${pkg} is not installed.`)} The ${c.accent(command)} command needs it at runtime.\n`;
  if (npx) {
    return (
      head +
      `npx runs the CLI from a temporary cache, which a global install does not reach. Run it with both packages:\n` +
      `  ${c.accent(`npx -p ${pkg} -p hyperframes ${command}`)}\n` +
      `Or install both into this project, then run it from there:\n` +
      `  ${c.accent(`npm install hyperframes ${pkg}`)}\n` +
      `  ${c.accent(`npx ${command}`)}`
    );
  }
  return (
    head +
    `Install it alongside the CLI:\n` +
    `  ${c.accent(`npm install -g ${pkg}`)}\n` +
    `Or, for an opt-in project setup:\n` +
    `  ${c.accent(`npm install ${pkg}`)}`
  );
}
