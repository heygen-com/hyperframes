import { setTimeout as sleep } from "node:timers/promises";
vi.mock("node:timers/promises", async (load) => {
  const real = await load<typeof import("node:timers/promises")>();
  return { ...real, setTimeout: vi.fn(real.setTimeout) };
});
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { _setHostClockForTests, pausesFor, pauseKey } from "./downloadRetryWait.js";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  _setDownloadFetchForTests,
  assertPublicHttpsUrl,
  downloadToTemp,
  fetchPublicHttpsBytes,
  fetchPublicHttpsText,
  UrlDownloadError,
} from "./urlDownloader.js";

const stubFetch = (replacement: unknown): void =>
  _setDownloadFetchForTests(replacement as Parameters<typeof _setDownloadFetchForTests>[0]);

const fsRaceControls = vi.hoisted(() => ({
  deleteBeforeLstatPath: undefined as string | undefined,
  deleteInjectedWinnerBeforeLstatPath: undefined as string | undefined,
  injectRaceAtLinkPath: undefined as string | undefined,
  failLinkWith: undefined as string | undefined,
  deleteBeforeReadPath: undefined as string | undefined,
  replaceStaleLockAfterObservationPath: undefined as string | undefined,
  replaceLockOnReleasePath: undefined as string | undefined,
}));

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: ((...args: unknown[]) => {
      const path = String(args[0]);
      if (path === fsRaceControls.deleteBeforeLstatPath) {
        fsRaceControls.deleteBeforeLstatPath = undefined;
        actual.rmSync(path, { force: true });
      }
      if (path === fsRaceControls.deleteInjectedWinnerBeforeLstatPath && actual.existsSync(path)) {
        fsRaceControls.deleteInjectedWinnerBeforeLstatPath = undefined;
        actual.rmSync(path, { force: true });
      }
      return Reflect.apply(actual.lstatSync, actual, args);
    }) as typeof actual.lstatSync,
    readdirSync: ((...args: unknown[]) => {
      const path = String(args[0]);
      const observed = Reflect.apply(actual.readdirSync, actual, args);
      if (path === fsRaceControls.replaceStaleLockAfterObservationPath) {
        fsRaceControls.replaceStaleLockAfterObservationPath = undefined;
        actual.rmSync(path, { recursive: true, force: true });
        actual.mkdirSync(path);
        actual.mkdirSync(join(path, ".hf-owner-successor"));
      }
      return observed;
    }) as typeof actual.readdirSync,
    rmdirSync: ((...args: unknown[]) => {
      const path = String(args[0]);
      if (path === fsRaceControls.replaceLockOnReleasePath) {
        fsRaceControls.replaceLockOnReleasePath = undefined;
        actual.rmSync(path, { recursive: true, force: true });
        actual.mkdirSync(path);
        actual.mkdirSync(join(path, ".hf-owner-successor"));
      }
      return Reflect.apply(actual.rmdirSync, actual, args);
    }) as typeof actual.rmdirSync,
    linkSync: ((...args: unknown[]) => {
      const destination = String(args[1]);
      if (destination === fsRaceControls.injectRaceAtLinkPath) {
        fsRaceControls.injectRaceAtLinkPath = undefined;
        actual.writeFileSync(destination, "concurrent-winner");
      }
      if (fsRaceControls.failLinkWith) {
        throw Object.assign(new Error("hard links are not supported"), {
          code: fsRaceControls.failLinkWith,
        });
      }
      return Reflect.apply(actual.linkSync, actual, args);
    }) as typeof actual.linkSync,
    createReadStream: ((...args: unknown[]) => {
      const path = String(args[0]);
      if (path === fsRaceControls.deleteBeforeReadPath) {
        fsRaceControls.deleteBeforeReadPath = undefined;
        actual.rmSync(path, { force: true });
      }
      return Reflect.apply(actual.createReadStream, actual, args);
    }) as typeof actual.createReadStream,
  };
});

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-url-download-"));
  tempDirs.push(dir);
  return dir;
}

function temporaryDownloadEntries(dir: string): string[] {
  return readdirSync(dir).filter(
    (name) =>
      name.includes(".partial-") || name.startsWith(".hf-download-") || name.endsWith(".hf-lock"),
  );
}

function isoBmffMediaBytes(marker: string): Buffer {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write("ftyp", 4, 4, "ascii");
  ftyp.write("isom", 8, 4, "ascii");
  ftyp.writeUInt32BE(0, 12);
  ftyp.write("isom", 16, 4, "ascii");
  ftyp.write("mp42", 20, 4, "ascii");
  return Buffer.concat([ftyp, Buffer.from(marker)]);
}

// Freeze Date, and hold the 1_000 ms attempt deadline every test passes: on a slow runner one
// attempt (hash, fsync, refetch) can outlast it and throw "Download timeout". A test that
// needs the deadline calls fireAttemptDeadline(). Other timers (cache-lock poll, test
// delays) stay real. Not fake timers: vi.waitFor advances those, shortening the deadline.
const ATTEMPT_DEADLINE_MS = 1_000;
const heldDeadlines = new Map<ReturnType<typeof setTimeout>, () => void>();
let realSetTimeout: typeof setTimeout;

function fireAttemptDeadline(): void {
  for (const [handle, fire] of [...heldDeadlines]) {
    heldDeadlines.delete(handle);
    clearTimeout(handle);
    fire();
  }
}

let render: AbortController;
beforeEach(() => {
  render = new AbortController();
  vi.setSystemTime(Date.now());
  realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: () => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    if (ms !== ATTEMPT_DEADLINE_MS) return realSetTimeout(handler, ms, ...args);
    const handle = realSetTimeout(() => undefined, 2 ** 31 - 1);
    heldDeadlines.set(handle, handler);
    return handle;
  }) as typeof setTimeout);
});

