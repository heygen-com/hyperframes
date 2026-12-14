// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LocalShareSnapshot, LocalShareJob } from "@hyperframes/studio-server";
import type { Button } from "../ui/Button";
type ButtonProps = React.ComponentProps<typeof Button>;

const interaction = vi.hoisted(() => vi.fn());
vi.mock("./localShareTelemetry", () => ({ shareInteraction: interaction }));
vi.mock("../ui", () => ({
  Button: ({ children, variant: _variant, ...props }: ButtonProps) => (
    <button {...props}>{children}</button>
  ),
  Menu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  MenuRadioGroup: ({
    children,
    value,
    onValueChange,
  }: {
    children: React.ReactNode;
    value: string;
    onValueChange: (value: string) => void;
  }) => (
    <select
      aria-label="Who can access"
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
    >
      <option value="">Choose access</option>
      {children}
    </select>
  ),
  MenuRadioItem: ({ value, disabled }: { value: string; disabled?: boolean }) => (
    <option value={value} disabled={disabled}>
      {value === "private" ? "Only you" : value}
    </option>
  ),
  MenuItem: ({ children, onClick }: { children: React.ReactNode; onClick: () => void }) => (
    <button onClick={onClick}>{children}</button>
  ),
  Popover: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
const { QuickShare, QuickShareContent } = await import("./QuickShare");
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root;
let host: HTMLDivElement;
let snapshot: LocalShareSnapshot;
let calls: unknown[];
let divergentFiles: boolean;
let hiddenAssets: string[];
let hiddenDigest: string;
let sourceState: "off" | "synced" | "needs_sync" | "at_limit";
let confirmedReviews: unknown[];
let confirm: ReturnType<typeof vi.fn<(message?: string) => boolean>>;
let job: LocalShareJob;
const token = "a".repeat(43);
beforeEach(() => {
  interaction.mockReset();
  calls = [];
  divergentFiles = false;
  hiddenAssets = [];
  sourceState = "needs_sync";
  hiddenDigest = "d".repeat(64);
  confirmedReviews = [];
  confirm = vi.fn(() => true);
  snapshot = {
    versionSharing: true,
    share: {
      source: "not_checked",
      state: "not_shared",
      url: null,
      manageUrl: "https://hyperframes.dev/shares",
      reviewId: null,
      reviewTitle: null,
      changed: false,
      audience: null,
      spaceId: null,
    },
    spaces: [
      {
        id: "team1",
        name: "Design team",
        bound: true,
        canCreate: true,
        audiences: ["public", "private", "invite"],
        used: 5,
        limit: 5,
      },
    ],
    job: null,
  };
  job = { id: "job1", state: "running", step: "uploading", result: null, error: null };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("X-Hyperframes-Share-CSRF")).toBe(token);
      if (url.includes("/project-files?space="))
        return Response.json({
          state: sourceState,
          paths: hiddenAssets,
          digest: hiddenDigest,
          canReconnect: true,
        });
      if (url.includes("/reconnect?"))
        return Response.json([
          {
            token: "offer",
            id: "cloud",
            title: "Launch",
            workspace: { id: "team1", name: "Design team" },
          },
        ]);
      if (url.endsWith("/reconnect")) return reconnectReply(init);
      if (url.endsWith("/snapshot")) return Response.json(snapshot);
      if (url.endsWith("/actions")) {
        const { confirmedReview, ...body } = JSON.parse(String(init?.body));
        calls.push(body);
        confirmedReviews.push(confirmedReview);
        return Response.json(job, { status: 202 });
      }
      return Response.json(job);
    }),
  );
  vi.stubGlobal("confirm", confirm);
});
function reconnectReply(init?: RequestInit) {
  const input = JSON.parse(String(init?.body));
  calls.push(input);
  if (divergentFiles && input.choice === "offer")
    return Response.json({ confirmLocalFiles: "reviewed-files" });
  sourceState = "synced";
  return Response.json({ reconnected: true });
}
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const button = (label: string) =>
  [...host.querySelectorAll("button")].find((element) => element.textContent === label);
