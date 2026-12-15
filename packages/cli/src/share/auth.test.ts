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
const noIdGrant = (token: string): OAuthCred => ({
  ...oauth(token),
  refresh_token: "rt-1",
  storeGeneration: "epoch-1/write-2:aaaa",
});
const login = (id: string, token: string, gen = "epoch-1/write-3:bbbb"): OAuthCred => ({
  ...oauth(token),
  loginId: id,
  storeGeneration: gen,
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
/** A gate the next profile check waits on, and a promise that says it started. */
function holdNextProfileCheck() {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  let entered!: () => void;
  const started = new Promise<void>((r) => {
    entered = r;
  });
  mocks.user.mockImplementationOnce(async () => {
    entered();
    await gate;
    return { username: "owner", email: "owner@example.com" };
  });
  return { release, started };
}
async function boundToNoIdGrant() {
  const auth = createShareAccess(true);
  fileHolds(noIdGrant("no-id-old"));
  await auth.access();
  return auth;
}
async function backfillWhoseProfileCheckFails() {
  const auth = await boundToNoIdGrant();
  fileHolds({ ...noIdGrant("no-id-old"), refreshable: true });
  refreshCommits("login-1", "backfilled");
  mocks.user.mockRejectedValueOnce(new Error("profile check failed: network"));
  await expect(auth.access()).rejects.toThrow("profile check failed: network");
  return auth;
}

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
        expectedAccessToken: "old",
        expectedLoginId: "login-1",
      }),
    );
  });

  // fails without the fix: a sign-in that replaced the file during the profile read left the old token in use.
  it("does not hand out a credential the file no longer holds once its profile read returns", async () => {
    const auth = createShareAccess(true);
    fileHolds(login("login-1", "first"));
    await auth.access();
    const held = holdNextProfileCheck();
    fileHolds(login("login-1", "rotated"));
    const pending = auth.access(undefined, true);
    await held.started;
    fileHolds(login("login-2", "replacement", "epoch-2/write-1:cccc"));
    held.release();
    await expect(pending).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  });

  it("rejects a replacement login for the same owner across logout and re-sign-in", async () => {
    const auth = createShareAccess(true);
    fileHolds(login("login-1", "first", "epoch-1/write-1:aaaa"));
    await expect(auth.access()).resolves.toMatchObject({ owner: "owner", token: "first" });
    fileHolds(login("login-1", "rotated", "epoch-1/write-2:bbbb"));
    await expect(auth.access()).resolves.toMatchObject({ owner: "owner", token: "rotated" });
    fileHolds(login("login-2", "relogged", "epoch-2/write-1:cccc"));
    await expect(auth.access()).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  });

  // fails without the fix: a newer sign-in bound first, and the delayed legacy refresh then overwrote it.
  it("leaves the binding with a newer sign-in that lands while a legacy refresh is verified", async () => {
    const auth = createShareAccess(true);
    fileHolds({
      ...oauth("legacy-old"),
      refresh_token: "legacy-rt",
      refreshable: true,
      storeGeneration: "legacy:aaaa",
    });
    refreshCommits("login-1", "legacy-upgraded", "epoch-1/write-1:bbbb");
    const held = holdNextProfileCheck();
    const delayed = auth.access();
    await held.started;
    const queued = auth.access();
    fileHolds(login("login-2", "newer", "epoch-2/write-1:cccc"));
    held.release();

    await expect(delayed).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
    await expect(queued).resolves.toMatchObject({ token: "newer" });
    await expect(auth.access()).resolves.toMatchObject({ token: "newer" });
  });

  // fails without the fix: the second call read the backfilled ID while the first still held the no-ID binding.
  it("lets a call that starts during a backfill's profile check use the backfilled login (T1)", async () => {
    const auth = await boundToNoIdGrant();
    fileHolds({ ...noIdGrant("no-id-old"), refreshable: true });
    refreshCommits("login-1", "backfilled");
    const held = holdNextProfileCheck();
    const first = auth.access();
    await held.started;
    const second = auth.access();
    held.release();

    await expect(first).resolves.toMatchObject({ token: "backfilled" });
    await expect(second).resolves.toMatchObject({ token: "backfilled" });
    fileHolds(login("login-2", "other", "epoch-1/write-4:dddd"));
    await expect(auth.access()).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  });

  // fails without the fix: after a committed backfill whose profile check failed, every call was LOGIN_CHANGED.
  it("finishes a committed backfill on the next call after its profile check fails (T8)", async () => {
    const auth = await backfillWhoseProfileCheckFails();
    await expect(auth.access()).resolves.toMatchObject({ token: "backfilled" });
    await expect(auth.access()).resolves.toMatchObject({ token: "backfilled" });
  });

  it("refuses a different sign-in that lands before the backfill is finished (T9)", async () => {
    const auth = await backfillWhoseProfileCheckFails();
    fileHolds(login("login-2", "other", "epoch-1/write-4:dddd"));
    await expect(auth.access()).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
    fileHolds(login("login-1", "backfilled"));
    await expect(auth.access()).resolves.toMatchObject({ token: "backfilled" });
  });

  it("finishes a committed backfill only when the owner check passes", async () => {
    const auth = await backfillWhoseProfileCheckFails();
    mocks.user.mockResolvedValueOnce({ username: "someone-else", email: "x@example.com" });
    await expect(auth.access()).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  });

  // fails without the fix: the refused-token check threw before the committed backfill was recorded.
  it("keeps the committed backfill when the refreshed token is still refused", async () => {
    const auth = await boundToNoIdGrant();
    refreshCommits("login-1", "no-id-old");
    await expect(auth.access("no-id-old")).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    fileHolds(login("login-1", "fresh"));
    await expect(auth.access()).resolves.toMatchObject({ token: "fresh" });
  });

  it("keeps a bound no-ID grant across its own refresh after an API-key save set the epoch", async () => {
    const auth = await boundToNoIdGrant();
    fileHolds({ ...noIdGrant("no-id-old"), refreshable: true });
    refreshCommits("login-1", "backfilled");
    // fails without the fix: the epoch made the grant look non-legacy, so the backfilled ID read as a new login.
    await expect(auth.access()).resolves.toMatchObject({ token: "backfilled" });
    await expect(auth.access()).resolves.toMatchObject({ token: "backfilled" });
  });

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
