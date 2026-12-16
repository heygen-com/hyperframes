import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { startTestDnsServer } from "../utils/dnsTestServer.js";
import { testProcessIsAlive, waitForTestCondition } from "../utils/processTestUtils.js";
import { systemLookupInKillableChild } from "@hyperframes/engine/public-network";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "publicNetwork.fixture.ts");
const EXITS_WITHIN_MS = 2_500;
const RUN_DEADLINE_MS = 20_000;

/** What the fixture printed, how it ended, and how long it lived after printing, on its own clock. */
async function resolveInChild(
  mode: "silent" | "answer",
  system: string,
  ipv4?: string,
  env: Record<string, string> = {},
) {
  const server = await startTestDnsServer(mode, ipv4);
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "hf-lookup-"));
    return await runFixture(join(dir, "times.json"), {
      HF_TEST_DNS: server.address,
      HF_TEST_SYSTEM: system,
      ...env,
    });
  } finally {
    await server.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

async function runFixture(times: string, env: Record<string, string>) {
  const child = spawn(process.execPath, ["--import", "tsx", fixture], {
    env: { ...process.env, HF_TEST_TIMES: times, ...env },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const deadline = setTimeout(() => child.kill("SIGKILL"), RUN_DEADLINE_MS);
  let afterPrint: ReturnType<typeof setTimeout> | undefined;
  try {
    let printed = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      printed += chunk;
      afterPrint ??= setTimeout(() => child.kill("SIGKILL"), 5_000);
    });
    const ended = await new Promise<number | string | null>((resolve) =>
      child.once("close", (code, signal) => resolve(signal ?? code)),
    );
    const stamps = existsSync(times)
      ? (JSON.parse(readFileSync(times, "utf8")) as { printedAt: number; exitedAt: number })
      : null;
    const livedOnMs = stamps ? stamps.exitedAt - stamps.printedAt : Number.POSITIVE_INFINITY;
    return { printed: printed.trim(), ended, livedOnMs };
  } finally {
    clearTimeout(deadline);
    clearTimeout(afterPrint);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

describe.concurrent("publicNetwork process resolution", () => {
  it("gives up when neither DNS nor the system lookup answers, and the process is gone right after", async () => {
    const run = await resolveInChild("silent", "stall");
    expect(run.printed).toBe("DNS timed out");
    expect(run.ended).toBe(0);
    expect(run.livedOnMs).toBeLessThan(EXITS_WITHIN_MS);
  }, 30_000);

  it("falls back to the system answer when DNS gives none", async () => {
    const run = await resolveInChild("silent", "8.8.4.4");
    expect(run.printed).toBe("8.8.4.4");
    expect(run.ended).toBe(0);
    expect(run.livedOnMs).toBeLessThan(EXITS_WITHIN_MS);
  }, 30_000);

  it("uses the DNS answer without asking the system", async () => {
    const run = await resolveInChild("answer", "8.8.4.4", "93.184.216.34");
    expect(run.printed).toBe("93.184.216.34");
    expect(run.ended).toBe(0);
    expect(run.livedOnMs).toBeLessThan(EXITS_WITHIN_MS);
  }, 30_000);

  it("takes the hosts file's answer over the DNS one, as the system lookup does", async () => {
    const hosts = "# local override\n8.8.4.4 assets.capture-fixture.com\n";
    const run = await resolveInChild("answer", "stall", "93.184.216.34", { HF_TEST_HOSTS: hosts });
    expect(run.printed).toBe("8.8.4.4");
  }, 30_000);

  it("refuses a host the hosts file blocks", async () => {
    const hosts = "0.0.0.0 assets.capture-fixture.com\n";
    const run = await resolveInChild("answer", "stall", "93.184.216.34", { HF_TEST_HOSTS: hosts });
    expect(run.printed).toBe("DNS returned a non-public address");
  }, 30_000);

  it("refuses a host when any of its hosts file addresses is not public", async () => {
    const hosts = "8.8.4.4 assets.capture-fixture.com\n0.0.0.0 assets.capture-fixture.com\n";
    const run = await resolveInChild("answer", "stall", "93.184.216.34", { HF_TEST_HOSTS: hosts });
    expect(run.printed).toBe("DNS returned a non-public address");
  }, 30_000);

  it("leaves no system lookup running when the CLI exits mid-lookup", async () => {
    const run = await resolveInChild("silent", "stall", undefined, {
      HF_TEST_EXIT_AFTER_MS: "6000",
    });
    const pid = Number(/^exit (\d+)$/m.exec(run.printed)?.[1]);
    try {
      expect(pid).toBeGreaterThan(0);
      await waitForTestCondition(() => !testProcessIsAlive(pid), 5_000);
    } finally {
      if (pid > 0 && testProcessIsAlive(pid)) process.kill(pid, "SIGKILL");
    }
  }, 30_000);

  it("runs the real system lookup in its child", async () => {
    await expect(systemLookupInKillableChild("localhost", 10_000)).resolves.toContain("127.0.0.1");
  }, 30_000);
});
