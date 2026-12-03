// A bare name would be looked up from the working directory, where a copy in the project comes first, so the CLI the
// steps bundle starts is always an absolute path outside the project and work folders.
import { realpathSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { findTrustedExecutable } from "@hyperframes/parsers/ff-binaries";
import { isWithinProjectRoot } from "@hyperframes/parsers/asset-resolution";

export class ChildCliError extends Error {}

const real = (path: string): string => {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
};

const isBareName = (name: string): boolean => basename(name) === name && !/[\\/]/.test(name);

export function childCli(named: string | undefined, projectFolders: string[]): [string, string[]] {
  const name = named || "hyperframes";
  let file: string;
  if (isBareName(name)) {
    const found = findTrustedExecutable(name);
    if (!found)
      throw new ChildCliError(
        `no ${name} program is in a trusted PATH folder; set HF_AUTO_CLI to the HyperFrames CLI's absolute path`,
      );
    file = found;
  } else if (isAbsolute(name)) {
    file = name;
  } else {
    throw new ChildCliError(
      `HF_AUTO_CLI is ${name}: give the HyperFrames CLI's absolute path, or a program name found on PATH`,
    );
  }
  const at = real(file);
  for (const folder of projectFolders)
    if (isWithinProjectRoot(real(folder), at) || isWithinProjectRoot(resolve(folder), file))
      throw new ChildCliError(
        `${file} is inside ${folder}, which came with the project; set HF_AUTO_CLI to a HyperFrames CLI installed outside it`,
      );
  if (/\.(cmd|bat)$/i.test(at))
    throw new ChildCliError(
      `${file} is a .cmd shim, which Node does not start without a shell; set HF_AUTO_CLI to the CLI's dist/cli.js`,
    );
  return /\.[cm]?js$/i.test(at) ? [process.execPath, [at]] : [file, []];
}
