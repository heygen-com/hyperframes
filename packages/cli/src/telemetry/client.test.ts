import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

// CI exports HYPERFRAMES_NO_TELEMETRY=1 (and users may set DO_NOT_TRACK), which
// makes shouldTrack() short-circuit — and it caches that decision for the module's
// lifetime. Clear both BEFORE the module under test is imported / first tracks.
vi.stubEnv("HYPERFRAMES_NO_TELEMETRY", "");
vi.stubEnv("DO_NOT_TRACK", "");

// Pin config so the queue never touches disk and telemetry is enabled.
const configRead = vi.hoisted(() => ({ failOnce: false }));
const home = mkdtempSync(join(tmpdir(), "hf-kept-events-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
const settings = join(home, "config.json");
const proxy = vi.hoisted(() => ({ set: false }));
vi.mock("@hyperframes/core/env-proxy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/core/env-proxy")>()),
  fetchGoesThroughEnvProxy: () => proxy.set,
}));
vi.mock("./config.js", () => ({
  get CONFIG_PATH() {
    return settings;
  },
  readConfig: () => {
    if (configRead.failOnce) {
      configRead.failOnce = false;
      throw new Error("EACCES");
    }
    return { anonymousId: "anon-test-123", telemetryEnabled: true };
  },
  writeConfig: () => {},
  getIdentityPersistence: () => "durable",
  getIdentityWriteOutcome: () => undefined,
}));

type Answer = (response: PassThrough) => void;
const posts = vi.hoisted(() => ({ bodies: [] as string[], answers: true }));
vi.mock("node:https", () => ({
  request: (_url: string, options: { signal: AbortSignal }, answer: Answer) => {
    const sending = new PassThrough();
    options.signal.addEventListener("abort", () => sending.destroy(new Error("aborted")));
    const end = sending.end.bind(sending);
    return Object.assign(sending, {
      end: (body: string) => {
        posts.bodies.push(body);
        if (posts.answers) answer(new PassThrough().end() as unknown as PassThrough);
        return end();
      },
    });
  },
}));

// shouldTrack() short-circuits in dev mode — force production behavior.
vi.mock("../utils/env.js", () => ({
  isDevMode: () => false,
}));

const dns = vi.hoisted(() => ({ answers: true, probes: 0 }));
vi.mock("../utils/hostAnswers.js", () => ({
  hostAnswers: async () => {
    dns.probes++;
    return dns.answers;
  },
}));

// Canary enrolment is registry-driven and will change as rollouts ramp; stub
// it so this asserts the WIRING (does every event carry the cohort?) rather
// than whichever canaries happen to be live today.
const canaryProps = vi.fn<() => Record<string, string>>(() => ({
  "$feature/canary-feat-x": "true",
  "$feature/canary-feat-y": "false",
}));
vi.mock("./canary.js", () => ({
  canaryEventProperties: () => canaryProps(),
}));

const signedIn = vi.hoisted(() => ({ username: undefined as string | undefined }));
vi.mock("./signedInUser.js", () => ({ signedInHeygenUsername: () => signedIn.username }));

// Intercept the exit-time child process so flushSync delivery is assertable.
const spawnMock = vi.fn(() => ({ unref: vi.fn() }));
vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...(args as [])),
}));

const { trackEvent, flush, flushSync, sendKeptEvents, sendKeptFromBackground, dropKeptEvents } =
  await import("./client.js");

const onPlatform = (value: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { value });
const realPlatform = process.platform;
afterEach(() => onPlatform(realPlatform));
const system = await import("./system.js");

type Batch = { uuid: string; event: string; properties: Record<string, unknown> }[];

function sentBatch(fetchMock: ReturnType<typeof vi.fn>, call = 0): Batch {
  const init = fetchMock.mock.calls[call]?.[1] as { body: string } | undefined;
  if (!init) throw new Error(`expected fetch call #${call} to have been made`);
  return JSON.parse(init.body).batch;
}

/** Properties of the first event in the first delivered batch. */
function eventProps(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const init = fetchMock.mock.calls[0]?.[1] as { body: string } | undefined;
  if (!init) throw new Error("expected a fetch call to have been made");
  const parsed = JSON.parse(init.body) as {
    batch: Array<{ properties?: Record<string, unknown> }>;
  };
  return parsed.batch[0]?.properties ?? {};
}