afterEach(() => {
  vi.mocked(sleep).mockReset();
  _setHostClockForTests();
  vi.mocked(globalThis.setTimeout).mockRestore();
  heldDeadlines.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  _setDownloadFetchForTests();
  fsRaceControls.deleteBeforeLstatPath = undefined;
  fsRaceControls.deleteInjectedWinnerBeforeLstatPath = undefined;
  fsRaceControls.injectRaceAtLinkPath = undefined;
  fsRaceControls.failLinkWith = undefined;
  fsRaceControls.deleteBeforeReadPath = undefined;
  fsRaceControls.replaceStaleLockAfterObservationPath = undefined;
  fsRaceControls.replaceLockOnReleasePath = undefined;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("assertPublicHttpsUrl — SSRF guard", () => {
  it("accepts public HTTPS URLs", () => {
    expect(() =>
      assertPublicHttpsUrl("https://gen-os-static.s3.us-east-2.amazonaws.com/fonts/font.ttf"),
    ).not.toThrow();
    expect(() => assertPublicHttpsUrl("https://cdn.jsdelivr.net/npm/gsap.min.js")).not.toThrow();
    expect(() => assertPublicHttpsUrl("https://fonts.gstatic.com/s/font.woff2")).not.toThrow();
  });

  it("rejects http:// (non-HTTPS)", () => {
    expect(() => assertPublicHttpsUrl("http://example.com/font.ttf")).toThrow("Only HTTPS");
  });

  it("rejects AWS IMDS (169.254.169.254)", () => {
    expect(() =>
      assertPublicHttpsUrl("https://169.254.169.254/latest/meta-data/iam/security-credentials/"),
    ).toThrow("private/reserved");
    expect(() => assertPublicHttpsUrl("http://169.254.169.254/latest/user-data")).toThrow();
  });

  it("rejects loopback (127.x.x.x)", () => {
    expect(() => assertPublicHttpsUrl("https://127.0.0.1/font.ttf")).toThrow("private/reserved");
    expect(() => assertPublicHttpsUrl("https://127.1.2.3/secret")).toThrow("private/reserved");
  });

  it("rejects localhost", () => {
    expect(() => assertPublicHttpsUrl("https://localhost/font.ttf")).toThrow("private/reserved");
    expect(() => assertPublicHttpsUrl("http://localhost:3000/secret")).toThrow();
  });

  it("rejects localhost aliases and local/internal suffixes", () => {
    for (const host of [
      "localhost.",
      "foo.localhost",
      "FOO.LOCALHOST.",
      "svc.local.",
      "db.internal.",
    ]) {
      expect(() => assertPublicHttpsUrl(`https://${host}/asset`), host).toThrow("private/reserved");
    }
    expect(() => assertPublicHttpsUrl("https://example.com./asset")).not.toThrow();
  });

  it("rejects RFC1918 — 10.x", () => {
    expect(() => assertPublicHttpsUrl("https://10.0.0.1/secret")).toThrow("private/reserved");
    expect(() => assertPublicHttpsUrl("https://10.255.255.255/secret")).toThrow("private/reserved");
  });

  it("rejects RFC1918 — 172.16–172.31", () => {
    expect(() => assertPublicHttpsUrl("https://172.16.0.1/secret")).toThrow("private/reserved");
    expect(() => assertPublicHttpsUrl("https://172.31.255.255/secret")).toThrow("private/reserved");
  });

  it("allows 172.0–172.15 and 172.32+ (not RFC1918)", () => {
    expect(() => assertPublicHttpsUrl("https://172.15.0.1/font.ttf")).not.toThrow();
    expect(() => assertPublicHttpsUrl("https://172.32.0.1/font.ttf")).not.toThrow();
  });

  it("rejects RFC1918 — 192.168.x", () => {
    expect(() => assertPublicHttpsUrl("https://192.168.1.1/secret")).toThrow("private/reserved");
  });

  it("rejects unspecified address (0.x)", () => {
    expect(() => assertPublicHttpsUrl("https://0.0.0.0/secret")).toThrow("private/reserved");
  });

  it("rejects loopback IPv6 ([::1])", () => {
    expect(() => assertPublicHttpsUrl("https://[::1]/secret")).toThrow("private/reserved");
  });

  it("rejects normalized reserved IPv6 and IPv4-mapped forms", () => {
    for (const url of [
      "https://[::]/secret",
      "https://[fe80::1]/secret",
      "https://[fc00::1]/secret",
      "https://[::ffff:127.0.0.1]/secret",
      "https://[::ffff:169.254.169.254]/latest/meta-data/",
    ]) {
      expect(() => assertPublicHttpsUrl(url), url).toThrow("private/reserved");
    }
  });

  it("rejects CGNAT and other non-public IPv4 ranges", () => {
    for (const url of [
      "https://100.64.0.1/secret",
      "https://198.18.0.1/secret",
      "https://192.0.2.1/secret",
      "https://224.0.0.1/secret",
      "https://240.0.0.1/secret",
      "https://255.255.255.255/secret",
    ]) {
      expect(() => assertPublicHttpsUrl(url), url).toThrow("private/reserved");
    }
  });

  it("rejects invalid URLs", () => {
    expect(() => assertPublicHttpsUrl("not-a-url")).toThrow("Invalid URL");
    expect(() => assertPublicHttpsUrl("")).toThrow("Invalid URL");
  });

  it("never echoes a rejected signed URL in diagnostics", () => {
    const signed = "http://127.0.0.1/private/customer.mp4?X-Amz-Signature=super-secret";
    let message = "";
    try {
      assertPublicHttpsUrl(signed);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toContain("customer.mp4");
    expect(message).not.toContain("super-secret");
  });
});

describe("fetchPublicHttpsText", () => {
  it("validates every redirect before issuing the next request", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: "https://169.254.169.254/latest/meta-data/" },
      }),
    );
    stubFetch(fetchMock);

    await expect(
      fetchPublicHttpsText("https://styles.example/fonts.css", { maxBytes: 1024 }),
    ).rejects.toMatchObject({ kind: "http_rejected", retryable: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("enforces the byte cap while consuming a chunked response", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("123456"));
        controller.enqueue(new TextEncoder().encode("789012"));
      },
      cancel() {
        cancelled = true;
      },
    });
    stubFetch(vi.fn().mockResolvedValue(new Response(body)));

    await expect(
      fetchPublicHttpsText("https://styles.example/large.css", { maxBytes: 10 }),
    ).rejects.toMatchObject({ kind: "length_mismatch", retryable: false });
    expect(cancelled).toBe(true);
  });

  it("keeps the timeout active while the response body is stalled", async () => {
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("partial"));
          init.signal?.addEventListener(
            "abort",
            () => controller.error(new DOMException("aborted", "AbortError")),
            { once: true },
          );
        },
      });
      return new Response(body);
    });
    stubFetch(fetchMock);

    await expect(
      fetchPublicHttpsText("https://styles.example/stalled.css", {
        maxBytes: 1024,
        timeoutMs: 20,
      }),
    ).rejects.toMatchObject({ kind: "timeout", retryable: true });
  });
});

describe("fetchPublicHttpsBytes", () => {
  it("returns the body's bytes undecoded, byte order mark included", async () => {
    stubFetch(vi.fn().mockResolvedValue(new Response(Uint8Array.from([0xef, 0xbb, 0xbf, 0x61]))));

    const bytes = await fetchPublicHttpsBytes("https://cdn.example/a.js", { maxBytes: 16 });
    expect(Array.from(bytes)).toEqual([0xef, 0xbb, 0xbf, 0x61]);
  });
});

