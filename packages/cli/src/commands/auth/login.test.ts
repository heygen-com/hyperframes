import { promises as fs } from "node:fs";
import { captureIssuer } from "../../auth/oauth.js";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteStore, readStore, storeGeneration, updateStore } from "../../auth/store.js";
import { persistVerifiedOAuthSession as realPersistVerifiedOAuthSession } from "../../auth/oauth.js";
import { setupTempAuthEnv, writeStore, type EnvFixture } from "../../auth/_test-utils.js";
import { CliRuntimeError, registerRootExitRequester } from "../../utils/commandResult.js";

// heygenUserId("alice"): the sha256-derived UUID the web app and Desktop also use.
const ALICE_USER_ID = "2bd806c9-7f0e-50af-9a1f-c3328fa763a9";

// Mock only AuthClient — keep the real store/resolver so the test
// exercises the actual on-disk rollback / persistence behavior.
// `verifyState` controls what `getCurrentUser` returns per test:
//   - reject: throw ErrUnauthenticated (invalid key path)
//   - user:   the /v3/users/me identity returned on success
const verifyState = vi.hoisted(
  () =>
    ({ reject: false, detail: "invalid token", user: { email: "alice@example.com" } }) as {
      reject: boolean;
      detail: string;
      user: Record<string, unknown>;
      whileChecking?: () => Promise<void>;
    },
);

// Spy on the telemetry the login flow emits, so we can assert the identity is
// attributed on success. login.ts imports these via a dynamic import of
// telemetry/index.js; the mock intercepts it.
const telemetry = vi.hoisted(() => ({
  trackAuthLoginStarted: vi.fn(),
  trackAuthLoginCompleted: vi.fn(),
  trackAuthLoginFailed: vi.fn(),
  identifyUser: vi.fn(),
}));
vi.mock("../../telemetry/index.js", () => telemetry);

const deviceChallenge = vi.hoisted(() => ({
  verificationUriComplete: undefined as string | undefined,
}));

const discard = vi.hoisted(() => ({ result: "revoked" as "revoked" | "unconfirmed" }));
const deviceAuth = vi.hoisted(() => ({
  start: vi.fn(async (options?: { onChallenge?: (value: unknown) => void }) => {
    options?.onChallenge?.({
      verificationUri: "https://app.heygen.com/oauth/device",
      ...(deviceChallenge.verificationUriComplete
        ? { verificationUriComplete: deviceChallenge.verificationUriComplete }
        : {}),
      userCode: "ABCD-2345",
    });
    return {
      access_token: "device-at",
      refresh_token: "device-rt",
      token_type: "Bearer",
    };
  }),
  issue: vi.fn(async () => ({
    deviceCode: "device-code",
    userCode: "WXYZ-6789",
    verificationUri: "https://app.heygen.com/oauth/device",
    verificationUriComplete: "https://app.heygen.com/oauth/device?user_code=WXYZ-6789",
    interval: 5,
    expiresAt: Date.now() + 600_000,
  })),
  poll: vi.fn(
    async (
      _issued: { deviceCode: string },
      _opts?: { afterUnredeemedPoll?: (interval: number) => Promise<void> },
    ) => ({
      access_token: "device-at",
      refresh_token: "device-rt",
      token_type: "Bearer",
    }),
  ),
  persist: vi.fn(
    async (...args: Parameters<typeof realPersistVerifiedOAuthSession>): Promise<string> => {
      const opts = args[3];
      if (opts?.verifyOwnership && !(await opts.verifyOwnership())) {
        const { ErrLoginChanged } = await import("../../auth/errors.js");
        throw ErrLoginChanged();
      }
      await opts?.afterCommit?.().catch(() => {});
      return opts?.loginId ?? "mock-login-id";
    },
  ),
  revoke: vi.fn(async (_token: string, _opts?: unknown) => true),
}));

const usersByToken = vi.hoisted((): Record<string, Record<string, unknown>> => ({}));

const browserAuth = vi.hoisted(() => ({
  start: vi.fn(async (_options?: { confirmAccountSwitch?: unknown }) => {
    const tokens = { access_token: "browser-at", token_type: "Bearer" };
    const user = usersByToken[tokens.access_token] ?? verifyState.user;
    const { writeStore: write } = await import("../../auth/_test-utils.js");
    await write({ oauth: { access_token: tokens.access_token }, user });
    return { tokens, user };
  }),
}));

// The device flow's account-switch check: calls are recorded; `io` answers its question from a stream.
const accountSwitch = vi.hoisted(() => ({
  calls: 0,
  io: undefined as { input: NodeJS.ReadableStream; output: NodeJS.WritableStream } | undefined,
}));

// Whether a person can be asked a question; each test that cares sets it.
const terminal = vi.hoisted(() => ({ unattended: false }));
vi.mock("../../utils/attendedTerminal.js", async (orig) => ({
  ...(await orig<typeof import("../../utils/attendedTerminal.js")>()),
  isUnattended: () => terminal.unattended,
}));

vi.mock("../../auth/index.js", async (orig) => {
  const actual = await orig<typeof import("../../auth/index.js")>();
  class MockAuthClient {
    async getCurrentUser(credential: { access_token?: string }): Promise<Record<string, unknown>> {
      await verifyState.whileChecking?.();
      if (verifyState.reject) {
        const { ErrUnauthenticated: rej } = await import("../../auth/errors.js");
        throw rej(verifyState.detail);
      }
      return (credential.access_token && usersByToken[credential.access_token]) || verifyState.user;
    }
  }
  return {
    ...actual,
    AuthClient: MockAuthClient,
    assertOAuthConfiguredOrExit: () => {},
    startAuthorizationCodeFlow: browserAuth.start,
    startDeviceAuthorizationFlow: deviceAuth.start,
    issueDeviceAuthorization: deviceAuth.issue,
    pollIssuedDeviceAuthorization: deviceAuth.poll,
    persistVerifiedOAuthSession: deviceAuth.persist,
    revokeTokens: deviceAuth.revoke,
    assertAccountSwitchAllowed: (
      user: Parameters<typeof actual.assertAccountSwitchAllowed>[0],
      confirm?: (from: string, to: string, io?: unknown) => Promise<boolean>,
    ) => {
      accountSwitch.calls += 1;
      const io = accountSwitch.io;
      const ask = confirm && io ? (from: string, to: string) => confirm(from, to, io) : confirm;
      return actual.assertAccountSwitchAllowed(user, ask);
    },
    discardIssuedGrant: async (
      tokens: { access_token: string; refresh_token?: string },
      oauth: unknown,
    ) => {
      await deviceAuth.revoke(tokens.access_token, { token_type_hint: "access_token", oauth });
      if (tokens.refresh_token) {
        await deviceAuth.revoke(tokens.refresh_token, { token_type_hint: "refresh_token", oauth });
      }
      return discard.result;
    },
  };
});

