import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readStore, type Credentials } from "./store.js";
import { ownedProfile, writeStore } from "./_test-utils.js";
import {
  currentFileOwner,
  isUserInfoEmpty,
  profileFor,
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

describe("auth/user — the profile belongs to the sign-in that wrote it", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await makeTmpDir();
    path = join(dir, "credentials");
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const keyOwner = { type: "api_key", api_key_id: "key-1" } as const;
  const oauthOwner = { type: "oauth", login_id: "login-1" } as const;

  it("keeps the owner through the credentials file and drops a malformed one", async () => {
    await writeStore(
      {
        api_key: "hg_x",
        api_key_id: "key-1",
        user: ownedProfile({ email: "u@example.com" }, keyOwner),
      },
      path,
    );
    expect((await readStore(path)).credentials.user).toEqual({
      email: "u@example.com",
      owner: { ...keyOwner, verified: { email: "u@example.com" } },
    });
    await fs.writeFile(
      path,
      JSON.stringify({ api_key: "hg_x", user: { email: "u@example.com", owner: { type: "x" } } }),
    );
    expect((await readStore(path)).credentials.user).toEqual({ email: "u@example.com" });
  });

  it("shows the profile only to the credential that wrote it", () => {
    const credentials: Credentials = { user: ownedProfile({ email: "u@example.com" }, oauthOwner) };
    expect(profileFor(credentials, oauthOwner)).toEqual(credentials.user);
    expect(profileFor(credentials, { type: "oauth", login_id: "login-2" })).toBeNull();
    expect(profileFor(credentials, keyOwner)).toBeNull();
    expect(profileFor(credentials, null)).toBeNull();
    expect(profileFor({ user: { email: "u@example.com" } }, oauthOwner)).toBeNull();
  });

  // fails without the fix: a writer that kept the stamp but changed the fields still had them vouched for.
  it("voids the stamp when another writer changes the fields it verified", async () => {
    await fs.writeFile(
      path,
      JSON.stringify({
        api_key: "hg_x",
        api_key_id: "key-1",
        user: {
          email: "rewritten@example.com",
          owner: { ...keyOwner, verified: { email: "u@example.com" } },
        },
      }),
    );
    const { credentials } = await readStore(path);
    expect(profileFor(credentials, keyOwner)).toBeNull();
  });

  it("stamps the writer and clears the owner with the identity", () => {
    const stamped = withUserInfo({ api_key: "hg_x" }, { email: "u@example.com" }, keyOwner);
    expect(stamped.user).toMatchObject({ email: "u@example.com", owner: keyOwner });
    const replaced = withUserInfo(stamped, { username: "other" }, oauthOwner);
    expect(replaced.user).toMatchObject({ username: "other", owner: oauthOwner });
    expect(replaced.user?.email).toBeUndefined();
    expect(withUserInfo(stamped, {}, oauthOwner).user?.owner).toBeUndefined();
  });

  it("names the owner the file's current credential would need", () => {
    expect(currentFileOwner({ oauth: { access_token: "at", login_id: "login-1" } })).toEqual(
      oauthOwner,
    );
    expect(currentFileOwner({ oauth: { access_token: "at" }, api_key: "hg_x" })).toBeNull();
    expect(currentFileOwner({ api_key: "hg_x", api_key_id: "key-1" })).toEqual(keyOwner);
    expect(currentFileOwner({ api_key: "hg_x" })).toBeNull();
    expect(currentFileOwner({})).toBeNull();
  });
});
