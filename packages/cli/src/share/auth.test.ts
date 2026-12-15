import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedCredential } from "../auth/resolver.js";
const mocks = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<ResolvedCredential>>(),
  refresh: vi.fn(),
  user: vi.fn(),
}));
vi.mock("../auth/resolver.js", () => ({ resolveCredential: mocks.resolve }));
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
describe("share OAuth identity", () => {
  it("rejects API keys before any account request", async () => {
    mocks.resolve.mockResolvedValue({ type: "api_key", key: "secret", source: "env" });
    await expect(createShareAccess().access()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(mocks.user).not.toHaveBeenCalled();
  });
  it("never falls back to an API key after refresh", async () => {
    mocks.resolve
      .mockResolvedValueOnce({
        ...oauth("old"),
        type: "oauth",
        access_token: "old",
        refresh_token: "refresh",
        refreshable: true,
      })
      .mockResolvedValueOnce({ type: "api_key", key: "key", source: "env" });
    await expect(createShareAccess().access()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(mocks.refresh).toHaveBeenCalledWith("refresh");
    expect(mocks.user).not.toHaveBeenCalled();
  });
  it("rejects a different actor when the credential changes", async () => {
    mocks.resolve.mockResolvedValueOnce(oauth("a")).mockResolvedValueOnce(oauth("b"));
    mocks.user
      .mockResolvedValueOnce({ username: "first" })
      .mockResolvedValueOnce({ username: "second" });
    const auth = createShareAccess();
    expect((await auth.access()).owner).toBe("first");
    await expect(auth.access()).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  });
  it("uses refreshTokens' committed tokens directly without re-reading the store", async () => {
    mocks.resolve
      .mockResolvedValueOnce({
        ...oauth("old"),
        refresh_token: "rt-1",
        refreshable: true,
        loginId: "login-1",
        storeGeneration: "epoch-1/write-1:aaaa",
      })
      .mockResolvedValueOnce({
        ...oauth("replacement-owner-token"),
        loginId: "login-2",
        storeGeneration: "epoch-2/write-1:bbbb",
      });
    mocks.refresh.mockImplementationOnce(
      async (_rt: string, opts?: { onPersisted?: (gen: string) => void }) => {
        opts?.onPersisted?.("epoch-1/write-2:cccc");
        return { access_token: "fresh-1", refresh_token: "rt-2", login_id: "login-1" };
      },
    );
    const result = await createShareAccess().access();
    expect(result.token).toBe("fresh-1");
    expect(mocks.resolve).toHaveBeenCalledTimes(1);
    expect(mocks.refresh).toHaveBeenCalledWith(
      "rt-1",
      expect.objectContaining({
        expectedGeneration: "epoch-1/write-1:aaaa",
        expectedAccessToken: "old",
        expectedLoginId: "login-1",
      }),
    );
  });

  it("rejects a replacement login for the same owner across logout and re-sign-in", async () => {
    const auth = createShareAccess(true);
    mocks.resolve.mockResolvedValueOnce({
      ...oauth("first"),
      loginId: "login-1",
      storeGeneration: "epoch-1/write-1:aaaa",
    });
    await expect(auth.access()).resolves.toMatchObject({ owner: "owner", token: "first" });

    // Same loginId and logout epoch with a rotated token stays allowed.
    mocks.resolve.mockResolvedValueOnce({
      ...oauth("rotated"),
      loginId: "login-1",
      storeGeneration: "epoch-1/write-2:bbbb",
    });
    await expect(auth.access()).resolves.toMatchObject({ owner: "owner", token: "rotated" });

    // Logout + re-login as the exact same owner (new loginId and logout epoch) must fail closed.
    mocks.resolve.mockResolvedValueOnce({
      ...oauth("relogged"),
      loginId: "login-2",
      storeGeneration: "epoch-2/write-1:cccc",
    });
    await expect(auth.access()).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  });

  it("does not let a delayed legacy refresh overwrite a newer binding established concurrently for the same owner", async () => {
    const auth = createShareAccess(true);
    let releaseFirstUser!: () => void;
    const firstUserGate = new Promise<void>((r) => {
      releaseFirstUser = r;
    });
    let firstUserEntered!: () => void;
    const waitingForFirstUser = new Promise<void>((r) => {
      firstUserEntered = r;
    });

    mocks.resolve
      .mockResolvedValueOnce({
        ...oauth("legacy-old"),
        refresh_token: "legacy-rt",
        refreshable: true,
        storeGeneration: "legacy:aaaa",
      })
      .mockResolvedValueOnce({
        ...oauth("newer-same-owner"),
        loginId: "login-2",
        storeGeneration: "epoch-2/write-1:cccc",
      })
      .mockResolvedValueOnce({
        ...oauth("newer-same-owner"),
        loginId: "login-2",
        storeGeneration: "epoch-2/write-1:cccc",
      });
    mocks.refresh.mockImplementationOnce(
      async (_rt: string, opts?: { onPersisted?: (gen: string) => void }) => {
        opts?.onPersisted?.("epoch-1/write-1:bbbb");
        return { access_token: "legacy-upgraded", refresh_token: "rt-1", login_id: "login-1" };
      },
    );
    mocks.user
      .mockImplementationOnce(async () => {
        firstUserEntered();
        await firstUserGate;
        return { username: "owner", email: "owner@example.com" };
      })
      .mockResolvedValue({ username: "owner", email: "owner@example.com" });

    const delayedLegacy = auth.access();
    await waitingForFirstUser;

    // Concurrent access binds login-2 for the same owner while delayedLegacy awaits profile check.
    await expect(auth.access()).resolves.toMatchObject({
      owner: "owner",
      token: "newer-same-owner",
    });

    // Resuming delayedLegacy must fail closed and leave login-2 as the bound session.
    releaseFirstUser();
    await expect(delayedLegacy).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
    await expect(auth.access()).resolves.toMatchObject({
      owner: "owner",
      token: "newer-same-owner",
    });
  });

  it("keeps a bound no-ID grant across its own refresh after an API-key save set the epoch", async () => {
    const auth = createShareAccess(true);
    const noIdGrant = {
      ...oauth("no-id-old"),
      refresh_token: "rt-1",
      storeGeneration: "epoch-1/write-2:aaaa",
    };
    mocks.resolve.mockResolvedValueOnce(noIdGrant);
    await expect(auth.access()).resolves.toMatchObject({ token: "no-id-old" });

    mocks.resolve.mockResolvedValueOnce({ ...noIdGrant, refreshable: true });
    mocks.refresh.mockImplementationOnce(
      async (_rt: string, opts?: { onPersisted?: (gen: string) => void }) => {
        opts?.onPersisted?.("epoch-1/write-3:bbbb");
        return { access_token: "backfilled", refresh_token: "rt-2", login_id: "login-1" };
      },
    );
    // fails without the fix: the epoch made the grant look non-legacy, so the backfilled ID read as a new login.
    await expect(auth.access()).resolves.toMatchObject({ token: "backfilled" });

    mocks.resolve.mockResolvedValueOnce({
      ...oauth("backfilled"),
      loginId: "login-1",
      storeGeneration: "epoch-1/write-3:bbbb",
    });
    await expect(auth.access()).resolves.toMatchObject({ token: "backfilled" });
  });

  it("does not retry a refused environment token", async () => {
    mocks.resolve.mockResolvedValue(oauth("refused"));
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
