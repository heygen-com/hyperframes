import { randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import type { ShareService, ShareState } from "../share/service.js";
import { mountShareRoutes } from "./shareRoutes.js";
import type { Switched } from "./shareSwitch.js";
import { ReviewFailed } from "@hyperframes/share";
import { AuthError } from "../auth/errors.js";
import { createShareCsrf, localShareRequestAllowed } from "./shareBoundary.js";

const state: ShareState = {
  upToDate: false,
  source: { at: "not_checked" },
  share: null,
  version: { last: null, source: "none", exporting: null, failure: null },
  pending: null,
  state: "not_shared",
  ready: false,
  url: null,
  previousUrl: null,
  manageUrl: "https://hyperframes.dev/shares",
  reviewId: null,
  reviewTitle: null,
  heldSpaceId: null,
};
function fixture(dir = "/fixed/project") {
  const service: ShareService = {
    checkSession: vi.fn(async () => ({
      token: "secret",
      owner: "owner",
      heygen: "https://heygen.com",
      heygenApi: "https://api.heygen.com",
    })),
    status: vi.fn(async () => state),
    reconnect: {
      available: vi.fn(async () => true),
      list: vi.fn(async () => []),
      confirm: vi.fn(async () => null),
    },
    sourceStatus: vi.fn(async () => "needs_sync" as const),
    syncProjectFiles: vi.fn(async () => state),
    run: vi.fn(async () => state),
    spaces: vi.fn(async () => []),
    capabilities: vi.fn(async () => ({ versionSharing: true, shareFiles: false })),
    setAccess: vi.fn(async () => state),
    linkOff: vi.fn(async () => state),
    linkOn: vi.fn(async () => state),
  };
  const app = new Hono();
  const create = vi.fn(async () => service);
  const login = vi.fn(async (_space?: string): Promise<Switched | void> => {});
  const track = vi.fn();
  mountShareRoutes(app, dir, create, login, track);
  return { app, service, create, login, track };
}
const LOCAL_PEER = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };
const headers = {
  host: "localhost:3000",
  origin: "http://localhost:3000",
  "sec-fetch-site": "same-origin",
};
async function token(app: Hono) {
  const response = await app.request("/api/share/bootstrap", { headers }, LOCAL_PEER);
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("csrf" in body) || typeof body.csrf !== "string")
    throw new Error("missing token");
  return body.csrf;
}
// What Studio sends after the person confirms: the id of the review the popover named, null for none.
function confirmed(body: unknown) {
  if (!body || typeof body !== "object" || !("action" in body) || body.action === "login")
    return body;
  return "confirmedReview" in body ? body : { ...body, confirmedReview: state.reviewId };
}
function request(app: Hono, path: string, csrf: string, body?: unknown) {
  body = path === "actions" ? confirmed(body) : body;
  return app.request(
    `/api/share/${path}`,
    {
      method: body ? "POST" : "GET",
      headers: { ...headers, "x-hyperframes-share-csrf": csrf, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
    LOCAL_PEER,
  );
}
describe("local share boundary", () => {
  it.each([
    { ...headers, host: "evil.example" },
    { ...headers, origin: "https://evil.example" },
    { ...headers, "sec-fetch-site": "cross-site" },
    { ...headers, "sec-fetch-site": "none" },
    { host: headers.host },
    { ...headers, host: "192.168.1.2:3000", origin: "http://192.168.1.2:3000" },
    { ...headers, host: "localhost:3000@evil.example" },
  ])("denies foreign, LAN and missing-origin requests before authentication %j", async (input) => {
    const { app, create } = fixture();
    expect((await app.request("/api/share/bootstrap", { headers: input }, LOCAL_PEER)).status).toBe(
      403,
    );
    expect(create).not.toHaveBeenCalled();
  });
  it.each([
    ["a LAN peer", { incoming: { socket: { remoteAddress: "192.168.1.20" } } }],
    ["a mapped LAN peer", { incoming: { socket: { remoteAddress: "::ffff:10.0.0.5" } } }],
    ["an unknown peer", {}],
    ["no server bindings", undefined],
  ])("denies %s even with local headers", async (_, peer) => {
    const { app, create } = fixture();
    expect((await app.request("/api/share/bootstrap", { headers }, peer)).status).toBe(403);
    expect(create).not.toHaveBeenCalled();
  });
  it("allows same-origin browser GET Referer and IPv6 loopback", () => {
    expect(
      localShareRequestAllowed(
        new Request("http://localhost:3000/api/share/bootstrap", {
          headers: {
            host: headers.host,
            referer: "http://localhost:3000/?project=x",
            "sec-fetch-site": "same-origin",
          },
        }),
        "127.0.0.1",
      ),
    ).toBe(true);
    expect(
      localShareRequestAllowed(
        new Request("http://[::1]:3000/api/share/bootstrap", {
          headers: {
            host: "[::1]:3000",
            origin: "http://[::1]:3000",
            "sec-fetch-site": "same-origin",
          },
        }),
        "::1",
      ),
    ).toBe(true);
  });
  it("guards reads and mutations with a separate token for each server", async () => {
    const one = fixture(),
      two = fixture();
    const csrf = await token(one.app);
    for (const [path, body] of [
      ["snapshot", undefined],
      ["jobs/x", undefined],
      ["actions", { action: "off" }],
    ] as const) {
      expect((await request(one.app, path, "", body)).status).toBe(403);
      expect((await request(two.app, path, csrf, body)).status).toBe(403);
    }
    expect((await request(one.app, "snapshot", csrf)).status).toBe(200);
    expect(one.create).toHaveBeenCalledWith("/fixed/project", expect.any(Function));
    expect(two.create).not.toHaveBeenCalled();
    const guard = createShareCsrf();
    expect(guard.accepts("💜".repeat(43))).toBe(false);
  });
});
it("requires explicit first audience and refuses arbitrary project paths", async () => {
  const { app, service } = fixture();
  const csrf = await token(app);
  for (const body of [
    { action: "share" },
    { action: "share", audience: "public", projectPath: "/other" },
    { action: "share", audience: "public", space: "../other" },
    { action: "remove" },
  ]) {
    expect((await request(app, "actions", csrf, body)).status).toBe(400);
  }
  expect(service.run).not.toHaveBeenCalled();
});
it("keeps one server job alive after the request completes and recovers it on reopening", async () => {
  const { app, service } = fixture();
  const csrf = await token(app);
  let finish: (value: ShareState) => void = () => {};
  vi.mocked(service.run).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const response = await request(app, "actions", csrf, {
    action: "share",
    audience: "private",
    space: "team1",
    videoOnly: undefined,
  });
  expect(response.status).toBe(202);
  const started = await response.json();
  expect(started.state).toBe("running");
  expect((await request(app, "actions", csrf, { action: "update" })).status).toBe(409);
  expect((await (await request(app, "snapshot", csrf)).json()).job.id).toBe(started.id);
  finish(state);
  await vi.waitFor(async () =>
    expect((await (await request(app, `jobs/${started.id}`, csrf)).json()).state).toBe("done"),
  );
  expect(service.run).toHaveBeenCalledOnce();
  expect(service.run).toHaveBeenCalledWith({
    action: "share",
    audience: "private",
    space: "team1",
    videoOnly: undefined,
    confirmedReview: null,
  });
});
it("returns failed jobs without changing access or retrying automatically", async () => {
  const { app, service } = fixture();
  const csrf = await token(app);
  vi.mocked(service.run).mockRejectedValue(new Error("Render failed"));
  await request(app, "actions", csrf, { action: "update" });
  await vi.waitFor(async () =>
    expect((await (await request(app, "snapshot", csrf)).json()).job.error.message).toBe(
      "Render failed",
    ),
  );
  expect(service.linkOn).not.toHaveBeenCalled();
  expect(service.setAccess).not.toHaveBeenCalled();
});
it.each(["off", "on", "access"] as const)(
  "routes explicit %s management without starting an upload",
  async (action) => {
    const { app, service } = fixture();
    const csrf = await token(app);
    await request(app, "actions", csrf, {
      action,
      ...(action === "access" ? { audience: "invite" } : {}),
    });
    await vi.waitFor(() =>
      expect(
        action === "off" ? service.linkOff : action === "on" ? service.linkOn : service.setAccess,
      ).toHaveBeenCalledOnce(),
    );
    expect(service.run).not.toHaveBeenCalled();
  },
);

// A saved switch for the fixture's signed-in identity, current while `holds` says so.
const switched = (holds: () => boolean): Switched => ({
  owner: JSON.stringify(["owner", "https://heygen.com", "https://api.heygen.com"]),
  current: async () => holds(),
});

async function finishedSwitch(app: Hono, csrf: string, body: object) {
  const started = await (await request(app, "actions", csrf, body)).json();
  let job = started;
  await vi.waitFor(async () => {
    job = await (await request(app, `jobs/${started.id}`, csrf)).json();
    expect(job.state).not.toBe("running");
  });
  return job;
}

it("reports a switch done only while the login it saved is still the one in effect", async () => {
  const { app, login } = fixture();
  const csrf = await token(app);
  let current = true;
  login.mockImplementation(async () => switched(() => current));

  expect((await finishedSwitch(app, csrf, { action: "login", space: "team2" })).state).toBe("done");
  current = false;
  const moved = await finishedSwitch(app, csrf, { action: "login", space: "team2" });
  expect(moved.state).toBe("failed");
  expect(moved.result).toBeNull();
  expect(moved.error.message).toContain("Another sign-in changed the workspace");
  expect(login.mock.calls).toEqual([["team2"], ["team2"]]);
});

it("does not report a saved switch as failed when a read after it fails", async () => {
  const { app, login, service } = fixture();
  const csrf = await token(app);
  login.mockImplementation(async () => switched(() => true));
  vi.mocked(service.status).mockRejectedValueOnce(new Error("connection reset"));

  const job = await finishedSwitch(app, csrf, { action: "login", space: "team2" });
  expect(job.state).toBe("done");
  expect(job.error).toBeNull();
});

it("shows a saved switch to its panel, and to its other panels once they can read who is signed in", async () => {
  const { app, login, service } = fixture();
  const csrf = await token(app);
  const other = await token(app);
  const identity = await service.checkSession();
  let down = true;
  login.mockImplementation(async () => switched(() => true));
  vi.mocked(service.status).mockRejectedValueOnce(new Error("connection reset"));
  vi.mocked(service.checkSession).mockImplementation(async () => {
    if (down) throw new Error("connection reset");
    return identity;
  });

  const job = await finishedSwitch(app, csrf, { action: "login", space: "team2" });
  expect(job).toMatchObject({ state: "done", error: null, result: null });
  vi.mocked(service.status).mockRejectedValueOnce(new Error("connection reset"));
  expect((await (await request(app, "snapshot", csrf)).json()).job).toMatchObject({
    id: job.id,
    state: "done",
  });
  expect((await request(app, `jobs/${job.id}`, other)).status).toBe(400);
  down = false;
  expect(await (await request(app, `jobs/${job.id}`, other)).json()).toMatchObject({
    id: job.id,
    state: "done",
  });
});

it("tries to start sharing again after a failed start", async () => {
  const { app, create } = fixture();
  const csrf = await token(app);
  create.mockRejectedValueOnce(new Error("connection reset"));

  expect((await request(app, "snapshot", csrf)).status).toBe(400);
  const retried = await request(app, "snapshot", csrf);
  expect(retried.status).toBe(200);
  expect(create).toHaveBeenCalledTimes(2);
});

it("does not report a switch that another sign-in moved while its status was read", async () => {
  const { app, login, service } = fixture();
  const csrf = await token(app);
  let current = true;
  login.mockImplementation(async () => switched(() => current));
  vi.mocked(service.status).mockImplementation(async () => {
    current = false;
    return state;
  });

  const job = await finishedSwitch(app, csrf, { action: "login", space: "team2" });
  expect(job.state).toBe("failed");
  expect(job.result).toBeNull();
});

it("refuses a workspace switch a token from the environment would outrank, before any sign-in", async () => {
  vi.stubEnv("HEYGEN_ACCESS_TOKEN", "env-token");
  vi.stubEnv("HF_NO_BROWSER", "1");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const { service } = fixture();
  const app = new Hono();
  mountShareRoutes(
    app,
    "/fixed/project",
    vi.fn(async () => service),
  );
  const csrf = await token(app);
  const started = await (
    await request(app, "actions", csrf, { action: "login", space: "team2" })
  ).json();
  await vi.waitFor(async () => {
    const job = await (await request(app, `jobs/${started.id}`, csrf)).json();
    expect(job.error?.code).toBe("workspace_not_switched");
  });
});

it("runs one browser sign-in job without returning credentials and verifies identity afterward", async () => {
  const { app, service, login, create } = fixture();
  const csrf = await token(app);
  vi.mocked(service.status).mockRejectedValue(new AuthError("UNAUTHENTICATED", "Sign in first"));
  let finish = () => {};
  login.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  const started = await (await request(app, "actions", csrf, { action: "login" })).json();
  expect(started.step).toBe("signing_in");
  expect((await request(app, "actions", csrf, { action: "login" })).status).toBe(409);
  const reopening = await (await request(app, "snapshot", csrf)).json();
  expect(reopening.code).toBe("unauthenticated");
  expect(reopening.job.id).toBe(started.id);
  vi.mocked(service.status).mockResolvedValue(state);
  finish();
  await vi.waitFor(async () =>
    expect((await (await request(app, `jobs/${started.id}`, csrf)).json()).state).toBe("done"),
  );
  expect(login).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledTimes(2);
  const complete = await (await request(app, "snapshot", csrf)).json();
  expect(JSON.stringify(complete)).not.toMatch(/access_token|refresh_token|authorize_url/);
  expect(service.run).not.toHaveBeenCalled();
});
it("passes explicit video-only recovery and rejects nonboolean bypass values", async () => {
  const { app, service } = fixture();
  const csrf = await token(app);
  expect(
    (await request(app, "actions", csrf, { action: "update", videoOnly: "true" })).status,
  ).toBe(400);
  await request(app, "actions", csrf, { action: "update", videoOnly: true });
  await vi.waitFor(() =>
    expect(service.run).toHaveBeenCalledWith({
      action: "update",
      audience: undefined,
      space: undefined,
      videoOnly: true,
      confirmedReview: null,
    }),
  );
});

it("requires the same boundary for events and never forwards arbitrary properties", async () => {
  const { app, track } = fixture();
  const csrf = await token(app);
  expect((await request(app, "events", "", { event: "share_opened", link: "live" })).status).toBe(
    403,
  );
  expect(
    (await request(app, "events", csrf, { event: "share_opened", link: "live", url: "secret" }))
      .status,
  ).toBe(400);
  expect(
    (await request(app, "events", csrf, { event: "share_link_copied", via: "update" })).status,
  ).toBe(400);
  expect(
    (await request(app, "events", csrf, { event: "share_opened", link: "changed" })).status,
  ).toBe(204);
  expect(track).toHaveBeenCalledExactlyOnceWith(
    { event: "share_opened", link: "changed" },
    "local_studio",
  );
});

it("rejects stale actions and job reads after logout without returning the previous result", async () => {
  const { app, service } = fixture();
  const csrf = await token(app);
  const started = await (await request(app, "actions", csrf, { action: "update" })).json();
  await vi.waitFor(async () =>
    expect((await (await request(app, `jobs/${started.id}`, csrf)).json()).state).toBe("done"),
  );
  const signedOut = new AuthError("UNAUTHENTICATED", "Sign in first");
  vi.mocked(service.checkSession).mockRejectedValue(signedOut);
  vi.mocked(service.status).mockRejectedValue(signedOut);
  for (const [path, action] of [
    [`jobs/${started.id}`, undefined],
    ["snapshot", undefined],
    ["actions", { action: "off" }],
  ] as const) {
    const response = await request(app, path, csrf, action);
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.code).toBe("unauthenticated");
    expect(body.result).toBeUndefined();
    expect(body.job ?? null).toBeNull();
  }
  expect(service.linkOff).not.toHaveBeenCalled();
});

it("does not reveal another account's completed job to a newly opened panel", async () => {
  const { app, service } = fixture();
  const first = await token(app);
  const started = await (await request(app, "actions", first, { action: "update" })).json();
  await vi.waitFor(async () =>
    expect((await (await request(app, `jobs/${started.id}`, first)).json()).state).toBe("done"),
  );
  vi.mocked(service.checkSession).mockResolvedValue({
    token: "other-secret",
    owner: "other",
    heygen: "https://heygen.com",
    heygenApi: "https://api.heygen.com",
  });
  const second = await token(app);
  expect(second).not.toBe(first);
  expect((await request(app, `jobs/${started.id}`, second)).status).toBe(404);
  expect((await (await request(app, "snapshot", second)).json()).job).toBeNull();
});

it("serializes actions even when concurrent requests await identity verification", async () => {
  const { app, service } = fixture();
  const csrf = await token(app);
  let verify = () => {};
  const barrier = new Promise<void>((resolve) => {
    verify = resolve;
  });
  vi.mocked(service.checkSession).mockImplementation(async () => {
    await barrier;
    return {
      token: "secret",
      owner: "owner",
      heygen: "https://heygen.com",
      heygenApi: "https://api.heygen.com",
    };
  });
  let finish = () => {};
  vi.mocked(service.run).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(state);
      }),
  );
  const requests = [
    request(app, "actions", csrf, { action: "update" }),
    request(app, "actions", csrf, { action: "update" }),
  ];
  await vi.waitFor(() => expect(service.checkSession).toHaveBeenCalledTimes(2));
  verify();
  expect((await Promise.all(requests)).map((response) => response.status).sort()).toEqual([
    202, 409,
  ]);
  expect(service.run).toHaveBeenCalledOnce();
  finish();
});