async function mount(beforeShare?: () => Promise<void>) {
  await act(async () => root.render(<QuickShareContent token={token} beforeShare={beforeShare} />));
}
async function choose(value: string) {
  const select = host.querySelector<HTMLSelectElement>('[aria-label="Who can access"]');
  if (!select) throw new Error("Missing audience");
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const audience = () =>
  host.querySelector<HTMLSelectElement>('[aria-label="Who can access"]')?.value;

it("starts on anyone with the link, as Desktop does, uses the bound workspace and permits server-authoritative quota retries", async () => {
  await mount();
  expect(host.textContent).toContain("5 of 5 free share links used");
  expect(audience()).toBe("public");
  expect(button("Create share link")?.disabled).toBe(false);
  expect(calls).toEqual([]);
  await act(async () => button("Create share link")?.click());
  expect(calls).toEqual([{ action: "share", audience: "public", space: "team1" }]);
});

it("starts on the workspace's first allowed audience when anyone-with-the-link is not offered", async () => {
  snapshot.spaces[0]!.audiences = ["invite", "private"];
  await mount();
  expect(audience()).toBe("invite");
  await act(async () => button("Create share link")?.click());
  expect(calls).toEqual([{ action: "share", audience: "invite", space: "team1" }]);
});
it("names the signed-in workspace, with no switch when it is the person's only one", async () => {
  await mount();
  expect(host.textContent).toContain("Design team");
  expect(button("Switch workspace")).toBeUndefined();
});

it("signs in to another workspace the person picks", async () => {
  snapshot.spaces.push({ ...snapshot.spaces[0]!, id: "team2", name: "Brand studio", bound: false });
  await mount();
  await act(async () => button("Brand studio")?.click());
  expect(calls).toEqual([{ action: "login", space: "team2" }]);
});

it("sends an unfinished first share back to the workspace it started in", async () => {
  snapshot.spaces.push({ ...snapshot.spaces[0]!, id: "team2", name: "Brand studio", bound: false });
  snapshot.share = { ...snapshot.share, spaceId: "team2" };
  await mount();
  expect(host.querySelector("bdi[title]")?.textContent).toBe("Design team");
  expect(host.textContent).toContain("first share started in Brand studio");
  expect(button("Create share link")?.disabled).toBe(true);
  await act(async () => button("Brand studio")?.click());
  expect(calls).toEqual([{ action: "login", space: "team2" }]);
});

it("asks for the workspace an unfinished first share started in when this sign-in can't open it", async () => {
  snapshot.spaces.push({ ...snapshot.spaces[0]!, id: "team2", name: "Brand studio", bound: false });
  snapshot.share = { ...snapshot.share, spaceId: "gone" };
  await mount();
  expect(host.textContent).toContain("started in a workspace this sign-in can’t open");
  expect(host.textContent).toContain("hyperframes auth logout, then hyperframes auth login");
  expect(host.textContent).not.toContain("Sign in with an accessible workspace");
  expect(button("Brand studio")).toBeUndefined();
  expect(button("Create share link")?.disabled).toBe(true);
});

it("follows the signed-in workspace when another sign-in changed it", async () => {
  snapshot.spaces.push({ ...snapshot.spaces[0]!, id: "team2", name: "Brand studio", bound: false });
  await mount();
  snapshot.spaces = snapshot.spaces.map((space) => ({ ...space, bound: space.id === "team2" }));
  job = { ...job, state: "failed", error: { code: "share_failed", message: "Try again." } };
  await act(async () => button("Create share link")?.click());
  expect(host.querySelector("bdi[title]")?.textContent).toBe("Brand studio");
  await act(async () => button("Create share link")?.click());
  expect(calls.at(-1)).toMatchObject({ action: "share", space: "team2" });
});

it("drains pending editor saves before creating or uploading", async () => {
  let resolveSave = () => {};
  const save = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveSave = resolve;
      }),
  );
  await mount(save);
  await choose("public");
  await act(async () => button("Create share link")?.click());
  expect(interaction).toHaveBeenCalledWith(token, {
    event: "share_action_clicked",
    action: "share",
  });
  expect(save).toHaveBeenCalledOnce();
  expect(calls).toEqual([]);
  await act(async () => resolveSave());
  expect(calls).toHaveLength(1);
});
it("does not publish when saving fails", async () => {
  await mount(async () => {
    throw new Error("write failed");
  });
  await choose("public");
  await act(async () => button("Create share link")?.click());
  expect(calls).toEqual([]);
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
});
it("shows stale copy separately and never uploads merely by opening", async () => {
  snapshot.share = {
    ...snapshot.share,
    state: "ready",
    url: "https://hyperframes.dev/r/live",
    changed: true,
    audience: "private",
    spaceId: "team1",
  };
  await mount();
  expect(button("Copy current shared link")).toBeDefined();
  expect(calls).toEqual([]);
  await act(async () => button("Update shared version")?.click());
  expect(calls).toEqual([{ action: "update" }]);
});
it("keeps link-off updates separate from explicit re-enabling", async () => {
  snapshot.share = { ...snapshot.share, state: "link_off", audience: "private", spaceId: "team1" };
  await mount();
  expect(button("Turn link on")).toBeDefined();
  await act(async () => button("Update shared version")?.click());
  expect(calls).toEqual([{ action: "update" }]);
});
it("recovers a running job on reopening, and stops browser polling on close", async () => {
  vi.useFakeTimers();
  snapshot.job = job;
  await mount();
  expect(host.textContent).toContain("Uploading your video");
  expect(calls).toEqual([]);
  await act(async () => root.render(null));
  const before = vi.mocked(fetch).mock.calls.length;
  await act(async () => vi.advanceTimersByTime(3000));
  expect(vi.mocked(fetch).mock.calls.length).toBe(before);
  await mount();
  expect(host.textContent).toContain("Uploading your video");
  expect(calls).toEqual([]);
});
it("hides creation while feature is off but keeps existing management", async () => {
  snapshot.versionSharing = false;
  snapshot.share = { ...snapshot.share, state: "link_off", audience: "private", spaceId: "team1" };
  await mount();
  expect(button("Update shared version")).toBeUndefined();
  expect(button("Turn link on")).toBeDefined();
});
it("recovers a failed job on reopening instead of silently dropping the error", async () => {
  snapshot.job = {
    ...job,
    state: "failed",
    error: { code: "share_failed", message: "The upload failed. Try again." },
  };
  await mount();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("The upload failed");
  expect(calls).toEqual([]);
});

