/**
 * Silent, lazy auto-update — Claude-Code-style.
 *
 * Flow across two runs of `hyperframes`:
 *
 *   Run N     → check registry, see latest > current, spawn detached
 *               installer child, write `pendingUpdate` marker. Exit normally
 *               without waiting. User's command is unaffected.
 *   (between) → detached child runs the installer, writes the outcome to
 *               `completedUpdate`, clears `pendingUpdate`.
 *   Run N+1   → detect `completedUpdate`, print one short line, clear the
 *               marker. The user is now on the new version.
 *
 * Guardrails:
 *   - Never auto-update across major versions (or minor versions while in
 *     0.x). The user opts in explicitly via `hyperframes upgrade`.
 *   - Skip on CI, unattended runs (agents, no TTY), dev mode, Homebrew, unknown installer, ephemeral exec (npx),
 *     or when `HYPERFRAMES_NO_AUTO_INSTALL` / `HYPERFRAMES_NO_UPDATE_CHECK`
 *     is set.
 *   - If a previous install is still in flight (less than 10 min old), don't
 *     re-launch.
 *   - Installer output is redirected to `~/.hyperframes/auto-update.log` for
 *     postmortem; the user's terminal stays clean.
 */

import { terminalText } from "@hyperframes/core/terminal-text";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, openSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { InstallerOptions } from "../autoInstall.js";
import { globalInstallLocation } from "./homeCliCommand.js";
import { compareVersions } from "compare-versions";
import { readConfig, writeConfig } from "../telemetry/config.js";
import { isUnattended } from "./attendedTerminal.js";
import { updateCheckDisabled } from "./updateCheck.js";
import { RUNNING_STALE_MS, registeredAsRunning, runningDir } from "./runningCli.js";
import {
  detectInstaller,
  installInvocation,
  type InstallInvocation,
} from "./installerDetection.js";
import { hyperframesConfigDir, seededConfigFile } from "./configDir.js";

const configDir = () => hyperframesConfigDir();
const logFile = () => hyperframesConfigDir("auto-update.log");
/** An install that hasn't finished after this many ms is considered stuck. */
const PENDING_TIMEOUT_MS = 10 * 60 * 1000;
/** A waiting installer gives up after this long; the next run schedules it again. */
const INSTALL_MAX_WAIT_MS = 60 * 60 * 1000;
const INSTALL_POLL_MS = 2_000;

function isAutoInstallDisabled(): boolean {
  return (
    updateCheckDisabled() || process.env["HYPERFRAMES_NO_AUTO_INSTALL"] === "1" || isUnattended()
  );
}

/** `0.<minor>` before 1.0 (a 0.x minor may break), `<major>` after; null when unparsable. */
function breakingLine(version: string): string | null {
  const match = /^(\d+)\.(\d+)\./.exec(version);
  if (!match) return null;
  return match[1] === "0" ? `0.${match[2]}` : String(match[1]);
}

/**
 * Quietly log a diagnostic line to `auto-update.log`. Never throws — a bad
 * file write must not take down the CLI.
 */
function log(line: string): void {
  try {
    mkdirSync(configDir(), { recursive: true, mode: 0o700 });
    appendFileSync(logFile(), `${new Date().toISOString()} ${line}\n`, { mode: 0o600 });
  } catch {
    /* best-effort */
  }
}

/** How the detached installer is started: the shipped file beside this code, given its options as JSON. */
export const installerArgs = (options: InstallerOptions): string[] => [
  join(dirname(fileURLToPath(import.meta.url)), "autoInstall.js"),
  JSON.stringify(options),
];

/**
 * Spawn a detached child to run the install command. Stdout/stderr land in
 * the log file; the child is `unref()`d so the parent exits immediately
 * regardless of install duration.
 *
 * The child (src/autoInstall.ts) writes `completedUpdate` to the config when
 * it finishes.
 */
function launchDetachedInstall(
  invocation: InstallInvocation,
  displayCommand: string,
  version: string,
  cwd: string,
): void {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const configFile = seededConfigFile("config.json");

  const args = installerArgs({
    cwd,
    configFile: resolve(configFile),
    version,
    bin: invocation.bin,
    args: invocation.args,
    runningDir: resolve(runningDir()),
    pollMs: INSTALL_POLL_MS,
    maxWaitMs: INSTALL_MAX_WAIT_MS,
    staleMs: RUNNING_STALE_MS,
  });

  const out = openSync(logFile(), "a", 0o600);
  const child = spawn(process.execPath, args, {
    cwd,
    detached: true,
    stdio: ["ignore", out, out],
    windowsHide: true,
    env: { ...process.env, HYPERFRAMES_NO_UPDATE_CHECK: "1", HYPERFRAMES_NO_AUTO_INSTALL: "1" },
  });
  if (child.pid === undefined) {
    // A vanished cwd makes spawn return without a pid and emit its error on the next tick.
    child.once("error", (err) => log(`[error] ${err.message}`));
    throw new Error("Detached installer did not start");
  }
  child.unref();
  log(`[launch] pid=${child.pid} cmd=${displayCommand} version=${version}`);
}