it("withholds an in-flight result when the account changes before completion", async () => {
  const { app, service } = fixture();
  const csrf = await token(app);
  let finish = () => {};
  vi.mocked(service.run).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(state);
      }),
  );
  const started = await (await request(app, "actions", csrf, { action: "update" })).json();
  vi.mocked(service.checkSession).mockRejectedValue(
    new AuthError("LOGIN_CHANGED", "Login changed"),
  );
  finish();
  await vi.waitFor(async () => {
    const response = await request(app, `jobs/${started.id}`, csrf);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "login_changed", message: "Login changed" });
  });
});

it.each(["login_required", "", "invalid_token"])(
  "exposes browser sign-in recovery for a review 401 (%s)",
  async (reason) => {
    const { app, service, login } = fixture();
    const csrf = await token(app);
    vi.mocked(service.status).mockRejectedValue(new ReviewFailed(401, reason));
    vi.mocked(service.checkSession).mockRejectedValueOnce(
      new AuthError("LOGIN_EXPIRED", "Your sign-in has expired. Sign in again."),
    );
    const response = await request(app, "snapshot", csrf);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: "login_expired",
      message: expect.stringContaining("Sign in again"),
    });
    expect(login).not.toHaveBeenCalled();
    vi.mocked(service.status).mockResolvedValue(state);
    const started = await (await request(app, "actions", csrf, { action: "login" })).json();
    await vi.waitFor(async () =>
      expect((await (await request(app, `jobs/${started.id}`, csrf)).json()).state).toBe("done"),
    );
    expect(login).toHaveBeenCalledOnce();
  },
);