it.each(["unauthenticated", "login_expired"])(
  "offers explicit browser login for %s and recovers signed-out polling",
  async (code) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/actions")) {
          calls.push(JSON.parse(String(init?.body)));
          return Response.json({ ...job, step: "signing_in" });
        }
        return Response.json({ code, message: "Sign in to share.", job: null }, { status: 400 });
      }),
    );
    await mount();
    expect(calls).toEqual([]);
    expect(button("Sign in")).toBeDefined();
    await act(async () => button("Sign in")?.click());
    expect(calls).toEqual([{ action: "login" }]);
    expect(host.textContent).toContain("Finish signing in in your browser");
  },
);

it("records a copy only after the clipboard succeeds and opening once per panel", async () => {
  snapshot.share = {
    ...snapshot.share,
    state: "ready",
    url: "https://hyperframes.dev/r/old",
    audience: "private",
    spaceId: "team1",
  };
  const copy = vi.spyOn(navigator.clipboard, "writeText");
  copy.mockRejectedValueOnce(new Error("denied")).mockResolvedValue(undefined);
  await mount();
  expect(interaction).toHaveBeenCalledExactlyOnceWith(token, {
    event: "share_opened",
    link: "live",
  });
  await act(async () => button("Copy link")?.click());
  expect(interaction).toHaveBeenCalledTimes(1);
  await act(async () => button("Copy link")?.click());
  expect(interaction).toHaveBeenLastCalledWith(token, { event: "share_link_copied", via: "copy" });
  expect(calls).toEqual([]);
  copy.mockRestore();
});