describe("auth login", () => {
  let dir: string;
  let envFixture: EnvFixture;
  let runtimeEnv: Record<string, string | undefined>;
  let stdinTTYDescriptor: PropertyDescriptor | undefined;
  let stdoutTTYDescriptor: PropertyDescriptor | undefined;

  beforeEach(async () => {
    runtimeEnv = Object.fromEntries(
      [
        "CI",
        "SSH_CONNECTION",
        "SSH_CLIENT",
        "SSH_TTY",
        "BROWSER",
        "HF_NO_BROWSER",
        "CODESPACES",
        "GITHUB_CODESPACES",
        "REMOTE_CONTAINERS",
        "GITPOD_WORKSPACE_ID",
        "container",
        "CODEX_EXEC_SERVER_REMOTE_BASE_URL",
        "SITES_MANAGED_LINUX_CONTAINER",
        "CLAUDECODE",
        "CLAUDE_CODE_CHILD_SESSION",
        "CLAUDE_CODE_ENTRYPOINT",
      ].map((key) => [key, process.env[key]]),
    );
    for (const key of Object.keys(runtimeEnv)) delete process.env[key];
    stdinTTYDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    stdoutTTYDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: true,
    });
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      value: true,
    });
    envFixture = await setupTempAuthEnv("hf-login-");
    dir = envFixture.dir;
    terminal.unattended = false;
    // A queued once-implementation a test never reached would otherwise run in the next test.
    for (const mock of Object.values(deviceAuth)) mock.mockReset();
    accountSwitch.calls = 0;
    accountSwitch.io = undefined;
    verifyState.reject = false;
    verifyState.whileChecking = undefined;
    verifyState.detail = "invalid token";
    verifyState.user = { email: "alice@example.com" };
    deviceChallenge.verificationUriComplete = undefined;
    for (const token of Object.keys(usersByToken)) delete usersByToken[token];
    for (const fn of Object.values(telemetry)) fn.mockClear();
    for (const fn of Object.values(deviceAuth)) fn.mockClear();
    discard.result = "revoked";
    for (const fn of Object.values(browserAuth)) fn.mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await envFixture.restore();
    for (const [key, value] of Object.entries(runtimeEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (stdinTTYDescriptor) Object.defineProperty(process.stdin, "isTTY", stdinTTYDescriptor);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
    if (stdoutTTYDescriptor) Object.defineProperty(process.stdout, "isTTY", stdoutTTYDescriptor);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
  });

  async function runCommand(args: Record<string, unknown>): Promise<void> {
    const cmd = (await import("./login.js")).default;
    // citty command run only reads `args` here.
    await (cmd.run as (ctx: { args: Record<string, unknown> }) => Promise<void>)({
      args,
    });
  }

  async function runLogin(apiKey: string): Promise<void> {
    await runCommand({ "api-key": apiKey });
  }

  it("removes the rejected key on a failed FIRST login (no prior credential)", async () => {
    verifyState.reject = true;
    await expect(runLogin("hg_badkey123")).rejects.toThrow(CliRuntimeError);

    // The store must NOT retain the rejected key — otherwise the next
    // command would silently resolve a known-bad credential.
    const { source } = await readStore();
    expect(source).toBe("absent");
  });

  it("restores the previous credential on a failed re-login", async () => {
    await writeStore({ api_key: "hg_previous_good" });
    verifyState.reject = true;
    await expect(runLogin("hg_newbadkey99")).rejects.toThrow(CliRuntimeError);

    const { credentials } = await readStore();
    expect(credentials.api_key).toBe("hg_previous_good");
  });

  it("leaves a sign-in made while a rejected key was checked in place of rolling back", async () => {
    await writeStore({ api_key: "hg_previous_good" });
    verifyState.reject = true;
    verifyState.whileChecking = () => writeStore({ api_key: "hg_signed_in_meanwhile" });
    await expect(runLogin("hg_newbadkey99")).rejects.toThrow(CliRuntimeError);

    const { credentials } = await readStore();
    expect(credentials.api_key).toBe("hg_signed_in_meanwhile");
  });

  it("never leaks a rejected API key into a concurrent OAuth login or rolls that login back", async () => {
    verifyState.reject = true;
    verifyState.whileChecking = async () => {
      await updateStore(await storeGeneration(), async (read) => ({
        ...(await read()).credentials,
        oauth: { access_token: "oauth_new_at" },
        user: { email: "oauth@example.com" },
      }));
    };
    await expect(runLogin("hg_rejected_key")).rejects.toThrow(CliRuntimeError);

    const { credentials } = await readStore();
    expect(credentials.oauth?.access_token).toBe("oauth_new_at");
    expect(credentials.user).toEqual({ email: "oauth@example.com" });
    expect(credentials.api_key).toBeUndefined();
  });

  it("does not overwrite or relabel a newer OAuth login when an API key finishes verifying", async () => {
    verifyState.user = { email: "older-key@example.com" };
    verifyState.whileChecking = async () => {
      await updateStore(await storeGeneration(), async () => ({
        oauth: { access_token: "newer_oauth_at" },
        user: { email: "newer-oauth@example.com" },
      }));
    };
    await expect(runLogin("hg_goodkey456")).rejects.toThrow(CliRuntimeError);

    const { credentials } = await readStore();
    expect(credentials.oauth?.access_token).toBe("newer_oauth_at");
    expect(credentials.user).toEqual({ email: "newer-oauth@example.com" });
    expect(credentials.api_key).toBeUndefined();
  });

  it("persists the key on a successful login", async () => {
    verifyState.reject = false;
    await runLogin("hg_goodkey456");
    const { credentials } = await readStore();
    expect(credentials.api_key).toBe("hg_goodkey456");
  });

  it("persists the friendly user block from /v3/users/me on a successful login", async () => {
    verifyState.user = {
      email: "jane@example.com",
      first_name: "Jane",
      last_name: "Doe",
      username: "jdoe",
    };
    await runLogin("hg_goodkey456");
    const { credentials } = await readStore();
    expect(credentials.api_key).toBe("hg_goodkey456");
    expect(credentials.user).toEqual({
      email: "jane@example.com",
      first_name: "Jane",
      last_name: "Doe",
      username: "jdoe",
      owner: {
        type: "api_key",
        api_key_id: credentials.api_key_id,
        verified: {
          email: "jane@example.com",
          first_name: "Jane",
          last_name: "Doe",
          username: "jdoe",
        },
      },
    });
  });

  it("clears a stale user block when the new key's identity probe returns nothing", async () => {
    // Prior login left a user block on disk. The new key is valid but
    // /v3/users/me returns no identity fields — the stale block must be
    // cleared so `auth status` can't surface the previous account.
    await writeStore({ api_key: "hg_old", user: { email: "old@example.com" } });
    verifyState.user = {}; // verified, but no identity returned
    await runLogin("hg_newgoodkey");

    const { credentials } = await readStore();
    expect(credentials.api_key).toBe("hg_newgoodkey");
    expect(credentials.user).toBeUndefined();
  });

  it("rollback on a rejected key restores the previous user block too", async () => {
    await writeStore({
      api_key: "hg_prev",
      user: { email: "prev@example.com" },
    });
    verifyState.reject = true;
    await expect(runLogin("hg_badnewkey")).rejects.toThrow(CliRuntimeError);

    const { credentials } = await readStore();
    expect(credentials.api_key).toBe("hg_prev");
    expect(credentials.user).toEqual({ email: "prev@example.com" });
  });

  it("rollback on a rejected key preserves a prior foreign top-level key (no known credential)", async () => {
    // The prior file held ONLY a future/foreign top-level key — no
    // api_key, no oauth. A rejected new key must roll back WITHOUT
    // deleting the file, or the foreign credential another CLI owns is
    // clobbered. (Before the fix, rollback deleted the file because
    // neither api_key nor oauth was present.)
    await fs.writeFile(
      join(dir, "credentials"),
      JSON.stringify({ future_credential: { token: "owned_by_other_cli" } }),
      { mode: 0o600 },
    );
    verifyState.reject = true;
    await expect(runLogin("hg_badnewkey")).rejects.toThrow(CliRuntimeError);

    const onDisk = JSON.parse(await fs.readFile(join(dir, "credentials"), "utf8"));
    expect(onDisk.api_key).toBeUndefined();
    expect(onDisk.future_credential).toEqual({ token: "owned_by_other_cli" });
  });

  it("attributes a successful login to the username's HyperFrames user id", async () => {
    verifyState.user = { email: "Alice@Example.com", username: "alice" };
    await runLogin("hg_goodkey456");
    expect(telemetry.identifyUser).toHaveBeenCalledWith(ALICE_USER_ID, {
      email: "alice@example.com",
      heygen_username: "alice",
    });
    expect(telemetry.trackAuthLoginCompleted).toHaveBeenCalledWith("api_key", ALICE_USER_ID);
  });

  it("falls back to the email when the account has no username", async () => {
    verifyState.user = { email: "alice@example.com" };
    await runLogin("hg_goodkey456");
    expect(telemetry.identifyUser).toHaveBeenCalledWith("alice@example.com", {
      email: "alice@example.com",
    });
    expect(telemetry.trackAuthLoginCompleted).toHaveBeenCalledWith("api_key", "alice@example.com");
  });

  it("does not identify when the identity probe returns nothing", async () => {
    verifyState.user = {}; // verified key, but no identity fields
    await runLogin("hg_goodkey456");
    expect(telemetry.identifyUser).not.toHaveBeenCalled();
    expect(telemetry.trackAuthLoginCompleted).toHaveBeenCalledWith("api_key", undefined);
  });

  it("records a rejected key as failed and never identifies", async () => {
    verifyState.reject = true;
    await expect(runLogin("hg_badkey123")).rejects.toThrow(CliRuntimeError);
    expect(telemetry.identifyUser).not.toHaveBeenCalled();
    expect(telemetry.trackAuthLoginFailed).toHaveBeenCalledWith("api_key", "rejected");
  });

  it("preserves an unknown/foreign top-level key across a successful re-login", async () => {
    // Cross-CLI invariant end-to-end: a key heygen-cli (or a future
    // version) wrote must survive a hyperframes-cli login round-trip.
    await fs.writeFile(join(dir, "credentials"), JSON.stringify({ future_field: { x: 1 } }), {
      mode: 0o600,
    });
    verifyState.user = { email: "jane@example.com" };
    await runLogin("hg_goodkey456");

    const onDisk = JSON.parse(await fs.readFile(join(dir, "credentials"), "utf8"));
    expect(onDisk.api_key).toBe("hg_goodkey456");
    expect(onDisk.user).toEqual({
      email: "jane@example.com",
      owner: {
        type: "api_key",
        api_key_id: onDisk.api_key_id,
        verified: { email: "jane@example.com" },
      },
    });
    expect(onDisk.future_field).toEqual({ x: 1 });
  });

  it("does not overwrite a concurrent logout that finishes during API-key verification", async () => {
    await writeStore({ api_key: "hg_initial" });
    const origGetCurrentUser = (await import("../../auth/index.js")).AuthClient.prototype
      .getCurrentUser;
    const spy = vi
      .spyOn((await import("../../auth/index.js")).AuthClient.prototype, "getCurrentUser")
      .mockImplementationOnce(async function (this: unknown, cred) {
        await deleteStore();
        return origGetCurrentUser.call(this, cred);
      });
    try {
      await expect(runLogin("hg_concurrent_key")).rejects.toThrow(CliRuntimeError);
    } finally {
      spy.mockRestore();
    }
    expect(await readStore()).toEqual({ credentials: {}, source: "absent" });
  });

  it("uses a device code in a remote terminal, where no browser callback can arrive", async () => {
    process.env["SSH_CONNECTION"] = "192.0.2.1 1234 192.0.2.2 22";
    await runCommand({});
    expect(deviceAuth.start).toHaveBeenCalledOnce();
    expect(browserAuth.start).not.toHaveBeenCalled();
  });

  it.each([
    "CODESPACES",
    "GITHUB_CODESPACES",
    "REMOTE_CONTAINERS",
    "GITPOD_WORKSPACE_ID",
    "container",
  ])("uses a device code in the %s remote environment", async (name) => {
    process.env[name] = "true";
    await runCommand({});
    expect(deviceAuth.start).toHaveBeenCalledOnce();
    expect(browserAuth.start).not.toHaveBeenCalled();
  });

  it.each(["CODEX_EXEC_SERVER_REMOTE_BASE_URL", "SITES_MANAGED_LINUX_CONTAINER"])(
    "in a managed cloud sandbox (%s), hands the code off and finishes on the next run",
    async (name) => {
      process.env[name] =
        name === "SITES_MANAGED_LINUX_CONTAINER" ? "1" : "https://example.test/api";
      Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: undefined });

      await runCommand({});
      expect(deviceAuth.start).not.toHaveBeenCalled();
      expect(deviceAuth.poll).not.toHaveBeenCalled();
      expect(deviceAuth.persist).not.toHaveBeenCalled();
      const printed = vi.mocked(console.log).mock.calls.flat().join("\n");
      expect(printed).toContain("WXYZ-6789");
      expect(printed).toContain("run `npx hyperframes auth login` again");
      await expect(fs.stat(join(dir, "device-login-v2.json"))).resolves.toBeTruthy();

      await runCommand({});
      expect(deviceAuth.issue).toHaveBeenCalledOnce();
      expect(deviceAuth.poll).toHaveBeenCalledWith(
        expect.objectContaining({ deviceCode: "device-code" }),
        expect.objectContaining({ beforePoll: expect.any(Function) }),
      );
      expect(deviceAuth.persist).toHaveBeenCalledOnce();
      await expect(fs.stat(join(dir, "device-login-v2.json"))).rejects.toThrow();
    },
  );

  it("drops a pre-upgrade handed-off code with no starting generation and issues a fenced one", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    await fs.writeFile(
      join(dir, "device-login.json"),
      JSON.stringify({
        deviceCode: "legacy-unfenced",
        userCode: "OLD-1111",
        verificationUri: "https://app.heygen.com/oauth/device",
        interval: 5,
        expiresAt: Date.now() + 600_000,
      }),
    );
    await runCommand({});
    expect(deviceAuth.poll).not.toHaveBeenCalled();
    expect(deviceAuth.issue).toHaveBeenCalledOnce();
    await expect(fs.stat(join(dir, "device-login.json"))).rejects.toMatchObject({ code: "ENOENT" });
    const saved = JSON.parse(await fs.readFile(join(dir, "device-login-v2.json"), "utf8"));
    expect(typeof saved.started).toBe("string");
    expect(saved.started.length).toBeGreaterThan(0);
  });

  it("drops a handed-off code that expired and asks for a new one", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    await fs.writeFile(
      join(dir, "device-login-v2.json"),
      JSON.stringify({
        deviceCode: "old",
        userCode: "OLD-0000",
        verificationUri: "https://app.heygen.com/oauth/device",
        interval: 5,
        expiresAt: Date.now() - 1,
      }),
    );
    await runCommand({});
    expect(deviceAuth.poll).not.toHaveBeenCalled();
    expect(deviceAuth.issue).toHaveBeenCalledOnce();
  });

  it("keeps a handed-off code when the poll never reached the server, and shows its link again", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    await runCommand({});
    vi.mocked(console.log).mockClear();
    const { ErrDeviceAuthFailed } = await import("../../auth/errors.js");
    deviceAuth.poll.mockRejectedValueOnce(
      ErrDeviceAuthFailed("lost contact with the authorization server", {
        pollOutcome: "transient",
      }),
    );
    await expect(runCommand({})).rejects.toThrow();
    const printed = stripVTControlCharacters(vi.mocked(console.log).mock.calls.flat().join("\n"));
    expect(printed).toContain("Finishing sign-in with code WXYZ-6789");
    expect(printed).toContain("oauth/device?user_code=WXYZ-6789");
    await expect(fs.stat(join(dir, "device-login-v2.json"))).resolves.toBeTruthy();
  });

  // fails without the fix: a resumed command saved the issued interval, not the slow_down's longer one.
  it("saves the slower interval a resumed poll was asked for, for the next command", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    await runCommand({});
    const { ErrDeviceAuthFailed } = await import("../../auth/errors.js");
    deviceAuth.poll.mockImplementationOnce(async (_issued, opts) => {
      await opts?.afterUnredeemedPoll?.(25);
      throw ErrDeviceAuthFailed("lost contact with the authorization server", {
        pollOutcome: "transient",
      });
    });
    await expect(runCommand({})).rejects.toThrow();
    const saved = JSON.parse(await fs.readFile(join(dir, "device-login-v2.json"), "utf8"));
    expect(saved.interval).toBe(25);
  });

  it("names the configured credentials file without advising deletion on a read error", async () => {
    const path = join(dir, "credentials");
    await fs.mkdir(path);
    await expect(runCommand({ device: true })).rejects.toThrow(CliRuntimeError);
    const printed = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(printed).toContain(path);
    expect(printed).toContain("permissions");
    expect(printed).not.toContain("Delete");
  });

  it("keeps the API key if a second credentials read would fail during OAuth commit", async () => {
    await writeStore({ api_key: "hg_retained" });
    const started = await storeGeneration();
    const original = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<Buffer>;
    let reads = 0;
    const spy = vi.spyOn(fs, "readFile").mockImplementation((async (...args: unknown[]) => {
      if (String(args[0]) === join(dir, "credentials") && ++reads === 2)
        throw Object.assign(new Error("read failed"), { code: "EIO" });
      return original(...args);
    }) as typeof fs.readFile);
    try {
      await realPersistVerifiedOAuthSession(
        { access_token: "new-at" },
        { email: "a@example.com" },
        started,
      );
    } finally {
      spy.mockRestore();
    }
    expect((await readStore()).credentials).toMatchObject({
      api_key: "hg_retained",
      oauth: { access_token: "new-at" },
    });
  });

  // fails without the fix: an unreadable pending file on the first claim printed no recovery hint.
  it("names the pending file and how to fix it when the first claim cannot read it", async () => {
    await fs.mkdir(join(dir, "device-login-v2.json"));
    telemetry.trackAuthLoginStarted.mockClear();
    await expect(runCommand({ device: true })).rejects.toThrow(CliRuntimeError);
    const printed = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(printed).toContain("device-login-v2.json");
    expect(printed).toContain("Fix or remove that file");
    expect(telemetry.trackAuthLoginStarted).toHaveBeenCalledExactlyOnceWith("device");
    expect(telemetry.trackAuthLoginFailed).toHaveBeenLastCalledWith("device", "flow_error");
  });

  // fails without the fix: a resumed command printed a code that expired after it was claimed.
  it("prints no handed-off code that expired before it is shown", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    await runCommand({});
    vi.mocked(console.log).mockClear();
    const realNow = Date.now();
    let offset = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow + offset);
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, "rename").mockImplementationOnce(async (from, to) => {
      await rename(from, to);
      offset = 24 * 60 * 60 * 1000;
    });
    await expect(runCommand({})).rejects.toThrow();
    const printed = stripVTControlCharacters(vi.mocked(console.log).mock.calls.flat().join("\n"));
    expect(printed).not.toContain("WXYZ-6789");
    expect(deviceAuth.poll).not.toHaveBeenCalled();
  });

  it("drops a handed-off code that was denied", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    await runCommand({});
    deviceAuth.poll.mockRejectedValueOnce(
      new Error("Device authorization failed: access was denied"),
    );
    await expect(runCommand({})).rejects.toThrow();
    await expect(fs.stat(join(dir, "device-login-v2.json"))).rejects.toThrow();
  });

  it("lets a coding agent on this machine open the browser sign-in without a terminal", async () => {
    process.env["CLAUDE_CODE_CHILD_SESSION"] = "1";
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: undefined });
    await runCommand({});
    expect(browserAuth.start).toHaveBeenCalledOnce();
  });

  // fails without the fix: the command gave the sign-in no way to ask before changing accounts.
  it("lets the browser sign-in ask a person at the terminal before it changes accounts", async () => {
    terminal.unattended = false;
    await runCommand({});
    expect(browserAuth.start.mock.calls[0]?.[0]?.confirmAccountSwitch).toBeTypeOf("function");
  });

  describe("the question before a sign-in changes accounts", () => {
    type Ask = (
      from: string,
      to: string,
      io: { input: PassThrough; output: PassThrough },
    ) => Promise<boolean>;

    /** Asks the command's own question and gives it `typed` (null: the input just ends). */
    async function answerTo(typed: string | null): Promise<boolean | "never answered"> {
      terminal.unattended = false;
      await runCommand({});
      const ask = browserAuth.start.mock.calls[0]?.[0]?.confirmAccountSwitch as Ask;
      const input = new PassThrough();
      const output = new PassThrough();
      output.resume();
      const answered = ask("alice@example.com", "bob@example.com", { input, output });
      if (typed === null) input.end();
      else input.write(typed);
      const unanswered = new Promise<"never answered">((resolve) =>
        setTimeout(() => resolve("never answered"), 500),
      );
      return Promise.race([answered, unanswered]);
    }

    it.each(["y\n", "Y\n", "yes\n", " YES \n"])("takes %j as a yes", async (typed) => {
      expect(await answerTo(typed)).toBe(true);
    });

    it.each(["n\n", "\n", "yep\n", "no\n"])("takes %j as a no", async (typed) => {
      expect(await answerTo(typed)).toBe(false);
    });

    // fails without the fix: input that ended left the question unanswered for good.
    it("takes input that ends as a no", async () => {
      expect(await answerTo(null)).toBe(false);
    });
  });

  it("gives the browser sign-in nobody to ask when no person is at the terminal", async () => {
    terminal.unattended = true;
    await runCommand({});
    expect(browserAuth.start.mock.calls[0]?.[0]).toEqual({ confirmAccountSwitch: undefined });
  });

  it("keeps a coding agent in CI off the browser sign-in", async () => {
    process.env["CLAUDE_CODE_CHILD_SESSION"] = "1";
    process.env["CI"] = "true";
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: undefined });
    await expect(runCommand({})).rejects.toThrow(/Invalid command usage/);
    expect(browserAuth.start).not.toHaveBeenCalled();
  });

  it("opens verification_uri_complete without asking the user to re-enter the code", async () => {
    deviceChallenge.verificationUriComplete =
      "https://app.heygen.com/oauth/device?user_code=ABCD-2345";

    await runCommand({ device: true });

    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining("https://app.heygen.com/oauth/device?user_code=ABCD-2345"),
    );
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("Enter code"));
  });

  it("verifies the device token before persisting it", async () => {
    const started = await storeGeneration();
    verifyState.user = { email: "device@example.com" };
    await runCommand({ device: true });

    expect(deviceAuth.start).toHaveBeenCalledOnce();
    expect(deviceAuth.persist).toHaveBeenCalledWith(
      expect.objectContaining({ access_token: "device-at" }),
      expect.objectContaining({ email: "device@example.com" }),
      started,
      { issuer: captureIssuer(), checkedGeneration: started },
    );
    expect(deviceAuth.revoke).not.toHaveBeenCalled();
    expect(telemetry.trackAuthLoginCompleted).toHaveBeenCalledWith("device", "device@example.com");
  });

  it("rejects a stale handed-off sandbox device login before polling when another sign-in intervened", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    const started = await storeGeneration();
    await runCommand({});

    await updateStore(started, async () => ({ oauth: { access_token: "newer_at" } }));
    await expect(runCommand({})).rejects.toThrow(CliRuntimeError);
    expect(deviceAuth.poll).not.toHaveBeenCalled();
    expect(deviceAuth.persist).not.toHaveBeenCalled();
    await expect(fs.stat(join(dir, "device-login-v2.json"))).rejects.toThrow();
    expect((await readStore()).credentials.oauth?.access_token).toBe("newer_at");
  });

  it("does not delete a newer pending device handoff written before stale cleanup runs", async () => {
    const { claimPendingDeviceLogin, clearPendingDeviceLogin, savePendingDeviceLogin } =
      await vi.importActual<typeof import("../../auth/devicePending.js")>(
        "../../auth/devicePending.js",
      );
    const started = await storeGeneration();
    const firstSave = await savePendingDeviceLogin(
      {
        deviceCode: "old-device-code",
        userCode: "OLD-1111",
        verificationUri: "https://app.heygen.com/oauth/device",
        interval: 5,
        expiresAt: Date.now() + 60_000,
      },
      started,
    );
    if (!firstSave.saved) throw new Error("expected saved");
    const firstClaim = await claimPendingDeviceLogin();
    if (firstClaim.status !== "claimed") throw new Error("expected claimed");

    // Replace disk with a newer pending file (different loginId / claimedBy).
    await fs.writeFile(
      join(dir, "device-login-v2.json"),
      JSON.stringify({
        ...firstSave.pending,
        deviceCode: "new-device-code",
        userCode: "NEW-2222",
        verificationUri: "https://app.heygen.com/oauth/device",
        interval: 5,
        expiresAt: Date.now() + 60_000,
        started,
        loginId: "new-login-id",
      }),
      { mode: 0o600 },
    );
    await clearPendingDeviceLogin(firstClaim.pending);
    const remaining = JSON.parse(await fs.readFile(join(dir, "device-login-v2.json"), "utf8")) as {
      deviceCode: string;
    };
    expect(remaining.deviceCode).toBe("new-device-code");
  });

  it("handles JSON null pending files cleanly and cleans up temp files when save rename fails", async () => {
    const { claimPendingDeviceLogin, savePendingDeviceLogin } = await vi.importActual<
      typeof import("../../auth/devicePending.js")
    >("../../auth/devicePending.js");
    await fs.writeFile(join(dir, "device-login-v2.json"), "null", { mode: 0o600 });
    expect((await claimPendingDeviceLogin()).status).toBe("none");
    await expect(fs.stat(join(dir, "device-login-v2.json"))).rejects.toThrow();

    const started = await storeGeneration();
    const realRename = fs.rename.bind(fs);
    const spy = vi.spyOn(fs, "rename").mockImplementation(async (oldPath, newPath) => {
      if (String(newPath).endsWith("device-login-v2.json")) {
        throw new Error("simulated pending rename failure");
      }
      return realRename(oldPath, newPath);
    });
    try {
      await expect(
        savePendingDeviceLogin(
          {
            deviceCode: "dc-fail",
            userCode: "FAIL-1234",
            verificationUri: "https://app.heygen.com/oauth/device",
            interval: 5,
            expiresAt: Date.now() + 60_000,
          },
          started,
        ),
      ).rejects.toThrow(/simulated pending rename failure/);
    } finally {
      spy.mockRestore();
    }
    const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });

  it("does not overwrite a winning pending handoff when two sandbox issuances overlap", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    let firstEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    deviceAuth.issue
      .mockImplementationOnce(async () => {
        firstEntered();
        await gate;
        return {
          deviceCode: "slow-code",
          userCode: "SLOW-1111",
          verificationUri: "https://app.heygen.com/oauth/device",
          verificationUriComplete: "https://app.heygen.com/oauth/device?user_code=SLOW-1111",
          interval: 5,
          expiresAt: Date.now() + 60_000,
        };
      })
      .mockImplementationOnce(async () => ({
        deviceCode: "fast-code",
        userCode: "FAST-2222",
        verificationUri: "https://app.heygen.com/oauth/device",
        verificationUriComplete: "https://app.heygen.com/oauth/device?user_code=FAST-2222",
        interval: 5,
        expiresAt: Date.now() + 60_000,
      }));

    const first = runCommand({});
    await entered;
    try {
      await runCommand({});
    } finally {
      releaseFirst();
    }
    await expect(first).rejects.toThrow(CliRuntimeError);

    const saved = JSON.parse(await fs.readFile(join(dir, "device-login-v2.json"), "utf8")) as {
      deviceCode: string;
    };
    expect(saved.deviceCode).toBe("fast-code");
    const printed = vi
      .mocked(console.log)
      .mock.calls.map((c) => c.join(" "))
      .join("\n");
    expect(printed).toContain("FAST-2222");
    expect(printed).not.toContain("SLOW-1111");
  });

  it("keeps and completes a handed-off device login after a background refresh of the same OAuth session", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    await writeStore({
      oauth: { access_token: "old_at", refresh_token: "old_rt", login_id: "same-session" },
    });
    await runCommand({});

    await updateStore(await storeGeneration(), async (read) => ({
      ...(await read()).credentials,
      oauth: {
        ...(await read()).credentials.oauth!,
        access_token: "refreshed_at",
        refresh_token: "refreshed_rt",
      },
    }));

    const { persistVerifiedOAuthSession } =
      await vi.importActual<typeof import("../../auth/oauth.js")>("../../auth/oauth.js");
    deviceAuth.persist.mockImplementationOnce(async (tokens, user, expected, opts) =>
      persistVerifiedOAuthSession(
        tokens as Parameters<typeof persistVerifiedOAuthSession>[0],
        user as Parameters<typeof persistVerifiedOAuthSession>[1],
        expected as Parameters<typeof persistVerifiedOAuthSession>[2],
        opts as Parameters<typeof persistVerifiedOAuthSession>[3],
      ),
    );

    await runCommand({});
    expect((await readStore()).credentials.oauth?.access_token).toBe("device-at");
  });

  it("revokes a handed-off sandbox device login if another sign-in finishes while polling", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    const started = await storeGeneration();
    await runCommand({});

    deviceAuth.poll.mockImplementationOnce(async () => {
      await updateStore(started, async () => ({ oauth: { access_token: "during_poll_at" } }));
      return { access_token: "device-at", refresh_token: "device-rt", token_type: "Bearer" };
    });
    const { persistVerifiedOAuthSession } =
      await vi.importActual<typeof import("../../auth/oauth.js")>("../../auth/oauth.js");
    deviceAuth.persist.mockImplementationOnce(async (tokens, user, expected) =>
      persistVerifiedOAuthSession(
        tokens as Parameters<typeof persistVerifiedOAuthSession>[0],
        user as Parameters<typeof persistVerifiedOAuthSession>[1],
        expected as Parameters<typeof persistVerifiedOAuthSession>[2],
      ),
    );

    await expect(runCommand({})).rejects.toThrow(CliRuntimeError);
    expect(deviceAuth.persist).toHaveBeenCalledWith(
      expect.objectContaining({ access_token: "device-at" }),
      expect.objectContaining({ email: "alice@example.com" }),
      started,
      expect.objectContaining({ verifyOwnership: expect.any(Function) }),
    );
    expect(deviceAuth.revoke).toHaveBeenCalledWith(
      "device-at",
      expect.objectContaining({ token_type_hint: "access_token" }),
    );
    expect((await readStore()).credentials.oauth?.access_token).toBe("during_poll_at");
  });

  it("revokes and never persists a device token that identity verification rejects", async () => {
    verifyState.reject = true;
    await expect(runCommand({ device: true })).rejects.toThrow(CliRuntimeError);

    expect(deviceAuth.persist).not.toHaveBeenCalled();
    expect(deviceAuth.revoke).toHaveBeenCalledTimes(2);
    expect(deviceAuth.revoke).toHaveBeenNthCalledWith(
      1,
      "device-at",
      expect.objectContaining({ token_type_hint: "access_token", oauth: captureIssuer() }),
    );
    expect(deviceAuth.revoke).toHaveBeenNthCalledWith(
      2,
      "device-rt",
      expect.objectContaining({ token_type_hint: "refresh_token", oauth: captureIssuer() }),
    );
    expect(telemetry.trackAuthLoginFailed).toHaveBeenCalledWith("device", "rejected");
  });

  it("saves a device re-sign-in over a saved OAuth login after a mid-flow refresh and rejects a competing login", async () => {
    await writeStore({
      user: { email: "device@example.com" },
      oauth: { access_token: "old-at", refresh_token: "old-rt", login_id: "same-login" },
    });
    deviceAuth.start.mockImplementationOnce(async () => {
      await writeStore({
        user: { email: "device@example.com" },
        oauth: {
          access_token: "refreshed-at",
          refresh_token: "rotated-rt",
          login_id: "same-login",
        },
      });
      return { access_token: "device-at", refresh_token: "device-rt", token_type: "Bearer" };
    });
    deviceAuth.persist.mockImplementationOnce((...args) =>
      realPersistVerifiedOAuthSession(...args),
    );

    verifyState.user = { email: "device@example.com" };
    await runCommand({ device: true });

    expect(deviceAuth.revoke).not.toHaveBeenCalled();
    expect((await readStore()).credentials.oauth?.access_token).toBe("device-at");

    // Competing OAuth login during the device wait must still refuse and revoke the device tokens.
    deviceAuth.start.mockImplementationOnce(async () => {
      await writeStore({
        user: { email: "device@example.com" },
        oauth: {
          access_token: "competing-at",
          refresh_token: "competing-rt",
          login_id: "other-login",
        },
      });
      return {
        access_token: "stale-device-at",
        refresh_token: "stale-device-rt",
        token_type: "Bearer",
      };
    });
    deviceAuth.persist.mockImplementationOnce((...args) =>
      realPersistVerifiedOAuthSession(...args),
    );

    await expect(runCommand({ device: true })).rejects.toThrow(CliRuntimeError);
    expect(deviceAuth.revoke).toHaveBeenCalledTimes(2);
    expect((await readStore()).credentials.oauth?.access_token).toBe("competing-at");
  });

  // fails without the fix: a device save failure said "it was revoked" when no revoke was confirmed.
  it("says revoking was not confirmed when the device save fails and the revoke is not confirmed", async () => {
    await writeStore({ oauth: { access_token: "old-at", login_id: "same-login" } });
    deviceAuth.start.mockImplementationOnce(async () => {
      await writeStore({
        user: { email: "device@example.com" },
        oauth: { access_token: "competing-at", login_id: "other-login" },
      });
      return { access_token: "device-at", refresh_token: "device-rt", token_type: "Bearer" };
    });
    deviceAuth.persist.mockImplementationOnce((...args) =>
      realPersistVerifiedOAuthSession(...args),
    );
    discard.result = "unconfirmed";
    verifyState.user = { email: "device@example.com" };

    await expect(runCommand({ device: true })).rejects.toThrow(CliRuntimeError);
    const printed = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(printed).toContain("revoking it was not confirmed");
    expect(printed).not.toContain("it was revoked");
    expect(deviceAuth.revoke).toHaveBeenCalledWith(
      "device-at",
      expect.objectContaining({
        oauth: expect.objectContaining({ client_id: expect.any(String) }),
      }),
    );
  });

  it("reports the account a browser login just signed in, not a host token in the environment", async () => {
    process.env["HEYGEN_ACCESS_TOKEN"] = "env-at";
    usersByToken["env-at"] = { email: "a@example.com" };
    usersByToken["browser-at"] = { email: "b@example.com" };
    await runCommand({});

    const { credentials } = await readStore();
    expect(credentials.oauth?.access_token).toBe("browser-at");
    expect(credentials.user?.email).toBe("b@example.com");
    expect(telemetry.trackAuthLoginCompleted).toHaveBeenCalledWith("oauth", "b@example.com");
  });

  it("tells a timed-out browser login how to recover", async () => {
    browserAuth.start.mockRejectedValueOnce(new Error("OAuth callback timed out after 60 minutes"));
    await expect(runCommand({})).rejects.toThrow();
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("Run `hyperframes auth login` again"),
    );
    expect(telemetry.trackAuthLoginFailed).toHaveBeenCalledWith("oauth", "flow_timeout");
  });

  it("does not offer the recovery line for other browser login failures", async () => {
    browserAuth.start.mockRejectedValueOnce(
      new Error("OAuth state mismatch — possible CSRF, aborting."),
    );
    await expect(runCommand({})).rejects.toThrow();
    expect(console.error).not.toHaveBeenCalledWith(
      expect.stringContaining("hyperframes auth login"),
    );
    expect(telemetry.trackAuthLoginFailed).toHaveBeenCalledWith("oauth", "flow_error");
  });

  it("prints a browser login failure with control characters as visible escapes", async () => {
    const esc = String.fromCharCode(27);
    browserAuth.start.mockRejectedValueOnce(new Error(`denied ${esc}]0;x\x07 by\r\nproxy`));
    await expect(runCommand({})).rejects.toThrow();
    const printed = vi
      .mocked(console.error)
      .mock.calls.map((call) => call.join(" "))
      .join("\n");

    expect(printed.replace(new RegExp(`${esc}\\[[0-9;]*m`, "g"), "")).not.toContain(esc);
    expect(printed).toContain("denied \\x1b]0;x\\x07 by\\x0d\nproxy");
  });

  it("records Ctrl+C during the browser wait as aborted and exits", async () => {
    const exit = vi.fn();
    registerRootExitRequester(exit);
    const before = process.listeners("SIGINT");
    browserAuth.start.mockImplementationOnce(async () => {
      const added = process.listeners("SIGINT").filter((listener) => !before.includes(listener));
      added[0]?.("SIGINT");
      throw new Error("interrupted");
    });

    await expect(runCommand({})).rejects.toThrow();

    expect(telemetry.trackAuthLoginFailed).toHaveBeenCalledWith("oauth", "aborted");
    expect(exit).toHaveBeenCalledWith(130);
    expect(process.listeners("SIGINT")).toEqual(before);
  });

  it("names sign-in, not a flag nobody passed, when CI refuses a remote device login", async () => {
    process.env["CI"] = "true";
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    await expect(runCommand({})).rejects.toThrow(/Invalid command usage/);
    const said = vi.mocked(console.error).mock.calls.flat().join("\n");
    expect(said).toContain("Sign-in needs a person");
    expect(said).not.toContain("--device");
  });

  it("refuses device authorization in CI", async () => {
    process.env["CI"] = "true";
    await expect(runCommand({ device: true })).rejects.toThrow(/Invalid command usage/);
    expect(deviceAuth.start).not.toHaveBeenCalled();
  });

  it("does not treat CI=false as an unattended environment", async () => {
    process.env["CI"] = "false";
    await runCommand({ device: true });
    expect(deviceAuth.start).toHaveBeenCalledOnce();
  });

  it("runs device authorization without a terminal, where only a URL and code are printed", async () => {
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: undefined });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: undefined });
    await runCommand({ device: true });
    expect(deviceAuth.start).toHaveBeenCalledOnce();
  });

  describe("lines printed for people", () => {
    const ESC = String.fromCharCode(27);
    const ODD = `od${ESC}[2Jd\x07`;
    const SHOWN = "od\\x1b[2Jd\\x07";
    const printed = (fn: typeof console.log): string =>
      vi
        .mocked(fn)
        .mock.calls.map((call) => call.join(" "))
        .join("\n")
        .replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
    const expectShown = (fn: typeof console.log, lead: string): void => {
      const text = printed(fn);
      expect(text).toContain(lead);
      expect(text).toContain(SHOWN);
      expect(text).not.toContain(ESC);
      expect(text).not.toContain("\x07");
    };

    // fails without the fix: the address and the code reach the terminal as they arrived.
    it("shows control characters in the device address and code as text", async () => {
      deviceAuth.start.mockImplementationOnce(async (options) => {
        options?.onChallenge?.({ verificationUri: `https://example.com/${ODD}`, userCode: ODD });
        return { access_token: "device-at", refresh_token: "device-rt", token_type: "Bearer" };
      });
      await runCommand({ device: true });
      expectShown(console.log, "Open https://example.com/");
      expect(printed(console.log)).toContain(`Enter code ${SHOWN}.`);
    });

    // fails without the fix: the raw message is printed.
    it("shows control characters in a failed device authorization as text", async () => {
      deviceAuth.start.mockRejectedValueOnce(new Error(`refused ${ODD}`));
      await expect(runCommand({ device: true })).rejects.toThrow(CliRuntimeError);
      expectShown(console.error, "refused ");
    });

    // fails without the fix: the raw reason is printed.
    it("shows control characters in an unverified device session's reason as text", async () => {
      verifyState.reject = true;
      verifyState.detail = ODD;
      await expect(runCommand({ device: true })).rejects.toThrow(CliRuntimeError);
      expectShown(console.error, "no credential was saved; it was revoked.");
    });

    // fails without the fix: the raw reason is printed.
    it("shows control characters in an unsaved device session's reason as text", async () => {
      deviceAuth.persist.mockRejectedValueOnce(new Error(`disk ${ODD}`));
      await expect(runCommand({ device: true })).rejects.toThrow(CliRuntimeError);
      expectShown(console.error, "it was revoked. disk ");
    });

    // fails without the fix: the account name is printed as it arrived.
    it.each([
      ["device", { device: true }, "Signed in as "],
      ["browser", {}, "Signed in as "],
      ["API key", { "api-key": "hg_goodkey456" }, "Authenticated as "],
    ])(
      "shows control characters in the %s sign-in's account name as text",
      async (_, args, lead) => {
        verifyState.user = { email: `${ODD}@example.com` };
        await runCommand(args);
        expectShown(console.log, `${lead}${SHOWN}@example.com.`);
      },
    );

    // fails without the fix: the raw reason is printed.
    it("shows control characters in a rejected API key's reason as text", async () => {
      verifyState.reject = true;
      verifyState.detail = ODD;
      await expect(runLogin("hg_badkey123")).rejects.toThrow(CliRuntimeError);
      expectShown(console.error, "HeyGen rejected the API key.");
    });
  });

  it("refuses and revokes a pending device redemption when ownership is lost before credential commit", async () => {
    const { savePendingDeviceLogin } = await import("../../auth/devicePending.js");
    const started = await storeGeneration();
    const first = await savePendingDeviceLogin(
      {
        deviceCode: "code-1",
        userCode: "AAAA-1111",
        verificationUri: "https://app.heygen.com/oauth/device",
        interval: 5,
        expiresAt: Date.now() + 600_000,
      },
      started,
    );
    if (!first.saved) throw new Error("expected saved");
    deviceAuth.poll.mockImplementationOnce(async () => {
      // Another process overwrites the pending file while code-1 is polling (store generation unchanged).
      await fs.writeFile(
        join(dir, "device-login-v2.json"),
        JSON.stringify({
          ...first.pending,
          deviceCode: "code-2",
          userCode: "BBBB-2222",
          verificationUri: "https://app.heygen.com/oauth/device",
          interval: 5,
          expiresAt: Date.now() + 600_000,
          started,
          loginId: "other-login-id",
        }),
        { mode: 0o600 },
      );
      return {
        access_token: "stale-code1-at",
        refresh_token: "stale-code1-rt",
        token_type: "Bearer",
      };
    });
    deviceAuth.persist.mockImplementationOnce((...args) =>
      realPersistVerifiedOAuthSession(...args),
    );

    await expect(runCommand({ device: true })).rejects.toThrow(CliRuntimeError);
    expect(deviceAuth.revoke).toHaveBeenCalledTimes(2);
    expect((await readStore()).source).toBe("absent");
    const remaining = JSON.parse(await fs.readFile(join(dir, "device-login-v2.json"), "utf8")) as {
      deviceCode: string;
    };
    expect(remaining.deviceCode).toBe("code-2");
  });

  it("refuses to print or save a device challenge superseded by logout during issuance", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    deviceAuth.issue.mockImplementationOnce(async () => {
      await deleteStore();
      return {
        deviceCode: "superseded-code",
        userCode: "GONE-9999",
        verificationUri: "https://app.heygen.com/oauth/device",
        verificationUriComplete: "https://app.heygen.com/oauth/device?user_code=GONE-9999",
        interval: 5,
        expiresAt: Date.now() + 600_000,
      };
    });

    await expect(runCommand({})).rejects.toThrow(CliRuntimeError);
    await expect(fs.stat(join(dir, "device-login-v2.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const printed = vi
      .mocked(console.log)
      .mock.calls.map((call) => call.join(" "))
      .join("\n");
    expect(printed).not.toContain("GONE-9999");
  });

  it("lets only one concurrent sandbox resume poll and commit while the loser leaves the handoff valid", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    await runCommand({});

    let pollEntered!: () => void;
    const polling = new Promise<void>((r) => {
      pollEntered = r;
    });
    let finishPoll!: () => void;
    const releasePoll = new Promise<void>((r) => {
      finishPoll = r;
    });
    deviceAuth.poll.mockImplementationOnce(async () => {
      pollEntered();
      await releasePoll;
      return { access_token: "winner-at", refresh_token: "winner-rt", token_type: "Bearer" };
    });
    deviceAuth.persist.mockImplementationOnce((...args) =>
      realPersistVerifiedOAuthSession(...args),
    );

    const first = runCommand({});
    await polling;
    await expect(runCommand({})).rejects.toThrow(CliRuntimeError);
    expect(deviceAuth.poll).toHaveBeenCalledTimes(1);
    await expect(fs.stat(join(dir, "device-login-v2.json"))).resolves.toBeTruthy();

    finishPoll();
    await first;
    expect((await readStore()).credentials.oauth?.access_token).toBe("winner-at");
    await expect(fs.stat(join(dir, "device-login-v2.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("keeps login successful when post-rename pending unlink fails and silently discards consumed handoff on next run", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    await runCommand({});
    deviceAuth.persist.mockImplementationOnce((...args) =>
      realPersistVerifiedOAuthSession(...args),
    );

    const pendingPath = join(dir, "device-login-v2.json");
    const realRm = fs.rm.bind(fs);
    const rmSpy = vi.spyOn(fs, "rm").mockImplementation(async (target, opts) => {
      if (String(target) === pendingPath) {
        throw Object.assign(new Error("EPERM unlink failed"), { code: "EPERM" });
      }
      return await realRm(target, opts);
    });
    try {
      await runCommand({});
    } finally {
      rmSpy.mockRestore();
    }
    expect(deviceAuth.revoke).not.toHaveBeenCalled();
    expect((await readStore()).credentials.oauth?.access_token).toBe("device-at");
    await expect(fs.stat(pendingPath)).resolves.toBeTruthy();

    // Next run returns the already-completed sign-in without polling or issuing, even if unlink fails.
    deviceAuth.poll.mockClear();
    deviceAuth.issue.mockClear();
    vi.mocked(console.log).mockClear();
    const rmSpy2 = vi.spyOn(fs, "rm").mockImplementation(async (target, opts) => {
      if (String(target) === pendingPath) {
        throw Object.assign(new Error("EPERM unlink failed"), { code: "EPERM" });
      }
      return await realRm(target, opts);
    });
    try {
      await runCommand({});
    } finally {
      rmSpy2.mockRestore();
    }
    expect(deviceAuth.poll).not.toHaveBeenCalled();
    expect(deviceAuth.issue).not.toHaveBeenCalled();
    expect(deviceAuth.revoke).not.toHaveBeenCalled();
    const printed = vi
      .mocked(console.log)
      .mock.calls.map((call) => call.join(" "))
      .join("\n");
    expect(printed).toContain("Signed in as alice@example.com.");
  });

  // fails without the fix: returning a sign-in an earlier run saved counted as a new attempt with no end.
  it("does not count a handed-off sign-in an earlier run saved as a new attempt", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    await runCommand({});
    deviceAuth.persist.mockImplementationOnce((...args) =>
      realPersistVerifiedOAuthSession(...args),
    );
    const pendingPath = join(dir, "device-login-v2.json");
    const realRm = fs.rm.bind(fs);
    const rmSpy = vi.spyOn(fs, "rm").mockImplementation(async (target, opts) => {
      if (String(target) === pendingPath)
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      return await realRm(target, opts);
    });
    try {
      await runCommand({});
    } finally {
      rmSpy.mockRestore();
    }
    telemetry.trackAuthLoginStarted.mockClear();
    telemetry.trackAuthLoginCompleted.mockClear();
    await runCommand({});
    expect(telemetry.trackAuthLoginStarted).not.toHaveBeenCalled();
    expect(telemetry.trackAuthLoginCompleted).not.toHaveBeenCalled();
  });

  describe("a device sign-in for another account than the saved one", () => {
    beforeEach(async () => {
      await writeStore({ oauth: { access_token: "bob-at" }, user: { email: "bob@example.com" } });
    });

    async function signInAnswering(typed: string): Promise<void> {
      terminal.unattended = false;
      const input = new PassThrough();
      const output = new PassThrough();
      output.resume();
      input.write(typed);
      accountSwitch.io = { input, output };
      deviceAuth.persist.mockImplementationOnce((...args) =>
        realPersistVerifiedOAuthSession(...args),
      );
      await runCommand({ device: true }).catch(() => {});
    }

    it.each(["plain text", "JSON"])(
      "keeps a %s key without a profile and directs an unattended user to their own terminal",
      async (format) => {
        const key = "hg_saved_key_without_profile";
        if (format === "plain text") await fs.writeFile(join(dir, "credentials"), key);
        else await writeStore({ api_key: key });
        terminal.unattended = true;
        await expect(runCommand({ device: true })).rejects.toThrow(CliRuntimeError);
        const printed = stripVTControlCharacters(
          vi.mocked(console.error).mock.calls.flat().join("\n"),
        );
        expect(printed).toContain("Your saved API key was kept");
        expect(printed).toContain("hyperframes auth login");
        expect(printed).toContain("in your own terminal and confirm the switch");
        expect(printed).not.toContain("auth logout");
        expect(printed).not.toContain(key);
        expect(deviceAuth.persist).not.toHaveBeenCalled();
        expect(deviceAuth.revoke).toHaveBeenCalledWith("device-at", expect.anything());
        expect((await readStore()).credentials).toEqual({ api_key: key });
        await signInAnswering("y\n");
        expect((await readStore()).credentials).toMatchObject({
          api_key: key,
          oauth: { access_token: "device-at" },
        });
      },
    );

    // fails without the fix: the device sign-in replaced the saved account without asking.
    it("asks a person at the terminal and keeps the saved login on a no", async () => {
      await signInAnswering("n\n");
      expect(accountSwitch.calls).toBe(1);
      expect((await readStore()).credentials.user?.email).toBe("bob@example.com");
      expect(deviceAuth.revoke).toHaveBeenCalledWith("device-at", expect.anything());
    });

    it("switches to the approved account when the person says yes", async () => {
      await signInAnswering("y\n");
      expect((await readStore()).credentials.user?.email).toBe("alice@example.com");
      expect(deviceAuth.revoke).not.toHaveBeenCalled();
    });

    // fails without the fix: with nobody to ask, the device sign-in replaced the saved account.
    it("keeps the saved login when nobody at the terminal can be asked", async () => {
      terminal.unattended = true;
      deviceAuth.persist.mockImplementationOnce((...args) =>
        realPersistVerifiedOAuthSession(...args),
      );
      await expect(runCommand({ device: true })).rejects.toThrow(CliRuntimeError);
      expect((await readStore()).credentials.user?.email).toBe("bob@example.com");
      expect(deviceAuth.revoke).toHaveBeenCalledWith("device-at", expect.anything());
      expect(telemetry.trackAuthLoginFailed).toHaveBeenLastCalledWith("device", "flow_error");
    });

    it.each([
      [
        "an unowned profile beside an API key",
        { api_key: "hg_alice", user: { email: "alice@example.com" } },
      ],
      ["no profile", {}],
    ] as const)("keeps a saved OAuth login unattended with %s", async (_, other) => {
      terminal.unattended = true;
      await writeStore({ oauth: { access_token: "bob-at" }, ...other });
      deviceAuth.persist.mockImplementationOnce((...args) =>
        realPersistVerifiedOAuthSession(...args),
      );
      await expect(runCommand({ device: true })).rejects.toThrow(CliRuntimeError);
      expect((await readStore()).credentials.oauth?.access_token).toBe("bob-at");
      expect(deviceAuth.revoke).toHaveBeenCalledWith("device-at", expect.anything());
    });

    it("does not use an API key's profile to replace another OAuth login unattended", async () => {
      terminal.unattended = true;
      const { withUserInfo } = await import("../../auth/user.js");
      await writeStore(
        withUserInfo(
          {
            oauth: { access_token: "bob-at", login_id: "bob" },
            api_key: "hg_alice",
            api_key_id: "key",
          },
          { email: "alice@example.com" },
          { type: "api_key", api_key_id: "key" },
        ),
      );
      deviceAuth.persist.mockImplementationOnce((...args) =>
        realPersistVerifiedOAuthSession(...args),
      );
      await expect(runCommand({ device: true })).rejects.toThrow(CliRuntimeError);
      expect((await readStore()).credentials.oauth?.access_token).toBe("bob-at");
      expect(deviceAuth.revoke).toHaveBeenCalledWith("device-at", expect.anything());
    });

    it("replaces the saved login without asking in a cloud sandbox", async () => {
      process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
      await runCommand({});
      deviceAuth.persist.mockImplementationOnce((...args) =>
        realPersistVerifiedOAuthSession(...args),
      );
      await runCommand({});
      expect(accountSwitch.calls).toBe(0);
      expect((await readStore()).credentials.user?.email).toBe("alice@example.com");
    });
  });

  // fails without the fix: the recovered device sign-in was reported as the account of a later API key.
  it("reports a recovered device sign-in without the profile a later API-key login saved", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    await runCommand({});
    deviceAuth.persist.mockImplementationOnce((...args) =>
      realPersistVerifiedOAuthSession(...args),
    );
    const pendingPath = join(dir, "device-login-v2.json");
    const realRm = fs.rm.bind(fs);
    const rmSpy = vi.spyOn(fs, "rm").mockImplementation(async (target, opts) => {
      if (String(target) === pendingPath)
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      return await realRm(target, opts);
    });
    try {
      await runCommand({});
    } finally {
      rmSpy.mockRestore();
    }
    const { withUserInfo } = await import("../../auth/user.js");
    await updateStore(await storeGeneration(), async (read) =>
      withUserInfo(
        { ...(await read()).credentials, api_key: "hg_later", api_key_id: "key-later" },
        { email: "key@example.com" },
        { type: "api_key", api_key_id: "key-later" },
      ),
    );

    vi.mocked(console.log).mockClear();
    await runCommand({});
    const printed = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(deviceAuth.poll).toHaveBeenCalledTimes(1);
    expect(printed).toContain("✓ Signed in.");
    expect(printed).not.toContain("key@example.com");
  });

  it("lets a live poll owner finish verification and commit past expiresAt while a second run sees in_progress", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    const codeExpiry = Date.now() + 600_000;
    deviceAuth.issue.mockResolvedValueOnce({
      deviceCode: "expiring-code",
      userCode: "EXPI-1234",
      verificationUri: "https://app.heygen.com/oauth/device",
      verificationUriComplete: "https://app.heygen.com/oauth/device?user_code=EXPI-1234",
      interval: 5,
      expiresAt: codeExpiry,
    });
    await runCommand({});

    let inVerify!: () => void;
    const verifying = new Promise<void>((r) => {
      inVerify = r;
    });
    let finishVerify!: () => void;
    const releaseVerify = new Promise<void>((r) => {
      finishVerify = r;
    });
    verifyState.whileChecking = async () => {
      inVerify();
      await releaseVerify;
    };
    deviceAuth.persist.mockImplementationOnce((...args) =>
      realPersistVerifiedOAuthSession(...args),
    );

    const winner = runCommand({});
    await verifying;

    // Past expiresAt: second run must see live claimer and leave device-login-v2.json intact.
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(codeExpiry + 5_000);
    try {
      await expect(runCommand({})).rejects.toThrow(CliRuntimeError);
      await expect(fs.stat(join(dir, "device-login-v2.json"))).resolves.toBeTruthy();

      finishVerify();
      await winner;
    } finally {
      nowSpy.mockRestore();
    }
    expect((await readStore()).credentials.oauth?.access_token).toBe("device-at");
    expect(deviceAuth.revoke).not.toHaveBeenCalled();
    await expect(fs.stat(join(dir, "device-login-v2.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  // fails without the fix: a handoff saved with another revoke URL was resumed and cleaned up there.
  it("refuses a handed-off code saved for another revoke URL before any exchange or cleanup", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    await runCommand({});
    vi.stubEnv("HYPERFRAMES_OAUTH_REVOKE_URL", "https://elsewhere.example/revoke");
    await expect(runCommand({})).rejects.toThrow(CliRuntimeError);
    expect(deviceAuth.poll).not.toHaveBeenCalled();
    expect(deviceAuth.revoke).not.toHaveBeenCalled();
    await expect(fs.stat(join(dir, "device-login-v2.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("revokes late tokens arriving at/after commitDeadline and retires timed-out poll claims", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    const codeExpiry = Date.now() + 600_000;
    deviceAuth.issue.mockResolvedValueOnce({
      deviceCode: "late-code",
      userCode: "LATE-1234",
      verificationUri: "https://app.heygen.com/oauth/device",
      verificationUriComplete: "https://app.heygen.com/oauth/device?user_code=LATE-1234",
      interval: 5,
      expiresAt: codeExpiry,
    });
    await runCommand({});

    const realNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now");
    deviceAuth.poll.mockImplementationOnce(async () => {
      // Advance past commitDeadline (expiresAt + 60s) before verification/commit completes.
      nowSpy.mockReturnValue(codeExpiry + 61_000);
      return { access_token: "too-late-at", refresh_token: "too-late-rt", token_type: "Bearer" };
    });
    deviceAuth.persist.mockImplementationOnce((...args) =>
      realPersistVerifiedOAuthSession(...args),
    );
    try {
      await expect(runCommand({})).rejects.toThrow(CliRuntimeError);
    } finally {
      nowSpy.mockRestore();
    }
    expect(deviceAuth.revoke).toHaveBeenCalledWith("too-late-at", {
      token_type_hint: "access_token",
      oauth: expect.objectContaining({
        revoke_endpoint: "https://api2.heygen.com/v1/oauth/revoke",
      }),
    });
    expect((await readStore()).source).toBe("absent");

    // A poll proven never sent, before expiresAt, releases the claim for reuse; timeout/abort retires it.
    const validExpiry = realNow + 600_000;
    deviceAuth.issue.mockResolvedValueOnce({
      deviceCode: "reuse-then-retire",
      userCode: "REUS-5678",
      verificationUri: "https://app.heygen.com/oauth/device",
      verificationUriComplete: "https://app.heygen.com/oauth/device?user_code=REUS-5678",
      interval: 5,
      expiresAt: validExpiry,
    });
    await runCommand({});
    const { ErrDeviceAuthFailed } = await import("../../auth/errors.js");
    deviceAuth.poll.mockRejectedValueOnce(
      ErrDeviceAuthFailed("could not reach the authorization server", { pollOutcome: "transient" }),
    );
    await expect(runCommand({})).rejects.toThrow(CliRuntimeError);
    const afterTransient = JSON.parse(
      await fs.readFile(join(dir, "device-login-v2.json"), "utf8"),
    ) as { deviceCode: string; claimedBy?: string; commitDeadline?: number };
    expect(afterTransient.deviceCode).toBe("reuse-then-retire");
    expect(afterTransient.claimedBy).toBeUndefined();
    expect(afterTransient.commitDeadline).toBeUndefined();

    // Poll abort/timeout must retire the handoff rather than releasing it for reuse.
    const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
    deviceAuth.poll.mockRejectedValueOnce(abortErr);
    await expect(runCommand({})).rejects.toThrow(CliRuntimeError);
    await expect(fs.stat(join(dir, "device-login-v2.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    // Unknown-outcome fetch timeout (pollOutcome: "timeout_unknown") must also retire, not release.
    deviceAuth.issue.mockResolvedValueOnce({
      deviceCode: "timeout-unknown-code",
      userCode: "UNKW-9999",
      verificationUri: "https://app.heygen.com/oauth/device",
      verificationUriComplete: "https://app.heygen.com/oauth/device?user_code=UNKW-9999",
      interval: 5,
      expiresAt: validExpiry,
    });
    await runCommand({});
    deviceAuth.poll.mockRejectedValueOnce(
      ErrDeviceAuthFailed("authorization server request timed out", {
        pollOutcome: "timeout_unknown",
      }),
    );
    await expect(runCommand({})).rejects.toThrow(CliRuntimeError);
    await expect(fs.stat(join(dir, "device-login-v2.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    // fails without the fix: an error with no provider outcome released a code that may have been redeemed.
    for (const [deviceCode, failure] of [
      [
        "unread-reply-code",
        ErrDeviceAuthFailed("reply could not be read", { pollOutcome: "unknown" }),
      ],
      ["no-outcome-code", new Error("socket closed")],
    ] as const) {
      deviceAuth.issue.mockResolvedValueOnce({
        deviceCode,
        userCode: "UNKW-1111",
        verificationUri: "https://app.heygen.com/oauth/device",
        verificationUriComplete: "https://app.heygen.com/oauth/device?user_code=UNKW-1111",
        interval: 5,
        expiresAt: validExpiry,
      });
      await runCommand({});
      deviceAuth.poll.mockRejectedValueOnce(failure);
      await expect(runCommand({})).rejects.toThrow(CliRuntimeError);
      await expect(fs.stat(join(dir, "device-login-v2.json"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  });

  it("refuses a handed-off device code when the selected OAuth client changed before resume", async () => {
    process.env["SITES_MANAGED_LINUX_CONTAINER"] = "1";
    process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "client-first";
    await runCommand({});
    process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "client-second";

    await expect(runCommand({})).rejects.toThrow(CliRuntimeError);
    expect(deviceAuth.poll).not.toHaveBeenCalled();
    await expect(fs.stat(join(dir, "device-login-v2.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("leaves the previous credential and user block untouched when API-key verification fails with a server error", async () => {
    await writeStore({ api_key: "hg_previous_good", user: { email: "alice@example.com" } });
    const spy = vi
      .spyOn((await import("../../auth/index.js")).AuthClient.prototype, "getCurrentUser")
      .mockRejectedValueOnce(new Error("HTTP 503 Service Unavailable"));
    try {
      await expect(runLogin("hg_unverified_503")).rejects.toThrow(/503/);
    } finally {
      spy.mockRestore();
    }
    const { credentials } = await readStore();
    expect(credentials.api_key).toBe("hg_previous_good");
    expect(credentials.user).toEqual({ email: "alice@example.com" });
  });

  it("mints a fresh api_key_id on every verified API-key save even when the key text is unchanged", async () => {
    await runLogin("hg_same_key_12345");
    const firstId = (await readStore()).credentials.api_key_id;
    expect(firstId).toBeTruthy();

    await runLogin("hg_same_key_12345");
    const secondId = (await readStore()).credentials.api_key_id;
    expect(secondId).toBeTruthy();
    expect(secondId).not.toBe(firstId);
  });
});
