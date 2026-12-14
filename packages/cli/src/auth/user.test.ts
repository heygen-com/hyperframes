import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readStore, storeGeneration, updateStore, writeStore } from "./store.js";
import {
  isUserInfoEmpty,
  loadUserInfo,
  userDisplayName,
  withUserInfo,
  type StoredUserInfo,
} from "./user.js";

async function makeTmpDir(): Promise<string> {
  return fs.mkdtemp(join(tmpdir(), "hf-auth-user-"));
}

describe("auth/user — userDisplayName priority", () => {
  const cases: { name: string; ui: StoredUserInfo; want: string | undefined }[] = [
    {
      name: "email wins over everything",
      ui: { email: "u@example.com", first_name: "Jane", last_name: "Doe", username: "jdoe" },
      want: "u@example.com",
    },
    {
      name: "no email → first last",
      ui: { first_name: "Jane", last_name: "Doe", username: "jdoe" },
      want: "Jane Doe",
    },
    { name: "only first name", ui: { first_name: "Jane", username: "jdoe" }, want: "Jane" },
    { name: "only last name", ui: { last_name: "Doe", username: "jdoe" }, want: "Doe" },
    { name: "only username", ui: { username: "jdoe" }, want: "jdoe" },
    { name: "all empty → undefined", ui: {}, want: undefined },
  ];
  for (const tc of cases) {
    it(tc.name, () => {
      expect(userDisplayName(tc.ui)).toBe(tc.want);
    });
  }
});

describe("auth/user — isUserInfoEmpty", () => {
  it("true for an all-empty block", () => {
    expect(isUserInfoEmpty({})).toBe(true);
  });
  it("false when any field is set", () => {
    expect(isUserInfoEmpty({ email: "u@example.com" })).toBe(false);
    expect(isUserInfoEmpty({ username: "u" })).toBe(false);
    expect(isUserInfoEmpty({ first_name: "J" })).toBe(false);
    expect(isUserInfoEmpty({ last_name: "D" })).toBe(false);
  });
});

describe("auth/user — withUserInfo / load", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await makeTmpDir();
    path = join(dir, "credentials");
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const applyUser = async (info: StoredUserInfo) => {
    await updateStore(
      await storeGeneration(path),
      async (read) => withUserInfo((await read()).credentials, info),
      path,
    );
  };

  it("round-trips a user block through the credentials file", async () => {
    await writeStore({ api_key: "hg_x" }, path);
    const ui: StoredUserInfo = {
      email: "u@example.com",
      first_name: "Jane",
      last_name: "Doe",
      username: "jdoe",
    };
    await applyUser(ui);
    expect(await loadUserInfo(path)).toEqual(ui);
  });

  it("preserves a co-located api_key and upgrades a legacy plaintext file", async () => {
    await fs.writeFile(path, "hg_legacy_key\n", { mode: 0o600 });
    await applyUser({ email: "u@example.com" });
    const { credentials } = await readStore(path);
    expect(credentials.api_key).toBe("hg_legacy_key");
    expect(credentials.user).toEqual({ email: "u@example.com" });
  });

  it("clears stale display fields when replaced by an empty or partial user block", async () => {
    await writeStore(
      { api_key: "hg_x", user: { email: "old@example.com", username: "old" } },
      path,
    );
    await applyUser({ email: "new@example.com" });
    expect((await readStore(path)).credentials.user).toEqual({ email: "new@example.com" });

    await applyUser({});
    expect((await readStore(path)).credentials.user).toBeUndefined();
  });

  it("loadUserInfo returns null for an absent file or one without a user block", async () => {
    expect(await loadUserInfo(path)).toBeNull();
    await fs.writeFile(path, JSON.stringify({ api_key: "hg_legacy" }), { mode: 0o600 });
    expect(await loadUserInfo(path)).toBeNull();
  });

  it("preserves unknown/foreign root and user keys across user updates and clears", async () => {
    await fs.writeFile(
      path,
      JSON.stringify({
        api_key: "hg_x",
        user: { email: "old@example.com", external_org_id: "org_123" },
        future_field: 42,
      }),
      { mode: 0o600 },
    );
    await applyUser({ email: "u@example.com" });
    let onDisk = JSON.parse(await fs.readFile(path, "utf8"));
    expect(onDisk.future_field).toBe(42);
    expect(onDisk.user).toEqual({ email: "u@example.com", external_org_id: "org_123" });

    await applyUser({});
    onDisk = JSON.parse(await fs.readFile(path, "utf8"));
    expect(onDisk.future_field).toBe(42);
    expect(onDisk.user).toEqual({ external_org_id: "org_123" });
  });
});