it("clears account-specific links and workspace controls after an identity failure", async () => {
  snapshot.share = {
    ...snapshot.share,
    state: "ready",
    url: "https://hyperframes.dev/r/private",
    audience: "private",
    spaceId: "team1",
  };
  await mount();
  expect(button("Copy link")).toBeDefined();
  vi.mocked(fetch).mockResolvedValue(
    Response.json({ code: "login_changed", message: "Your login changed" }, { status: 400 }),
  );
  await act(async () => button("Update shared version")?.click());
  expect(button("Copy link")).toBeUndefined();
  expect(button("Update shared version")).toBeUndefined();
  expect(host.querySelector('[aria-label="Sharing workspace"]')).toBeNull();
  expect(host.textContent).not.toContain("Design team");
  expect(button("Sign in")).toBeDefined();
});

it("does not claim an older upload is current when its portable content identity is unknown", async () => {
  snapshot.share = {
    ...snapshot.share,
    state: "ready",
    changed: null,
    url: "https://hyperframes.dev/r/live",
  };
  await mount();
  expect(button("Copy current shared link")).toBeDefined();
  expect(host.textContent).toContain("Changes after your last upload aren’t shared automatically");
});

it("continues from a running browser login to fresh controls without refreshing or publishing", async () => {
  vi.useFakeTimers();
  let signedIn = false;
  const loginJob = { ...job, step: "signing_in" };
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const path = String(url);
    if (path.endsWith("/actions")) {
      calls.push(JSON.parse(String(init?.body)));
      return Response.json(loginJob, { status: 202 });
    }
    if (path.includes("/jobs/"))
      return Response.json(
        signedIn ? { ...loginJob, state: "done", result: snapshot.share } : loginJob,
      );
    return signedIn
      ? Response.json({ ...snapshot, job: { ...loginJob, state: "done", result: snapshot.share } })
      : Response.json({ code: "login_expired", message: "Sign in again." }, { status: 400 });
  });
  await mount();
  await act(async () => button("Sign in")?.click());
  await act(async () => vi.advanceTimersByTime(1000));
  expect(host.textContent).toContain("Finish signing in");
  signedIn = true;
  await act(async () => vi.advanceTimersByTime(1000));
  expect(button("Sign in")).toBeUndefined();
  expect(audience()).toBe("public");
  expect(button("Create share link")?.disabled).toBe(false);
  expect(calls).toEqual([{ action: "login" }]);
});

it.each(["snapshot", "poll"])(
  "reconnects on return after a %s error without a refresh press",
  async (failureAt) => {
    vi.useFakeTimers();
    let restored = false;
    snapshot.job = failureAt === "poll" ? { ...job, step: "signing_in" } : null;
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (restored) return Response.json({ ...snapshot, job: null });
      if (failureAt === "snapshot")
        return Response.json({ code: "login_expired", message: "Sign in again." }, { status: 400 });
      if (String(url).includes("/jobs/")) throw new Error("Connection lost");
      return Response.json(snapshot);
    });
    await mount();
    if (failureAt === "poll") await act(async () => vi.advanceTimersByTime(1000));
    restored = true;
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(audience()).toBe("public");
    expect(button("Create share link")?.disabled).toBe(false);
    expect(calls).toEqual([]);
  },
);

it("keeps audience choices when a healthy panel regains focus", async () => {
  await mount();
  await choose("invite");
  const requests = vi.mocked(fetch).mock.calls.length;
  await act(async () => window.dispatchEvent(new Event("focus")));
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  expect(host.querySelector<HTMLSelectElement>('[aria-label="Who can access"]')?.value).toBe(
    "invite",
  );
  expect(vi.mocked(fetch).mock.calls.length).toBe(requests);
  expect(calls).toEqual([]);
});

it("does not send an authenticated sharing-admission refusal into another login loop", async () => {
  vi.mocked(fetch).mockResolvedValue(
    Response.json(
      {
        code: "sharing_not_admitted",
        message:
          "You're signed in, but sharing isn't accepting this sign-in. Try again later or contact support.",
      },
      { status: 400 },
    ),
  );
  await mount();
  expect(host.textContent).toContain("You're signed in");
  expect(button("Sign in")).toBeUndefined();
  expect(button("Create share link")).toBeUndefined();
  expect(calls).toEqual([]);
});

