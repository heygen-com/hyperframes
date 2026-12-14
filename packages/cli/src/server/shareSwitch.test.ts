import { beforeEach, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  source: "file_json",
  effective: "old-access",
  bound: "team2",
  flow: vi.fn(),
  save: vi.fn(),
  revoke: vi.fn(),
}));
vi.mock("../auth/resolver.js", () => ({
  resolveCredential: async () => ({
    type: "oauth",
    source: auth.source,
    access_token: auth.effective,
  }),
}));
vi.mock("../auth/oauth.js", () => ({
  startAuthorizationCodeFlow: auth.flow,
  persistVerifiedOAuthSession: auth.save,
  revokeTokens: auth.revoke,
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
  auth.effective = "old-access";
  auth.bound = "team2";
  for (const spy of [auth.flow, auth.save, auth.revoke]) spy.mockReset();
  auth.flow.mockResolvedValue({
    tokens: { access_token: "new-access", refresh_token: "new-refresh" },
    user: { username: "person" },
  });
});

it("saves the new login only once its token is bound to the picked workspace", async () => {
  const stillInEffect = await signInToWorkspace("team2");

  expect(auth.flow).toHaveBeenCalledWith(
    expect.objectContaining({ workspaceHint: "team2", persist: false }),
  );
  expect(auth.save).toHaveBeenCalledOnce();
  expect(auth.revoke).not.toHaveBeenCalled();
  auth.effective = "new-access";
  expect(await stillInEffect()).toBe(true);
  auth.effective = "someone-elses-access";
  expect(await stillInEffect()).toBe(false);
});

it("keeps the old login and hands the new one back when it is for another workspace", async () => {
  auth.bound = "team1";

  await expect(signInToWorkspace("team2")).rejects.toMatchObject({
    code: "workspace_not_switched",
    message: "That sign-in was for another workspace, so nothing changed.",
  });
  expect(auth.save).not.toHaveBeenCalled();
  expect(auth.revoke.mock.calls.map(([token]) => token)).toEqual(["new-access", "new-refresh"]);
});

it("opens no sign-in when a credential from the environment would still win", async () => {
  auth.source = "env_oauth";

  await expect(signInToWorkspace("team2")).rejects.toMatchObject({
    code: "workspace_not_switched",
  });
  expect(auth.flow).not.toHaveBeenCalled();
});