describe("telemetry queue delivery", () => {
  beforeEach(async () => {
    vi.unstubAllGlobals();
    // Drain anything a previous test left behind.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(""))),
    );
    await flush();
    vi.unstubAllGlobals();
    dns.probes = 0;
  });

  it("delivers harness context alongside a recognized agent without leaking marker values", async () => {
    const meta = vi.spyOn(system, "getSystemMeta").mockReturnValue({
      ...system.getSystemMeta(),
      agent_runtime: "claude_code",
      execution_harness_hint: "harbor",
    });
    try {
      const fetchMock = vi.fn(() => Promise.resolve(new Response("")));
      vi.stubGlobal("fetch", fetchMock);
      trackEvent("cli_command", { command: "skills" });
      await flush();
      expect(eventProps(fetchMock)).toMatchObject({
        agent_runtime: "claude_code",
        execution_harness_hint: "harbor",
      });
      expect(eventProps(fetchMock)).not.toHaveProperty("HARBOR_AGENT");
    } finally {
      meta.mockRestore();
    }
  });

  it("tags every event, feedback and catalog misses included, with the launching app", async () => {
    const meta = vi.spyOn(system, "getSystemMeta").mockReturnValue({
      ...system.getSystemMeta(),
      client: "example-app/1.2.3/stable",
    });
    try {
      const fetchMock = vi.fn(() => Promise.resolve(new Response("")));
      vi.stubGlobal("fetch", fetchMock);
      const { trackRenderFeedback, trackCatalogSearchMiss } = await import("./events.js");
      trackEvent("cli_command", { command: "lint" });
      trackRenderFeedback({ rating: 9 });
      trackCatalogSearchMiss({ wanted: "confetti" });
      await flush();
      expect(sentBatch(fetchMock).map((e) => [e.event, e.properties.client])).toEqual([
        ["cli_command", "example-app/1.2.3/stable"],
        ["cli_render_feedback", "example-app/1.2.3/stable"],
        ["cli_catalog_search_miss", "example-app/1.2.3/stable"],
      ]);
    } finally {
      meta.mockRestore();
    }
  });

  it("keeps events queued for the exit-time send when DNS does not answer", async () => {
    dns.answers = false;
    const fetchMock = vi.fn(() => Promise.resolve(new Response("")));
    vi.stubGlobal("fetch", fetchMock);
    try {
      trackEvent("render_complete", { quality: "draft" });
      await flush();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      dns.answers = true;
    }
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("forgets events only after the request completes, and stamps each with a uuid", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response("")));
    vi.stubGlobal("fetch", fetchMock);

    trackEvent("render_complete", { quality: "draft" });
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const batch = sentBatch(fetchMock);
    expect(batch).toHaveLength(1);
    expect(batch[0]?.event).toBe("render_complete");
    expect(batch[0]?.uuid).toMatch(/^[0-9a-f-]{36}$/);

    // Delivered — a second flush has nothing to send.
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps events queued when the request fails, and re-sends them with the SAME uuid", async () => {
    const failing = vi.fn(() => Promise.reject(new Error("network down")));
    vi.stubGlobal("fetch", failing);

    trackEvent("render_complete", { quality: "draft" });
    await flush();
    expect(failing).toHaveBeenCalledTimes(1);

    // Queue survived the failed send — the retry carries the same event uuid,
    // so PostHog would dedupe even if the first request had actually landed.
    const succeeding = vi.fn(() => Promise.resolve(new Response("")));
    vi.stubGlobal("fetch", succeeding);
    await flush();

    expect(succeeding).toHaveBeenCalledTimes(1);
    const first = sentBatch(failing);
    const retry = sentBatch(succeeding);
    expect(retry).toHaveLength(1);
    expect(retry[0]?.uuid).toBe(first[0]?.uuid);

    await flush();
    expect(succeeding).toHaveBeenCalledTimes(1);
  });

  it("sends each event once when two flushes overlap", async () => {
    const pending: Array<(r: Response) => void> = [];
    const gated = vi.fn(() => new Promise<Response>((res) => pending.push(res)));
    vi.stubGlobal("fetch", gated);

    trackEvent("render_complete", { quality: "draft" });
    const eager = flush();
    const final = flush();
    await vi.waitFor(() => expect(gated).toHaveBeenCalled());
    for (const res of pending.splice(0)) res(new Response(""));
    await Promise.all([eager, final]);
    expect(gated).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the send failed", () => {}, 1],
    ["DNS did not answer", () => (dns.answers = false), 0],
  ])("leaves the batch to the exit-time send when, ahead of it, %s", async (_, arrange, sends) => {
    const fetchMock = vi.fn(() => Promise.reject(new Error("offline")));
    vi.stubGlobal("fetch", fetchMock);
    trackEvent("render_complete", { quality: "draft" });
    arrange();
    try {
      await Promise.all([flush(), flush()]);
    } finally {
      dns.answers = true;
    }
    // One attempt, whichever way it failed.
    expect(dns.probes).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(sends);
    // Still queued: the next send carries it.
    const succeeding = vi.fn(() => Promise.resolve(new Response("")));
    vi.stubGlobal("fetch", succeeding);
    await flush();
    expect(sentBatch(succeeding).map((e) => e.event)).toEqual(["render_complete"]);
  });

  it("still sends from a flush queued behind one that had nothing to send", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response("")));
    vi.stubGlobal("fetch", fetchMock);
    const empty = flush();
    trackEvent("render_complete", { quality: "draft" });
    await Promise.all([empty, flush()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("cancels the reply it never reads, so a stalled body cannot hold the process", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({ cancel });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(body))),
    );
    trackEvent("render_complete", { quality: "draft" });
    await flush();
    expect(cancel).toHaveBeenCalled();
  });

  it("still sends from a flush queued behind one that threw", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response("")));
    vi.stubGlobal("fetch", fetchMock);
    trackEvent("render_complete", { quality: "draft" });
    configRead.failOnce = true;
    const first = flush();
    const second = flush();
    await expect(first).rejects.toThrow("EACCES");
    await second;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not drop events queued while a flush is in flight", async () => {
    let resolveFetch: (r: Response) => void = () => {};
    const gated = vi.fn(() => new Promise<Response>((res) => (resolveFetch = res)));
    vi.stubGlobal("fetch", gated);

    trackEvent("render_complete", { quality: "draft" });
    const inFlight = flush();
    trackEvent("cli_command_result", { command: "render" });
    await vi.waitFor(() => expect(gated).toHaveBeenCalled());
    resolveFetch(new Response(""));
    await inFlight;

    // Only the snapshot was forgotten; the late event is still queued.
    const succeeding = vi.fn(() => Promise.resolve(new Response("")));
    vi.stubGlobal("fetch", succeeding);
    await flush();
    const batch = sentBatch(succeeding);
    expect(batch).toHaveLength(1);
    expect(batch[0]?.event).toBe("cli_command_result");
  });

  describe("on Windows", () => {
    const kept = join(home, "unsent-events");
    beforeEach(() => {
      vi.stubEnv("HYPERFRAMES_CONFIG_DIR", home);
      onPlatform("win32");
      spawnMock.mockClear();
      Object.assign(posts, { bodies: [], answers: true });
      proxy.set = false;
      writeFileSync(settings, '{"telemetryEnabled":true}');
    });
    afterEach(() => {
      vi.stubEnv("HYPERFRAMES_CONFIG_DIR", undefined);
      rmSync(kept, { recursive: true, force: true });
    });

    const endCommand = (command: string) => {
      trackEvent("cli_command", { command });
      flushSync();
    };

    it("starts no process at the end of a command, and the next command sends all in one request", async () => {
      endCommand("check");
      endCommand("render");
      expect(spawnMock).not.toHaveBeenCalled();
      expect(readdirSync(kept)).toHaveLength(2);
      writeFileSync(join(kept, "3-damaged.json"), "{");

      sendKeptEvents();
      await vi.waitFor(() => expect(readdirSync(kept)).toHaveLength(0));
      expect(posts.bodies).toHaveLength(1);
      const { batch } = JSON.parse(posts.bodies[0]!);
      const sent = batch.map((e: { properties: { command: string } }) => e.properties.command);
      expect(sent.sort()).toEqual(["check", "render"]);
    });

    it("keeps them when the command ends before they are out", async () => {
      endCommand("check");
      posts.answers = false;
      const stop = sendKeptEvents();
      await vi.waitFor(() => expect(posts.bodies).toHaveLength(1));
      stop();
      await new Promise((resolve) => setImmediate(resolve));
      expect(readdirSync(kept)).toHaveLength(1);
    });

    it("sends nothing behind a proxy, which only a request that can hold the command would take", async () => {
      endCommand("check");
      proxy.set = true;
      sendKeptEvents();
      proxy.set = false;
      sendKeptEvents();
      await vi.waitFor(() => expect(readdirSync(kept)).toHaveLength(0));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(posts.bodies).toHaveLength(1);
    });

    it.each([
      ["the quick lookup gets no answer", { answers: false, proxied: false }],
      ["only a proxy reaches out", { answers: true, proxied: true }],
    ])("sends them from the background check where %s", async (_where, { answers, proxied }) => {
      endCommand("check");
      Object.assign(dns, { answers, probes: 0 });
      proxy.set = proxied;
      onTestFinished(() => void (dns.answers = true));
      sendKeptEvents();
      const offline = vi.fn(() => Promise.reject(new Error("offline")));
      vi.stubGlobal("fetch", offline);
      await expect(sendKeptFromBackground()).rejects.toThrow("offline");
      expect(readdirSync(kept)).toHaveLength(1);

      const online = vi.fn(() => Promise.resolve(new Response("")));
      vi.stubGlobal("fetch", online);
      await sendKeptFromBackground();
      expect(sentBatch(online)[0]?.properties.command).toBe("check");
      expect([readdirSync(kept), posts.bodies]).toEqual([[], []]);
    });

    it("leaves a file it cannot read, and sends the others", async () => {
      endCommand("check");
      mkdirSync(join(kept, "0-unreadable.json"));
      sendKeptEvents();
      await vi.waitFor(() => expect(readdirSync(kept)).toEqual(["0-unreadable.json"]));
      expect(posts.bodies).toHaveLength(1);
    });

    it("keeps nothing when the person opted out while the command ran", () => {
      writeFileSync(settings, '{"telemetryEnabled":false}');
      endCommand("check");
      expect(existsSync(kept)).toBe(false);
    });

    it("has nothing left to send once the person opted out", () => {
      trackEvent("cli_command", { command: "check" });
      flushSync();
      dropKeptEvents();
      expect(existsSync(kept)).toBe(false);
    });

    it("keeps no more than the newest twenty, and no oversized one", () => {
      for (let i = 0; i < 25; i++) {
        vi.setSystemTime(1_800_000_000_000 + i);
        trackEvent("cli_command", { command: "check" });
        flushSync();
      }
      vi.useRealTimers();
      const times = readdirSync(kept).map((name) => Number(name.split("-")[0]) - 1_800_000_000_000);
      expect(times.sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 5));

      trackEvent("cli_command", { command: "x".repeat(300 * 1024) });
      flushSync();
      expect(readdirSync(kept)).toHaveLength(20);
    });
  });

  it("flushSync hands the queue to a detached child that reads the payload from a file", async () => {
    onPlatform("linux");
    spawnMock.mockClear();
    trackEvent("render_complete", { quality: "draft" });
    flushSync();

    expect(spawnMock).toHaveBeenCalledTimes(1);
    const [execPath, args, opts] = spawnMock.mock.calls[0] as unknown as [
      string,
      string[],
      Record<string, unknown>,
    ];
    expect(execPath).toBe(process.execPath);
    expect(args[0]).toBe("-e");
    const body = readFileSync(args[2] as string, "utf8");
    expect(body).toContain("render_complete");
    expect(body).toMatch(/[0-9a-f-]{36}/); // event uuid rides along
    expect(opts).toMatchObject({ detached: true, windowsHide: true });
    unlinkSync(args[2] as string);

    // Queue handed to the child — nothing left for a regular flush.
    const fetchMock = vi.fn(() => Promise.resolve(new Response("")));
    vi.stubGlobal("fetch", fetchMock);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("flushSync keeps a batch over the Windows 32,767-char command-line limit off the command line", () => {
    onPlatform("linux");
    spawnMock.mockClear();
    for (let i = 0; i < 40; i += 1) trackEvent("render_observation", { note: "x".repeat(1_000) });
    flushSync();

    const [, args] = spawnMock.mock.calls[0] as unknown as [string, string[]];
    const body = readFileSync(args[2] as string, "utf8");
    unlinkSync(args[2] as string);
    expect(body.length).toBeGreaterThan(32_767);
    expect(args.join(" ").length).toBeLessThan(32_767);
  });

  it("flushSync stays silent when the child cannot be started", () => {
    onPlatform("linux");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    spawnMock.mockImplementationOnce(() => {
      throw new Error("spawn failed");
    });
    trackEvent("render_complete", { quality: "draft" });
    expect(() => flushSync()).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("flushSync stays silent when the scratch folder cannot be written", () => {
    onPlatform("linux");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const missing = join(tmpdir(), `hf-no-such-scratch-${process.pid}`);
    const names = ["TMPDIR", "TEMP", "TMP"];
    const before = names.map((name) => process.env[name]);
    for (const name of names) vi.stubEnv(name, missing);
    spawnMock.mockClear();
    trackEvent("render_complete", { quality: "draft" });
    try {
      expect(() => flushSync()).not.toThrow();
    } finally {
      names.forEach((name, i) => vi.stubEnv(name, before[i]));
    }
    expect(spawnMock).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    warn.mockRestore();
    error.mockRestore();
  });
});

describe("canary cohort on every event", () => {
  it("attaches canary assignments as PostHog flag properties", async () => {
    canaryProps.mockReturnValue({
      "$feature/canary-feat-x": "true",
      "$feature/canary-feat-y": "false",
    });
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200 }) as Response);
    vi.stubGlobal("fetch", fetchMock);

    trackEvent("cli_command", { command: "render" });
    await flush();

    const props = eventProps(fetchMock);
    // Enrolled AND control are both emitted — absent would mean "this build
    // predates the canary", a different fact from "not enrolled".
    expect(props["$feature/canary-feat-x"]).toBe("true");
    expect(props["$feature/canary-feat-y"]).toBe("false");
  });

  it("adds no canary properties when the registry is empty", async () => {
    canaryProps.mockReturnValue({});
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200 }) as Response);
    vi.stubGlobal("fetch", fetchMock);

    trackEvent("cli_command", { command: "render" });
    await flush();

    expect(Object.keys(eventProps(fetchMock)).some((k) => k.startsWith("$feature/canary-"))).toBe(
      false,
    );
  });
});