it("shows retry only for recoverable errors, never a permanent refresh footer", async () => {
  await mount();
  expect(button("Refresh")).toBeUndefined();
  expect(button("Try again")).toBeUndefined();
});

it.each(["login_expired", "sharing_not_admitted", "review_upload_origins_required"])(
  "does not offer a misleading retry for %s",
  async (code) => {
    vi.mocked(fetch).mockResolvedValue(
      Response.json({ code, message: "Unavailable" }, { status: 400 }),
    );
    await mount();
    expect(button("Try again")).toBeUndefined();
  },
);

it.each(["request", "job"])(
  "restores the create action and audience after a failed %s",
  async (failureAt) => {
    await mount();
    await choose("public");
    const failed = {
      ...job,
      state: "failed" as const,
      error: { code: "share_failed", message: "Cannot render" },
    };
    if (failureAt === "request")
      vi.mocked(fetch).mockResolvedValueOnce(Response.json(failed.error, { status: 400 }));
    else {
      job = failed;
      snapshot.job = failed;
    }
    await act(async () => button("Create share link")?.click());
    expect(button("Create share link")?.disabled).toBe(false);
    expect(host.querySelector<HTMLSelectElement>('[aria-label="Who can access"]')?.value).toBe(
      "public",
    );
    expect(button("Try again")).toBeUndefined();
    expect(host.textContent).toContain("Cannot render");
  },
);

it("uses the OAuth-selected workspace among several without a dropdown", async () => {
  snapshot.spaces.unshift({ ...snapshot.spaces[0]!, id: "other", name: "Other", bound: false });
  await mount();
  expect(host.querySelector('[aria-label="Sharing workspace"]')).toBeNull();
  await choose("public");
  await act(async () => button("Create share link")?.click());
  expect(calls).toEqual([{ action: "share", audience: "public", space: "team1" }]);
});
it("refuses to substitute another workspace when the OAuth selection is missing", async () => {
  snapshot.spaces[0]!.bound = false;
  await mount();
  expect(button("Create share link")?.disabled).toBe(true);
  expect(host.textContent).toContain("workspace selected at sign-in");
  expect(calls).toEqual([]);
});

it("omits Only you for new shares but preserves an existing private audience", async () => {
  await mount();
  expect(host.querySelector('option[value="private"]')).toBeNull();
});
it("displays an existing private share without converting its audience", async () => {
  snapshot.share = { ...snapshot.share, state: "ready", audience: "private", spaceId: "team1" };
  await mount();
  expect(host.querySelector<HTMLSelectElement>('[aria-label="Who can access"]')?.value).toBe(
    "private",
  );
  expect(host.textContent).toContain("Only you");
  expect(calls).toEqual([]);
});

it("resumes a failed first creation without presenting an uploaded version", async () => {
  snapshot.share = {
    ...snapshot.share,
    state: "processing",
    audience: "public",
    spaceId: "team1",
    hasReadyVersion: false,
  };
  snapshot.job = {
    ...job,
    state: "failed",
    error: { code: "source_unavailable", message: "Project files could not upload" },
  };
  await mount();
  expect(button("Create share link")?.disabled).toBe(false);
  expect(button("Update shared version")).toBeUndefined();
  expect(host.textContent).not.toContain("still being prepared");
  await act(async () => button("Create share link")?.click());
  expect(calls).toEqual([{ action: "update" }]);
});

