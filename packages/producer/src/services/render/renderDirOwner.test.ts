import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TRANSACTION_BACKUP,
  createOwnedRenderDir,
  createRenderWorkDir,
  listAbandonedRenderDirs,
} from "./renderDirOwner.js";

const JOB = "0f8c2b1e-5d3a-4c7b-9e21-6a4f0d8b3c19";

describe("createRenderWorkDir", () => {
  let parent: string;
  let self: { pid: number; host: string; boot?: string; pidns?: string };
  let dead: typeof self;
  const plant = (name: string, owner?: object): string => {
    mkdirSync(join(parent, name), { mode: 0o700 });
    writeFileSync(join(parent, name, "frame_000001.jpg"), "x");
    if (owner) writeFileSync(join(parent, name, "owner.json"), JSON.stringify(owner));
    return name;
  };

  beforeEach(() => {
    parent = mkdtempSync(join(tmpdir(), "hf-render-dir-owner-"));
    // This process's own stamp, so planted owners differ from it only where a case says so.
    const own = createOwnedRenderDir(join(parent, "self-"));
    self = JSON.parse(readFileSync(join(own, "owner.json"), "utf-8"));
    rmSync(own, { recursive: true });
    dead = { ...self, pid: spawnSync(process.execPath, ["-e", ""]).pid! };
  });
  afterEach(() => rmSync(parent, { recursive: true, force: true }));

  it("reclaims only render temp dirs whose owner on this host has exited", () => {
    plant(`work-${JOB}-aB3dE9`, dead);
    plant(".out.hf-transaction-Zx81Qa", dead);
    plant("hf-render-Qw12Er", dead);
    const kept = [
      basename(createOwnedRenderDir(join(parent, `work-${JOB}-`))),
      plant(`work-${JOB}-Cc0000`, { ...dead, host: `${self.host}-container` }),
      plant(`work-${JOB}-Nn0000`, { ...dead, pidns: "pid:[1]" }),
      plant(`work-${JOB}-Bb0000`, { ...dead, boot: "another-boot-or-machine" }),
      plant(`work-${JOB}-Dd0000`, { ...self, pid: 1 }),
      plant(`work-${JOB}-Ee0000`),
      plant(`work-${JOB}-Ff0000`, { ...dead, pid: String(dead.pid) }),
      plant("work-in-progress", dead),
      plant("keep", dead),
    ];

    const created = basename(createRenderWorkDir(join(parent, `work-${JOB}-`), parent));

    expect(readdirSync(parent).sort()).toEqual([...kept, created].sort());
  });

  it("keeps a dead render's staging dir that still holds the previous output", () => {
    const staging = plant(".out.hf-transaction-Gg0000", dead);
    writeFileSync(join(parent, staging, TRANSACTION_BACKUP), "previous render");

    createRenderWorkDir(join(parent, `work-${JOB}-`), parent);

    expect(readdirSync(parent)).toContain(staging);
  });

  it.skipIf(process.platform === "win32")(
    "keeps the relative output link after an interrupted swap",
    () => {
      const staging = plant(".out.hf-transaction-Gg0000", dead);
      const output = join(parent, "out");
      const backup = join(parent, staging, TRANSACTION_BACKUP);
      mkdirSync(join(parent, "original"));
      symlinkSync("original", output, "dir");
      renameSync(output, backup);
      createRenderWorkDir(join(parent, `work-${JOB}-`), parent);
      expect(readlinkSync(backup)).toBe("original");
      expect(listAbandonedRenderDirs(parent)).not.toContain(join(parent, staging));
    },
  );

  it("creates a missing temp parent before reserving the render work dir", () => {
    const missingTemp = join(parent, "absent-temp", "nested");
    const created = createRenderWorkDir(join(missingTemp, "hf-render-"), parent);

    expect(created.startsWith(join(missingTemp, "hf-render-"))).toBe(true);
    expect(readdirSync(created)).toContain("owner.json");
  });

  // fails without the fix: another account's folder in a shared temp folder was read and removed as a dead render's.
  it.skipIf(process.platform === "win32")(
    "leaves a dead render's folder that another account owns or could write",
    () => {
      const writable = plant(`work-${JOB}-Ww0000`, dead);
      chmodSync(join(parent, writable), 0o777);
      expect(listAbandonedRenderDirs(parent)).toEqual([]);
      chmodSync(join(parent, writable), 0o770);
      expect(listAbandonedRenderDirs(parent)).toEqual([]);
      chmodSync(join(parent, writable), 0o700);
      const uid = process.getuid!();
      vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
      try {
        expect(listAbandonedRenderDirs(parent)).toEqual([]);
      } finally {
        vi.restoreAllMocks();
      }
      expect(listAbandonedRenderDirs(parent)).toEqual([join(parent, writable)]);
    },
  );

  // fails without the fix: the owner file was read whole and blocking, so a pipe there stopped the sweep for good (run
  // in a child here, which the deadline kills), and an oversized record was trusted.
  it.skipIf(process.platform === "win32")(
    "reads no pipe, link or oversized file at the owner file's name, and finishes",
    () => {
      const pipe = plant(`work-${JOB}-Pp0000`);
      execFileSync("mkfifo", [join(parent, pipe, "owner.json")]);
      const link = plant(`work-${JOB}-Ll0000`);
      symlinkSync("/dev/zero", join(parent, link, "owner.json"));
      const big = plant(`work-${JOB}-Gg0000`);
      writeFileSync(join(parent, big, "owner.json"), JSON.stringify(dead) + " ".repeat(128 * 1024));
      const script = `import { listAbandonedRenderDirs } from ${JSON.stringify(
        join(import.meta.dirname, "renderDirOwner.ts"),
      )}; console.log(JSON.stringify(listAbandonedRenderDirs(${JSON.stringify(parent)})));`;
      const run = spawnSync(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", script],
        {
          timeout: 20_000,
          encoding: "utf-8",
        },
      );
      expect(run.signal).toBeNull();
      expect(JSON.parse(run.stdout.trim().split("\n").at(-1)!)).toEqual([]);
    },
  );
});
