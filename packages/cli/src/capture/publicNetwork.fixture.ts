import { promises as dns } from "node:dns";
import { renameSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";

const server = process.env.HF_TEST_DNS ?? "";
if (!server) throw new Error("Missing DNS server");
const Resolver = dns.Resolver;
dns.Resolver = class extends Resolver {
  constructor(options?: ConstructorParameters<typeof Resolver>[0]) {
    super(options);
    this.setServers([server]);
  }
};
const requireBuiltin = createRequire(import.meta.url);
const fsPromises = requireBuiltin("node:fs/promises");
const readFile = fsPromises.readFile;
fsPromises.readFile = (path: string, ...rest: unknown[]) =>
  /hosts$/.test(String(path))
    ? Promise.resolve(process.env.HF_TEST_HOSTS ?? "")
    : readFile(path, ...rest);
// HF_TEST_SYSTEM: "stall" for a system lookup that never returns, or the address it answers.
const system = process.env.HF_TEST_SYSTEM ?? "stall";
const childProcess = requireBuiltin("node:child_process");
const execFile = childProcess.execFile;
let lookupPid: number | undefined;
childProcess.execFile = (file: string, _args: string[], ...rest: unknown[]) => {
  const child = execFile(
    file,
    [
      "-e",
      system === "stall" ? "setInterval(() => {}, 1000)" : `process.stdout.write('["${system}"]')`,
    ],
    ...rest,
  );
  lookupPid = child.pid;
  return child;
};
syncBuiltinESMExports();
const exitAfterMs = Number(process.env.HF_TEST_EXIT_AFTER_MS ?? 0);
if (exitAfterMs) {
  setTimeout(() => {
    process.stdout.write(`exit ${lookupPid}\n`);
    process.exit(0);
  }, exitAfterMs);
}
// HF_TEST_TIMES: where this process notes, on its own clock, when it printed and when it exited.
const timesFile = process.env.HF_TEST_TIMES ?? "";
let printedAt: number | undefined;
process.on("exit", () => {
  if (!timesFile) return;
  writeFileSync(`${timesFile}.part`, JSON.stringify({ printedAt, exitedAt: performance.now() }));
  renameSync(`${timesFile}.part`, timesFile);
});
const { resolvePublicAddress } = await import("@hyperframes/engine/public-network");
const outcome = await resolvePublicAddress("assets.capture-fixture.com").catch(
  (error: Error) => error.message,
);
process.stdout.write(`${outcome}\n`);
printedAt = performance.now();