it.each(["free", "subscribed", null] as const)(
  "shows the Pro CTA only for authoritative free entitlement: %s",
  async (plan) => {
    snapshot.spaces[0]!.plan = plan;
    snapshot.spaces[0]!.upgradeUrl = "https://hyperframes.dev/pricing";
    await mount();
    const link = [...host.querySelectorAll("a")].find((a) =>
      a.textContent?.includes("Upgrade to Pro"),
    );
    if (plan === "free") expect(link?.href).toBe("https://hyperframes.dev/pricing");
    else expect(link).toBeUndefined();
  },
);
it("keeps the plan link's entry so the pricing page can count where the visit came from", async () => {
  snapshot.spaces[0]!.plan = "free";
  snapshot.spaces[0]!.upgradeUrl = "https://hyperframes.dev/pricing?entry=local_studio_share";
  await mount();
  const link = [...host.querySelectorAll("a")].find((a) =>
    a.textContent?.includes("Upgrade to Pro"),
  );
  expect(link?.href).toBe("https://hyperframes.dev/pricing?entry=local_studio_share");
});
it("refuses a look-alike pricing host even with a matching path", async () => {
  snapshot.spaces[0]!.plan = "free";
  snapshot.spaces[0]!.upgradeUrl =
    "https://hyperframes.dev.evil.test/pricing?entry=local_studio_share";
  await mount();
  const link = [...host.querySelectorAll("a")].find((a) =>
    a.textContent?.includes("Upgrade to Pro"),
  );
  expect(link).toBeUndefined();
});
it("refuses an upgrade destination outside the public pricing flow", async () => {
  snapshot.spaces[0]!.plan = "free";
  snapshot.spaces[0]!.upgradeUrl = "https://example.com/checkout";
  await mount();
  expect(
    [...host.querySelectorAll("a")].some((link) => link.textContent?.includes("Upgrade to Pro")),
  ).toBe(false);
});

it.each([false, true])(
  "shows a persisted failed export after reopen (previous version: %s)",
  async (previous) => {
    snapshot.share = {
      ...snapshot.share,
      state: "failed",
      failure: "This video can't be shared.",
      hasReadyVersion: previous,
      changed: true,
      audience: "public",
      spaceId: "team1",
      url: previous ? "https://hyperframes.dev/r/previous" : null,
    };
    await mount();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("This video can't be shared.");
    expect(host.textContent).not.toContain("still being prepared");
    expect(calls).toEqual([]);
    const action = button(previous ? "Update shared version" : "Create share link");
    expect(action?.disabled).toBe(false);
    if (previous) expect(button("Copy current shared link")).toBeDefined();
    await act(async () => action?.click());
    expect(calls).toEqual([{ action: "update" }]);
  },
);

it("does not probe unsupported Studio hosts for the CLI sharing bridge", async () => {
  await act(async () => root.render(<QuickShare />));
  expect(fetch).not.toHaveBeenCalled();
});

it("bootstraps sharing when the CLI advertises its bridge", async () => {
  const marker = document.createElement("meta");
  marker.name = "hyperframes-local-share";
  marker.content = "1";
  document.head.append(marker);
  vi.mocked(fetch).mockResolvedValue(Response.json({ csrf: token }));
  try {
    await act(async () => root.render(<QuickShare />));
    expect(fetch).toHaveBeenCalledWith(
      "/api/share/bootstrap",
      expect.objectContaining({ method: "GET" }),
    );
  } finally {
    marker.remove();
  }
});

it("acknowledges an unchanged update", async () => {
  snapshot.share = {
    ...snapshot.share,
    state: "ready",
    url: "https://hyperframes.dev/r/test",
    audience: "public",
    spaceId: "team1",
  };
  job = { ...job, state: "done", result: { ...snapshot.share, upToDate: true } };
  await act(async () => root.render(<QuickShareContent token={token} />));
  await act(async () => button("Update shared version")?.click());
  expect(host.textContent).toContain("Already up to date.");
});
it("resets the copied acknowledgement after two seconds", async () => {
  vi.useFakeTimers();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
  snapshot.share = {
    ...snapshot.share,
    state: "ready",
    url: "https://hyperframes.dev/r/test",
    audience: "public",
    spaceId: "team1",
  };
  await act(async () => root.render(<QuickShareContent token={token} />));
  await act(async () => button("Copy link")?.click());
  expect(button("Copied")).toBeDefined();
  await act(async () => vi.advanceTimersByTime(2000));
  expect(button("Copied")).toBeUndefined();
  expect(button("Copy link")).toBeDefined();
  vi.useRealTimers();
});