it("preserves admission failures instead of offering an expired-session retry", async () => {
  const { app, service, login } = fixture();
  const csrf = await token(app);
  vi.mocked(service.status).mockRejectedValue(new ReviewFailed(403, "feature_unavailable"));
  const response = await request(app, "snapshot", csrf);
  expect(await response.json()).toMatchObject({ code: "feature_unavailable" });
  expect(login).not.toHaveBeenCalled();
});

it("distinguishes review admission refusal only after fresh account validation", async () => {
  const { app, service, login } = fixture();
  const csrf = await token(app);
  vi.mocked(service.status).mockRejectedValue(new ReviewFailed(401, "login_required"));
  const response = await request(app, "snapshot", csrf);
  expect(await response.json()).toMatchObject({
    code: "sharing_not_admitted",
    message: expect.stringContaining("You're signed in"),
  });
  expect(service.checkSession).toHaveBeenCalledWith(true);
  expect(login).not.toHaveBeenCalled();
});

it("shows the panel why a sign-in for a different account was not stored", async () => {
  const { app, login } = fixture();
  const csrf = await token(app);
  const kept =
    "This sign-in is for b@example.com, but this computer is signed in as a@example.com, and that login was kept.";
  login.mockRejectedValue(new Error(kept));
  const started = await (await request(app, "actions", csrf, { action: "login" })).json();
  await vi.waitFor(async () =>
    expect(await (await request(app, `jobs/${started.id}`, csrf)).json()).toMatchObject({
      state: "failed",
      error: { code: "share_failed", message: kept },
    }),
  );
});

