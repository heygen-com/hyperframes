import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTempAuthEnv, type EnvFixture } from "./_test-utils.js";
import {
  claimPendingDeviceLogin,
  clearPendingDeviceLogin,
  ownsPendingClaimUnlocked,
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
  withStoreLock,
} from "./store.js";

const pendingFile = (dir: string) => join(dir, "device-login.json");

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

  it("serializes pending writes under credentials.lock and never creates device-login.json.lock", async () => {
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

    // Credentials committed with pending.loginId even though device-login.json unlink failed.
    const stored = await readStore();
    expect(stored.credentials.oauth?.access_token).toBe("device-at");
    expect(stored.credentials.oauth?.login_id).toBe(claimed.pending.loginId);
    await expect(fs.stat(pendingFile(dir))).resolves.toBeTruthy();

    // A later run sees credentials.oauth.login_id === pending.loginId and silently discards the consumed file.
    const next = await claimPendingDeviceLogin();
    expect(next.status).toBe("consumed");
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
    // A second process checking after expiry MUST see the live claimer and leave device-login.json intact.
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
        claimedBy: deadOwner,
      }),
      { mode: 0o600 },
    );

    const res = await claimPendingDeviceLogin(Date.now());
    expect(res.status).toBe("none");
    await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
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
      }),
      JSON.stringify({
        ...sampleIssued(),
        verificationUriComplete: "",
        started,
        loginId: "l1",
        clientId: "client-b",
        tokenEndpoint: "https://api2.heygen.com/v1/oauth/token",
      }),
    ]) {
      await fs.writeFile(pendingFile(dir), bad, { mode: 0o600 });
      const res = await claimPendingDeviceLogin();
      expect(res.status).toBe("none");
      await expect(fs.stat(pendingFile(dir))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });
});
