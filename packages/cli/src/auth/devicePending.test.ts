import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTempAuthEnv, type EnvFixture } from "./_test-utils.js";
import {
  assertPendingCommitWindow,
  claimPendingDeviceLogin,
  clearPendingDeviceLogin,
  markPollIdle,
  ownsPendingClaimUnlocked,
  priorOAuthOf,
  releasePendingClaim,
  savePendingDeviceLogin,
  unlinkPendingIfClaimedUnlocked,
  type PendingDeviceLogin,
} from "./devicePending.js";
import { persistVerifiedOAuthSession } from "./oauth.js";
import { credentialPath } from "./paths.js";
import {
  createLockOwner,
  deleteStore,
  readStore,
  storeGeneration,
  updateStore,
  withStoreLock,
} from "./store.js";

const pendingFile = (dir: string) => join(dir, "device-login-v2.json");

function sampleIssued(expiresAt = Date.now() + 600_000) {
  return {
    deviceCode: "dev-code-1",
    userCode: "ABCD-1234",
    verificationUri: "https://app.heygen.com/oauth/device",
    verificationUriComplete: "https://app.heygen.com/oauth/device?user_code=ABCD-1234",
    interval: 5,
    expiresAt,
  };
}

describe("single-lock devicePending handoff", () => {
  let fixture: EnvFixture;
  let dir: string;

  beforeEach(async () => {
    fixture = await setupTempAuthEnv("hf-device-pending-");
    dir = fixture.dir;
    process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "client-a";
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fixture.restore();
  });

  it("serializes pending writes under credentials.lock and never creates device-login-v2.json.lock", async () => {
    const started = await storeGeneration();
    let lockHeld!: () => void;
    const held = new Promise<void>((r) => {
      lockHeld = r;
    });
    let releaseLock!: () => void;
    const gate = new Promise<void>((r) => {
      releaseLock = r;
    });

    const blocker = withStoreLock(credentialPath(), async () => {
      lockHeld();
      await gate;
    });
    await held;

    const realOpen = fs.open.bind(fs);
    let contenderWaiting!: () => void;
    const waitingForLock = new Promise<void>((r) => {
      contenderWaiting = r;
    });
    const openSpy = vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
      if (String(target) === `${credentialPath()}.lock` && flags === "wx") {
        contenderWaiting();
      }
      return await realOpen(target, flags, mode);
    });

    let savedDone = false;
    const savePromise = savePendingDeviceLogin(sampleIssued(), started).then((res) => {
      savedDone = true;
      return res;
    });

    try {
      await waitingForLock;
      expect(savedDone).toBe(false);
      await expect(fs.stat(`${pendingFile(dir)}.lock`)).rejects.toMatchObject({ code: "ENOENT" });

      releaseLock();
      await blocker;
      const res = await savePromise;
      expect(res.saved).toBe(true);
      await expect(fs.stat(`${pendingFile(dir)}.lock`)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      openSpy.mockRestore();
    }
  });

  it("treats credential rename as commit point: post-rename unlink failure keeps login successful and next run silently discards consumed handoff", async () => {
    const started = await storeGeneration();
    const saved = await savePendingDeviceLogin(sampleIssued(), started);
    if (!saved.saved) throw new Error("expected saved");

    const claimed = await claimPendingDeviceLogin();
    if (claimed.status !== "claimed") throw new Error(`expected claimed, got ${claimed.status}`);

    const realRm = fs.rm.bind(fs);
    const rmSpy = vi.spyOn(fs, "rm").mockImplementation(async (target, opts) => {
      if (String(target) === pendingFile(dir)) {
        throw Object.assign(new Error("EPERM unlink failed"), { code: "EPERM" });
      }
      return await realRm(target, opts);
    });

    try {
      const committedId = await persistVerifiedOAuthSession(
        { access_token: "device-at", refresh_token: "device-rt" },
        { email: "alice@example.com" },
        claimed.pending.started,
        {
          loginId: claimed.pending.loginId,
          verifyOwnership: () => ownsPendingClaimUnlocked(claimed.pending),
          afterCommit: () => unlinkPendingIfClaimedUnlocked(claimed.pending),
        },
      );
      expect(committedId).toBe(claimed.pending.loginId);
    } finally {
      rmSpy.mockRestore();
    }

    // Credentials committed with pending.loginId even though device-login-v2.json unlink failed.
    const stored = await readStore();
    expect(stored.credentials.oauth?.access_token).toBe("device-at");
    expect(stored.credentials.oauth?.login_id).toBe(claimed.pending.loginId);
    await expect(fs.stat(pendingFile(dir))).resolves.toBeTruthy();

    // A later run sees credentials.oauth.login_id === pending.loginId with matching config and epoch.
    const next = await claimPendingDeviceLogin();
    expect(next.status).toBe("consumed");
    if (next.status === "consumed") {
      expect(next.credentials.user?.email).toBe("alice@example.com");
    }
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("allows only one concurrent resume to claim and poll while the loser leaves the handoff intact through commit", async () => {
    const started = await storeGeneration();
    const saved = await savePendingDeviceLogin(sampleIssued(), started);
    if (!saved.saved) throw new Error("expected saved");

    const [first, second] = await Promise.all([
      claimPendingDeviceLogin(),
      claimPendingDeviceLogin(),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual(["claimed", "in_progress"]);

    const winner = first.status === "claimed" ? first : second;
    if (winner.status !== "claimed") throw new Error("expected winner");

    // A third loser cannot clear or release the winner's claim.
    const wrongClaim: PendingDeviceLogin = {
      ...winner.pending,
      claimedBy: "999999:0:wrong:00000000-0000-4000-8000-000000000000",
    };
    await clearPendingDeviceLogin(wrongClaim);
    await releasePendingClaim(wrongClaim);
    await expect(fs.stat(pendingFile(dir))).resolves.toBeTruthy();

    // Winner commits cleanly under credentials.lock.
    await persistVerifiedOAuthSession(
      { access_token: "winner-at", refresh_token: "winner-rt" },
      { email: "winner@example.com" },
      winner.pending.started,
      {
        loginId: winner.pending.loginId,
        verifyOwnership: () => ownsPendingClaimUnlocked(winner.pending),
        afterCommit: () => unlinkPendingIfClaimedUnlocked(winner.pending),
      },
    );
    expect((await readStore()).credentials.oauth?.access_token).toBe("winner-at");
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("lets a live poll owner commit tokens received before expiry after expiresAt and stops a second process from cleaning it up", async () => {
    const started = await storeGeneration();
    const expiresAt = Date.now() + 1_000;
    const saved = await savePendingDeviceLogin(sampleIssued(expiresAt), started);
    if (!saved.saved) throw new Error("expected saved");

    const winner = await claimPendingDeviceLogin(expiresAt - 500);
    if (winner.status !== "claimed") throw new Error("expected claimed");

    // Clock advances past expiresAt while winner is verifying /v3/users/me.
    // A second process checking after expiry MUST see the live claimer and leave device-login-v2.json intact.
    const second = await claimPendingDeviceLogin(expiresAt + 5_000);
    expect(second.status).toBe("in_progress");
    await expect(fs.stat(pendingFile(dir))).resolves.toBeTruthy();

    // Winner finishes verification after expiresAt and commits cleanly.
    await persistVerifiedOAuthSession(
      { access_token: "verified-after-expiry", refresh_token: "rt" },
      { email: "alice@example.com" },
      winner.pending.started,
      {
        loginId: winner.pending.loginId,
        verifyOwnership: () => ownsPendingClaimUnlocked(winner.pending),
        afterCommit: () => unlinkPendingIfClaimedUnlocked(winner.pending),
      },
    );
    expect((await readStore()).credentials.oauth?.access_token).toBe("verified-after-expiry");
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reclaims and cleans up an expired pending record whose claimer is dead", async () => {
    const started = await storeGeneration();
    const expiresAt = Date.now() - 1_000;
    const liveParts = (await createLockOwner()).split(":");
    const deadOwner = `99999999:${liveParts[1]}:${liveParts[2]}:${liveParts[3]}`;
    await fs.writeFile(
      pendingFile(dir),
      JSON.stringify({
        ...sampleIssued(expiresAt),
        started,
        loginId: "dead-login-id",
        clientId: "client-a",
        tokenEndpoint: "https://api2.heygen.com/v1/oauth/token",
        revokeEndpoint: "https://api2.heygen.com/v1/oauth/revoke",
        claimedBy: deadOwner,
      }),
      { mode: 0o600 },
    );

    const res = await claimPendingDeviceLogin(Date.now());
    expect(res.status).toBe("none");
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  // fails without the fix: a dead owner's unexpired code was reused though its last poll may have redeemed it.
  it.each([
    ["a poll in flight", false, "none"],
    ["no record of its polls (an older writer)", undefined, "none"],
    ["proof that no poll was in flight", true, "claimed"],
  ])(
    "reuses a dead owner's unexpired code only with %s retired or not",
    async (_label, idle, status) => {
      const started = await storeGeneration();
      const liveParts = (await createLockOwner()).split(":");
      await fs.writeFile(
        pendingFile(dir),
        JSON.stringify({
          ...sampleIssued(),
          started,
          loginId: "dead-login-id",
          clientId: "client-a",
          tokenEndpoint: "https://api2.heygen.com/v1/oauth/token",
          revokeEndpoint: "https://api2.heygen.com/v1/oauth/revoke",
          claimedBy: `99999999:${liveParts[1]}:${liveParts[2]}:${liveParts[3]}`,
          ...(idle === undefined ? {} : { pollIdle: idle }),
        }),
        { mode: 0o600 },
      );
      expect((await claimPendingDeviceLogin()).status).toBe(status);
      if (status === "none") {
        await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
      }
    },
  );

  it("records a poll in flight and its unredeemed reply, and only for the claim that holds the code", async () => {
    await savePendingDeviceLogin(sampleIssued(), await storeGeneration());
    const claimed = await claimPendingDeviceLogin();
    if (claimed.status !== "claimed") throw new Error("expected claimed");
    const idle = async () => JSON.parse(await fs.readFile(pendingFile(dir), "utf8")).pollIdle;
    expect(await idle()).toBe(true);
    await markPollIdle(claimed.pending, false);
    expect(await idle()).toBe(false);
    await markPollIdle(claimed.pending, true);
    expect(await idle()).toBe(true);
    await expect(
      markPollIdle({ ...claimed.pending, claimedBy: "someone-else" }, false),
    ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  });

  it("releases only claimedBy on transient failure so a later run can resume the code", async () => {
    const started = await storeGeneration();
    await savePendingDeviceLogin(sampleIssued(), started);
    const first = await claimPendingDeviceLogin();
    if (first.status !== "claimed") throw new Error("expected claimed");

    await releasePendingClaim(first.pending);
    const second = await claimPendingDeviceLogin();
    expect(second.status).toBe("claimed");
    if (second.status === "claimed") {
      expect(second.pending.deviceCode).toBe(first.pending.deviceCode);
      expect(second.pending.claimedBy).not.toBe(first.pending.claimedBy);
    }
  });

  it("refuses to save a newly issued challenge if logout or another sign-in landed while issuing", async () => {
    const started = await storeGeneration();
    await deleteStore();
    const res = await savePendingDeviceLogin(sampleIssued(), started);
    expect(res).toEqual({ saved: false, reason: "store_changed" });
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the first code when overlapping issuances use different clients", async () => {
    const first = await claimPendingDeviceLogin();
    const second = await claimPendingDeviceLogin();
    if (first.status !== "none" || second.status !== "none") throw new Error("expected no code");
    const saved = await savePendingDeviceLogin(sampleIssued(), first.started);
    if (!saved.saved) throw new Error("expected saved");
    vi.stubEnv("HYPERFRAMES_OAUTH_CLIENT_ID", "client-other");
    try {
      expect(await savePendingDeviceLogin(sampleIssued(), second.started)).toEqual({
        saved: false,
        reason: "already_pending",
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await claimPendingDeviceLogin()).toMatchObject({
      status: "claimed",
      pending: { loginId: saved.pending.loginId },
    });
  });

  it("protects a live claim from a second issuer during both resume and issuance", async () => {
    const started = await storeGeneration();
    const saved = await savePendingDeviceLogin(sampleIssued(), started);
    if (!saved.saved) throw new Error("expected saved");
    const claim = await claimPendingDeviceLogin();
    if (claim.status !== "claimed") throw new Error("expected claimed");
    vi.stubEnv("HYPERFRAMES_OAUTH_CLIENT_ID", "client-other");
    try {
      expect((await claimPendingDeviceLogin()).status).toBe("in_progress");
      expect(await savePendingDeviceLogin(sampleIssued(), started)).toEqual({
        saved: false,
        reason: "already_pending",
      });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(await ownsPendingClaimUnlocked(claim.pending)).toBe(true);
  });

  it("refuses a pending code bound to a different OAuth client or token endpoint and validates optional fields", async () => {
    const started = await storeGeneration();
    await savePendingDeviceLogin(sampleIssued(), started);
    process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "client-b";
    const mismatch = await claimPendingDeviceLogin();
    expect(mismatch.status).toBe("config_mismatch");
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });

    // Rejects JSON null, non-positive interval, and empty verificationUriComplete.
    for (const bad of [
      "null",
      JSON.stringify({
        ...sampleIssued(),
        interval: 0,
        started,
        loginId: "l1",
        clientId: "client-b",
        tokenEndpoint: "https://api2.heygen.com/v1/oauth/token",
        revokeEndpoint: "https://api2.heygen.com/v1/oauth/revoke",
      }),
      JSON.stringify({
        ...sampleIssued(),
        verificationUriComplete: "",
        started,
        loginId: "l1",
        clientId: "client-b",
        tokenEndpoint: "https://api2.heygen.com/v1/oauth/token",
        revokeEndpoint: "https://api2.heygen.com/v1/oauth/revoke",
      }),
      JSON.stringify({
        ...sampleIssued(),
        verificationUri: "javascript:alert(1)",
        started,
        loginId: "l1",
        clientId: "client-b",
        tokenEndpoint: "https://api2.heygen.com/v1/oauth/token",
        revokeEndpoint: "https://api2.heygen.com/v1/oauth/revoke",
      }),
      JSON.stringify({
        ...sampleIssued(),
        verificationUriComplete: "http://evil.example/oauth/device",
        started,
        loginId: "l1",
        clientId: "client-b",
        tokenEndpoint: "https://api2.heygen.com/v1/oauth/token",
        revokeEndpoint: "https://api2.heygen.com/v1/oauth/revoke",
      }),
      JSON.stringify({
        ...sampleIssued(),
        verificationUri: "https://user:pass@app.heygen.com/oauth/device",
        started,
        loginId: "l1",
        clientId: "client-b",
        tokenEndpoint: "https://api2.heygen.com/v1/oauth/token",
        revokeEndpoint: "https://api2.heygen.com/v1/oauth/revoke",
      }),
    ]) {
      await fs.writeFile(pendingFile(dir), bad, { mode: 0o600 });
      const res = await claimPendingDeviceLogin();
      expect(res.status).toBe("none");
      await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it.each([
    ["an impossible lifetime", { expiresAt: 1e25, commitDeadline: 1e25 }],
    ["a subsecond interval", { interval: 0.001 }],
  ] as const)("retires a saved handoff with %s", async (_, invalid) => {
    const saved = await savePendingDeviceLogin(sampleIssued(), await storeGeneration());
    if (!saved.saved) throw new Error("expected saved");
    await fs.writeFile(pendingFile(dir), JSON.stringify({ ...saved.pending, ...invalid }));
    expect((await claimPendingDeviceLogin()).status).toBe("none");
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retires a claim whose saved deadline exceeds the verification grace period", async () => {
    const now = Date.now();
    const expiresAt = now + 60_000;
    const saved = await savePendingDeviceLogin(sampleIssued(expiresAt), await storeGeneration());
    if (!saved.saved) throw new Error("expected saved");
    const claimed = await claimPendingDeviceLogin(now);
    if (claimed.status !== "claimed") throw new Error("expected claimed");
    await fs.writeFile(
      pendingFile(dir),
      JSON.stringify({ ...claimed.pending, commitDeadline: expiresAt + 600_000 }),
    );
    expect((await claimPendingDeviceLogin(expiresAt + 60_000)).status).toBe("none");
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("enforces one commitDeadline across claim, save, poll cleanup, and commit, retiring unverifiable claims at deadline", async () => {
    const started = await storeGeneration();
    const base = 1_700_000_000_000;
    const expiresAt = base + 900_000; // 15-minute provider window (must NOT be capped at 180s)
    const saved = await savePendingDeviceLogin(sampleIssued(expiresAt), started, undefined, base);
    if (!saved.saved) throw new Error("expected saved");

    const claimed = await claimPendingDeviceLogin(base);
    if (claimed.status !== "claimed") throw new Error("expected claimed");
    const deadline = claimed.pending.commitDeadline;
    expect(deadline).toBe(expiresAt + 60_000);

    // Still inside the 15-minute approval window (>180s elapsed): second contender sees in_progress.
    expect((await claimPendingDeviceLogin(base + 300_000)).status).toBe("in_progress");

    // Late token result arriving at or after commitDeadline fails ownership and commit.
    expect(await ownsPendingClaimUnlocked(claimed.pending, deadline!)).toBe(false);

    // Poll cleanup at/after expiresAt retires the handoff instead of releasing claimedBy for reuse.
    await releasePendingClaim(claimed.pending, expiresAt);
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });

    // Unverifiable foreign-sandbox claim stays in_progress before deadline, then retires (never reused).
    const foreignOwner = "4242:12345:other-boot-other-ns:00000000-0000-4000-8000-000000000000";
    await fs.writeFile(
      pendingFile(dir),
      JSON.stringify({
        ...sampleIssued(expiresAt),
        started,
        loginId: "foreign-login",
        clientId: "client-a",
        tokenEndpoint: "https://api2.heygen.com/v1/oauth/token",
        revokeEndpoint: "https://api2.heygen.com/v1/oauth/revoke",
        claimedBy: foreignOwner,
        commitDeadline: deadline,
      }),
      { mode: 0o600 },
    );
    expect((await claimPendingDeviceLogin(deadline! - 1)).status).toBe("in_progress");
    const retired = await claimPendingDeviceLogin(deadline!);
    expect(retired.status).toBe("none");
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });

    // Logout clears an unverifiable claim immediately even before commitDeadline.
    await fs.writeFile(
      pendingFile(dir),
      JSON.stringify({
        ...sampleIssued(expiresAt),
        started,
        loginId: "foreign-login-2",
        clientId: "client-a",
        tokenEndpoint: "https://api2.heygen.com/v1/oauth/token",
        revokeEndpoint: "https://api2.heygen.com/v1/oauth/revoke",
        claimedBy: foreignOwner,
        commitDeadline: deadline,
      }),
      { mode: 0o600 },
    );
    await deleteStore();
    expect((await claimPendingDeviceLogin(base + 1_000)).status).toBe("stale");
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  // fails without the fix: the error blamed the credentials file and told the person to delete it.
  it("fails closed on device-login file read errors, naming that file, without overwriting it", async () => {
    const started = await storeGeneration();
    await savePendingDeviceLogin(sampleIssued(), started);
    const before = await fs.readFile(pendingFile(dir), "utf8");

    const realReadFile = fs.readFile.bind(fs);
    const spy = vi.spyOn(fs, "readFile").mockImplementation(async (target, opts) => {
      if (String(target) === pendingFile(dir)) {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return await realReadFile(target, opts as Parameters<typeof fs.readFile>[1]);
    });
    try {
      const named = {
        message: expect.stringContaining(pendingFile(dir)),
        hint: expect.not.stringContaining("credentials"),
      };
      await expect(claimPendingDeviceLogin()).rejects.toMatchObject(named);
      await expect(savePendingDeviceLogin(sampleIssued(), started)).rejects.toMatchObject(named);
    } finally {
      spy.mockRestore();
    }
    expect(await fs.readFile(pendingFile(dir), "utf8")).toBe(before);
  });

  // fails without the fix: a code that had already expired was published for the next login to resume.
  it("refuses to publish a code whose expiry has passed", async () => {
    const res = await savePendingDeviceLogin(sampleIssued(Date.now() - 1), await storeGeneration());
    expect(res).toEqual({ saved: false, reason: "expired" });
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  // fails without the fix: the slower poll interval the provider asked for was lost when the handoff resumed.
  it("keeps the interval the provider asked for when the poll goes idle", async () => {
    const saved = await savePendingDeviceLogin(sampleIssued(), await storeGeneration());
    if (!saved.saved) throw new Error("expected saved");
    const claimed = await claimPendingDeviceLogin();
    if (claimed.status !== "claimed") throw new Error("expected claimed");
    await markPollIdle(claimed.pending, true, 25);
    expect(JSON.parse(await fs.readFile(pendingFile(dir), "utf8"))).toMatchObject({
      interval: 25,
      pollIdle: true,
    });
  });

  // fails without the fix: an API-key-only write before the save was refused, though poll and commit accept it.
  it("saves the handoff when only an API key was written after the attempt began", async () => {
    const started = await storeGeneration();
    await updateStore(started, async () => ({ api_key: "key-1" }));
    const res = await savePendingDeviceLogin(sampleIssued(), started);
    expect(res).toMatchObject({ saved: true, pending: { priorHadOAuth: false } });
  });

  it("records that the attempt began with OAuth when the saved login has no login id", async () => {
    await updateStore(await storeGeneration(), async () => ({
      oauth: { access_token: "legacy-at", refresh_token: "legacy-rt" },
    }));
    const prior = (await readStore()).credentials.oauth;
    const res = await savePendingDeviceLogin(sampleIssued(), await storeGeneration(), prior);
    expect(res).toMatchObject({ saved: true, pending: { priorHadOAuth: true } });
  });

  // fails without the fix: a refused handoff that could not be removed refused every retry the same way.
  it.each([
    [
      "another revoke URL",
      async () =>
        void vi.stubEnv("HYPERFRAMES_OAUTH_REVOKE_URL", "https://elsewhere.example/revoke"),
    ],
    [
      "a replaced login",
      async () =>
        void (await updateStore(await storeGeneration(), async () => ({
          oauth: { access_token: "other-at" },
        }))),
    ],
  ])(
    "reports the pending file when a handoff refused for %s cannot be removed",
    async (_, refuse) => {
      const saved = await savePendingDeviceLogin(sampleIssued(), await storeGeneration());
      if (!saved.saved) throw new Error("expected saved");
      await refuse();
      const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      const rm = vi.spyOn(fs, "rm").mockRejectedValueOnce(denied);
      try {
        await expect(claimPendingDeviceLogin()).rejects.toMatchObject({
          code: "DEVICE_AUTH_FAILED",
          message: expect.stringContaining("Could not remove"),
        });
      } finally {
        rm.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  // fails without the fix: the poll refused an API-key-only write that the commit accepts.
  it("lets the poll and the commit both accept a write that saves only an API key", async () => {
    const saved = await savePendingDeviceLogin(sampleIssued(), await storeGeneration());
    if (!saved.saved) throw new Error("expected saved");
    const claimed = await claimPendingDeviceLogin();
    if (claimed.status !== "claimed") throw new Error("expected claimed");
    await updateStore(await storeGeneration(), async () => ({ api_key: "key-1" }));
    await expect(markPollIdle(claimed.pending, false)).resolves.toBeUndefined();
    await persistVerifiedOAuthSession(
      { access_token: "device-at", refresh_token: "device-rt" },
      { email: "a@example.com" },
      claimed.pending.started,
      { priorOAuth: priorOAuthOf(claimed.pending) },
    );
    const { credentials } = await readStore();
    expect(credentials).toMatchObject({ api_key: "key-1", oauth: { access_token: "device-at" } });
  });

  // The other side of the one fence: a different sign-in during the wait is refused by both.
  it("makes the poll and the commit both refuse a different sign-in during the wait", async () => {
    const saved = await savePendingDeviceLogin(sampleIssued(), await storeGeneration());
    if (!saved.saved) throw new Error("expected saved");
    const claimed = await claimPendingDeviceLogin();
    if (claimed.status !== "claimed") throw new Error("expected claimed");
    await persistVerifiedOAuthSession(
      { access_token: "other-at", refresh_token: "other-rt" },
      { email: "b@example.com" },
      await storeGeneration(),
    );
    await expect(markPollIdle(claimed.pending, false)).rejects.toMatchObject({
      code: "LOGIN_CHANGED",
    });
    await expect(
      persistVerifiedOAuthSession(
        { access_token: "device-at" },
        { email: "a@example.com" },
        claimed.pending.started,
        { priorOAuth: priorOAuthOf(claimed.pending) },
      ),
    ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
  });

  // fails without the fix: marking the next poll in flight reset the saved cooldown to the claim's.
  it("keeps a slower interval through the next poll and a release, so the resumed command waits it", async () => {
    const saved = await savePendingDeviceLogin(sampleIssued(), await storeGeneration());
    if (!saved.saved) throw new Error("expected saved");
    const claimed = await claimPendingDeviceLogin();
    if (claimed.status !== "claimed") throw new Error("expected claimed");
    await markPollIdle(claimed.pending, true, 25);
    await markPollIdle(claimed.pending, false);
    await releasePendingClaim(claimed.pending);
    const resumed = await claimPendingDeviceLogin();
    expect(resumed).toMatchObject({ status: "claimed", pending: { interval: 25 } });
  });

  // fails without the fix: expiry was checked before staging, so a code that expired meanwhile was published.
  it("publishes no code that expires while its record is staged", async () => {
    const issued = sampleIssued();
    const times = [issued.expiresAt - 1];
    const clock = () => times.shift() ?? issued.expiresAt + 1;
    const res = await savePendingDeviceLogin(issued, await storeGeneration(), undefined, clock);
    expect(res).toEqual({ saved: false, reason: "expired" });
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  // fails without the fix: a claim checked expiry before staging and resumed a code that expired meanwhile.
  it("claims no code that expires while the claim is staged", async () => {
    const issued = sampleIssued();
    const saved = await savePendingDeviceLogin(issued, await storeGeneration());
    if (!saved.saved) throw new Error("expected saved");
    const original = fs.open.bind(fs);
    let now = issued.expiresAt - 1;
    const spy = vi.spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
      if (String(path).startsWith(pendingFile(dir) + ".") && String(path).endsWith(".tmp"))
        now = issued.expiresAt + 1;
      return original(path, flags, mode);
    });
    const claimed = await claimPendingDeviceLogin(() => now).finally(() => spy.mockRestore());
    expect(now).toBeGreaterThan(issued.expiresAt);
    expect(claimed.status).toBe("none");
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  // fails without the fix: the old owner kept polling after another sign-in replaced the login.
  it("stops the next poll once another sign-in replaced the login the handoff would replace", async () => {
    const saved = await savePendingDeviceLogin(sampleIssued(), await storeGeneration());
    if (!saved.saved) throw new Error("expected saved");
    const claimed = await claimPendingDeviceLogin();
    if (claimed.status !== "claimed") throw new Error("expected claimed");
    await persistVerifiedOAuthSession(
      { access_token: "other-at", refresh_token: "other-rt" },
      { email: "bob@example.com" },
      await storeGeneration(),
    );
    await expect(markPollIdle(claimed.pending, false)).rejects.toMatchObject({
      code: "LOGIN_CHANGED",
    });
  });

  // fails without the fix: a handoff begun on an unreadable file read as stale after it had signed in.
  it("returns consumed for a handoff that began on an unreadable credentials file and committed", async () => {
    await fs.writeFile(credentialPath(), "{not json", { mode: 0o600 });
    const saved = await savePendingDeviceLogin(sampleIssued(), await storeGeneration());
    if (!saved.saved) throw new Error("expected saved");
    const claimed = await claimPendingDeviceLogin();
    if (claimed.status !== "claimed") throw new Error("expected claimed");
    await persistVerifiedOAuthSession(
      { access_token: "device-at", refresh_token: "device-rt" },
      { email: "alice@example.com" },
      claimed.pending.started,
      { loginId: claimed.pending.loginId },
    );
    await fs.writeFile(pendingFile(dir), JSON.stringify(claimed.pending), { mode: 0o600 });
    expect((await claimPendingDeviceLogin()).status).toBe("consumed");
  });

  it.each(["deadline", "token"] as const)(
    "stops recovering a completed handoff after its %s expires",
    async (reason) => {
      const now = Date.now();
      const expiresAt = now + 60_000;
      const started = await storeGeneration();
      const saved = await savePendingDeviceLogin(sampleIssued(expiresAt), started);
      if (!saved.saved) throw new Error("expected saved");
      const claim = await claimPendingDeviceLogin(now);
      if (claim.status !== "claimed") throw new Error("expected claimed");
      await persistVerifiedOAuthSession(
        {
          access_token: "device-at",
          expires_at: new Date(now + 90_000).toISOString(),
          refresh_token: reason === "deadline" ? "rt" : undefined,
        },
        { email: "alice@example.com" },
        started,
        { loginId: claim.pending.loginId },
      );
      const later = reason === "deadline" ? expiresAt + 60_000 : now + 60_000;
      const denied = vi.spyOn(fs, "rm").mockRejectedValueOnce(new Error("permission denied"));
      try {
        await expect(claimPendingDeviceLogin(later)).rejects.toMatchObject({
          message: expect.stringContaining(pendingFile(dir)),
        });
      } finally {
        denied.mockRestore();
      }
      expect((await claimPendingDeviceLogin(later)).status).toBe("none");
      await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it.each(["client_id", "token_endpoint", "revoke_endpoint"] as const)(
    "does not report a recovered sign-in without its %s",
    async (field) => {
      const started = await storeGeneration();
      const saved = await savePendingDeviceLogin(sampleIssued(), started);
      if (!saved.saved) throw new Error("expected saved");
      const claim = await claimPendingDeviceLogin();
      if (claim.status !== "claimed") throw new Error("expected claimed");
      await persistVerifiedOAuthSession(
        { access_token: "device-at" },
        { email: "alice@example.com" },
        started,
        { loginId: claim.pending.loginId },
      );
      const path = credentialPath();
      const record = JSON.parse(await fs.readFile(path, "utf8"));
      delete record.oauth[field];
      await fs.writeFile(path, JSON.stringify(record));
      expect((await claimPendingDeviceLogin()).status).toBe("stale");
    },
  );

  it("returns consumed only when stored login still matches OAuth client, endpoint, and logout epoch", async () => {
    const started = await storeGeneration();
    const saved = await savePendingDeviceLogin(sampleIssued(), started);
    if (!saved.saved) throw new Error("expected saved");
    const claimed = await claimPendingDeviceLogin();
    if (claimed.status !== "claimed") throw new Error("expected claimed");

    const realRm = fs.rm.bind(fs);
    const rmSpy = vi.spyOn(fs, "rm").mockImplementation(async (target, opts) => {
      if (String(target) === pendingFile(dir)) {
        throw Object.assign(new Error("EPERM unlink failed"), { code: "EPERM" });
      }
      return await realRm(target, opts);
    });
    try {
      await persistVerifiedOAuthSession(
        { access_token: "device-at", refresh_token: "device-rt" },
        { email: "alice@example.com" },
        claimed.pending.started,
        {
          loginId: claimed.pending.loginId,
          verifyOwnership: () => ownsPendingClaimUnlocked(claimed.pending),
          afterCommit: () => unlinkPendingIfClaimedUnlocked(claimed.pending),
        },
      );
    } finally {
      rmSpy.mockRestore();
    }

    // Switching OAuth client config must return config_mismatch, never prior success.
    process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "client-other";
    const mismatch = await claimPendingDeviceLogin();
    expect(mismatch.status).toBe("config_mismatch");
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });

    // Re-create pending file with matching client/loginId, but simulate a newer logout epoch.
    process.env["HYPERFRAMES_OAUTH_CLIENT_ID"] = "client-a";
    await deleteStore();
    await persistVerifiedOAuthSession(
      { access_token: "after-logout-at", refresh_token: "after-logout-rt" },
      { email: "alice@example.com" },
      await storeGeneration(),
      { loginId: claimed.pending.loginId },
    );
    await fs.writeFile(pendingFile(dir), JSON.stringify(claimed.pending), { mode: 0o600 });
    const afterLogout = await claimPendingDeviceLogin();
    expect(afterLogout.status).toBe("stale");
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rechecks commitDeadline synchronously right before rename and evaluates fresh time after lock wait", async () => {
    const started = await storeGeneration();
    const base = 1_700_000_000_000;
    const expiresAt = base + 5_000;
    let fakeNow = base;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    try {
      await savePendingDeviceLogin(sampleIssued(expiresAt), started);
      const claimed = await claimPendingDeviceLogin();
      if (claimed.status !== "claimed") throw new Error("expected claimed");
      const deadline = claimed.pending.commitDeadline!;

      // Start commit BEFORE deadline so ownsPendingClaimUnlocked passes, then expire during staging I/O.
      fakeNow = deadline - 10;
      const realOpen = fs.open.bind(fs);
      const openSpy = vi.spyOn(fs, "open").mockImplementation(async (target, flags, mode) => {
        if (String(target).startsWith(`${credentialPath()}.`) && String(target).endsWith(".tmp")) {
          fakeNow = deadline;
        }
        return await realOpen(target, flags, mode);
      });
      try {
        await expect(
          persistVerifiedOAuthSession(
            { access_token: "staged-past-deadline", refresh_token: "rt" },
            { email: "alice@example.com" },
            claimed.pending.started,
            {
              loginId: claimed.pending.loginId,
              verifyOwnership: () => ownsPendingClaimUnlocked(claimed.pending),
              beforeRename: () => assertPendingCommitWindow(claimed.pending),
              afterCommit: () => unlinkPendingIfClaimedUnlocked(claimed.pending),
            },
          ),
        ).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
      } finally {
        openSpy.mockRestore();
      }
      expect((await readStore()).source).toBe("absent");
      const leftovers = (await fs.readdir(dir)).filter((name) => name.endsWith(".tmp"));
      expect(leftovers).toEqual([]);

      // Fresh clock under lock: call claimPendingDeviceLogin before expiresAt while lock is held,
      // advance Date.now() past expiresAt before lock releases -> must retire, not claim.
      await fs.rm(pendingFile(dir), { force: true });
      fakeNow = base;
      await savePendingDeviceLogin(sampleIssued(expiresAt), started);
      let lockHeld!: () => void;
      const held = new Promise<void>((r) => {
        lockHeld = r;
      });
      let releaseLock!: () => void;
      const gate = new Promise<void>((r) => {
        releaseLock = r;
      });
      const blocker = withStoreLock(credentialPath(), async () => {
        lockHeld();
        await gate;
      });
      await held;

      const pendingClaim = claimPendingDeviceLogin();
      fakeNow = expiresAt + 1_000;
      releaseLock();
      await blocker;

      const res = await pendingClaim;
      expect(res.status).toBe("none");
      await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      nowSpy.mockRestore();
    }
  });
});
