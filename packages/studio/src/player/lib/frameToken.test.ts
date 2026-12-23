// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { loadLimitMs } from "@hyperframes/player/load-limit";
import {
  PRIMED_TICKET_MS,
  fetchDocumentTicket,
  previewUnderFrameToken,
  previewWithoutFrameToken,
  primeFrameToken,
} from "./frameToken";
import { setPreviewStageUnseen } from "./seenTimeout";

const LOOKUP_DEADLINE_MS = loadLimitMs();

const PRIMED = "P".repeat(43);
const CURRENT = "C".repeat(43);

/** The token endpoint, answering `token` (or never, for `pending`). */
const answer = (token: string | "pending") =>
  vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(() =>
      token === "pending"
        ? new Promise<Response>(() => {})
        : Promise.resolve({ ok: true, json: async () => ({ token }) } as Response),
    );

afterEach(() => {
  primeFrameToken(null);
  vi.restoreAllMocks();
});

// fails without the fix: a sealed preview always waited for the token endpoint, which never answers here.
it("loads a primed project's preview under its token without waiting for the token endpoint", async () => {
  answer("pending");
  primeFrameToken({ projectId: "my film", token: PRIMED });
  await expect(previewUnderFrameToken("/api/projects/my%20film/preview?x=1")).resolves.toBe(
    `/api/projects/my%20film/preview/~${PRIMED}?x=1`,
  );
});

it("uses a primed token once, then asks again", async () => {
  const fetch = answer(CURRENT);
  primeFrameToken({ projectId: "demo", token: CURRENT });
  await previewUnderFrameToken("/api/projects/demo/preview");
  await Promise.resolve();
  fetch.mockClear();
  await expect(previewUnderFrameToken("/api/projects/demo/preview")).resolves.toBe(
    `/api/projects/demo/preview/~${CURRENT}`,
  );
  expect(fetch).toHaveBeenCalledWith("/api/projects/demo/frame-token", expect.anything());
});

// fails without the fix: a token primed for one project loaded another project's preview.
it("never loads one project's preview under another project's primed token", async () => {
  answer(CURRENT);
  primeFrameToken({ projectId: "old", token: PRIMED });
  await expect(previewUnderFrameToken("/api/projects/new/preview")).resolves.toBe(
    `/api/projects/new/preview/~${CURRENT}`,
  );
  // The miss used the prime up, so switching back does not find it either.
  await expect(previewUnderFrameToken("/api/projects/old/preview")).resolves.toBe(
    `/api/projects/old/preview/~${CURRENT}`,
  );
});

it("drops a primed token when the host primes none", async () => {
  answer(CURRENT);
  primeFrameToken({ projectId: "demo", token: PRIMED });
  primeFrameToken(null);
  await expect(previewUnderFrameToken("/api/projects/demo/preview")).resolves.toBe(
    `/api/projects/demo/preview/~${CURRENT}`,
  );
});

// fails without the fix: a stale primed token left the preview loading under a token the server refuses.
it("hands back the path under the current token when a primed one is stale, and stays quiet when it is current", async () => {
  answer(CURRENT);
  const stale = vi.fn();
  primeFrameToken({ projectId: "demo", token: PRIMED });
  await previewUnderFrameToken("/api/projects/demo/preview", stale);
  await vi.waitFor(() =>
    expect(stale).toHaveBeenCalledWith(`/api/projects/demo/preview/~${CURRENT}`),
  );

  const current = vi.fn();
  primeFrameToken({ projectId: "demo", token: CURRENT });
  await previewUnderFrameToken("/api/projects/demo/preview", current);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(current).not.toHaveBeenCalled();
});

// fails without the fix: a token lookup that never answered left the preview waiting forever.
it("gives up on a token lookup that never answers at the deadline, and hands back no path without a token", async () => {
  vi.useFakeTimers();
  try {
    answer("pending");
    const loaded = previewUnderFrameToken("/api/projects/demo/preview");
    await vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS);
    await expect(loaded).resolves.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

/** A lookup that never answers, and whether it has settled yet. */
function pendingLookup() {
  answer("pending");
  const lookup = { settled: false, loaded: previewUnderFrameToken("/api/projects/demo/preview") };
  void lookup.loaded.then(() => (lookup.settled = true));
  return lookup;
}

function stubVisibility(initial: DocumentVisibilityState) {
  let state = initial;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => state);
  return (next: DocumentVisibilityState) => {
    state = next;
    document.dispatchEvent(new Event("visibilitychange"));
  };
}

// fails without the fix: the deadline ran while the window was hidden, so a hidden sealed load gave up.
it("does not give up on a lookup while the window is hidden, and gives up a full deadline after it shows", async () => {
  vi.useFakeTimers();
  try {
    const show = stubVisibility("hidden");
    const lookup = pendingLookup();
    await vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS * 3);
    expect(lookup.settled).toBe(false);
    show("visible");
    await vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS - 1);
    expect(lookup.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(lookup.loaded).resolves.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

// fails without the fix: a deadline that came due while the computer slept gave up before the page drew a frame.
it("does not give up on a lookup whose deadline passes before a frame is drawn, and starts it over at the next frame", async () => {
  vi.useFakeTimers();
  try {
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) =>
      frames.push(callback),
    );
    const lookup = pendingLookup();
    await vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS * 3);
    expect(lookup.settled).toBe(false);
    vi.mocked(window.requestAnimationFrame).mockRestore();
    for (const frame of frames.splice(0)) frame(performance.now());
    await vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS);
    await expect(lookup.loaded).resolves.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

// fails without the fix: the lookup's deadline ignored a covered stage, which the reload's own wait honours.
it("does not give up on a lookup while the preview's stage is unseen, and gives up once it is seen", async () => {
  vi.useFakeTimers();
  let unseen = true;
  const forget = setPreviewStageUnseen(() => unseen);
  try {
    const lookup = pendingLookup();
    await vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS * 3);
    expect(lookup.settled).toBe(false);
    unseen = false;
    await vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS);
    await expect(lookup.loaded).resolves.toBeNull();
  } finally {
    forget();
    vi.useRealTimers();
  }
});