it("shows a completed login's admission failure to its initiating panel", async () => {
  const { app, service } = fixture();
  const csrf = await token(app);
  vi.mocked(service.status).mockRejectedValue(new ReviewFailed(401, "login_required"));
  const started = await (await request(app, "actions", csrf, { action: "login" })).json();
  await vi.waitFor(async () => {
    const response = await request(app, `jobs/${started.id}`, csrf);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      state: "failed",
      result: null,
      error: { code: "sharing_not_admitted" },
    });
  });
});

it("only the sync action can upload project files", async () => {
  const { app, service } = fixture();
  const csrf = await token(app);
  const digest = "a".repeat(64);
  for (const body of [
    { action: "share", audience: "public", includeSource: true },
    { action: "update", expectedReferencedHiddenDigest: digest },
    { action: "sync", space: "team1" },
  ])
    expect((await request(app, "actions", csrf, body)).status).toBe(400);
  expect(
    (
      await request(app, "actions", csrf, {
        action: "sync",
        space: "team1",
        expectedReferencedHiddenDigest: digest,
      })
    ).status,
  ).toBe(202);
  await vi.waitFor(() => expect(service.syncProjectFiles).toHaveBeenCalledWith("team1", digest));
  expect(service.run).not.toHaveBeenCalled();
});