describe("signed-in HeyGen account on every event", () => {
  const firstEvent = (fetchMock: ReturnType<typeof vi.fn>) => {
    const init = fetchMock.mock.calls[0]?.[1] as { body: string };
    return (
      JSON.parse(init.body) as {
        batch: Array<{ distinct_id: string; properties: Record<string, unknown> }>;
      }
    ).batch[0]!;
  };

  it("keys signed-in events on the account id and carries heygen_username", async () => {
    signedIn.username = "alice";
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200 }) as Response);
    vi.stubGlobal("fetch", fetchMock);

    trackEvent("cli_command", { command: "render" });
    await flush();

    const event = firstEvent(fetchMock);
    expect(event.distinct_id).toBe("2bd806c9-7f0e-50af-9a1f-c3328fa763a9");
    expect(event.properties.heygen_username).toBe("alice");
  });

  it("goes back to the install id once signed out", async () => {
    signedIn.username = undefined;
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200 }) as Response);
    vi.stubGlobal("fetch", fetchMock);

    trackEvent("cli_command", { command: "render" });
    await flush();

    const event = firstEvent(fetchMock);
    expect(event.distinct_id).not.toBe("2bd806c9-7f0e-50af-9a1f-c3328fa763a9");
    expect(event.properties.heygen_username).toBeUndefined();
  });
});
