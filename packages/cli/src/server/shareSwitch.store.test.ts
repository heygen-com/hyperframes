import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setupTempAuthEnv, writeStore } from "../auth/_test-utils.js";
import { clearOAuth, readStore } from "../auth/store.js";

const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();
const browser = vi.hoisted(() => ({
  whileOpen: async () => {},
  whileChecking: async () => {},
  discard: vi.fn(async () => "revoked" as const),
}));
vi.mock("../auth/oauth.js", async (original) => ({
  ...(await original<typeof import("../auth/oauth.js")>()),
  startAuthorizationCodeFlow: async () => {
    await browser.whileOpen();
    return {
      tokens: { access_token: "new-access", refresh_token: "new-refresh", expires_at: inAnHour() },
      user: { username: "person" },
    };
  },
  discardIssuedGrant: browser.discard,
}));
vi.mock("@hyperframes/share", () => ({
  reviewClient: () => ({
    spaces: async () => {
      await browser.whileChecking();
      return [{ space_id: "team2", bound: true }];
    },
  }),
}));
const { signInToWorkspace } = await import("./shareSwitch.js");

let restore = async () => {};
beforeEach(async () => {
  restore = (await setupTempAuthEnv("hf-share-switch-")).restore;
  await writeStore({ oauth: { access_token: "old-access", expires_at: inAnHour() } });
  browser.whileOpen = async () => {};
  browser.whileChecking = async () => {};
  browser.discard.mockClear();
});
afterEach(() => restore());

const savedAccess = async () => (await readStore()).credentials.oauth?.access_token;

it("saves the switch's login when nothing else changed the sign-in meanwhile", async () => {
  const switched = await signInToWorkspace("team2");

  expect(await savedAccess()).toBe("new-access");
  expect(await switched.current()).toBe(true);
  expect(browser.discard).not.toHaveBeenCalled();
});

it("keeps a sign-in made while the switch's browser was open", async () => {
  browser.whileOpen = () =>
    writeStore({ oauth: { access_token: "other-access", expires_at: inAnHour() } });

  await expect(signInToWorkspace("team2")).rejects.toMatchObject({
    message: expect.stringContaining("Another sign-in changed the workspace"),
  });
  expect(await savedAccess()).toBe("other-access");
  expect(browser.discard).toHaveBeenCalledOnce();
});

it("keeps a sign-out made while the switch checked the workspace", async () => {
  browser.whileChecking = async () => {
    expect(await clearOAuth()).toBe("cleared");
  };

  await expect(signInToWorkspace("team2")).rejects.toMatchObject({
    code: "workspace_not_switched",
  });
  expect(await savedAccess()).toBeUndefined();
  expect(browser.discard).toHaveBeenCalledOnce();
});