function isSilentUpgrade(latestVersion: string, currentVersion: string): boolean {
  if (!latestVersion || !currentVersion) return false;

  let cmp: number;
  try {
    cmp = compareVersions(latestVersion, currentVersion);
  } catch {
    return false;
  }
  if (cmp <= 0) return false;

  // Major-version jumps (minor jumps while in 0.x) carry breaking-change risk.
  // Don't silent-install; the existing `printUpdateNotice` banner nudges the
  // user to run `hyperframes upgrade` explicitly.
  const latestLine = breakingLine(latestVersion);
  const currentLine = breakingLine(currentVersion);
  if (latestLine !== null && currentLine !== null && latestLine !== currentLine) {
    log(`[skip] major-bump ${currentVersion} -> ${latestVersion}`);
    return false;
  }
  return true;
}

/** The install to run unattended, or null when this installer cannot be held to `version`. */
function backgroundInstaller(
  version: string,
): { installCommand: string; invocation: InstallInvocation } | null {
  const installer = detectInstaller();
  if (installer.kind === "skip" || installer.kind === "brew") {
    const brew = `brew upgrade installs the tap's formula, not ${version}; notice only`;
    log(`[skip] ${installer.kind === "brew" ? brew : installer.reason}`);
    return null;
  }
  const installCommand = installer.installCommand(version);
  const invocation = installInvocation(installer.kind, version);
  return installCommand && invocation ? { installCommand, invocation } : null;
}

/**
 * If a new version is available and policy allows, kick off a detached
 * installer. Returns whether an install was spawned (for tests).
 */
export function scheduleBackgroundInstall(latestVersion: string, currentVersion: string): boolean {
  if (isAutoInstallDisabled()) return false;
  if (!isSilentUpgrade(latestVersion, currentVersion)) return false;
  const installer = backgroundInstaller(latestVersion);
  if (!installer) return false;
  const location = globalInstallLocation();
  if ("reason" in location) {
    // The rejected home may be shared or belong to another user, so avoid opening a log in it.
    process.stderr.write(`  Skipping CLI auto-update: ${location.reason}\n`);
    return false;
  }
  if (!registeredAsRunning()) {
    log(
      `[skip] ${latestVersion}: this CLI is not on record as running, so an install could replace it mid-run`,
    );
    return false;
  }

  const { installCommand, invocation } = installer;

  const config = readConfig();

  // Don't re-launch if a previous install is still fresh. Treat anything
  // over PENDING_TIMEOUT_MS as stuck and let the next run supersede it.
  if (config.pendingUpdate) {
    const startedAt = Date.parse(config.pendingUpdate.startedAt);
    const age = Number.isFinite(startedAt) ? Date.now() - startedAt : Number.POSITIVE_INFINITY;
    if (age < PENDING_TIMEOUT_MS && config.pendingUpdate.version === latestVersion) {
      return false;
    }
  }

  // Skip if the previous completed outcome is already for this version and
  // hasn't been surfaced yet — that run already did the work.
  if (config.completedUpdate && config.completedUpdate.version === latestVersion) {
    return false;
  }

  config.pendingUpdate = {
    version: latestVersion,
    command: installCommand,
    startedAt: new Date().toISOString(),
  };
  if (!writeConfig(config)) return false;

  try {
    launchDetachedInstall(invocation, installCommand, latestVersion, location.cwd);
    return true;
  } catch (err) {
    log(`[error] spawn failed: ${String(err)}`);
    const rollback = readConfig();
    delete rollback.pendingUpdate;
    writeConfig(rollback);
    return false;
  }
}

/**
 * If a previous run finished auto-installing, surface the outcome once.
 * Successful installs are cleared immediately; failed installs stay marked so
 * the scheduler can avoid retrying the same version on every invocation.
 */
export function reportCompletedUpdate(): void {
  if (process.env["HYPERFRAMES_NO_UPDATE_CHECK"] === "1") return;

  const config = readConfig();
  const done = config.completedUpdate;
  if (!done) return;

  if (done.ok) {
    delete config.completedUpdate;
    writeConfig(config);
  } else if (!done.reported) {
    config.completedUpdate = { ...done, reported: true };
    writeConfig(config);
  } else {
    return;
  }

  if (!process.stderr.isTTY) return;

  if (done.ok) {
    process.stderr.write(
      `  hyperframes auto-updated to v${terminalText(String(done.version))}\n\n`,
    );
  } else if (!done.reported) {
    // Failed installs are surfaced once too — the user should know why the
    // auto-update didn't take.
    process.stderr.write(
      `  hyperframes auto-update to v${terminalText(String(done.version))} failed. Run \`hyperframes upgrade\` to retry.\n\n`,
    );
  }
}