describe("downloadToTemp atomic publication and bounded retry", () => {
  it("does not race a real wall-clock deadline on a slow attempt", async () => {
    stubFetch(
      vi.fn().mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
            setTimeout(() => resolve(new Response("complete")), 1_200);
          }),
      ),
    );
    const path = await downloadToTemp("https://cdn.example/slow.mp4", makeTempDir(), 1_000);
    expect(readFileSync(path, "utf8")).toBe("complete");
  });

  it("follows a bounded redirect only after validating the next public HTTPS hop", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://media.example/final.mp4" },
        }),
      )
      .mockResolvedValueOnce(new Response("complete"));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const path = await downloadToTemp("https://cdn.example/redirect.mp4", dir, 1_000);

    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://media.example/final.mp4",
      expect.objectContaining({
        redirect: "manual",
        headers: { "accept-encoding": "identity" },
      }),
    );
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("rejects a public redirect to a private host before issuing the second request", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      }),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp("https://cdn.example/private-redirect.mp4", dir, 1_000),
    ).rejects.toMatchObject({
      kind: "http_rejected",
      retryable: false,
    } satisfies Partial<UrlDownloadError>);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("rejects an IPv4-mapped IMDS redirect before issuing the second request", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "https://[::ffff:169.254.169.254]/latest/meta-data/" },
      }),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp("https://cdn.example/mapped-private-redirect.mp4", dir, 1_000),
    ).rejects.toMatchObject({
      kind: "http_rejected",
      retryable: false,
    } satisfies Partial<UrlDownloadError>);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries one HTTP 503 and publishes only the complete final file", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503, statusText: "Service Unavailable" }))
      .mockResolvedValueOnce(new Response("complete"));
    stubFetch(fetchMock);
    const dir = makeTempDir();
    const onTransientRetry = vi.fn();

    const path = await downloadToTemp(
      "https://cdn.example/retry-503.mp4",
      dir,
      1_000,
      undefined,
      onTransientRetry,
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onTransientRetry).toHaveBeenCalledOnce();
    expect(onTransientRetry).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "http_transient", retryable: true }),
    );
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  // fails without the fix: a host limiting us got one immediate retry, so every 429 burst failed the render.
  it("retries a 429 twice, as soon as Retry-After allows, and publishes the file", async () => {
    const limited = () => new Response(null, { status: 429, headers: { "retry-after": "0" } });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(limited())
      .mockResolvedValueOnce(limited())
      .mockResolvedValueOnce(new Response("complete"));
    stubFetch(fetchMock);
    const onTelemetry = vi.fn();
    const dir = makeTempDir();

    const path = await downloadToTemp(
      "https://cdn.example/clips/limited.mp4",
      dir,
      1_000,
      undefined,
      undefined,
      { onTelemetry },
    );

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(onTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "retrying", status: 429, retryAfterMs: 0 }),
    );
    expect(readFileSync(path, "utf8")).toBe("complete");
  });

  // fails without the fix: a host asking for a minute got asked again at once.
  it("does not ask again sooner than a host's long Retry-After; the caller's retry takes it", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 429, headers: { "retry-after": "120" } }));
    stubFetch(fetchMock);

    await expect(
      downloadToTemp("https://cdn.example/clips/limited-long.mp4", makeTempDir(), 1_000),
    ).rejects.toMatchObject({
      kind: "http_transient",
      retryable: true,
      status: 429,
    } satisfies Partial<UrlDownloadError>);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("waits the host's Retry-After before asking again, and says so", async () => {
    vi.useRealTimers();
    const sentAt: number[] = [];
    const fetchMock = vi.fn().mockImplementation(async () => {
      sentAt.push(performance.now());
      return sentAt.length === 1
        ? new Response(null, { status: 429, headers: { "retry-after": "1" } })
        : new Response("complete");
    });
    stubFetch(fetchMock);
    const onTelemetry = vi.fn();

    await downloadToTemp(
      "https://cdn.example/clips/wait.mp4",
      makeTempDir(),
      5_000,
      undefined,
      undefined,
      {
        onTelemetry,
      },
    );

    expect(sentAt[1]! - sentAt[0]!).toBeGreaterThanOrEqual(950);
    expect(onTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "retrying", status: 429, waitMs: 1_000 }),
    );
  });

  it("a cancel during the host's wait ends the download as cancelled, with no second request", async () => {
    vi.useRealTimers();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 429, headers: { "retry-after": "5" } }));
    stubFetch(fetchMock);
    const cancel = new AbortController();
    const started = performance.now();
    setTimeout(() => cancel.abort(), 100);

    await expect(
      downloadToTemp(
        "https://cdn.example/clips/cancel-wait.mp4",
        makeTempDir(),
        5_000,
        cancel.signal,
      ),
    ).rejects.toMatchObject({ kind: "cancelled" } satisfies Partial<UrlDownloadError>);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it.each([429, 503])(
    "a %i after a redirect pauses only the responding location",
    async (status) => {
      const first = "https://links.example/go/a";
      const next = "https://links.example/go/b";
      const final = "https://media.example/files/a.mp4";
      const redirect = () => new Response(null, { status: 302, headers: { location: final } });
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(redirect())
        .mockResolvedValueOnce(new Response(null, { status, headers: { "retry-after": "120" } }))
        .mockResolvedValueOnce(new Response("other"))
        .mockResolvedValueOnce(redirect());
      stubFetch(fetchMock);
      const signal = new AbortController().signal;
      const dir = makeTempDir();
      await expect(downloadToTemp(first, dir, 1000, signal)).rejects.toMatchObject({ status });
      const path = await downloadToTemp(next, dir, 1000, signal);
      expect(readFileSync(path, "utf8")).toBe("other");
      await expect(
        downloadToTemp("https://links.example/go/c", dir, 1000, signal),
      ).rejects.toMatchObject({ status, telemetry: { outcome: "held_back" } });
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        first,
        final,
        next,
        "https://links.example/go/c",
      ]);
    },
  );

  it("waits on a redirected retry only when it reaches the same folder", async () => {
    let now = 0;
    _setHostClockForTests(() => now);
    vi.mocked(sleep).mockImplementation(async (ms) => {
      now += Number(ms);
    });
    const calls: number[] = [];
    const final = "https://media.example/files/a.mp4";
    stubFetch(
      vi.fn(async (url: string) => {
        calls.push(now);
        if (url !== final) return new Response(null, { status: 302, headers: { location: final } });
        return calls.length === 2
          ? new Response(null, { status: 429, headers: { "retry-after": "8" } })
          : new Response("ok");
      }),
    );
    const path = await downloadToTemp("https://links.example/go/a", makeTempDir(), 5_000);
    expect(readFileSync(path, "utf8")).toBe("ok");
    expect(calls).toEqual([0, 0, 0, 8_000]);
  });

  it.each([true, false])(
    "a huge Retry-After cannot skip another render or last over eight seconds (signal: %s)",
    async (withSignal) => {
      let now = 0;
      _setHostClockForTests(() => now);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(null, { status: 429, headers: { "retry-after": "999999999" } }),
        )
        .mockImplementation(async () => new Response("ok"));
      stubFetch(fetchMock);
      const dir = makeTempDir();
      const first = withSignal ? new AbortController().signal : undefined;
      const other = withSignal ? new AbortController().signal : undefined;
      const get = (name: string, signal: AbortSignal | undefined) =>
        downloadToTemp("https://cdn.example/clips/" + name, dir, 1000, signal);
      await expect(get("first.mp4", first)).rejects.toMatchObject({ status: 429 });
      expect(readFileSync(await get("other.mp4", other), "utf8")).toBe("ok");
      now = 8000;
      expect(readFileSync(await get("later.mp4", first), "utf8")).toBe("ok");
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );

  // fails without the fix: each download asked a host that had just refused another one, so a render's clips
  // multiplied the requests a rate-limited host saw.
  it("a host that asked for a long wait gets no request from the next download either", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 429, headers: { "retry-after": "120" } }));
    stubFetch(fetchMock);

    await expect(
      downloadToTemp("https://cdn.example/clips/first.mp4", makeTempDir(), 1_000, render.signal),
    ).rejects.toMatchObject({ status: 429 });
    const onTelemetry = vi.fn();
    const held = await downloadToTemp(
      "https://cdn.example/clips/second.mp4",
      makeTempDir(),
      1_000,
      render.signal,
      undefined,
      { onTelemetry },
    ).catch((error: UrlDownloadError) => error);
    expect(held).toMatchObject({ kind: "http_transient", retryable: true, status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "held_back", attempt: 1, retryAfterMs: 120_000 }),
    );
    expect((held as UrlDownloadError).telemetry).not.toHaveProperty("finalHost");
  });

  // fails without the fix: a download asleep on a 1 s pause woke and asked a host that had since asked for a minute.
  it("a download waiting out a short pause asks again only if no longer pause came meanwhile", async () => {
    vi.useRealTimers();
    const answers: ((response: Response) => void)[] = [];
    let calls = 0;
    const fetchMock = vi.fn().mockImplementation(() => {
      calls += 1;
      return calls <= 2
        ? new Promise<Response>((resolve) => answers.push(resolve))
        : Promise.resolve(new Response(null, { status: 429, headers: { "retry-after": "60" } }));
    });
    stubFetch(fetchMock);
    const first = downloadToTemp(
      "https://cdn.example/clips/short.mp4",
      makeTempDir(),
      5_000,
      render.signal,
    );
    const second = downloadToTemp(
      "https://cdn.example/clips/long.mp4",
      makeTempDir(),
      5_000,
      render.signal,
    );
    await vi.waitFor(() => expect(answers).toHaveLength(2));

    answers[0]!(new Response(null, { status: 429, headers: { "retry-after": "1" } }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    answers[1]!(new Response(null, { status: 429, headers: { "retry-after": "60" } }));

    await expect(second).rejects.toMatchObject({ status: 429 });
    await expect(first).rejects.toMatchObject({ kind: "http_transient", status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("counts time held before the first request against the retry budget", async () => {
    let now = 0;
    _setHostClockForTests(() => now);
    const url = "https://cdn.example/clips/held.mp4";
    const key = pauseKey(url);
    pausesFor(render.signal).pauseHost(key, 7_000, { status: 429 });
    vi.mocked(sleep).mockImplementation(async () => {
      now += 7_000;
      if (now < 28_000) pausesFor(render.signal).pauseHost(key, 7_000, { status: 429 });
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "3" } }))
      .mockResolvedValue(new Response("unexpected"));
    stubFetch(fetchMock);
    const onTelemetry = vi.fn();
    await expect(
      downloadToTemp(url, makeTempDir(), 5_000, render.signal, undefined, { onTelemetry }),
    ).rejects.toMatchObject({ status: 429 });
    expect(onTelemetry).toHaveBeenCalledWith(expect.objectContaining({ outcome: "held_back" }));
    expect(onTelemetry).not.toHaveBeenCalledWith(expect.objectContaining({ outcome: "retrying" }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a host streaming a 200 response has broken its refusing streak", async () => {
    _setHostClockForTests(() => 1_000);
    const url = "https://cdn.example/clips/live.mp4";
    const key = pauseKey(url);
    pausesFor(render.signal).pauseHost(key, 1, { status: 429 }, 0);
    let finish!: () => void;
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array([1]));
        finish = () => c.close();
      },
    });
    stubFetch(vi.fn().mockResolvedValue(new Response(body)));
    const pending = downloadToTemp(url, makeTempDir(), 5_000, render.signal);
    try {
      await vi.waitFor(() => expect(body.locked).toBe(true));
      pausesFor(render.signal).pauseHost(key, 10, { status: 429 }, 30_000);
      expect(pausesFor(render.signal).hostGate(key, 30_000)).toEqual({ waitMs: 10 });
    } finally {
      finish();
      await pending;
    }
  });

  // fails without the fix: the download that used up the host's 30 s announced a retry the gate then refused.
  it("stops asking a host that kept refusing for 30 s, and announces no retry it will not make", async () => {
    let now = 0;
    _setHostClockForTests(() => now);
    const fetchMock = vi.fn().mockImplementation(async () => {
      now += 11_000;
      return new Response(null, { status: 429, headers: { "retry-after": "0" } });
    });
    stubFetch(fetchMock);
    const onTelemetry = vi.fn();

    await expect(
      downloadToTemp("https://cdn.example/clips/one.mp4", makeTempDir(), 1_000, render.signal),
    ).rejects.toMatchObject({ status: 429 });
    await expect(
      downloadToTemp(
        "https://cdn.example/clips/two.mp4",
        makeTempDir(),
        1_000,
        render.signal,
        undefined,
        {
          onTelemetry,
        },
      ),
    ).rejects.toMatchObject({ status: 429 });
    await expect(
      downloadToTemp("https://cdn.example/clips/three.mp4", makeTempDir(), 1_000, render.signal),
    ).rejects.toMatchObject({ status: 429 });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(onTelemetry).not.toHaveBeenCalledWith(expect.objectContaining({ outcome: "retrying" }));
    expect(onTelemetry).not.toHaveBeenCalledWith(expect.objectContaining({ outcome: "held_back" }));
  });

  // fails without the fix: a short Retry-After after a long one shortened the pause, and the host was asked again.
  it("a short Retry-After after a long one does not let the host be asked again sooner", async () => {
    const answers: ((response: Response) => void)[] = [];
    let calls = 0;
    const fetchMock = vi.fn().mockImplementation(() => {
      calls += 1;
      return calls <= 2
        ? new Promise<Response>((resolve) => answers.push(resolve))
        : Promise.resolve(new Response(null, { status: 429, headers: { "retry-after": "60" } }));
    });
    stubFetch(fetchMock);
    const long = downloadToTemp(
      "https://cdn.example/clips/long-first.mp4",
      makeTempDir(),
      5_000,
      render.signal,
    );
    const short = downloadToTemp(
      "https://cdn.example/clips/short-after.mp4",
      makeTempDir(),
      5_000,
      render.signal,
    );
    await vi.waitFor(() => expect(answers).toHaveLength(2));

    answers[0]!(new Response(null, { status: 429, headers: { "retry-after": "60" } }));
    await expect(long).rejects.toMatchObject({ status: 429 });
    answers[1]!(new Response(null, { status: 429, headers: { "retry-after": "1" } }));
    await expect(short).rejects.toMatchObject({ status: 429 });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // fails without the fix: a download cancelled while asleep reported the host's refusal, not its cancellation.
  it("a cancel while asleep on a pause that becomes a refusal still reports cancelled", async () => {
    vi.useRealTimers();
    const answers: ((response: Response) => void)[] = [];
    let calls = 0;
    const fetchMock = vi.fn().mockImplementation(() => {
      calls += 1;
      return calls <= 2
        ? new Promise<Response>((resolve) => answers.push(resolve))
        : Promise.resolve(new Response(null, { status: 429, headers: { "retry-after": "60" } }));
    });
    stubFetch(fetchMock);
    const cancel = render;
    const asleep = downloadToTemp(
      "https://cdn.example/clips/asleep.mp4",
      makeTempDir(),
      5_000,
      cancel.signal,
    ).catch((error: unknown) => error);
    const other = downloadToTemp(
      "https://cdn.example/clips/other.mp4",
      makeTempDir(),
      5_000,
      render.signal,
    ).catch((error: unknown) => error);
    await vi.waitFor(() => expect(answers).toHaveLength(2));

    answers[0]!(new Response(null, { status: 429, headers: { "retry-after": "2" } }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    answers[1]!(new Response(null, { status: 429, headers: { "retry-after": "60" } }));
    await other;
    cancel.abort();

    expect(await asleep).toMatchObject({ kind: "cancelled" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // fails without the fix: a request sent before a long 429 succeeded after it and cleared the host's new pause.
  it("a success from a request sent before a refusal does not clear that refusal's pause", async () => {
    const answers: ((response: Response) => void)[] = [];
    let calls = 0;
    const fetchMock = vi.fn().mockImplementation(() => {
      calls += 1;
      return calls <= 2
        ? new Promise<Response>((resolve) => answers.push(resolve))
        : Promise.resolve(new Response("asked again"));
    });
    stubFetch(fetchMock);
    const limited = downloadToTemp(
      "https://cdn.example/clips/a.mp4",
      makeTempDir(),
      5_000,
      render.signal,
    );
    const earlier = downloadToTemp(
      "https://cdn.example/clips/b.mp4",
      makeTempDir(),
      5_000,
      render.signal,
    );
    await vi.waitFor(() => expect(answers).toHaveLength(2));

    answers[0]!(new Response(null, { status: 429, headers: { "retry-after": "120" } }));
    await expect(limited).rejects.toMatchObject({ status: 429 });
    answers[1]!(new Response("complete"));
    await earlier;

    await expect(
      downloadToTemp("https://cdn.example/clips/c.mp4", makeTempDir(), 1_000, render.signal),
    ).rejects.toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a success from a request sent after the host's last refusal frees it", async () => {
    const url = "https://cdn.example/clips/a.mp4";
    let now = 0;
    _setHostClockForTests(() => now);
    vi.mocked(sleep).mockImplementation(async (ms) => {
      now += Number(ms);
    });
    stubFetch(
      vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "1" } }))
        .mockResolvedValueOnce(new Response("complete")),
    );
    await downloadToTemp(url, makeTempDir(), 5_000, render.signal);
    expect(now).toBeGreaterThanOrEqual(1_000);
    expect(pausesFor(render.signal).hostGate(pauseKey(url), 0)).toEqual({ waitMs: 0 });
  });

  // fails without the fix: every download a pause held asked the host at the same instant when it ended.
  it("downloads held by one pause do not all ask the host at the same instant", async () => {
    let now = 0;
    _setHostClockForTests(() => now);
    vi.spyOn(Math, "random").mockReturnValueOnce(0).mockReturnValueOnce(0.6);
    const waits: number[] = [];
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    vi.mocked(sleep).mockImplementation(async (ms) => {
      waits.push(Number(ms));
      if (waits.length === 2) {
        now = Math.max(...waits);
        release();
      }
      await both;
    });
    stubFetch(vi.fn(async () => new Response("complete")));
    pausesFor(render.signal).pauseHost(pauseKey("https://cdn.example/clips/a.mp4"), 300, {
      status: 429,
    });

    await Promise.all([
      downloadToTemp("https://cdn.example/clips/a.mp4", makeTempDir(), 5_000, render.signal),
      downloadToTemp("https://cdn.example/clips/b.mp4", makeTempDir(), 5_000, render.signal),
    ]);

    expect(waits).toEqual([300, 900]);
  });

  it("pauses one bucket of a path-style storage host, not its sibling", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "120" } }))
      .mockResolvedValueOnce(new Response("complete"));
    stubFetch(fetchMock);

    await expect(
      downloadToTemp(
        "https://storage.example/hot-bucket/clip.mp4",
        makeTempDir(),
        1_000,
        render.signal,
      ),
    ).rejects.toMatchObject({ status: 429 });
    const path = await downloadToTemp(
      "https://storage.example/other-bucket/clip.mp4",
      makeTempDir(),
      1_000,
      render.signal,
    );

    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("a refusal that is not pacing (404, or 500 with no Retry-After) does not hold back the next download", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response("complete"));
    stubFetch(fetchMock);

    await expect(
      downloadToTemp("https://cdn.example/clips/gone.mp4", makeTempDir(), 1_000, render.signal),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      downloadToTemp("https://cdn.example/clips/broken.mp4", makeTempDir(), 1_000, render.signal),
    ).rejects.toMatchObject({ status: 500 });
    const path = await downloadToTemp(
      "https://cdn.example/clips/fine.mp4",
      makeTempDir(),
      1_000,
      render.signal,
    );

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(readFileSync(path, "utf8")).toBe("complete");
  });

  it("does not expose a signed URL supplied through hostile HTTP status text", async () => {
    const signedUrl =
      "https://cdn.example/private/customer-video?X-Amz-Signature=super-secret-signature";
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 503, statusText: signedUrl }));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    let message = "";
    try {
      await downloadToTemp(signedUrl, dir, 1_000);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(message).toBe("HTTP 503");
    expect(message).not.toContain("customer-video");
    expect(message).not.toContain("super-secret-signature");
  });

  it("rejects a truncated Content-Length response and cleanly refetches once", async () => {
    const complete = isoBmffMediaBytes("complete");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(complete.subarray(0, complete.length - 1), {
          headers: { "content-length": String(complete.length) },
        }),
      )
      .mockResolvedValueOnce(
        new Response(complete, { headers: { "content-length": String(complete.length) } }),
      );
    stubFetch(fetchMock);
    const dir = makeTempDir();
    const onTransientRetry = vi.fn();

    const path = await downloadToTemp(
      "https://cdn.example/truncated.mp4",
      dir,
      1_000,
      undefined,
      onTransientRetry,
      {},
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onTransientRetry).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "length_mismatch", retryable: true }),
    );
    expect(readFileSync(path)).toEqual(complete);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("does not publish after two repeated length mismatches", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(new Response("short", { headers: { "content-length": "12" } })),
      );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp("https://cdn.example/always-short.mp4", dir, 1_000),
    ).rejects.toMatchObject({
      kind: "length_mismatch",
      retryable: true,
      telemetry: expect.objectContaining({ attempt: 2 }),
    } satisfies Partial<UrlDownloadError>);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readdirSync(dir).filter((name) => name.startsWith("download_"))).toEqual([]);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("rejects an unsolicited well-formed 206 and succeeds after one clean refetch", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("part", {
          status: 206,
          headers: { "content-range": "bytes 0-3/8", "content-length": "4" },
        }),
      )
      .mockResolvedValueOnce(new Response("complete", { headers: { "content-length": "8" } }));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const path = await downloadToTemp("https://cdn.example/unsolicited-range.mp4", dir, 1_000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("rejects malformed 206 responses after exactly one refetch", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("part", {
        status: 206,
        headers: { "content-range": "bytes nonsense" },
      }),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp("https://cdn.example/malformed-range.mp4", dir, 1_000),
    ).rejects.toMatchObject({
      kind: "range_protocol",
      retryable: true,
      telemetry: expect.objectContaining({ rangeDisposition: "malformed_206" }),
    } satisfies Partial<UrlDownloadError>);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("accepts a complete identity-encoded object with a noncompliant Content-Range on 200", async () => {
    const onTelemetry = vi.fn();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("complete", {
        status: 200,
        headers: { "content-range": "bytes 0-7/8", "content-length": "8" },
      }),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const path = await downloadToTemp(
      "https://cdn.example/full-range-on-200.mp4",
      dir,
      1_000,
      undefined,
      undefined,
      { onTelemetry },
    );

    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "published", rangeDisposition: "full_object_200" }),
    );
  });

  it("rejects Content-Range on a 200 response without a matching declared length", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("complete", {
        status: 200,
        headers: { "content-range": "bytes 0-7/8" },
      }),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp("https://cdn.example/range-on-200.mp4", dir, 1_000),
    ).rejects.toMatchObject({
      kind: "range_protocol",
      retryable: true,
    } satisfies Partial<UrlDownloadError>);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects a full-object Content-Range when the streamed body is shorter than declared", async () => {
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response("short", {
          status: 200,
          headers: { "content-range": "bytes 0-7/8", "content-length": "8" },
        }),
      ),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp("https://cdn.example/short-full-range-on-200.mp4", dir, 1_000),
    ).rejects.toMatchObject({
      kind: "length_mismatch",
      retryable: true,
      telemetry: expect.objectContaining({ rangeDisposition: "full_object_200" }),
    } satisfies Partial<UrlDownloadError>);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  // A 200 is the whole object: its Content-Range positions carry no meaning (RFC 9110, 14.4).
  it.each([
    ["the first byte only, as one CDN sends", "bytes 0-0/8"],
    ["a later span", "bytes 1-7/8"],
  ])("downloads a full 200 whose Content-Range names %s", async (_case, range) => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("complete", {
        status: 200,
        headers: { "content-range": range, "content-length": "8" },
      }),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const path = await downloadToTemp("https://cdn.example/range-label-on-200.mp4", dir, 1_000);

    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["partial object", "bytes 0-3/8", "4", undefined],
    ["backwards range", "bytes 7-1/8", "8", undefined],
    ["wildcard total", "bytes 0-7/*", "8", undefined],
    ["mismatched length", "bytes 0-7/8", "7", undefined],
    ["unsafe integer", "bytes 0-9007199254740991/9007199254740992", "8", undefined],
    ["encoded body", "bytes 0-7/8", "8", "gzip"],
  ])("rejects a %s Content-Range on 200", async (_case, range, length, encoding) => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("complete", {
        status: 200,
        headers: {
          "content-range": range,
          "content-length": length,
          ...(encoding ? { "content-encoding": encoding } : {}),
        },
      }),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp("https://cdn.example/invalid-range-on-200.mp4", dir, 1_000),
    ).rejects.toMatchObject({
      kind: "range_protocol",
      retryable: true,
      telemetry: expect.objectContaining({ rangeDisposition: "content_range_on_200" }),
    } satisfies Partial<UrlDownloadError>);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries a checksum mismatch once and publishes only matching bytes", async () => {
    const corrupt = isoBmffMediaBytes("corrupt");
    const complete = isoBmffMediaBytes("complete");
    const expectedSha256 = createHash("sha256").update(complete).digest("hex");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(corrupt))
      .mockResolvedValueOnce(new Response(complete));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const path = await downloadToTemp(
      "https://cdn.example/checksum.mp4",
      dir,
      1_000,
      undefined,
      undefined,
      { expectedSha256 },
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readFileSync(path)).toEqual(complete);
  });

  it("rejects a malformed caller checksum before fetching", async () => {
    const fetchMock = vi.fn();
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp("https://cdn.example/checksum.mp4", dir, 1_000, undefined, undefined, {
        expectedSha256: "not-a-sha256",
      }),
    ).rejects.toMatchObject({ kind: "hash_mismatch", retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("locally refetches a caller checksum mismatch but keeps the final error non-retryable", async () => {
    const bytes = isoBmffMediaBytes("always-wrong");
    const expectedSha256 = createHash("sha256").update("different").digest("hex");
    const serverSha256 = createHash("sha256").update(bytes).digest("base64");
    const contentMd5 = createHash("md5").update(bytes).digest("base64");
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(bytes, {
          headers: { "x-amz-checksum-sha256": serverSha256, "content-md5": contentMd5 },
        }),
      ),
    );
    const onTransientRetry = vi.fn();
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp(
        "https://cdn.example/caller-checksum.mp4",
        dir,
        1_000,
        undefined,
        onTransientRetry,
        { expectedSha256 },
      ),
    ).rejects.toMatchObject({
      kind: "hash_mismatch",
      retryable: false,
      locallyRetryable: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onTransientRetry).not.toHaveBeenCalled();
  });

  it("prefers a matching caller SHA-256 over contradictory server checksums", async () => {
    const bytes = isoBmffMediaBytes("caller-authoritative");
    const callerSha256 = createHash("sha256").update(bytes).digest("hex");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(bytes, {
        headers: {
          "x-amz-checksum-sha256": Buffer.from("wrong-sha256").toString("base64"),
          "content-md5": Buffer.from("wrong-md5").toString("base64"),
        },
      }),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const path = await downloadToTemp(
      "https://cdn.example/caller-authoritative.mp4",
      dir,
      1_000,
      undefined,
      undefined,
      { expectedSha256: callerSha256 },
    );

    expect(readFileSync(path)).toEqual(bytes);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("prefers a matching server SHA-256 over a contradictory Content-MD5", async () => {
    const bytes = isoBmffMediaBytes("server-sha-authoritative");
    const serverSha256 = createHash("sha256").update(bytes).digest("base64");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(bytes, {
        headers: {
          "x-amz-checksum-sha256": serverSha256,
          "content-md5": Buffer.from("wrong-md5").toString("base64"),
        },
      }),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const path = await downloadToTemp("https://cdn.example/server-sha.mp4", dir, 1_000);

    expect(readFileSync(path)).toEqual(bytes);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("accepts a matching Content-MD5 when no SHA-256 is available", async () => {
    const bytes = isoBmffMediaBytes("legacy-md5");
    const contentMd5 = createHash("md5").update(bytes).digest("base64");
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(bytes, { headers: { "content-md5": contentMd5 } }));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const path = await downloadToTemp("https://cdn.example/legacy-md5.mp4", dir, 1_000);

    expect(readFileSync(path)).toEqual(bytes);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps repeated Content-MD5 mismatches retryable upstream", async () => {
    const bytes = isoBmffMediaBytes("legacy-md5-mismatch");
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(bytes, {
          headers: { "content-md5": Buffer.from("wrong-md5").toString("base64") },
        }),
      ),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp("https://cdn.example/legacy-md5-mismatch.mp4", dir, 1_000),
    ).rejects.toMatchObject({ kind: "hash_mismatch", retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps repeated server checksum mismatches retryable upstream", async () => {
    const bytes = isoBmffMediaBytes("server-corrupt");
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(bytes, {
          headers: { digest: `sha-256=${Buffer.from("wrong-checksum").toString("base64")}` },
        }),
      ),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp("https://cdn.example/server-checksum.mp4", dir, 1_000),
    ).rejects.toMatchObject({ kind: "hash_mismatch", retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("ignores S3 composite checksums that are not full-object SHA-256", async () => {
    const mediaBytes = isoBmffMediaBytes("multipart-object");
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(mediaBytes, {
        headers: {
          "x-amz-checksum-sha256": Buffer.from("not-a-full-object-checksum").toString("base64"),
          "x-amz-checksum-type": "COMPOSITE",
        },
      }),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const path = await downloadToTemp(
      "https://cdn.example/multipart.mp4",
      dir,
      1_000,
      undefined,
      undefined,
      {},
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readFileSync(path)).toEqual(mediaBytes);
  });

  it("rejects an HTML-as-200 media payload without retrying", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response("  <!doctype html><html><body>denied</body></html>"));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp("https://cdn.example/html-error.mp4", dir, 1_000, undefined, undefined, {}),
    ).rejects.toMatchObject({
      kind: "invalid_payload",
      retryable: false,
      telemetry: expect.objectContaining({ attempt: 1 }),
    } satisfies Partial<UrlDownloadError>);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it.each([
    ["names a file outside its folder", () => "/var/renders/other/out.mp4"],
    [
      "names a list beside it that leaves the folder",
      (dir: string) => {
        writeFileSync(
          join(dir, "download_000000000000.m3u8"),
          "#EXTM3U\n#EXTINF:1,\n/var/renders/other/out.mp4\n",
        );
        return "download_000000000000.m3u8";
      },
    ],
  ])("never publishes a downloaded playlist that %s", async (_name, entry) => {
    const dir = makeTempDir();
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n${entry(dir)}\n`));
    stubFetch(fetchMock);

    await expect(downloadToTemp("https://cdn.example/clip.m3u8", dir, 1_000)).rejects.toMatchObject(
      {
        kind: "invalid_payload",
        retryable: false,
      },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const published = `download_${createHash("md5").update("https://cdn.example/clip.m3u8").digest("hex").slice(0, 12)}.m3u8`;
    expect(readdirSync(dir)).not.toContain(published);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it.each([
    ["names a segment not beside it", "#EXTM3U\n#EXTINF:1,\ngone.ts\n"],
    ["carries an option line", "ffconcat version 1.0\nfile seg0.ts\noption safe 0\n"],
    [
      "hides a line behind a lone carriage return",
      "ffconcat version 1.0\nfile seg0.ts\rfile /x.mp4\n",
    ],
  ])("never publishes a downloaded playlist that %s", async (_name, body) => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "seg0.ts"), "segment");
    stubFetch(vi.fn().mockResolvedValue(new Response(body)));

    await expect(downloadToTemp("https://cdn.example/clip.m3u8", dir, 1_000)).rejects.toMatchObject(
      { kind: "invalid_payload", retryable: false },
    );
    expect(readdirSync(dir)).toEqual(["seg0.ts"]);
  });

  it("publishes a downloaded playlist whose segments sit beside it", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "seg0.ts"), "segment");
    stubFetch(vi.fn().mockResolvedValue(new Response("#EXTM3U\n#EXTINF:1,\nseg0.ts\n")));

    const path = await downloadToTemp("https://cdn.example/clip.m3u8", dir, 1_000);

    expect(readFileSync(path, "utf8")).toContain("seg0.ts");
  });

  it("rejects a BOM-prefixed remote error document without retrying", async () => {
    const payload = Buffer.from("\uFEFF  <!doctype html><html><body>denied</body></html>");
    const fetchMock = vi.fn().mockResolvedValue(new Response(payload));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp("https://cdn.example/bom-error.mp4", dir, 1_000),
    ).rejects.toMatchObject({ kind: "invalid_payload", retryable: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readdirSync(dir).filter((name) => name.startsWith("download_"))).toEqual([]);
  });

  it("invalidates a cached HTML error document before localizing a font", async () => {
    const url = "https://cdn.example/font.woff2";
    const dir = makeTempDir();
    const cacheName = `download_${createHash("md5").update(url).digest("hex").slice(0, 12)}.woff2`;
    const cachePath = join(dir, cacheName);
    writeFileSync(cachePath, "<!doctype html><html>expired</html>");
    const fontBytes = Buffer.from("wOF2valid-font-payload");
    const fetchMock = vi.fn().mockResolvedValue(new Response(fontBytes));
    stubFetch(fetchMock);

    const path = await downloadToTemp(url, dir, 1_000);

    expect(path).toBe(cachePath);
    expect(readFileSync(path)).toEqual(fontBytes);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("rejects a JSON error document served as video without retrying", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('{"message":"access denied"}', {
        headers: { "content-type": "video/mp4" },
      }),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp(
        "https://cdn.example/wrong-signature.mp4",
        dir,
        1_000,
        undefined,
        undefined,
        {},
      ),
    ).rejects.toMatchObject({ kind: "invalid_payload", retryable: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readdirSync(dir).filter((name) => name.startsWith("download_"))).toEqual([]);
  });

  it("accepts valid media bytes through a wrong-MIME redirect", async () => {
    const mediaBytes = isoBmffMediaBytes("wrong-mime");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://media.example/asset" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(mediaBytes, { headers: { "content-type": "text/html" } }),
      );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const path = await downloadToTemp(
      "https://cdn.example/wrong-mime",
      dir,
      1_000,
      undefined,
      undefined,
      {},
    );

    expect(readFileSync(path)).toEqual(mediaBytes);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("accepts extensionless media and emits safe complete integrity telemetry", async () => {
    const mediaBytes = isoBmffMediaBytes("extensionless");
    const etag = '"customer-secret-etag"';
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(mediaBytes, {
        headers: { "content-length": String(mediaBytes.length), etag },
      }),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();
    const events: unknown[] = [];
    const signedUrl =
      "https://cdn.example/private/customer-video?X-Amz-Signature=super-secret-signature";

    const path = await downloadToTemp(signedUrl, dir, 1_000, undefined, undefined, {
      onTelemetry: (event) => events.push(event),
    });

    expect(readFileSync(path)).toEqual(mediaBytes);
    expect(events).toEqual([
      expect.objectContaining({
        initialHost: "cdn.example",
        finalHost: "cdn.example",
        attempt: 1,
        outcome: "published",
        status: 200,
        expectedBytes: mediaBytes.length,
        receivedBytes: mediaBytes.length,
        localSize: mediaBytes.length,
        localSha256: createHash("sha256").update(mediaBytes).digest("hex"),
        etagFingerprint: createHash("sha256").update(etag).digest("hex"),
      }),
    ]);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("customer-video");
    expect(serialized).not.toContain("super-secret-signature");
    expect(serialized).not.toContain("customer-secret-etag");
  });

  it.each([
    ["aiff", Buffer.from("FORM\0\0\0\0AIFF")],
    ["caf", Buffer.from("caff\0\x01\0\0")],
    ["amr", Buffer.from("#!AMR\n")],
    ["flv", Buffer.from("FLV\x01\x05")],
  ])(
    "does not reject valid %s inputs via a duplicate format allowlist",
    async (kind, mediaBytes) => {
      const fetchMock = vi.fn().mockResolvedValue(new Response(mediaBytes));
      stubFetch(fetchMock);
      const dir = makeTempDir();

      const path = await downloadToTemp(`https://cdn.example/extensionless-${kind}`, dir, 1_000);

      expect(readFileSync(path)).toEqual(mediaBytes);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("redacts signed URLs embedded in underlying fetch failures", async () => {
    const signedUrl =
      "https://cdn.example/private/customer-video?X-Amz-Signature=super-secret-signature";
    const fetchMock = vi
      .fn()
      .mockRejectedValue(new TypeError(`fetch failed while requesting ${signedUrl}`));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    let message = "";
    try {
      await downloadToTemp(signedUrl, dir, 1_000);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(message).toBe("Download failed due to a transient network error (TypeError)");
    expect(message).not.toContain("customer-video");
    expect(message).not.toContain("super-secret-signature");
  });

  it("names the underlying error of a local failure without its message", async () => {
    const signedUrl = "https://cdn.example/private/clip.mp4?X-Amz-Signature=super-secret-signature";
    const fetchMock = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error(`no space left writing ${signedUrl}`), { code: "ENOSPC" }),
      );
    stubFetch(fetchMock);

    await expect(downloadToTemp(signedUrl, makeTempDir(), 1_000)).rejects.toMatchObject({
      kind: "filesystem",
      message: "Download failed while writing the local artifact (Error ENOSPC)",
    });
  });

  it("drops an underlying name or code that is not a bare identifier", async () => {
    const signedUrl = "https://cdn.example/private/clip.mp4?X-Amz-Signature=super-secret-signature";
    const hostile = Object.assign(new Error("boom"), { code: signedUrl });
    hostile.name = signedUrl;
    stubFetch(vi.fn().mockRejectedValue(hostile));

    await expect(downloadToTemp(signedUrl, makeTempDir(), 1_000)).rejects.toMatchObject({
      message: "Download failed while writing the local artifact",
    });
  });

  it("cancels a streaming HTTP error body before retrying", async () => {
    let errorBodyCancelled = false;
    const errorBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("error details"));
      },
      cancel() {
        errorBodyCancelled = true;
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(errorBody, { status: 503, statusText: "Service Unavailable" }),
      )
      .mockResolvedValueOnce(new Response("complete"));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const path = await downloadToTemp("https://cdn.example/streaming-503.mp4", dir, 1_000);

    expect(errorBodyCancelled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("does not retry a deterministic 404", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 404, statusText: "Not Found" }));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp("https://cdn.example/missing-404.mp4", dir, 1_000),
    ).rejects.toMatchObject({
      kind: "http_not_found",
      retryable: false,
      status: 404,
    } satisfies Partial<UrlDownloadError>);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("exhausts the transient retry budget after exactly one retry", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 503, statusText: "Service Unavailable" }));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    await expect(
      downloadToTemp("https://cdn.example/always-503.mp4", dir, 1_000),
    ).rejects.toMatchObject({
      kind: "http_transient",
      retryable: true,
      status: 503,
    } satisfies Partial<UrlDownloadError>);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("removes a partial body after a network reset before retrying", async () => {
    const resetBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
        const error = Object.assign(new Error("socket reset"), { code: "ECONNRESET" });
        controller.error(error);
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(resetBody))
      .mockResolvedValueOnce(new Response("complete"));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const path = await downloadToTemp("https://cdn.example/reset-once.mp4", dir, 1_000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("retries an Undici mid-body disconnect reported through a nested cause", async () => {
    const disconnectedBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
        const cause = Object.assign(new Error("other side closed"), {
          code: "UND_ERR_SOCKET",
        });
        controller.error(new TypeError("terminated", { cause }));
      },
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(disconnectedBody))
      .mockResolvedValueOnce(new Response("complete"));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const path = await downloadToTemp("https://cdn.example/undici-reset-once.mp4", dir, 1_000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("keeps the deadline active through a stalled response body", async () => {
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        const stalledBody = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial"));
            init.signal?.addEventListener(
              "abort",
              () => controller.error(new DOMException("aborted", "AbortError")),
              { once: true },
            );
          },
        });
        return new Response(stalledBody);
      })
      .mockResolvedValueOnce(new Response("complete"));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const pending = downloadToTemp("https://cdn.example/stalled-body.mp4", dir, 1_000);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    fireAttemptDeadline();
    const path = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("keeps the deadline active when a stalled body never observes the abort", async () => {
    // Bun 1.3.9's Readable.fromWeb can stop reading mid-body; the fetch abort then never
    // reaches the pipeline. Model that with a body that neither ends nor errors on abort.
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async () => {
        const stalledBody = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial"));
          },
        });
        return new Response(stalledBody);
      })
      .mockResolvedValueOnce(new Response("complete"));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const pending = downloadToTemp("https://cdn.example/unresponsive-body.mp4", dir, 1_000);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    fireAttemptDeadline();
    const path = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("does not publish a chunked body that ended because the deadline aborted it", async () => {
    // Bun 1.4.2 ends an aborted fetch body as if it were complete. With no Content-Length
    // there is no length check to catch the truncation.
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        const truncatedBody = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial"));
            init.signal?.addEventListener("abort", () => controller.close(), { once: true });
          },
        });
        return new Response(truncatedBody);
      })
      .mockResolvedValueOnce(new Response("complete"));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const pending = downloadToTemp("https://cdn.example/aborted-chunked-body.mp4", dir, 1_000);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    fireAttemptDeadline();
    const path = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("retries a zero-byte 200 response without publishing it", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(""))
      .mockResolvedValueOnce(new Response("complete"));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const path = await downloadToTemp("https://cdn.example/empty-once.mp4", dir, 1_000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("retries a 200 response with no body", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null))
      .mockResolvedValueOnce(new Response("complete"));
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const path = await downloadToTemp("https://cdn.example/null-body-once.mp4", dir, 1_000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("removes a stale zero-byte final file before downloading", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("complete"));
    stubFetch(fetchMock);
    const dir = makeTempDir();
    const stalePath = join(dir, "download_eda0de5dc5a3.mp4");
    writeFileSync(stalePath, "");

    const path = await downloadToTemp("https://cdn.example/stale-empty.mp4", dir, 1_000);

    expect(path).toBe(stalePath);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("refetches when the cache path disappears before its first inspection", async () => {
    const url = "https://cdn.example/first-lstat-race.mp4";
    const dir = makeTempDir();
    const cacheName = `download_${createHash("md5").update(url).digest("hex").slice(0, 12)}.mp4`;
    const cachePath = join(dir, cacheName);
    writeFileSync(cachePath, "vanishing-cache-entry");
    fsRaceControls.deleteBeforeLstatPath = cachePath;
    const fetchMock = vi.fn().mockResolvedValue(new Response("complete"));
    stubFetch(fetchMock);

    const path = await downloadToTemp(url, dir, 1_000);

    expect(path).toBe(cachePath);
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("does not trust a nonempty symlink at the final cache path", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("downloaded"));
    stubFetch(fetchMock);
    const dir = makeTempDir();
    const target = join(dir, "attacker-controlled.mp4");
    const cachePath = join(dir, "download_eda0de5dc5a3.mp4");
    writeFileSync(target, "not-the-download");
    symlinkSync(target, cachePath);

    const path = await downloadToTemp("https://cdn.example/stale-empty.mp4", dir, 1_000);

    expect(path).toBe(cachePath);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readFileSync(path, "utf8")).toBe("downloaded");
    expect(readFileSync(target, "utf8")).toBe("not-the-download");
  });

  it("does not retry caller cancellation", async () => {
    const fetchMock = vi.fn();
    stubFetch(fetchMock);
    const dir = makeTempDir();
    const controller = new AbortController();
    controller.abort();

    await expect(
      downloadToTemp("https://cdn.example/cancelled.mp4", dir, 1_000, controller.signal),
    ).rejects.toMatchObject({
      kind: "cancelled",
      retryable: false,
    } satisfies Partial<UrlDownloadError>);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("deduplicates concurrent callers for the same URL and destination", async () => {
    const fetchMock = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          setTimeout(() => resolve(new Response("complete")), 10);
        }),
    );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const [first, second] = await Promise.all([
      downloadToTemp("https://cdn.example/concurrent.mp4", dir, 1_000),
      downloadToTemp("https://cdn.example/concurrent.mp4", dir, 1_000),
    ]);

    expect(first).toBe(second);
    expect(existsSync(first)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("waits for a cross-process cache-path lock before inspecting the final path", async () => {
    const url = "https://cdn.example/locked.mp4";
    const dir = makeTempDir();
    const cacheName = `download_${createHash("md5").update(url).digest("hex").slice(0, 12)}.mp4`;
    const lockPath = join(dir, `${cacheName}.hf-lock`);
    mkdirSync(lockPath);
    const fetchMock = vi.fn().mockResolvedValue(new Response("complete"));
    stubFetch(fetchMock);

    const pending = downloadToTemp(url, dir, 1_000);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(fetchMock).not.toHaveBeenCalled();
    rmSync(lockPath, { recursive: true, force: true });

    const path = await pending;
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("recovers a stale cross-process cache-path lock", async () => {
    const url = "https://cdn.example/stale-lock.mp4";
    const dir = makeTempDir();
    const cacheName = `download_${createHash("md5").update(url).digest("hex").slice(0, 12)}.mp4`;
    const lockPath = join(dir, `${cacheName}.hf-lock`);
    mkdirSync(lockPath);
    mkdirSync(join(lockPath, ".hf-owner-stale"));
    const staleTime = new Date(Date.now() - 6 * 60_000);
    utimesSync(lockPath, staleTime, staleTime);
    const fetchMock = vi.fn().mockResolvedValue(new Response("complete"));
    stubFetch(fetchMock);

    const path = await downloadToTemp(url, dir, 1_000);

    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(existsSync(lockPath)).toBe(false);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("does not mix a stale lstat with a successor owner read", async () => {
    const url = "https://cdn.example/stale-lock-successor.mp4";
    const dir = makeTempDir();
    const cacheName = `download_${createHash("md5").update(url).digest("hex").slice(0, 12)}.mp4`;
    const lockPath = join(dir, `${cacheName}.hf-lock`);
    mkdirSync(lockPath);
    mkdirSync(join(lockPath, ".hf-owner-stale"));
    const staleTime = new Date(Date.now() - 6 * 60_000);
    utimesSync(lockPath, staleTime, staleTime);
    fsRaceControls.replaceStaleLockAfterObservationPath = lockPath;
    const fetchMock = vi.fn().mockResolvedValue(new Response("complete"));
    stubFetch(fetchMock);

    const pending = downloadToTemp(url, dir, 1_000);
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(existsSync(lockPath)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    rmSync(lockPath, { recursive: true, force: true });

    const path = await pending;
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("does not release a successor cache lock created at the same path", async () => {
    const url = "https://cdn.example/successor-lock.mp4";
    const dir = makeTempDir();
    const cacheName = `download_${createHash("md5").update(url).digest("hex").slice(0, 12)}.mp4`;
    const cachePath = join(dir, cacheName);
    const lockPath = `${cachePath}.hf-lock`;
    writeFileSync(cachePath, "cached");
    fsRaceControls.replaceLockOnReleasePath = lockPath;
    const fetchMock = vi.fn();
    stubFetch(fetchMock);

    const path = await downloadToTemp(url, dir, 1_000);

    expect(path).toBe(cachePath);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(lockPath)).toBe(true);
    rmSync(lockPath, { recursive: true, force: true });
  });

  it("keeps the replacement path intact across cross-signal stale-cache callers", async () => {
    const url = "https://cdn.example/stale-concurrent.woff2";
    const dir = makeTempDir();
    const cacheName = `download_${createHash("md5").update(url).digest("hex").slice(0, 12)}.woff2`;
    writeFileSync(join(dir, cacheName), "<!doctype html><html>expired</html>");
    const firstController = new AbortController();
    const secondController = new AbortController();
    const body = Buffer.from("wOF2replacement");
    const fetchMock = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          setTimeout(() => resolve(new Response(body)), 10);
        }),
    );
    stubFetch(fetchMock);

    const [first, second] = await Promise.all([
      downloadToTemp(url, dir, 1_000, firstController.signal),
      downloadToTemp(url, dir, 1_000, secondController.signal),
    ]);

    expect(first).toBe(second);
    expect(existsSync(first)).toBe(true);
    expect(readFileSync(first)).toEqual(body);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("never overwrites an artifact returned by a concurrent checksum scope", async () => {
    const firstBytes = isoBmffMediaBytes("first-version");
    const secondBytes = isoBmffMediaBytes("second-version");
    const firstSha = createHash("sha256").update(firstBytes).digest("hex");
    const secondSha = createHash("sha256").update(secondBytes).digest("hex");
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) =>
            setTimeout(() => resolve(new Response(firstBytes)), 20),
          ),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) =>
            setTimeout(() => resolve(new Response(secondBytes)), 5),
          ),
      );
    stubFetch(fetchMock);
    const dir = makeTempDir();
    const url = "https://cdn.example/versioned.mp4";

    const [firstPath, secondPath] = await Promise.all([
      downloadToTemp(url, dir, 1_000, undefined, undefined, {
        expectedSha256: firstSha,
      }),
      downloadToTemp(url, dir, 1_000, undefined, undefined, {
        expectedSha256: secondSha,
      }),
    ]);

    expect(firstPath).not.toBe(secondPath);
    expect(readFileSync(firstPath)).toEqual(firstBytes);
    expect(readFileSync(secondPath)).toEqual(secondBytes);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // fails without the fix: on a drive without hard links (EISDIR on a Google Drive folder) every download failed.
  it("publishes on a drive without hard links", async () => {
    const url = "https://cdn.example/no-hard-links.mp4";
    const dir = makeTempDir();
    fsRaceControls.failLinkWith = "EISDIR";
    stubFetch(vi.fn().mockImplementation(() => Promise.resolve(new Response("complete"))));

    const path = await downloadToTemp(url, dir, 1_000);

    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("still never overwrites a race winner on a drive without hard links", async () => {
    const url = "https://cdn.example/no-hard-links-race.mp4";
    const dir = makeTempDir();
    const cacheName = `download_${createHash("md5").update(url).digest("hex").slice(0, 12)}.mp4`;
    const cachePath = join(dir, cacheName);
    fsRaceControls.failLinkWith = "EISDIR";
    fsRaceControls.injectRaceAtLinkPath = cachePath;
    stubFetch(vi.fn().mockImplementation(() => Promise.resolve(new Response("complete"))));

    await downloadToTemp(url, dir, 1_000).catch(() => undefined);

    expect(readFileSync(cachePath, "utf8")).toBe("concurrent-winner");
  });

  it("locally refetches when a concurrent race winner disappears before validation", async () => {
    const url = "https://cdn.example/vanishing-race-winner.mp4";
    const dir = makeTempDir();
    const cacheName = `download_${createHash("md5").update(url).digest("hex").slice(0, 12)}.mp4`;
    const cachePath = join(dir, cacheName);
    fsRaceControls.injectRaceAtLinkPath = cachePath;
    fsRaceControls.deleteBeforeReadPath = cachePath;
    const onTelemetry = vi.fn();
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response("complete")));
    stubFetch(fetchMock);

    const path = await downloadToTemp(url, dir, 1_000, undefined, undefined, { onTelemetry });

    expect(path).toBe(cachePath);
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "attempt_failed", failureKind: "filesystem" }),
    );
    expect(onTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "retrying", failureKind: "filesystem" }),
    );
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("locally refetches when an EEXIST race winner disappears before its first lstat", async () => {
    const url = "https://cdn.example/vanishing-race-winner-before-lstat.mp4";
    const dir = makeTempDir();
    const cacheName = `download_${createHash("md5").update(url).digest("hex").slice(0, 12)}.mp4`;
    const cachePath = join(dir, cacheName);
    fsRaceControls.injectRaceAtLinkPath = cachePath;
    fsRaceControls.deleteInjectedWinnerBeforeLstatPath = cachePath;
    const onTelemetry = vi.fn();
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(new Response("complete")));
    stubFetch(fetchMock);

    const path = await downloadToTemp(url, dir, 1_000, undefined, undefined, { onTelemetry });

    expect(path).toBe(cachePath);
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "attempt_failed", failureKind: "filesystem" }),
    );
    expect(onTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "retrying", failureKind: "filesystem" }),
    );
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("does not let one caller cancellation abort another caller", async () => {
    const firstController = new AbortController();
    const secondController = new AbortController();
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial"));
            init.signal?.addEventListener(
              "abort",
              () => controller.error(new DOMException("aborted", "AbortError")),
              { once: true },
            );
          },
        });
        return new Response(body);
      })
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            setTimeout(() => resolve(new Response("complete")), 10);
          }),
      );
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const first = downloadToTemp(
      "https://cdn.example/cancellation-isolation-a.mp4",
      dir,
      1_000,
      firstController.signal,
    );
    const second = downloadToTemp(
      "https://cdn.example/cancellation-isolation-a.mp4",
      dir,
      1_000,
      secondController.signal,
    );
    const firstRejected = expect(first).rejects.toMatchObject({
      kind: "cancelled",
      retryable: false,
    } satisfies Partial<UrlDownloadError>);
    // Cancel the first caller's request in flight; the second caller's may already be sent too.
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    firstController.abort();

    await firstRejected;
    const path = await second;
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });

  it("does not let a later caller cancellation abort the first caller", async () => {
    const firstController = new AbortController();
    const secondController = new AbortController();
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            setTimeout(() => resolve(new Response("complete")), 10);
          }),
      )
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("partial"));
            init.signal?.addEventListener(
              "abort",
              () => controller.error(new DOMException("aborted", "AbortError")),
              { once: true },
            );
          },
        });
        return new Response(body);
      });
    stubFetch(fetchMock);
    const dir = makeTempDir();

    const first = downloadToTemp(
      "https://cdn.example/cancellation-isolation-b.mp4",
      dir,
      1_000,
      firstController.signal,
    );
    const second = downloadToTemp(
      "https://cdn.example/cancellation-isolation-b.mp4",
      dir,
      1_000,
      secondController.signal,
    );
    secondController.abort();

    await expect(second).rejects.toMatchObject({
      kind: "cancelled",
      retryable: false,
    } satisfies Partial<UrlDownloadError>);
    const path = await first;
    expect(readFileSync(path, "utf8")).toBe("complete");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(temporaryDownloadEntries(dir)).toEqual([]);
  });
});
