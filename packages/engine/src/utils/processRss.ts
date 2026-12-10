import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { findTrustedExecutable } from "@hyperframes/parsers/ff-binaries";

export interface ProcessRssSample {
  pid: number;
  rssMb: number;
}

export type ExecFileLike = (file: string, args: readonly string[]) => Promise<{ stdout: string }>;
export type ReadFileLike = (path: string) => Promise<string>;

const KB_PER_MB = 1024;
const WINDOWS_TASKLIST_CACHE_TTL_MS = 500;

const defaultReadFile: ReadFileLike = (path) => readFile(path, "utf8");
const trustedBinaryCache = new Map<string, string | null>();
let windowsTasklistCache: { expiresAt: number; pending: Promise<string> } | null = null;

/** Test-only: clear the coalesced Windows tasklist snapshot cache. */
export function _resetWindowsTasklistCacheForTests(): void {
  windowsTasklistCache = null;
}

function defaultExec(): ExecFileLike {
  // promisify lazily so vitest module mocks of child_process still take effect
  // (same reason psnr.ts does this).
  const execFileP = promisify(execFile);
  return async (file, args) => {
    const cacheKey = `${process.env.PATH ?? ""}\0${file}`;
    let binary = trustedBinaryCache.get(cacheKey);
    if (binary === undefined) {
      binary = findTrustedExecutable(file) ?? null;
      trustedBinaryCache.set(cacheKey, binary);
    }
    if (!binary) throw new Error(`${file} is not in a trusted PATH folder`);
    const { stdout } = await execFileP(binary, [...args], { windowsHide: true, timeout: 5_000 });
    return { stdout: String(stdout) };
  };
}

function readWindowsTasklistCoalesced(exec: ExecFileLike): Promise<string> {
  const now = Date.now();
  if (windowsTasklistCache && now < windowsTasklistCache.expiresAt) {
    return windowsTasklistCache.pending;
  }
  const pending = exec("tasklist", ["/FO", "CSV", "/NH"])
    .then((res) => res.stdout)
    .catch((err: unknown) => {
      windowsTasklistCache = null;
      throw err;
    });
  windowsTasklistCache = { expiresAt: now + WINDOWS_TASKLIST_CACHE_TTL_MS, pending };
  return pending;
}

/** `ps -o pid=,rss=` output: one "<pid> <rss-kb>" pair per line. */
export function parsePsRss(stdout: string): ProcessRssSample[] {
  const samples: ProcessRssSample[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const rssKb = Number(match[2]);
    if (!Number.isFinite(pid) || !Number.isFinite(rssKb)) continue;
    samples.push({ pid, rssMb: Math.round(rssKb / KB_PER_MB) });
  }
  return samples;
}

/** `tasklist /FO CSV /NH` lines filtered to `pids`: `"image","pid","session","sess#","12,345 K"`. */
export function parseTasklistCsvForPids(
  pids: ReadonlySet<number>,
  stdout: string,
): ProcessRssSample[] {
  if (pids.size === 0) return [];
  const samples: ProcessRssSample[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('"')) continue;
    const cells = line.split('","').map((c) => c.replace(/^"|"$/g, ""));
    const pid = Number(cells[1]);
    const memCell = cells[4];
    if (!Number.isInteger(pid) || !pids.has(pid) || typeof memCell !== "string") continue;
    const kb = Number(memCell.replace(/[^0-9]/g, ""));
    if (!Number.isFinite(kb) || kb <= 0) continue;
    samples.push({ pid, rssMb: Math.round(kb / KB_PER_MB) });
  }
  return samples;
}

/** `tasklist /FO CSV /NH /FI "PID eq N"`: `"image","pid","session","sess#","12,345 K"`. */
export function parseTasklistCsv(pid: number, stdout: string): ProcessRssSample[] {
  return parseTasklistCsvForPids(new Set([pid]), stdout);
}

/** `/proc/<pid>/status` line `VmRSS:\t  12345 kB`; absent for a zombie. */
export function parseProcStatusRss(pid: number, status: string): ProcessRssSample[] {
  const match = /^VmRSS:\s*(\d+)\s*kB/m.exec(status);
  if (!match) return [];
  const kb = Number(match[1]);
  if (!Number.isFinite(kb) || kb <= 0) return [];
  return [{ pid, rssMb: Math.round(kb / KB_PER_MB) }];
}

/**
 * Resident set size per pid, in MiB. Zero dependencies: `/proc/<pid>/status`
 * on Linux (the render images are `node:*-slim` and ship no `ps`; same
 * precedent as the CLI's orphanCleanup / processTree), `ps` on other POSIX
 * (one call for all pids), `tasklist` on Windows (one call for all pids,
 * coalesced across concurrent callers). Never rejects; a pid that exited
 * between discovery and sampling is simply absent.
 */
export async function sampleProcessRss(
  pids: readonly number[],
  exec?: ExecFileLike,
  platform: NodeJS.Platform = process.platform,
  readStatus: ReadFileLike = defaultReadFile,
): Promise<ProcessRssSample[]> {
  const unique = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  if (unique.length === 0) return [];
  if (platform === "linux") {
    // Per-pid catch: one exited pid must not erase the others' samples.
    const perPid = await Promise.all(
      unique.map(async (pid) => {
        try {
          return parseProcStatusRss(pid, await readStatus(`/proc/${pid}/status`));
        } catch {
          return [];
        }
      }),
    );
    return perPid.flat();
  }
  try {
    if (platform === "win32") {
      const stdout = exec
        ? (await exec("tasklist", ["/FO", "CSV", "/NH"])).stdout
        : await readWindowsTasklistCoalesced(defaultExec());
      return parseTasklistCsvForPids(new Set(unique), stdout);
    }
    const execFn = exec ?? defaultExec();
    const { stdout } = await execFn("ps", ["-o", "pid=,rss=", "-p", unique.join(",")]);
    return parsePsRss(stdout);
  } catch {
    return [];
  }
}