const answerInTurn = (tokens: unknown[]) =>
  vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(
      async () => ({ ok: true, json: async () => ({ token: tokens.shift() }) }) as Response,
    );

// fails without the fix: an empty token in a 200 answer ended the lookup, though the next answer had a usable one.
it("asks again past an answer without a usable token, and loads under the next one that is", async () => {
  vi.useFakeTimers();
  try {
    answerInTurn(["", "short", CURRENT]);
    const loaded = previewUnderFrameToken("/api/projects/demo/preview");
    await vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS);
    await expect(loaded).resolves.toBe(`/api/projects/demo/preview/~${CURRENT}`);
  } finally {
    vi.useRealTimers();
  }
});

// fails without the fix: a token outside the server's 43-character form went into the preview address.
it("never puts a token outside the server's form into the address", async () => {
  vi.useFakeTimers();
  try {
    answerInTurn(Array.from({ length: 10 }, () => "not/a token"));
    const loaded = previewUnderFrameToken("/api/projects/demo/preview");
    await vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS);
    await expect(loaded).resolves.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

// fails without the fix: any non-empty ticket ended the lookup, so a page loaded on a ticket the server never minted.
it("asks again past a ticket outside the server's form, and takes the next one that is", async () => {
  vi.useFakeTimers();
  try {
    const answers = [
      { ticket: "t", secret: "s" },
      { ticket: PRIMED, secret: CURRENT },
    ];
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => ({ ok: true, json: async () => answers.shift() ?? null }) as Response,
    );
    const ticket = fetchDocumentTicket("/api/projects/demo/preview");
    await vi.advanceTimersByTimeAsync(LOOKUP_DEADLINE_MS);
    await expect(ticket).resolves.toEqual({ ticket: PRIMED, secret: CURRENT });
  } finally {
    vi.useRealTimers();
  }
});

// fails without the fix: a host-primed token outside the server's form went into the preview address.
it("never loads under a primed token outside the server's form", async () => {
  answer(CURRENT);
  primeFrameToken({ projectId: "demo", token: "short" });
  await expect(previewUnderFrameToken("/api/projects/demo/preview")).resolves.toBe(
    `/api/projects/demo/preview/~${CURRENT}`,
  );
});

const TICKET = { ticket: "K".repeat(43), secret: "S".repeat(43) };

// fails without the fix: a sealed preview always waited for the ticket endpoint, which never answers here.
it("takes the ticket a host primed beside the token once, without asking the ticket endpoint", async () => {
  const fetch = answer("pending");
  primeFrameToken({ projectId: "my film", token: PRIMED, ticket: TICKET });
  await expect(fetchDocumentTicket("/api/projects/my%20film/preview")).resolves.toEqual(TICKET);
  expect(fetch).not.toHaveBeenCalled();

  void fetchDocumentTicket("/api/projects/my%20film/preview");
  expect(fetch).toHaveBeenCalledWith("/api/projects/my%20film/preview-ticket", expect.anything());
});

it("asks for a fresh ticket in place of one primed for another project, misshapen, or held too long", async () => {
  vi.useFakeTimers();
  try {
    const fetch = answer("pending");
    const asks = () =>
      fetch.mock.calls.filter(([url]) => String(url).endsWith("/preview-ticket")).length;
    primeFrameToken({ projectId: "old", token: PRIMED, ticket: TICKET });
    void fetchDocumentTicket("/api/projects/demo/preview");
    primeFrameToken({ projectId: "demo", token: PRIMED, ticket: { ticket: "t", secret: "s" } });
    void fetchDocumentTicket("/api/projects/demo/preview");
    primeFrameToken({ projectId: "demo", token: PRIMED, ticket: TICKET });
    vi.advanceTimersByTime(PRIMED_TICKET_MS);
    void fetchDocumentTicket("/api/projects/demo/preview");
    expect(asks()).toBe(3);
  } finally {
    vi.useRealTimers();
  }
});

// fails without the fix: a host that primed a spent ticket again had it handed out again, and the page loaded refused.
it("never hands out a ticket it already handed out, even when a host primes it again", async () => {
  const SPENT = { ticket: "D".repeat(43), secret: "E".repeat(43) };
  const fetch = answer("pending");
  primeFrameToken({ projectId: "demo", token: PRIMED, ticket: SPENT });
  await expect(fetchDocumentTicket("/api/projects/demo/preview")).resolves.toEqual(SPENT);
  primeFrameToken({
    projectId: "other",
    token: PRIMED,
    ticket: { ...SPENT, ticket: "O".repeat(43) },
  });
  await fetchDocumentTicket("/api/projects/other/preview");
  primeFrameToken({ projectId: "demo", token: PRIMED, ticket: SPENT });
  void fetchDocumentTicket("/api/projects/demo/preview");
  expect(fetch).toHaveBeenCalledWith("/api/projects/demo/preview-ticket", expect.anything());
});

it("keeps relative clip paths relative when removing a frame token", () => {
  expect(previewWithoutFrameToken(`/api/projects/p/preview/~${PRIMED}/a.mp4?t=1#clip`)).toBe(
    "/api/projects/p/preview/a.mp4?t=1#clip",
  );
});
