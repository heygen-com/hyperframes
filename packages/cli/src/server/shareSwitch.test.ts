import { beforeEach, expect, it, vi } from "vitest";
import { AuthError } from "../auth/errors.js";

const auth = vi.hoisted(() => ({
  source: "file_json",
  outranks: false,
  effective: { access_token: "old-access", loginId: "login-old" },
  bound: "team2",
  flow: vi.fn(),
  save: vi.fn(),
  discard: vi.fn(),
}));
vi.mock("../auth/resolver.js", () => ({
  resolveCredential: async () => ({ type: "oauth", source: auth.source, ...auth.effective }),
  outranksSignIn: () => auth.outranks,
}));
vi.mock("../auth/store.js", () => ({
  readStoreSnapshotOrCorrupt: async () => ({
    generation: "gen-1",
    store: { credentials: { oauth: { access_token: "old-access" } } },
  }),
}));
vi.mock("../auth/oauth.js", () => ({
  startAuthorizationCodeFlow: auth.flow,
  persistVerifiedOAuthSession: auth.save,
  discardIssuedGrant: auth.discard,
  withDiscarded: (error: unknown) => error,
  captureIssuer: () => ({ client_id: "studio" }),
  toStoredUserInfo: (user: object) => user,
}));
vi.mock("@hyperframes/share", () => ({
  reviewClient: ({ access }: { access: () => Promise<{ token: string }> }) => ({
    spaces: async () => {
      const { token } = await access();
      return [{ space_id: token === "new-access" ? auth.bound : "unrelated", bound: true }];
    },
  }),
}));
const { signInToWorkspace } = await import("./shareSwitch.js");

beforeEach(() => {
  auth.source = "file_json";
  auth.outranks = false;
  auth.effective = { access_token: "old-access", loginId: "login-old" };
  auth.bound = "team2";
  for (const spy of [auth.flow, auth.save, auth.discard]) spy.mockReset();
  auth.flow.mockResolvedValue({
    tokens: { access_token: "new-access", refresh_token: "new-refresh" },
    user: { username: "person" },
  });
  auth.save.mockResolvedValue("login-new");
  auth.discard.mockResolvedValue("revoked");
});

it("saves the new login only if no other sign-in or sign-out came after the one it started from", async () => {
  const switched = await signInToWorkspace("team2");

  expect(auth.flow).toHaveBeenCalledWith(
    expect.objectContaining({ workspaceHint: "team2", persist: false }),
  );
  expect(auth.save).toHaveBeenCalledWith(
    expect.objectContaining({ access_token: "new-access" }),
    { username: "person" },
    "gen-1",
    expect.objectContaining({ priorOAuth: { access_token: "old-access" } }),
  );
  expect(auth.discard).not.toHaveBeenCalled();
  expect(JSON.parse(switched.owner)[0]).toBe("person");
});

it("still counts the saved login after a refresh, but not after another sign-in", async () => {
  const switched = await signInToWorkspace("team2");

  auth.effective = { access_token: "new-access", loginId: "login-new" };
  expect(await switched.current()).toBe(true);
  auth.effective = { access_token: "refreshed-access", loginId: "login-new" };
  expect(await switched.current()).toBe(true);
  auth.effective = { access_token: "new-access", loginId: "login-other" };
  expect(await switched.current()).toBe(false);
});

it("hands the new login back when a newer sign-in or sign-out was saved during the switch", async () => {
  auth.save.mockRejectedValue(new AuthError("LOGIN_CHANGED", "Login changed"));

  await expect(signInToWorkspace("team2")).rejects.toMatchObject({
    code: "workspace_not_switched",
    message: expect.stringContaining("Another sign-in changed the workspace"),
  });
  expect(auth.discard).toHaveBeenCalledOnce();
});

it("keeps the old login and hands the new one back when it is for another workspace", async () => {
  auth.bound = "team1";

  await expect(signInToWorkspace("team2")).rejects.toMatchObject({
    code: "workspace_not_switched",
    message: "That sign-in was for another workspace, so nothing changed.",
  });
  expect(auth.save).not.toHaveBeenCalled();
  expect(auth.discard).toHaveBeenCalledWith(
    expect.objectContaining({ access_token: "new-access", refresh_token: "new-refresh" }),
    { client_id: "studio" },
  );
});

it("opens no sign-in when a credential from the environment would still win", async () => {
  auth.outranks = true;

  await expect(signInToWorkspace("team2")).rejects.toMatchObject({
    code: "workspace_not_switched",
  });
  expect(auth.flow).not.toHaveBeenCalled();
});