describe("share actions need the review the person confirmed", () => {
  const existing = "existing-project";
  it.each([
    ["share", { action: "share", audience: "public" }],
    ["update", { action: "update" }],
    ["access", { action: "access", audience: "public" }],
    ["off", { action: "off" }],
    ["on", { action: "on" }],
  ])("refuses %s without a confirmed review and changes nothing", async (_, body) => {
    const { app, service } = fixture();
    const csrf = await token(app);
    const response = await request(app, "actions", csrf, { ...body, confirmedReview: undefined });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "confirmation_required" });
    for (const mutation of [service.run, service.setAccess, service.linkOff, service.linkOn])
      expect(mutation).not.toHaveBeenCalled();
  });
  it("refuses a first share when the folder's record already names a review the person was not shown", async () => {
    const { app, service } = fixture();
    vi.mocked(service.status).mockResolvedValue({ ...state, reviewId: existing });
    const csrf = await token(app);
    const response = await request(app, "actions", csrf, {
      action: "share",
      audience: "public",
      confirmedReview: null,
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "share_target_changed" });
    expect(service.run).not.toHaveBeenCalled();
    const snapshot = await (await request(app, "snapshot", csrf)).json();
    expect(snapshot.job).toBeNull();
  });
  it("refuses when the project now points to a different review than the one confirmed", async () => {
    const { app, service } = fixture();
    vi.mocked(service.status).mockResolvedValue({ ...state, reviewId: "another-project" });
    const csrf = await token(app);
    const response = await request(app, "actions", csrf, {
      action: "access",
      audience: "public",
      confirmedReview: existing,
    });
    expect(response.status).toBe(409);
    expect(service.setAccess).not.toHaveBeenCalled();
  });
  it("refuses a confirmation that is not a review id", async () => {
    const { app, service } = fixture();
    const csrf = await token(app);
    const response = await request(app, "actions", csrf, {
      action: "off",
      confirmedReview: "https://hyperframes.studio/shares",
    });
    expect(response.status).toBe(400);
    expect(service.linkOff).not.toHaveBeenCalled();
  });
  it("runs the action when the confirmed review is still the project's review", async () => {
    const { app, service } = fixture();
    vi.mocked(service.status).mockResolvedValue({ ...state, reviewId: existing });
    const csrf = await token(app);
    const response = await request(app, "actions", csrf, {
      action: "access",
      audience: "public",
      confirmedReview: existing,
    });
    expect(response.status).toBe(202);
    await vi.waitFor(() => expect(service.setAccess).toHaveBeenCalledWith("public"));
  });
  it("still signs in without a confirmed review", async () => {
    const { app, login } = fixture();
    const csrf = await token(app);
    expect((await request(app, "actions", csrf, { action: "login" })).status).toBe(202);
    await vi.waitFor(() => expect(login).toHaveBeenCalled());
  });
});

