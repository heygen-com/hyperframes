import { afterAll, afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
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
const configRead = vi.hoisted(() => ({
  failOnce: false,
  now: { telemetryEnabled: true } as Record<string, unknown> | undefined,
}));
const home = mkdtempSync(join(tmpdir(), "hf-telemetry-client-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
vi.stubEnv("HYPERFRAMES_CONFIG_DIR", home);
const proxy = vi.hoisted(() => ({ set: false }));
vi.mock("@hyperframes/core/env-proxy", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/core/env-proxy")>()),
  fetchGoesThroughEnvProxy: () => proxy.set,
}));
vi.mock("./config.js", () => ({
  readConfig: () => {
    if (configRead.failOnce) {
      configRead.failOnce = false;
      throw new Error("EACCES");
    }
    return { anonymousId: "anon-test-123", telemetryEnabled: true };
  },
  telemetryChoiceOnDisk: () => configRead.now,
  writeConfig: () => {},
  getIdentityPersistence: () => "durable",
  getIdentityWriteOutcome: () => undefined,
}));

type Answer = (response: PassThrough) => void;
const posts = vi.hoisted(() => ({
  bodies: [] as string[],
  answers: true,
  status: 200,
  fail: () => {},
  agents: [] as unknown[],
}));
vi.mock("node:https", () => ({
  Agent: class {
    destroy() {}
  },
  request: (_url: string, options: { signal: AbortSignal; agent: unknown }, answer: Answer) => {
    posts.agents.push(options.agent);
    const sending = new PassThrough();
    options.signal.addEventListener("abort", () => sending.destroy(new Error("aborted")));
    posts.fail = () => void sending.destroy(new Error("reset"));
    const end = sending.end.bind(sending);
    return Object.assign(sending, {
      end: (body: string) => {
        if (options.signal.aborted) return end();
        posts.bodies.push(body);
        if (posts.answers)
          answer(
            Object.assign(new PassThrough().end(), { statusCode: posts.status }) as PassThrough,
          );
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

const { trackEvent, flush, flushSync, sendThenExit, sendWhileRunning } =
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
    let stop = async () => {};
    beforeEach(() => {
      onPlatform("win32");
      spawnMock.mockClear();
      Object.assign(posts, { bodies: [], answers: true, status: 200, agents: [] });
      configRead.now = { telemetryEnabled: true };
      proxy.set = false;
    });
    const unsent = join(home, "unsent-events");
    const today = Date.now();
    const batch = (n: number) => `${today + n}-a.json`;
    afterEach(async () => {
      await stop();
      flushSync();
      rmSync(unsent, { recursive: true, force: true });
    });
    const sentCommands = () =>
      posts.bodies.flatMap((body) =>
        JSON.parse(body).batch.map(
          (e: { properties: { command: string } }) => e.properties.command,
        ),
      );

    it("sends each event while the command runs, once, over one connection", async () => {
      trackEvent("cli_command", { command: "check" });
      stop = sendWhileRunning();
      await vi.waitFor(() => expect(sentCommands()).toEqual(["check"]));
      trackEvent("cli_command", { command: "found" });
      trackEvent("cli_command", { command: "saved" });
      await vi.waitFor(() => expect(sentCommands()).toEqual(["check", "found", "saved"]));
      expect(new Set(posts.agents).size).toBe(1);
      expect(posts.agents[0]).toBeTruthy();
    });

    it("does not send an event a second time with a request that can hold the command", async () => {
      const fetched = vi.fn(() => Promise.resolve(new Response("")));
      vi.stubGlobal("fetch", fetched);
      stop = sendWhileRunning();
      trackEvent("render_error", { command: "render" });
      await flush();
      await vi.waitFor(() => expect(sentCommands()).toEqual(["render"]));
      expect(fetched).not.toHaveBeenCalled();
    });

    it("still sends the result a command queues just before it ends", async () => {
      trackEvent("cli_command", { command: "check" });
      stop = sendWhileRunning();
      await vi.waitFor(() => expect(sentCommands()).toEqual(["check"]));
      trackEvent("cli_command_result", { command: "result" });
      await stop();
      expect(sentCommands()).toEqual(["check", "result"]);
    });

    it("starts no process at the end and lets the next command send what was not out in time", async () => {
      posts.answers = false;
      trackEvent("cli_command", { command: "check" });
      stop = sendWhileRunning();
      await vi.waitFor(() => expect(posts.bodies).toHaveLength(1));
      const asked = Date.now();
      await stop();
      expect(Date.now() - asked).toBeLessThan(1_500);
      flushSync();
      expect(spawnMock).not.toHaveBeenCalled();
      expect(readdirSync(unsent)).toHaveLength(1);

      posts.answers = true;
      trackEvent("cli_command", { command: "next" });
      stop = sendWhileRunning();
      await vi.waitFor(() => expect(sentCommands()).toEqual(["check", "next", "check"]));
      await vi.waitFor(() => expect(readdirSync(unsent)).toEqual([]));
      const ids = posts.bodies.map((body) => JSON.parse(body).batch[0].uuid);
      expect(ids[2]).toBe(ids[0]);
    });

    it("keeps the result of a command that ends at once, without its own end", async () => {
      posts.answers = false;
      trackEvent("cli_command", { command: "login" });
      stop = sendWhileRunning();
      trackEvent("cli_command_result", { command: "result" });
      flushSync();
      const [file] = readdirSync(unsent);
      expect(readFileSync(join(unsent, file!), "utf8")).toContain("cli_command_result");
    });

    it.each([
      ["turned off", { telemetryEnabled: false }],
      ["refused", { telemetryEnabled: true, telemetryConsent: "no" }],
      ["no longer readable", undefined],
    ])(
      "keeps nothing when telemetry was %s while the command ran",
      (_, choice: Record<string, unknown> | undefined) => {
        trackEvent("cli_command", { command: "preview" });
        configRead.now = choice;
        flushSync();
        expect(existsSync(unsent)).toBe(false);
      },
    );

    it("keeps nothing when telemetry is turned off while the file is being written", () => {
      trackEvent("cli_command", { command: "preview" });
      const answers = [{ telemetryEnabled: true }, { telemetryEnabled: false }];
      Object.defineProperty(configRead, "now", { get: () => answers.shift(), configurable: true });
      onTestFinished(() => {
        Object.defineProperty(configRead, "now", {
          value: undefined,
          writable: true,
          configurable: true,
        });
      });
      flushSync();
      expect(answers).toEqual([]);
      expect(existsSync(unsent)).toBe(false);
    });

    it("keeps nothing behind a proxy, where no later command could send it", () => {
      proxy.set = true;
      trackEvent("cli_command", { command: "preview" });
      flushSync();
      expect(existsSync(unsent)).toBe(false);
    });

    it("deletes a batch older than a week instead of sending it", async () => {
      const day = 24 * 60 * 60 * 1000;
      const [old, recent, ahead] = [8, 6, -400].map((days) => `${Date.now() - days * day}-a.json`);
      mkdirSync(unsent);
      for (const name of [old!, `${old}.part`, ahead!])
        writeFileSync(join(unsent, name), '{"batch":["old"]}');
      writeFileSync(join(unsent, recent!), '{"batch":["recent"]}');
      stop = sendWhileRunning();
      await vi.waitFor(() => expect(readdirSync(unsent)).toEqual([]));
      expect(posts.bodies).toEqual(['{"batch":["recent"]}']);
    });

    it("sends the later batches when one cannot be read", async () => {
      mkdirSync(join(unsent, batch(0)), { recursive: true });
      writeFileSync(join(unsent, batch(1)), '{"batch":[]}');
      stop = sendWhileRunning();
      await vi.waitFor(() => expect(readdirSync(unsent)).toEqual([batch(0)]));
      expect(posts.bodies).toEqual(['{"batch":[]}']);
    });

    it("begins no earlier batch once the command has ended", async () => {
      mkdirSync(unsent);
      writeFileSync(join(unsent, batch(1)), '{"batch":[]}');
      stop = sendWhileRunning();
      await stop();
      expect(posts.bodies).toEqual([]);
      expect(readdirSync(unsent)).toEqual([batch(1)]);
    });

    it.each([
      ["no answer", { answers: false }],
      ["a server that is down", { status: 503 }],
      ["a server that asks to wait", { status: 429 }],
    ])("keeps a batch that met %s", async (_, server) => {
      mkdirSync(unsent);
      writeFileSync(join(unsent, batch(1)), '{"batch":[]}');
      Object.assign(posts, server);
      stop = sendWhileRunning();
      await vi.waitFor(() => expect(posts.bodies).toHaveLength(1));
      await stop();
      expect(readdirSync(unsent)).toEqual([batch(1)]);
    });

    it("leaves the 20 newest batches on a machine that never gets through", () => {
      mkdirSync(unsent);
      for (let i = 10; i < 35; i++) writeFileSync(join(unsent, batch(i)), "{}");
      trackEvent("cli_command", { command: "check" });
      flushSync();
      const left = readdirSync(unsent).sort();
      expect(left).toHaveLength(20);
      expect(left).toContain(batch(34));
      expect(left).not.toContain(batch(14));
    });

    it("tries again with the next event after a failed request", async () => {
      posts.answers = false;
      trackEvent("cli_command", { command: "check" });
      stop = sendWhileRunning();
      await vi.waitFor(() => expect(posts.bodies).toHaveLength(1));
      posts.fail();
      posts.answers = true;
      await new Promise((resolve) => setImmediate(resolve));
      trackEvent("cli_command", { command: "found" });
      await vi.waitFor(() => expect(sentCommands()).toEqual(["check", "check", "found"]));
    });

    it("sends nothing behind a proxy, which only a request that can hold the command would take", async () => {
      proxy.set = true;
      trackEvent("cli_command", { command: "check" });
      stop = sendWhileRunning();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(posts.bodies).toEqual([]);
    });

    it("waits for the event of a command that only sends, and not for a silent network", async () => {
      trackEvent("skill_invoked", { command: "beacon" });
      await sendThenExit();
      expect(sentCommands()).toEqual(["beacon"]);

      posts.answers = false;
      trackEvent("skill_invoked", { command: "beacon" });
      const asked = Date.now();
      await sendThenExit();
      expect(Date.now() - asked).toBeLessThan(3_000);
      expect(spawnMock).not.toHaveBeenCalled();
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
