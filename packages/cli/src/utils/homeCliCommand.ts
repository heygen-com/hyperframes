import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, win32 } from "node:path";
import { foreignWritablePath } from "@hyperframes/core/cache-dir";

type GlobalInstallLocation = { cwd: string } | { reason: string };

const NPM_PROJECT_MARKERS = ["node_modules", "package.json", ".npmrc"];

type PathRules = { dirname: (path: string) => string; join: (...parts: string[]) => string };

function npmProjectFilesAbove(dir: string, path: PathRules): string[] {
  const above: string[] = [];
  for (let at = path.dirname(dir); at !== dir && !above.includes(at); at = path.dirname(at))
    above.push(at);
  return above.flatMap((folder) => NPM_PROJECT_MARKERS.map((name) => path.join(folder, name)));
}

const npmProjectAbove = (dir: string): string | undefined =>
  npmProjectFilesAbove(dir, { dirname, join }).find((path) => existsSync(path));

export function privateHomeFolder(purpose = "npm"): GlobalInstallLocation {
  const unavailable = { reason: `${purpose} needs an accessible, absolute home directory.` };
  try {
    const home = homedir();
    if (!isAbsolute(home)) return unavailable;
    const stat = statSync(home);
    if (!stat.isDirectory()) return unavailable;
    if (process.geteuid) {
      if (stat.uid !== process.geteuid()) {
        return {
          reason:
            "The home directory belongs to a different user. Run as the home owner, or use the effective user's own home directory.",
        };
      }
      if ((stat.mode & 0o022) !== 0) {
        return { reason: "The home directory allows writes by the group or other users." };
      }
      const foreign = foreignWritablePath(home, home);
      if (foreign)
        return {
          reason: `${foreign}, above the home directory, can be changed by another user account.`,
        };
    } else {
      const planted = npmProjectAbove(home);
      if (planted)
        return {
          reason: `${planted}, above the home directory, would be loaded by npm. Remove it, then try again.`,
        };
    }
    accessSync(home, constants.X_OK);
    return { cwd: home };
  } catch {
    return unavailable;
  }
}

export function globalInstallLocation(): GlobalInstallLocation {
  // Package scripts inherit project configuration and executable search paths from their manager.
  if (process.env["npm_lifecycle_event"]) {
    return {
      reason: "Run the global CLI update directly from your shell, outside the package script.",
    };
  }
  return privateHomeFolder("The CLI update");
}

const powershellLiteral = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** Manual update commands are often copied from a project terminal. Start npm in the home folder. */
export function homeCliCommand(
  release: string,
  action: "" | "update" = "",
  platform = process.platform,
  home = homedir(),
): string {
  const args = `hyperframes@${release}${action ? " " + action : ""}`;
  if (platform === "win32") {
    const markers = npmProjectFilesAbove(home, win32).map(powershellLiteral).join(",");
    const refuse = `if (Get-Item -Force -ErrorAction Ignore -LiteralPath ${markers}) { throw 'Remove the node_modules, package.json or .npmrc above your home folder first.' }; `;
    return `powershell.exe -NoProfile -Command "Set-Location ~ -ErrorAction Stop; ${markers ? refuse : ""}npx.cmd ${args}"`;
  }
  return `(cd ~ && npx ${args})`;
}
