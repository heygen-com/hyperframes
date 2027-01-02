import { afterEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { mirrorGlobalSkills, skillInstallFolders, snapshotSkills } from "./skillsMirror.js";
import * as copy from "./copyDir.js";
import * as ids from "@hyperframes/core/file-id";
import * as atomic from "@hyperframes/core/atomic-file";
import * as records from "./fsSteps.js";
import { AGENT_GLOBAL_DIRS } from "./agentDirs.generated.js";

vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return { ...fs, renameSync: vi.fn(fs.renameSync), rmSync: vi.fn(fs.rmSync) };
});

const tmpDirs: string[] = [];

// Resolve agent dirs under the isolated HOME with default (unset) env, so the
// dev machine's real XDG_CONFIG_HOME / CODEX_HOME never leak into the test.
const ENV: NodeJS.ProcessEnv = {};

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "mirror-home-"));
  tmpDirs.push(home);
  return home;
}

/** Seed real skill bundles under ~/.claude/skills (the canonical global store). */
function seedStore(home: string, skills: string[]): void {
  for (const name of skills) {
    const dir = join(home, ".claude", "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `# ${name}\n`, "utf8");
  }
}

/** Seed skill bundles in the universal ~/.agents/skills store. */
function seedUniversal(home: string, skills: string[]): void {
  for (const name of skills) {
    const dir = join(home, ".agents", "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `# ${name}\n`, "utf8");
  }
}

/** Pretend an agent is installed by creating its marker dir. */
function installMarker(home: string, marker: string): void {
  mkdirSync(join(home, ...marker.split("/")), { recursive: true });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("mirrorGlobalSkills", () => {
  it("moves the editor link from the shared store to the newly installed store", async () => {
    const home = makeHome();
    const options = { home, skills: ["slideshow"], env: ENV, platform: "linux" as const };
    seedUniversal(home, options.skills);
    installMarker(home, ".cursor");
    await mirrorGlobalSkills(options);
    const link = join(home, ".cursor", "skills", "slideshow");
    expect(realpathSync(link)).toBe(realpathSync(join(home, ".agents", "skills", "slideshow")));
    seedStore(home, options.skills);

    expect((await mirrorGlobalSkills(options)).skipped).toEqual([]);
    expect(realpathSync(link)).toBe(realpathSync(join(home, ".claude", "skills", "slideshow")));
  });

  it("repairs the old relative link under a redirected skills folder", async () => {
    const home = makeHome();
    const elsewhere = join(makeHome(), "editor", "skills");
    mkdirSync(elsewhere, { recursive: true });
    seedStore(home, ["slideshow"]);
    installMarker(home, ".cursor");
    symlinkSync(elsewhere, join(home, ".cursor", "skills"), "junction");
    const link = join(elsewhere, "slideshow");
    symlinkSync(join("..", "..", ".claude", "skills", "slideshow"), link);
    expect(existsSync(link)).toBe(false);
    await mirrorGlobalSkills({ home, skills: ["slideshow"], env: ENV, platform: "linux" });
    expect(realpathSync(link)).toBe(realpathSync(join(home, ".claude", "skills", "slideshow")));
  });

  it("refreshes an untouched Windows copy after a missed update and preserves a local edit", async () => {
    const home = makeHome();
    const options = { home, skills: ["slideshow"], env: ENV, platform: "win32" as const };
    seedStore(home, options.skills);
    installMarker(home, ".cursor");
    installMarker(home, ".codeium/windsurf");
    await mirrorGlobalSkills(options);
    expect(
      readFileSync(join(home, ".cursor", "skills", ".hyperframes-slideshow.sha256"), "utf8"),
    ).toMatch(/^hyperframes-copy-v1 /);
    const store = join(home, ".claude", "skills");
    const source = join(store, "slideshow", "SKILL.md");
    const edited = join(home, ".codeium", "windsurf", "skills", "slideshow", "SKILL.md");
    writeFileSync(edited, "My notes");
    writeFileSync(source, "Second");
    const previous = snapshotSkills(store, options.skills);
    writeFileSync(source, "Third");
    const result = await mirrorGlobalSkills({ ...options, previous });
    expect(readFileSync(join(home, ".cursor", "skills", "slideshow", "SKILL.md"), "utf8")).toBe(
      "Third",
    );
    expect(readFileSync(edited, "utf8")).toBe("My notes");
    expect(result.skipped).toEqual([
      expect.objectContaining({ agent: "windsurf", reason: "local_copy" }),
    ]);
  });

  it.each(["stale", "incomplete", "empty"] as const)(
    "refreshes a clean Windows copy after a missed update (%s record)",
    async (state) => {
      const home = makeHome();
      const options = { home, skills: ["slideshow"], env: ENV, platform: "win32" as const };
      seedStore(home, options.skills);
      installMarker(home, ".cursor");
      await mirrorGlobalSkills(options);
      const store = join(home, ".claude", "skills");
      const source = join(store, "slideshow", "SKILL.md");
      const folder = join(home, ".cursor", "skills");
      const file = join(folder, "slideshow", "SKILL.md");
      const record = join(folder, ".hyperframes-slideshow.sha256");
      // An older installer updated both copies without writing a new record.
      writeFileSync(source, "Second");
      writeFileSync(file, "Second");
      if (state === "empty") writeFileSync(record, "");
      if (state === "incomplete") writeFileSync(record, "hyperframes-copy-v1 abc");
      const previous = snapshotSkills(store, options.skills);
      writeFileSync(source, "Third");
      await mirrorGlobalSkills({ ...options, previous });
      expect(readFileSync(file, "utf8")).toBe("Third");

      writeFileSync(source, "Fourth");
      const skipped = snapshotSkills(store, options.skills);
      writeFileSync(source, "Fifth");
      await mirrorGlobalSkills({ ...options, previous: skipped });
      expect(readFileSync(file, "utf8")).toBe("Fifth");
    },
  );

  it("recovers after a failed record write and a store-only update", async () => {
    const home = makeHome();
    const options = { home, skills: ["slideshow"], env: ENV, platform: "win32" as const };
    seedStore(home, options.skills);
    installMarker(home, ".cursor");
    await mirrorGlobalSkills(options);
    const store = join(home, ".claude", "skills");
    const source = join(store, "slideshow", "SKILL.md");
    const file = join(home, ".cursor", "skills", "slideshow", "SKILL.md");
    const original = readFileSync(file, "utf8");
    const before = snapshotSkills(store, options.skills);
    writeFileSync(source, "Second");
    const failure = vi.spyOn(atomic, "replaceFileAtomically").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await mirrorGlobalSkills({ ...options, previous: before });
    expect(failure).toHaveBeenCalledOnce();
    const afterFailure = readFileSync(file, "utf8");
    writeFileSync(source, "Third");
    const previous = snapshotSkills(store, options.skills);
    writeFileSync(source, "Fourth");
    await mirrorGlobalSkills({ ...options, previous });
    expect(readFileSync(file, "utf8")).toBe("Fourth");
    expect(afterFailure).toBe(original);

    writeFileSync(file, original);
    writeFileSync(source, "Fifth");
    await mirrorGlobalSkills(options);
    expect(readFileSync(file, "utf8")).toBe(original);
  });

  it("leaves someone else's file at the Windows copy lock path alone", async () => {
    const home = makeHome();
    const options = { home, skills: ["slideshow"], env: ENV, platform: "win32" as const };
    seedStore(home, options.skills);
    installMarker(home, ".cursor");
    const folder = join(home, ".cursor", "skills");
    mkdirSync(folder, { recursive: true });
    const path = join(folder, ".hyperframes-slideshow.sha256.lock");
    const notes = JSON.stringify({ notes: "personal" });
    writeFileSync(path, notes);
    await mirrorGlobalSkills(options);
    expect(readFileSync(path, "utf8")).toBe(notes);
  });

  it.each(["dead breaker", "reused pid"])("updates after a %s", async (which) => {
    const home = makeHome();
    const options = { home, skills: ["slideshow"], env: ENV, platform: "win32" as const };
    seedStore(home, options.skills);
    installMarker(home, ".cursor");
    await mirrorGlobalSkills(options);
    const store = join(home, ".claude", "skills");
    const source = join(store, "slideshow", "SKILL.md");
    const folder = join(home, ".cursor", "skills");
    const target = join(folder, "slideshow", "SKILL.md");
    const lock = join(folder, ".hyperframes-slideshow.sha256.lock");
    const stale = JSON.stringify({
      pid: which === "dead breaker" ? 2147483647 : process.pid,
      command: "skills",
      startedAt: 1,
    });
    writeFileSync(lock, stale);
    const owner = join(folder, ".hyperframes-skill-mirror", "owner.pid");
    if (which === "dead breaker") {
      writeFileSync(lock + ".break", stale);
      writeFileSync(owner, "2147483646");
      writeFileSync(owner + ".evict", "2147483645");
    } else {
      writeFileSync(owner, String(process.pid));
      const stamp =
        process.platform === "win32" ? "1000000000000 answers" : "Thu Jan  1 00:00:00 1970";
      writeFileSync(
        owner + ".start",
        process.pid + (process.platform === "win32" ? " created" : "") + "\n" + stamp,
      );
    }
    for (const next of ["Second", "Third", "Fourth"]) {
      const previous = snapshotSkills(store, options.skills);
      writeFileSync(source, next);
      const result = await mirrorGlobalSkills({ ...options, previous });
      expect(result.skipped).toEqual([]);
      expect(readFileSync(target, "utf8")).toBe(next);
    }
  });

  it("returns busy without calling a live installer a local edit", async () => {
    const home = makeHome();
    const options = { home, skills: ["slideshow"], env: ENV, platform: "win32" as const };
    seedStore(home, options.skills);
    installMarker(home, ".cursor");
    await mirrorGlobalSkills(options);
    const source = join(home, ".claude", "skills", "slideshow", "SKILL.md");
    const target = join(home, ".cursor", "skills", "slideshow", "SKILL.md");
    writeFileSync(source, "Updated");
    const { takeHistoryOwnership } = await import("@hyperframes/studio-server/history");
    const release = await takeHistoryOwnership(
      join(dirname(dirname(target)), ".hyperframes-skill-mirror"),
      0,
    );
    try {
      expect(await mirrorGlobalSkills(options)).toMatchObject({
        skipped: [{ agent: "cursor", reason: "busy" }],
        mirrored: [],
      });
      expect(readFileSync(target, "utf8")).toBe("# slideshow\n");
    } finally {
      await release();
    }
    await mirrorGlobalSkills(options);
    expect(readFileSync(target, "utf8")).toBe("Updated");
  });

  it("preserves an unrelated folder at the editor lock name", async () => {
    const home = makeHome();
    const options = { home, skills: ["slideshow"], env: ENV, platform: "win32" as const };
    seedStore(home, options.skills);
    const lock = join(home, ".cursor", "skills", ".hyperframes-skill-mirror");
    mkdirSync(lock, { recursive: true });
    const notes = join(lock, "owner.pid.start");
    writeFileSync(notes, "personal notes");
    installMarker(home, ".codeium/windsurf");
    const result = await mirrorGlobalSkills(options);
    expect(readFileSync(notes, "utf8")).toBe("personal notes");
    expect(result.mirrored.map((item) => item.agent)).toContain("windsurf");
  });

  it("coordinates two homes writing the same editor folder", async () => {
    const homes = [makeHome(), makeHome()] as const;
    const env = { XDG_CONFIG_HOME: makeHome() };
    const opts = { env, skills: ["slideshow"], platform: "win32" as const };
    for (const home of homes) seedStore(home, opts.skills);
    installMarker(env.XDG_CONFIG_HOME, "goose");
    const owner = await import("@hyperframes/studio-server/history");
    const acquired = vi.spyOn(owner, "takeHistoryOwnership");
    await mirrorGlobalSkills({ ...opts, home: homes[0] });
    const [folder] = acquired.mock.calls[0]!;
    const release = await owner.takeHistoryOwnership(folder, 0);
    const target = join(env.XDG_CONFIG_HOME, "goose", "skills", "slideshow", "SKILL.md");
    writeFileSync(join(homes[1]!, ".claude", "skills", "slideshow", "SKILL.md"), "Other");
    try {
      await mirrorGlobalSkills({ ...opts, home: homes[1] });
      expect(readFileSync(target, "utf8")).toBe("# slideshow\n");
    } finally {
      await release();
    }
  });

  it("never gives a competing Windows copy the other installer's digest", async () => {
    const home = makeHome();
    const options = { home, skills: ["slideshow"], env: ENV, platform: "win32" as const };
    seedStore(home, options.skills);
    installMarker(home, ".cursor");
    await mirrorGlobalSkills(options);
    const store = join(home, ".claude", "skills");
    const source = join(store, "slideshow", "SKILL.md");
    const target = join(home, ".cursor", "skills", "slideshow", "SKILL.md");
    const previous = snapshotSkills(store, options.skills);
    writeFileSync(source, "Second");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    let competing: Promise<unknown> | undefined;
    const compete = vi.fn(() => {
      writeFileSync(source, "Third");
      competing = mirrorGlobalSkills(options);
    });
    await vi.mocked(renameSync).withImplementation(
      (from, to) => {
        fs.renameSync(from, to);
        if (from === dirname(target)) compete();
      },
      async () => {
        await mirrorGlobalSkills({ ...options, previous });
      },
    );
    expect(compete).toHaveBeenCalledOnce();
    await competing;
    const installed = readFileSync(target, "utf8");
    expect(["Second", "Third"]).toContain(installed);
    const edited = installed === "Second" ? "Third" : "Second";
    writeFileSync(target, edited);
    writeFileSync(source, "Fourth");
    await mirrorGlobalSkills(options);
    expect(readFileSync(target, "utf8")).toBe(edited);
  });

  it("can retry after a stop before moving the old Windows copy", async () => {
    vi.spyOn(ids, "fileId").mockReturnValue(null);
    const home = makeHome();
    const options = { home, skills: ["slideshow"], env: ENV, platform: "win32" as const };
    seedStore(home, options.skills);
    installMarker(home, ".cursor");
    await mirrorGlobalSkills(options);
    const store = join(home, ".claude", "skills");
    const folder = join(home, ".cursor", "skills");
    const target = join(folder, "slideshow", "SKILL.md");
    const record = join(folder, ".hyperframes-slideshow.sha256");
    const previous = snapshotSkills(store, options.skills);
    writeFileSync(join(store, "slideshow", "SKILL.md"), "Updated");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    let atStop: string | undefined;
    await vi.mocked(renameSync).withImplementation(
      (from, to) => {
        if (from !== dirname(target)) return fs.renameSync(from, to);
        atStop = readFileSync(record, "utf8");
        throw new Error("stopped");
      },
      async () => {
        await mirrorGlobalSkills({ ...options, previous });
      },
    );
    // A stopped process leaves the record as it was at the rename, without rollback.
    expect(atStop).toBeDefined();
    writeFileSync(record, atStop!);
    await mirrorGlobalSkills({ ...options, previous: snapshotSkills(store, options.skills) });
    expect(readFileSync(target, "utf8")).toBe("Updated");
  });

  it.each([true, false])("can retry a refused swap (cleanup fails: %s)", async (cleanupFails) => {
    const home = makeHome();
    const options = { home, skills: ["slideshow"], env: ENV, platform: "win32" as const };
    seedStore(home, options.skills);
    installMarker(home, ".cursor");
    await mirrorGlobalSkills(options);
    const store = join(home, ".claude", "skills");
    const source = join(store, "slideshow", "SKILL.md");
    const target = join(home, ".cursor", "skills", "slideshow", "SKILL.md");
    const initial = readFileSync(target, "utf8");
    const previous = snapshotSkills(store, options.skills);
    writeFileSync(source, "Updated");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const refused = vi.fn(() => {
      throw new Error("held");
    });
    const busy = vi.fn(() => {
      throw new Error("busy");
    });
    await vi.mocked(renameSync).withImplementation(
      (from, to) => {
        if (to !== dirname(target) || basename(String(from)) !== "next")
          return fs.renameSync(from, to);
        if (cleanupFails) vi.mocked(rmSync).mockImplementationOnce(busy);
        return refused();
      },
      async () => {
        await mirrorGlobalSkills({ ...options, previous });
      },
    );
    expect(refused).toHaveBeenCalledOnce();
    expect(busy).toHaveBeenCalledTimes(cleanupFails ? 1 : 0);
    expect(readFileSync(target, "utf8")).toBe(initial);
    await mirrorGlobalSkills({ ...options, previous: snapshotSkills(store, options.skills) });
    expect(readFileSync(target, "utf8")).toBe("Updated");
  });

  it("leaves an unrelated file at the Windows record path intact", async () => {
    const home = makeHome();
    const options = { home, skills: ["slideshow"], env: ENV, platform: "win32" as const };
    seedStore(home, options.skills);
    installMarker(home, ".cursor");
    const folder = join(home, ".cursor", "skills");
    mkdirSync(folder, { recursive: true });
    const record = join(folder, ".hyperframes-slideshow.sha256");
    writeFileSync(record, "Personal notes");
    await mirrorGlobalSkills(options);
    expect(readFileSync(record, "utf8")).toBe("Personal notes");
    expect(existsSync(join(folder, "slideshow", "SKILL.md"))).toBe(true);
  });

  it("keeps a Windows copy when the record changes while opening it", async () => {
    const home = makeHome();
    const options = { home, skills: ["slideshow"], env: ENV, platform: "win32" as const };
    seedStore(home, options.skills);
    installMarker(home, ".cursor");
    await mirrorGlobalSkills(options);
    const file = join(home, ".cursor", "skills", "slideshow", "SKILL.md");
    const before = readFileSync(file);
    writeFileSync(join(home, ".claude", "skills", "slideshow", "SKILL.md"), "Updated");
    const read = records.plainTailSync;
    vi.spyOn(records, "plainTailSync").mockImplementation((path, limit) =>
      path.endsWith(".sha256") ? null : read(path, limit),
    );

    const result = await mirrorGlobalSkills(options);
    expect(readFileSync(file)).toEqual(before);
    expect(result.skipped).toEqual([
      expect.objectContaining({ agent: "cursor", reason: "local_copy" }),
    ]);
  });

  it("cleans obsolete duplicate links for other publisher skills without copying those skills", async () => {
    const home = makeHome();
    const owned = ["hyperframes", "slideshow"];
    seedStore(home, owned);
    seedUniversal(home, owned);
    installMarker(home, ".cursor");
    installMarker(home, ".codex/skills");
    const link = join(home, ".codex", "skills", "slideshow");
    symlinkSync(join(home, ".claude", "skills", "slideshow"), link);
    await mirrorGlobalSkills({
      home,
      skills: ["hyperframes"],
      cleanupSkills: owned,
      env: ENV,
      platform: "linux",
    });
    expect(existsSync(link)).toBe(false);
    expect(existsSync(join(home, ".cursor", "skills", "slideshow"))).toBe(false);
  });

  it("keeps a link to an unselected skill if the two stores disagree", async () => {
    const home = makeHome();
    const owned = ["hyperframes", "slideshow"];
    seedStore(home, owned);
    seedUniversal(home, owned);
    installMarker(home, ".codex/skills");
    writeFileSync(join(home, ".agents", "skills", "slideshow", "SKILL.md"), "Older");
    const link = join(home, ".codex", "skills", "slideshow");
    symlinkSync(join(home, ".claude", "skills", "slideshow"), link);
    await mirrorGlobalSkills({
      home,
      skills: ["hyperframes"],
      cleanupSkills: owned,
      env: ENV,
      platform: "linux",
    });
    expect(existsSync(link)).toBe(true);
  });

  it("links from the real editor directory when the skills folder is redirected", async () => {
    const home = makeHome();
    const elsewhere = makeHome();
    seedStore(home, ["slideshow"]);
    installMarker(home, ".cursor");
    symlinkSync(elsewhere, join(home, ".cursor", "skills"), "junction");
    const source = join(home, ".claude", "skills", "slideshow");
    mkdirSync(join(elsewhere, "slideshow"));
    writeFileSync(join(elsewhere, "slideshow", "SKILL.md"), "# slideshow\n");

    await mirrorGlobalSkills({ skills: ["slideshow"], home, platform: "linux", env: ENV });

    expect(realpathSync(join(elsewhere, "slideshow"))).toBe(realpathSync(source));
  });

  it("keeps the working copy if copying an update fails on Windows", async () => {
    const home = makeHome();
    const name = "slideshow";
    seedStore(home, [name]);
    installMarker(home, ".cursor");
    const options = { skills: [name], home, platform: "win32" as const, env: ENV };
    await mirrorGlobalSkills(options);
    const source = join(home, ".claude", "skills", name);
    const previous = snapshotSkills(join(home, ".claude", "skills"), [name]);
    writeFileSync(join(source, "SKILL.md"), "Updated");
    vi.spyOn(copy, "copyDirSync").mockImplementation(() => {
      throw new Error("disk full");
    });

    await mirrorGlobalSkills({ ...options, previous });

    expect(copy.copyDirSync).toHaveBeenCalled();
    expect(readFileSync(join(home, ".cursor", "skills", name, "SKILL.md"), "utf8")).toBe(
      "# slideshow\n",
    );
  });

  it.each([
    [
      "absolute",
      (home: string, source: string) => symlinkSync(source, join(home, ".cursor", "skills")),
    ],
    [
      "relative",
      (home: string) => symlinkSync("../.claude/skills", join(home, ".cursor", "skills")),
    ],
    ["intermediate", (home: string) => symlinkSync(".claude", join(home, ".cursor"))],
  ])(
    "fails closed when the target reaches the canonical store through a %s alias",
    async (_kind, alias) => {
      const home = makeHome();
      seedStore(home, ["hyperframes"]);
      const source = join(home, ".claude", "skills");
      if (_kind !== "intermediate") installMarker(home, ".cursor");
      alias(home, source);

      const result = await mirrorGlobalSkills({
        skills: ["hyperframes"],
        home,
        platform: "linux",
        env: ENV,
      });

      expect(lstatSync(join(source, "hyperframes")).isDirectory()).toBe(true);
      expect(readFileSync(join(source, "hyperframes", "SKILL.md"), "utf8")).toBe("# hyperframes\n");
      expect(result.mirrored.map((entry) => entry.agent)).not.toContain("cursor");
      expect(result.skipped).toContainEqual(
        expect.objectContaining({ agent: "cursor", reason: "aliases_install_owned_store" }),
      );
    },
  );

  it("fails closed and reports an unresolvable self-loop before destructive mirroring", async () => {
    const home = makeHome();
    seedStore(home, ["hyperframes"]);
    installMarker(home, ".cursor");
    symlinkSync("skills", join(home, ".cursor", "skills"));

    const result = await mirrorGlobalSkills({
      skills: ["hyperframes"],
      home,
      platform: "linux",
      env: ENV,
    });

    expect(readFileSync(join(home, ".claude", "skills", "hyperframes", "SKILL.md"), "utf8")).toBe(
      "# hyperframes\n",
    );
    expect(result.skipped).toContainEqual(
      expect.objectContaining({ agent: "cursor", reason: "unresolvable_target" }),
    );
  });

  it("no-ops when there is no global Claude store", async () => {
    const home = makeHome();
    const result = await mirrorGlobalSkills({
      skills: ["hyperframes"],
      home,
      platform: "linux",
      env: ENV,
    });
    expect(result.source).toBeNull();
    expect(result.mirrored).toEqual([]);
  });

  it("mirrors the store into installed agents as relative symlinks (Unix)", async () => {
    const home = makeHome();
    seedStore(home, ["hyperframes", "hyperframes-cli"]);
    installMarker(home, ".cursor"); // cursor present
    installMarker(home, ".bob"); // IBM Bob present
    installMarker(home, ".config/goose"); // goose present (XDG base)
    // windsurf NOT installed (no ~/.codeium/windsurf)

    const { mirrored, skipped } = await mirrorGlobalSkills({
      skills: ["hyperframes", "hyperframes-cli"],
      home,
      platform: "linux",
      env: ENV,
    });
    expect(skipped).toEqual([]);
    const agents = mirrored.map((m) => m.agent);
    expect(agents).toContain("cursor");
    expect(agents).toContain("bob");
    expect(agents).toContain("goose");
    expect(agents).not.toContain("windsurf");

    const link = join(home, ".cursor", "skills", "hyperframes");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(isAbsolute(readlinkSync(link))).toBe(false); // relative target
    expect(realpathSync(link)).toBe(realpathSync(join(home, ".claude", "skills", "hyperframes")));
    expect(existsSync(join(link, "SKILL.md"))).toBe(true);

    const bobLink = join(home, ".bob", "skills", "hyperframes");
    expect(lstatSync(bobLink).isSymbolicLink()).toBe(true);
    expect(realpathSync(bobLink)).toBe(
      realpathSync(join(home, ".claude", "skills", "hyperframes")),
    );

    // goose lands in the XDG config dir (~/.config/goose), not ~/.goose
    expect(
      existsSync(join(home, ".config", "goose", "skills", "hyperframes-cli", "SKILL.md")),
    ).toBe(true);
  });

  // The blocker Magi flagged: ~/.claude/skills is shared, so a user's gstack /
  // personal / company skills live there too. The mirror must fan out ONLY
  // HyperFrames' own skills (the lock-attributed allow-list), never everything
  // in the store — and must not remove/replace a same-named skill already in
  // another agent's dir.
  it("only mirrors the allow-listed skills, never other sources' (gstack)", async () => {
    const home = makeHome();
    seedStore(home, ["hyperframes", "gstack"]); // gstack is a foreign skill in the store
    installMarker(home, ".cursor");
    // cursor already has its OWN gstack skill from another source — must survive.
    const foreign = join(home, ".cursor", "skills", "gstack");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# gstack (cursor's own, not ours)\n", "utf8");

    await mirrorGlobalSkills({ skills: ["hyperframes"], home, platform: "linux", env: ENV });

    // our skill got linked
    expect(lstatSync(join(home, ".cursor", "skills", "hyperframes")).isSymbolicLink()).toBe(true);
    // gstack was NOT mirrored from the store...
    expect(existsSync(join(home, ".claude", "skills", "gstack"))).toBe(true); // still in store
    // ...and cursor's pre-existing gstack was neither replaced with a symlink nor removed
    expect(lstatSync(foreign).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(foreign, "SKILL.md"), "utf8")).toContain("cursor's own");
  });

  it("honors XDG_CONFIG_HOME for config-based agents", async () => {
    const home = makeHome();
    const xdg = makeHome(); // a separate absolute XDG config root
    seedStore(home, ["hyperframes"]);
    mkdirSync(join(xdg, "goose"), { recursive: true }); // goose marker under XDG

    const { mirrored } = await mirrorGlobalSkills({
      skills: ["hyperframes"],
      home,
      platform: "linux",
      env: { XDG_CONFIG_HOME: xdg },
    });
    expect(mirrored.map((m) => m.agent)).toContain("goose");
    expect(existsSync(join(xdg, "goose", "skills", "hyperframes", "SKILL.md"))).toBe(true);
    expect(existsSync(join(home, ".config", "goose", "skills"))).toBe(false);
  });

  it("copies instead of symlinking on Windows", async () => {
    const home = makeHome();
    seedStore(home, ["hyperframes"]);
    installMarker(home, ".cursor");

    await mirrorGlobalSkills({ skills: ["hyperframes"], home, platform: "win32", env: ENV });
    const target = join(home, ".cursor", "skills", "hyperframes");
    expect(lstatSync(target).isSymbolicLink()).toBe(false);
    expect(lstatSync(target).isDirectory()).toBe(true);
    expect(existsSync(join(target, "SKILL.md"))).toBe(true);
  });

  it("never mirrors onto the install-owned stores (.claude / .agents)", async () => {
    const home = makeHome();
    seedStore(home, ["hyperframes"]);
    installMarker(home, ".agents"); // .agents present (the universal install creates it)

    const { mirrored } = await mirrorGlobalSkills({
      skills: ["hyperframes"],
      home,
      platform: "linux",
      env: ENV,
    });
    expect(mirrored.map((m) => m.agent)).not.toContain("claude-code");
    // the .agents-family agents (cline/dexto/…) map to .agents/skills and are skipped
    expect(mirrored.map((m) => m.agent)).not.toContain("cline");
    // ~/.agents/skills is the real universal store — must stay untouched (no link created)
    expect(existsSync(join(home, ".agents", "skills"))).toBe(false);
  });

  it.each(["linux", "win32"] as const)(
    "keeps a changed copy and mirrors the next skill on %s",
    async (platform) => {
      const home = makeHome();
      seedStore(home, ["hyperframes", "media-use"]);
      const target = join(home, ".cursor", "skills");
      const local = join(target, "hyperframes", "SKILL.md");
      mkdirSync(join(target, "hyperframes"), { recursive: true });
      writeFileSync(local, "Local instructions");

      const result = await mirrorGlobalSkills({
        skills: ["hyperframes", "media-use"],
        home,
        platform,
        env: ENV,
      });

      expect(readFileSync(local, "utf8")).toBe("Local instructions");
      expect(result.skipped).toContainEqual(
        expect.objectContaining({
          agent: "cursor",
          skill: "hyperframes",
          reason: "local_copy",
        }),
      );
      expect(readFileSync(join(target, "media-use", "SKILL.md"), "utf8")).toBe("# media-use\n");
    },
  );

  it("leaves a link to a personal skill in place", async () => {
    const home = makeHome();
    seedStore(home, ["hyperframes"]);
    const target = join(home, ".cursor", "skills");
    const personal = join(home, "personal");
    mkdirSync(target, { recursive: true });
    mkdirSync(personal);
    writeFileSync(join(personal, "SKILL.md"), "My copy");
    const link = join(target, "hyperframes");
    symlinkSync(personal, link, "junction");

    const result = await mirrorGlobalSkills({
      skills: ["hyperframes"],
      home,
      platform: "linux",
      env: ENV,
    });

    expect(realpathSync(link)).toBe(realpathSync(personal));
    expect(result.mirrored).toEqual([]);
    expect(result.skipped).toContainEqual(
      expect.objectContaining({ agent: "cursor", reason: "local_copy" }),
    );
  });

  it("is idempotent and refreshes stale entries", async () => {
    const home = makeHome();
    seedStore(home, ["hyperframes"]);
    installMarker(home, ".cursor");

    await mirrorGlobalSkills({ skills: ["hyperframes"], home, platform: "linux", env: ENV });
    // second run must not throw and must leave a valid link
    const { mirrored } = await mirrorGlobalSkills({
      skills: ["hyperframes"],
      home,
      platform: "linux",
      env: ENV,
    });
    expect(mirrored.map((m) => m.agent)).toContain("cursor");
    const link = join(home, ".cursor", "skills", "hyperframes");
    expect(realpathSync(link)).toBe(realpathSync(join(home, ".claude", "skills", "hyperframes")));
  });

  it("does not mirror Codex when the universal store is available", async () => {
    const home = makeHome();
    seedStore(home, ["hyperframes"]);
    installMarker(home, ".codex");
    mkdirSync(join(home, ".agents", "skills", "hyperframes"), { recursive: true });
    writeFileSync(join(home, ".agents", "skills", "hyperframes", "SKILL.md"), "# universal\n");
    mkdirSync(join(home, ".codex", "skills", ".system"), { recursive: true });

    const { mirrored } = await mirrorGlobalSkills({
      skills: ["hyperframes"],
      home,
      platform: "linux",
      env: ENV,
    });

    expect(mirrored.map((entry) => entry.agent)).not.toContain("codex");
    expect(existsSync(join(home, ".codex", "skills", ".system"))).toBe(true);
    expect(existsSync(join(home, ".codex", "skills", "hyperframes"))).toBe(false);
  });

  it("does not mirror Codex under a custom CODEX_HOME", async () => {
    const home = makeHome();
    const codexHome = makeHome();
    seedStore(home, ["hyperframes"]);
    installMarker(home, ".codex");
    mkdirSync(join(home, ".agents", "skills", "hyperframes"), { recursive: true });
    writeFileSync(join(home, ".agents", "skills", "hyperframes", "SKILL.md"), "# universal\n");
    const existing = join(codexHome, "skills", "hyperframes");
    mkdirSync(existing, { recursive: true });
    writeFileSync(join(existing, "SKILL.md"), "# locally managed\n", "utf8");

    const { mirrored } = await mirrorGlobalSkills({
      skills: ["hyperframes"],
      home,
      platform: "linux",
      env: { CODEX_HOME: codexHome },
    });

    expect(mirrored.map((entry) => entry.agent)).not.toContain("codex");
    expect(readFileSync(join(existing, "SKILL.md"), "utf8")).toBe("# locally managed\n");
  });

  it("removes Codex links an earlier mirror created and keeps the user's own entries", async () => {
    const home = makeHome();
    seedStore(home, ["hyperframes", "media-use"]);
    const codexSkills = join(home, ".codex", "skills");
    mkdirSync(join(codexSkills, ".system"), { recursive: true });
    mkdirSync(join(codexSkills, "my-skill"), { recursive: true });
    // What main's mirror wrote: a relative link back into the Claude store.
    symlinkSync(
      join("..", "..", ".claude", "skills", "hyperframes"),
      join(codexSkills, "hyperframes"),
    );
    // Same skill name, but the user's own link to somewhere else.
    const userCopy = join(home, "my-media-use");
    mkdirSync(userCopy);
    symlinkSync(userCopy, join(codexSkills, "media-use"));
    seedUniversal(home, ["hyperframes", "media-use"]);

    await mirrorGlobalSkills({
      skills: ["hyperframes", "media-use"],
      home,
      platform: "linux",
      env: ENV,
    });

    expect(existsSync(join(codexSkills, "hyperframes"))).toBe(false);
    expect(realpathSync(join(codexSkills, "media-use"))).toBe(realpathSync(userCopy));
    expect(existsSync(join(codexSkills, ".system"))).toBe(true);
    expect(existsSync(join(codexSkills, "my-skill"))).toBe(true);
    expect(existsSync(join(home, ".claude", "skills", "hyperframes", "SKILL.md"))).toBe(true);
  });

  it("keeps a Codex link when the universal store lacks that skill", async () => {
    const home = makeHome();
    seedStore(home, ["hyperframes"]);
    const codexLink = join(home, ".codex", "skills", "hyperframes");
    mkdirSync(join(home, ".codex", "skills"), { recursive: true });
    symlinkSync(join("..", "..", ".claude", "skills", "hyperframes"), codexLink);

    await mirrorGlobalSkills({ skills: ["hyperframes"], home, platform: "linux", env: ENV });

    expect(lstatSync(codexLink).isSymbolicLink()).toBe(true);
  });

  it("never unlinks through a Codex dir that aliases the Claude store", async () => {
    const home = makeHome();
    const checkout = join(home, "checkout", "hyperframes");
    mkdirSync(checkout, { recursive: true });
    writeFileSync(join(checkout, "SKILL.md"), "# checkout\n", "utf8");
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(checkout, join(home, ".claude", "skills", "hyperframes"));
    mkdirSync(join(home, ".codex"), { recursive: true });
    symlinkSync(join("..", ".claude", "skills"), join(home, ".codex", "skills"));
    seedUniversal(home, ["hyperframes"]);

    const { skipped } = await mirrorGlobalSkills({
      skills: ["hyperframes"],
      home,
      platform: "linux",
      env: ENV,
    });

    expect(lstatSync(join(home, ".claude", "skills", "hyperframes")).isSymbolicLink()).toBe(true);
    expect(skipped).toContainEqual(expect.objectContaining({ agent: "codex" }));
  });

  // Pi natively discovers BOTH ~/.pi/agent/skills and the universal
  // ~/.agents/skills (pi's packages/coding-agent/docs/skills.md#locations).
  // Gemini CLI treats ~/.agents/skills as an alias of ~/.gemini/skills and warns
  // "Skill conflict detected" for every skill present in both.
  it("does not mirror Gemini CLI, which reads the universal store", async () => {
    const home = makeHome();
    seedStore(home, ["hyperframes"]);
    installMarker(home, ".gemini");
    mkdirSync(join(home, ".gemini", "skills", "mine"), { recursive: true });

    const { mirrored } = await mirrorGlobalSkills({
      skills: ["hyperframes"],
      home,
      platform: "linux",
      env: ENV,
    });

    expect(mirrored.map((entry) => entry.agent)).not.toContain("gemini-cli");
    expect(existsSync(join(home, ".gemini", "skills", "hyperframes"))).toBe(false);
    expect(existsSync(join(home, ".gemini", "skills", "mine"))).toBe(true);
  });

  // A mirrored per-agent copy collides with the universal one and Pi skips
  // the universal entry on name conflict (#3294), so the mirror must not fan
  // out to it.
  it("skips agents that natively read the universal store (pi, #3294)", async () => {
    const home = makeHome();
    seedStore(home, ["hyperframes"]);
    installMarker(home, ".pi/agent"); // Pi present
    installMarker(home, ".cursor"); // a regular per-dir agent, for contrast

    const { mirrored } = await mirrorGlobalSkills({
      skills: ["hyperframes"],
      home,
      platform: "linux",
      env: ENV,
    });
    const agents = mirrored.map((m) => m.agent);
    expect(agents).not.toContain("pi");
    expect(agents).toContain("cursor");
    // no per-agent copy created where the universal store already serves Pi
    expect(existsSync(join(home, ".pi", "agent", "skills", "hyperframes"))).toBe(false);
  });

  it("mirrors into Antigravity's ~/.gemini/config/skills when ~/.gemini/config exists", async () => {
    const home = makeHome();
    seedStore(home, ["hyperframes"]);
    installMarker(home, ".gemini/config");

    const { mirrored, skipped } = await mirrorGlobalSkills({
      skills: ["hyperframes"],
      home,
      platform: "win32",
      env: ENV,
    });

    expect(skipped).toEqual([]);
    expect(mirrored).toContainEqual({
      agent: "antigravity",
      dir: join(home, ".gemini", "config", "skills"),
    });
    expect(existsSync(join(home, ".gemini", "config", "skills", "hyperframes", "SKILL.md"))).toBe(
      true,
    );
  });
});

describe("AGENT_GLOBAL_DIRS (generated table)", () => {
  it("is a non-trivial, well-formed table", () => {
    const validBases = new Set([
      "home",
      "configHome",
      "codexHome",
      "claudeHome",
      "vibeHome",
      "hermesHome",
      "autohandHome",
    ]);
    expect(AGENT_GLOBAL_DIRS.length).toBeGreaterThan(50);
    for (const e of AGENT_GLOBAL_DIRS) {
      expect(validBases.has(e.base)).toBe(true);
      expect(e.sub.endsWith("skills")).toBe(true);
      expect(e.sub.startsWith("/")).toBe(false); // a suffix, not an absolute path
    }
  });

  it("covers the major agents at their real bases", () => {
    const byAgent = new Map(AGENT_GLOBAL_DIRS.map((e) => [e.agent, e]));
    expect(byAgent.get("claude-code")).toMatchObject({ base: "claudeHome", sub: "skills" });
    expect(byAgent.get("cursor")).toMatchObject({ base: "home", sub: ".cursor/skills" });
    expect(byAgent.get("bob")).toMatchObject({ base: "home", sub: ".bob/skills" });
    expect(byAgent.get("codex")).toMatchObject({ base: "codexHome", sub: "skills" });
    expect(byAgent.get("goose")).toMatchObject({ base: "configHome", sub: "goose/skills" });
    expect(byAgent.get("windsurf")).toMatchObject({
      base: "home",
      sub: ".codeium/windsurf/skills",
    });
    expect(byAgent.get("droid")).toMatchObject({ base: "home", sub: ".factory/skills" });
    // bare-dir-in-project agents become namespaced globally (no footgun)
    expect(byAgent.get("openclaw")).toMatchObject({ base: "home", sub: ".openclaw/skills" });
    // agents with no upstream global dir are omitted
    expect(byAgent.has("eve")).toBe(false);
    expect(byAgent.has("promptscript")).toBe(false);
  });
});

describe("without Claude Code installed", () => {
  it("links other agents to the shared store and never creates Claude Code's folder", async () => {
    const home = makeHome();
    seedUniversal(home, ["hyperframes"]);
    installMarker(home, ".cursor");

    const result = await mirrorGlobalSkills({
      skills: ["hyperframes"],
      home,
      env: ENV,
      platform: "linux",
    });

    expect(result.source).toBe(join(home, ".agents", "skills"));
    expect(existsSync(join(home, ".cursor", "skills", "hyperframes", "SKILL.md"))).toBe(true);
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });

  it("lists only the shared store and the agents this machine has as install folders", () => {
    const home = makeHome();
    installMarker(home, ".cursor");

    expect(skillInstallFolders({ home, env: ENV })).toEqual([
      join(home, ".agents", "skills"),
      join(home, ".cursor", "skills"),
    ]);
    installMarker(home, ".claude");
    expect(skillInstallFolders({ home, env: ENV })).toEqual([
      join(home, ".agents", "skills"),
      join(home, ".claude", "skills"),
      join(home, ".cursor", "skills"),
    ]);
  });
});