it("offers Only you for an existing public share", async () => {
  snapshot.share = { ...snapshot.share, state: "ready", audience: "public", spaceId: "team1" };
  await mount();
  const option = host.querySelector<HTMLOptionElement>('option[value="private"]');
  expect(option?.disabled).toBe(false);
});
it("confirms a newly published version", async () => {
  snapshot.share = {
    ...snapshot.share,
    state: "ready",
    url: "https://hyperframes.dev/r/test",
    audience: "public",
    spaceId: "team1",
  };
  job = { ...job, state: "done", result: { ...snapshot.share, updated: true } };
  await mount();
  await act(async () => button("Update shared version")?.click());
  expect(host.textContent).toContain("Shared version updated.");
});

it.each([0, 5])("counts upgrade intent with quota context (used=%s)", async (used) => {
  snapshot.spaces[0]!.plan = "free";
  snapshot.spaces[0]!.used = used;
  snapshot.spaces[0]!.upgradeUrl = "https://hyperframes.dev/pricing";
  await mount();
  expect(interaction.mock.calls.filter(([, e]) => e.event === "share_upgrade_clicked")).toEqual([]);
  const upgrade = host.querySelector<HTMLAnchorElement>(
    'a[href="https://hyperframes.dev/pricing"]',
  )!;
  upgrade.addEventListener("click", (event) => event.preventDefault());
  await act(async () => upgrade.click());
  expect(interaction).toHaveBeenCalledWith(token, {
    event: "share_upgrade_clicked",
    reason: used === 5 ? "project_limit" : "sharing_permissions",
  });
  expect(calls).toEqual([]);
});
it("counts explicit audience and manage interactions without sending project data", async () => {
  await mount();
  await choose("invite");
  const manage = host.querySelector<HTMLAnchorElement>('a[href="https://hyperframes.dev/shares"]')!;
  manage.addEventListener("click", (event) => event.preventDefault());
  await act(async () => manage.click());
  expect(interaction.mock.calls).toEqual([
    [token, { event: "share_opened", link: "none" }],
    [token, { event: "share_audience_selected", audience: "invite" }],
    [token, { event: "share_navigation_clicked", destination: "manage" }],
  ]);
});

it("sends nothing when the person cancels the confirmation", async () => {
  confirm.mockReturnValue(false);
  await mount();
  await choose("public");
  await act(async () => button("Create share link")?.click());
  expect(confirm).toHaveBeenCalledOnce();
  expect(calls).toEqual([]);
});
it("names the review and who can open it before changing access, and sends that review", async () => {
  snapshot.share = {
    ...snapshot.share,
    state: "ready",
    url: "https://hyperframes.dev/s/existing",
    manageUrl: "https://hyperframes.studio/reviews/existing",
    reviewId: "existing",
    reviewTitle: "Launch film",
    audience: "invite",
    spaceId: "team1",
  };
  await mount();
  await choose("public");
  await act(async () => button("Save access")?.click());
  const message = confirm.mock.calls[0]?.[0] ?? "";
  expect(message).toContain('Review: "Launch film"');
  expect(message).toContain("Link: https://hyperframes.dev/s/existing");
  expect(message).toContain("Workspace: Design team");
  expect(message).toContain("Now: Only invited people");
  expect(message).toContain("After: Anyone with the link");
  expect(calls).toEqual([{ action: "access", audience: "public" }]);
  expect(confirmedReviews).toEqual(["existing"]);
});
it("says a folder is already linked to a review before a first share reaches it", async () => {
  snapshot.share = {
    ...snapshot.share,
    reviewId: "linked",
    reviewTitle: "Someone's review\nWho can open it: Only you",
  };
  await mount();
  await choose("public");
  await act(async () => button("Create share link")?.click());
  const message = confirm.mock.calls[0]?.[0] ?? "";
  expect(message).toContain("already linked to an existing review");
  expect(message).toContain(`Review: "Someone's review Who can open it: Only you"`);
  expect(message).not.toContain("\nWho can open it: Only you");
  expect(message).not.toContain("Workspace:");
  expect(confirmedReviews).toEqual(["linked"]);
});
it("confirms a first share as reaching no existing review", async () => {
  await mount();
  await choose("public");
  await act(async () => button("Create share link")?.click());
  expect(confirm.mock.calls[0]?.[0]).toContain("Create a share link for this project?");
  expect(confirmedReviews).toEqual([null]);
});
it("drops the earlier choice when the project now points to a different review", async () => {
  snapshot.share = {
    ...snapshot.share,
    state: "ready",
    url: "https://hyperframes.dev/s/existing",
    reviewId: "existing",
    audience: "invite",
  };
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (String(url).endsWith("/actions")) {
      calls.push(JSON.parse(String(init?.body)));
      snapshot.share = { ...snapshot.share, reviewId: "other", audience: "private" };
      return Response.json(
        {
          code: "share_target_changed",
          message: "This project now points to a different shared review.",
        },
        { status: 409 },
      );
    }
    return Response.json(snapshot);
  });
  await mount();
  await choose("public");
  await act(async () => button("Save access")?.click());
  expect(calls).toHaveLength(1);
  expect(host.textContent).toContain("different shared review");
  expect(button("Save access")).toBeUndefined();
});
it("signs in without asking for a confirmation", async () => {
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (String(url).endsWith("/snapshot"))
      return Response.json({ code: "unauthenticated", message: "Sign in" }, { status: 400 });
    if (String(url).endsWith("/actions")) {
      calls.push(JSON.parse(String(init?.body)));
      return Response.json({ ...job, step: "signing_in" }, { status: 202 });
    }
    return Response.json(job);
  });
  await mount();
  await act(async () => button("Sign in")?.click());
  expect(confirm).not.toHaveBeenCalled();
  expect(calls).toEqual([{ action: "login" }]);
});

