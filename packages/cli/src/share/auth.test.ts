import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedCredential } from "../auth/resolver.js";
const mocks = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<ResolvedCredential>>(),
  refresh: vi.fn(),
  user: vi.fn(),
}));
vi.mock("../auth/resolver.js", async (orig) => ({
  ...(await orig<typeof import("../auth/resolver.js")>()),
  resolveCredential: mocks.resolve,
}));
vi.mock("../auth/oauth.js", () => ({ refreshTokens: mocks.refresh }));
vi.mock("../auth/client.js", () => ({
  apiBaseUrl: () => "https://api.heygen.com",
  AuthClient: class {
    getCurrentUser = mocks.user;
  },
}));
import { createShareAccess } from "./auth.js";
const oauth = (token: string): Extract<ResolvedCredential, { type: "oauth" }> => ({
  type: "oauth",
  access_token: token,
  source: "file_json",
  refreshable: false,
});
beforeEach(() => {
  vi.resetAllMocks();
  mocks.user.mockResolvedValue({ username: "owner", email: "owner@example.com" });
});
type OAuthCred = Extract<ResolvedCredential, { type: "oauth" }>;
/** The saved credential every read returns until the next change. */
const fileHolds = (credential: ResolvedCredential) => mocks.resolve.mockResolvedValue(credential);
const login = (id: string, token: string, gen = "epoch-1/write-3:bbbb"): OAuthCred => ({
  ...oauth(token),
  loginId: id,
  storeGeneration: gen,
  grant: `grant-${id}-${token}`,
});
/** The next refresh commits `token` for `loginId` and the file then holds it. */
const refreshCommits = (loginId: string, token: string, gen = "epoch-1/write-3:bbbb") =>
  mocks.refresh.mockImplementationOnce(
    async (_rt: string, opts?: { onPersisted?: (gen: string) => void }) => {
      opts?.onPersisted?.(gen);
      fileHolds(login(loginId, token, gen));
      return { access_token: token, refresh_token: "rt-2", login_id: loginId };
    },
  );

describe("share OAuth identity", () => {
  it("rejects API keys before any account request", async () => {
    fileHolds({ type: "api_key", key: "secret", source: "env" });
    await expect(createShareAccess().access()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(mocks.user).not.toHaveBeenCalled();
  });

  it("never falls back to an API key after refresh", async () => {
    fileHolds({ ...oauth("old"), refresh_token: "refresh", refreshable: true });
    await expect(createShareAccess().access()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(mocks.refresh).toHaveBeenCalledWith("refresh");
    expect(mocks.user).not.toHaveBeenCalled();
  });

  it("rejects a different actor when the credential changes", async () => {
    mocks.user
      .mockResolvedValueOnce({ username: "first" })
      .mockResolvedValueOnce({ username: "second" });
    const auth = createShareAccess();
    fileHolds(oauth("a"));
    expect((await auth.access()).owner).toBe("first");
    fileHolds(oauth("b"));
    await expect(auth.access()).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  });

  it("uses the tokens its fenced refresh committed", async () => {
    fileHolds({
      ...login("login-1", "old", "epoch-1/write-1:aaaa"),
      refresh_token: "rt-1",
      refreshable: true,
    });
    refreshCommits("login-1", "fresh-1", "epoch-1/write-2:cccc");
    await expect(createShareAccess().access()).resolves.toMatchObject({ token: "fresh-1" });
    expect(mocks.refresh).toHaveBeenCalledWith(
      "rt-1",
      expect.objectContaining({
        expectedGeneration: "epoch-1/write-1:aaaa",
        expectedGrant: "grant-login-1-old",
      }),
    );
  });

  // fails without the fix: a refreshed bearer was handed back after its login changed during the account lookup.
  it.each([
    [
      "a logout",
      () => mocks.resolve.mockRejectedValue(new Error("not signed in")),
      "LOGIN_CHANGED",
    ],
    [
      "another sign-in",
      () => fileHolds(login("login-2", "other", "epoch-1/write-9:eeee")),
      "LOGIN_CHANGED",
    ],
    [
      "a second refresh",
      () => fileHolds(login("login-1", "fresh-2", "epoch-1/write-4:dddd")),
      "LOGIN_CHANGED",
    ],
    [
      "a new logout epoch",
      () => fileHolds(login("login-1", "fresh-1", "epoch-2/write-1:ffff")),
      "LOGIN_CHANGED",
    ],
    [
      "an unrelated API-key write",
      () => fileHolds(login("login-1", "fresh-1", "epoch-1/write-5:bbbb")),
      null,
    ],
  ])(
    "after a refresh, checks the saved login once more when %s lands during the account lookup",
    async (_label, change, code) => {
      fileHolds({
        ...login("login-1", "old", "epoch-1/write-1:aaaa"),
        refresh_token: "rt-1",
        refreshable: true,
      });
      refreshCommits("login-1", "fresh-1", "epoch-1/write-2:cccc");
      mocks.user.mockImplementationOnce(async () => {
        change();
        return { username: "owner", email: "owner@example.com" };
      });
      const access = createShareAccess().access();
      if (code) await expect(access).rejects.toMatchObject({ code });
      else await expect(access).resolves.toMatchObject({ token: "fresh-1" });
    },
  );

  it("does not retry a refused environment token", async () => {
    fileHolds(oauth("refused"));
    await expect(createShareAccess().access("refused")).rejects.toMatchObject({
      code: "UNAUTHENTICATED",
    });
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});

it("pins a Studio session across account switches but permits same-account token rotation", async () => {
  const auth = createShareAccess(true);
  mocks.resolve.mockResolvedValue(oauth("first"));
  await auth.access();
  mocks.resolve.mockResolvedValue(oauth("refreshed"));
  await expect(auth.access()).resolves.toMatchObject({ owner: "owner", token: "refreshed" });
  mocks.resolve.mockResolvedValue(oauth("other"));
  mocks.user.mockResolvedValue({ username: "other" });
  await expect(auth.access()).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  await expect(auth.access()).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
});

it("can revalidate the same token instead of trusting a cached account", async () => {
  mocks.resolve.mockResolvedValue(oauth("same"));
  const auth = createShareAccess(true);
  await auth.access();
  mocks.user.mockRejectedValue(new Error("account validation refused"));
  await expect(auth.access(undefined, true)).rejects.toThrow("account validation refused");
  expect(mocks.user).toHaveBeenCalledTimes(2);
});
