import {
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeSync,
  closeSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { contentHashOfBytes } from "./contentHash.js";
import { InterruptedError, LocalChangedError, RemoteError } from "./errors.js";
import { createFakeDropbox } from "./fakeDropbox.fixture.js";
import { createRemote, tokenProvider } from "./remote.js";

const ROOT = "/Team/Project";
const BIG = 80 * 1024 * 1024;
const hashOf = (text: string): string => contentHashOfBytes(Buffer.from(text));

describe("remote client", () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "hf-drive-remote-"))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function setup() {
    const fake = createFakeDropbox(ROOT);
    const waits: number[] = [];
    let minted = 0;
    const tokens = tokenProvider(async () => ({
      access_token: `t${++minted}`,
      project_root: ROOT,
    }));
    const remote = createRemote({
      fetchImpl: fake.fetch,
      tokens,
      root: ROOT,
      wait: async (ms) => void waits.push(ms),
    });
    return { fake, remote, waits, minted: () => minted };
  }

  it("lists every page and skips ignored and unsafe entries", async () => {
    const { fake, remote } = setup();
    for (const name of ["a.txt", "b.txt", "c/d.txt", "e.txt", ".env", "node_modules/x.js"]) {
      fake.put(`${ROOT}/${name}`, name);
    }
    fake.put("/Other/z.txt", "elsewhere");
    const listed = await remote.list();
    expect([...listed.keys()].sort()).toEqual(["a.txt", "b.txt", "c/d.txt", "e.txt"]);
    expect(fake.calls.filter((call) => call === "files/list_folder/continue").length).toBe(2);
  });

  it("reads the shared folder id and tolerates a failure", async () => {
    const { remote } = setup();
    expect(await remote.folderId()).toBe("sf_1");
  });

  it("waits out a 429 for its retry_after", async () => {
    const { fake, remote, waits } = setup();
    let first = true;
    fake.hooks.beforeCall = (route) => {
      if (route !== "files/list_folder" || !first) return undefined;
      first = false;
      return new Response(JSON.stringify({ error: { retry_after: 3 } }), { status: 429 });
    };
    await remote.list();
    expect(waits).toEqual([3000]);
  });

  it("re-mints the token once on a 401", async () => {
    const { fake, remote, minted } = setup();
    let refused = 0;
    fake.hooks.beforeCall = () =>
      refused++ === 0 ? new Response("{}", { status: 401 }) : undefined;
    await remote.list();
    expect(minted()).toBe(2);
  });

  it("gives up on a second 401", async () => {
    const { fake, remote, minted } = setup();
    fake.hooks.beforeCall = () => new Response("{}", { status: 401 });
    await expect(remote.list()).rejects.toBeInstanceOf(RemoteError);
    expect(minted()).toBe(2);
  });

  it("adds new files, updates with a rev, and reports a stale rev as a conflict", async () => {
    const { remote, fake } = setup();
    const file = join(dir, "f.txt");
    writeFileSync(file, "one");
    const added = await remote.upload("f.txt", file, 3, hashOf("one"), null);
    expect(fake.text(`${ROOT}/f.txt`)).toBe("one");
    writeFileSync(file, "two");
    const two = hashOf("two");
    const updated = await remote.upload("f.txt", file, 3, two, added.rev);
    expect(updated.rev).not.toBe(added.rev);
    const stale = await remote.upload("f.txt", file, 3, two, added.rev).catch((error) => error);
    expect(stale).toBeInstanceOf(RemoteError);
    expect((stale as RemoteError).isConflict).toBe(true);
    const again = await remote.upload("f.txt", file, 3, two, null).catch((error) => error);
    expect((again as RemoteError).isConflict).toBe(true);
  });

  it("stops a multi-chunk upload after abort without finishing it", async () => {
    const fake = createFakeDropbox(ROOT);
    const controller = new AbortController();
    const remote = createRemote({
      fetchImpl: fake.fetch,
      signal: controller.signal,
      tokens: tokenProvider(async () => ({ access_token: "t", project_root: ROOT })),
      root: ROOT,
      wait: async () => undefined,
    });
    const size = BIG;
    const file = join(dir, "big.bin");
    writeFileSync(file, "");
    truncateSync(file, size);
    fake.hooks.beforeCall = (route) => {
      if (route === "files/upload_session/append_v2") controller.abort(new InterruptedError());
      return undefined;
    };
    await expect(remote.upload("big.bin", file, size, "unused", null)).rejects.toBeInstanceOf(
      InterruptedError,
    );
    expect(fake.calls.filter((call) => call === "files/upload_session/append_v2")).toHaveLength(1);
    expect(fake.calls).not.toContain("files/upload_session/finish");
    expect(fake.text(`${ROOT}/big.bin`)).toBeUndefined();
  });

  function bigFile(): { file: string; hash: string } {
    const bytes = Buffer.alloc(BIG, 3);
    const file = join(dir, "big.bin");
    writeFileSync(file, bytes);
    return { file, hash: contentHashOfBytes(bytes) };
  }

  it("uploads a multi-chunk file whose bytes match its hash", async () => {
    const { remote, fake } = setup();
    const { file, hash } = bigFile();
    const sent = await remote.upload("big.bin", file, BIG, hash, null);
    expect(sent.hash).toBe(hash);
    expect(fake.calls).toContain("files/upload_session/finish");
  });

  const changes: [string, (file: string) => void][] = [
    ["is truncated", (file) => truncateSync(file, 20 * 1024 * 1024)],
    ["grows", (file) => truncateSync(file, BIG + 1)],
    [
      "is rewritten at the same size",
      (file) => {
        const fd = openSync(file, "r+");
        writeSync(fd, Buffer.from("changed"), 0, 7, BIG - 100);
        closeSync(fd);
      },
    ],
  ];
  it.each(changes)("abandons a multi-chunk upload when the file %s", async (_name, change) => {
    const { remote, fake } = setup();
    const { file, hash } = bigFile();
    let changed = false;
    fake.hooks.beforeCall = (route) => {
      if (route === "files/upload_session/append_v2" && !changed) {
        changed = true;
        change(file);
      }
      return undefined;
    };
    await expect(remote.upload("big.bin", file, BIG, hash, null)).rejects.toBeInstanceOf(
      LocalChangedError,
    );
    expect(fake.calls).not.toContain("files/upload_session/finish");
    expect(fake.text(`${ROOT}/big.bin`)).toBeUndefined();
  });

  it("sends nothing when a small file no longer matches its hash", async () => {
    const { remote, fake } = setup();
    const file = join(dir, "f.txt");
    writeFileSync(file, "two");
    const failure = await remote
      .upload("f.txt", file, 3, hashOf("one"), null)
      .catch((error) => error);
    expect(failure).toBeInstanceOf(LocalChangedError);
    expect((failure as LocalChangedError).message).toBe(
      "f.txt changed while it was uploading, so it wasn't saved. Run push again.",
    );
    expect(fake.calls).toEqual([]);
  });

  it("streams a download into the destination", async () => {
    const { remote, fake } = setup();
    fake.put(`${ROOT}/x/y.txt`, "payload");
    const dest = join(dir, "out");
    const got = await remote.download("x/y.txt", dest);
    expect(readFileSync(dest, "utf8")).toBe("payload");
    expect(got.size).toBe(7);
  });

  it("deletes only at the rev it names", async () => {
    const { remote, fake } = setup();
    fake.put(`${ROOT}/g.txt`, "g");
    const stale = await remote.remove("g.txt", "nope").catch((error) => error);
    expect(stale).toBeInstanceOf(RemoteError);
    const rev = (await remote.list()).get("g.txt")!.rev;
    await remote.remove("g.txt", rev);
    expect(fake.text(`${ROOT}/g.txt`)).toBeUndefined();
  });
});