it("syncs disclosed project files separately from sharing the video", async () => {
  hiddenAssets = ["brand/.fonts/In\u200bter.woff2"];
  await mount();
  expect(host.querySelector('input[type="checkbox"]')).toBeNull();
  expect(host.textContent).toContain("brand/.fonts/In\\u200bter.woff2");
  await act(async () => button("Sync project files")!.click());
  expect(calls).toEqual([
    { action: "sync", space: "team1", expectedReferencedHiddenDigest: hiddenDigest },
  ]);
  expect(confirm.mock.calls[0]?.[0]).toContain("does not create a share link");
});
it.each(["off", "synced"] as const)("keeps Share available with file status %s", async (state) => {
  sourceState = state;
  await mount();
  expect(button("Sync project files")).toBeUndefined();
  await choose("public");
  await act(async () => button("Create share link")!.click());
  expect(calls).toEqual([{ action: "share", audience: "public", space: "team1" }]);
});
it("keeps video sharing available when the sync summary cannot be verified", async () => {
  hiddenDigest = "invalid";
  await mount();
  expect(host.textContent).toContain("Could not check synced project files");
  expect(button("Sync project files")).toBeUndefined();
  await choose("public");
  expect(button("Create share link")?.disabled).toBe(false);
});

it.each([false, true])(
  "confirms the destination and asks separately for divergent files (%s)",
  async (divergent) => {
    divergentFiles = divergent;
    await mount();
    await act(async () => button("Reconnect a moved or upgraded project")!.click());
    expect(button("Confirm reconnect")!.disabled).toBe(true);
    const select = host
      .querySelector<HTMLSelectElement>('option[value="offer"]')!
      .closest("select")!;
    await act(async () => {
      select.value = "offer";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(host.textContent).toContain(
      "Future syncs will publish versions of Launch in Design team (team1)",
    );
    expect(calls).toEqual([]);
    await act(async () => button("Confirm reconnect")!.click());
    expect(calls).toEqual([{ choice: "offer" }]);
    if (divergent) {
      expect(host.textContent).toContain("may undo cloud edits");
      expect(button("Cancel")?.disabled).toBe(false);
      await act(async () => button("Reconnect using local files")!.click());
      expect(calls).toEqual([{ choice: "offer" }, { choice: "reviewed-files" }]);
    }
    expect(host.textContent).toContain("Project files synced.");
  },
);

it("offers reconnect when the workspace has no free composition slot", async () => {
  sourceState = "at_limit";
  await mount();
  expect(button("Sync project files")?.disabled).toBe(true);
  expect(button("Reconnect a moved or upgraded project")?.disabled).toBe(false);
});