it("lists referenced hidden assets only in the local sharing session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hf-share-summary-"));
  try {
    const font = "brand/.fonts/Inter.woff2";
    const logo = "brand/.images/logo.png";
    for (const path of ["brand/.fonts", "brand/.images", "styles", "modules"])
      await mkdir(join(dir, path), { recursive: true });
    await mkdir(join(dir, ".ssh"));
    await writeFile(join(dir, font), "font");
    await writeFile(join(dir, logo), "logo");
    await writeFile(
      join(dir, "styles/theme.css"),
      `@font-face{font-family:Inter;src:url("../${font}")}`,
    );
    await writeFile(join(dir, "modules/brand.mjs"), `new URL("../${logo}", import.meta.url)`);
    await writeFile(join(dir, "brand/.fonts/Unused.woff2"), "unused");
    await writeFile(join(dir, ".ssh/photo.png"), "private");
    await writeFile(
      join(dir, "index.html"),
      '<link rel="stylesheet" href="styles/theme.css"><script type="module" src="modules/brand.mjs"></script><img src=".ssh/photo.png">',
    );
    const { app } = fixture(dir);
    expect((await request(app, "project-files?space=team1", "")).status).toBe(403);
    const csrf = await token(app);
    const summary = await (await request(app, "project-files?space=team1", csrf)).json();
    expect(summary).toEqual({
      state: "needs_sync",
      canReconnect: true,
      paths: [font, logo],
      digest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const missing = await request(app, "actions", csrf, { action: "update", includeSource: true });
    expect(missing.status).toBe(400);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("requires the local session and an explicit reconnect choice", async () => {
  const { app, service } = fixture();
  expect((await request(app, "reconnect?space=team1", "")).status).toBe(403);
  const csrf = await token(app);
  expect((await request(app, "reconnect?space=team1", csrf)).status).toBe(200);
  expect(service.reconnect.list).toHaveBeenCalledWith("team1");
  expect((await request(app, "reconnect", csrf, { project: "Launch" })).status).toBe(400);
  expect(service.reconnect.confirm).not.toHaveBeenCalled();
  const confirmLocalFiles = randomUUID();
  vi.mocked(service.reconnect.confirm).mockResolvedValueOnce({ confirmLocalFiles });
  const difference = await request(app, "reconnect", csrf, { choice: "selected-token" });
  expect(await difference.json()).toEqual({ confirmLocalFiles });
  expect(service.reconnect.confirm).toHaveBeenCalledWith("selected-token");
  expect(service.syncProjectFiles).not.toHaveBeenCalled();
});
