import { execFile, type ChildProcess, type ExecFileException } from "node:child_process";
import { promises as dns } from "node:dns";
import { readFile } from "node:fs/promises";
import { isIP, type Socket } from "node:net";
import { request as httpRequest, type IncomingMessage, type ClientRequest } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { connect as tlsConnect } from "node:tls";
import {
  carriedIPv4,
  ipv4HostClass,
  isBlockedNetworkHost,
  type NonPublicIPv4Class,
} from "../../utils/networkPolicy.js";
import {
  captureUpstreamProxy,
  connectAuthority,
  openUpstreamTunnel,
  type UpstreamProxy,
} from "./upstreamProxy.js";

const DNS_TIMEOUT_MS = 10_000;
const CARES_TIMEOUT_MS = 5_000;

/** IPv4-only (IPv6 fails closed), on the engine's special-use list so capture and downloads agree. */
export function isPublicIPv4(address: string): boolean {
  return isIP(address) === 4 && !isBlockedNetworkHost(address);
}

const PUBLIC_IPV4 = "Only a public IPv4 address is allowed";
const PUBLIC_HOSTNAME = "Only a public hostname is allowed";
const PUBLIC_DNS = "DNS returned a non-public address";

export type RefusedHostClass = NonPublicIPv4Class | "internal-name" | "ipv6";

export class NonPublicHostError extends Error {
  constructor(
    message: string,
    readonly hostClass: RefusedHostClass,
  ) {
    super(message);
  }
}

function refusedIPv4Class(address: string): RefusedHostClass {
  const hostClass = ipv4HostClass(address);
  return hostClass === "public" ? "reserved" : hostClass;
}

function refusedIPv6Class(address: string): RefusedHostClass {
  const ipv4 = carriedIPv4(address);
  const hostClass = ipv4 === undefined ? "public" : ipv4HostClass(ipv4);
  return hostClass === "public" ? "ipv6" : hostClass;
}

export function assertPublicHostname(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (isIP(host) === 4) {
    if (!isPublicIPv4(host)) throw new NonPublicHostError(PUBLIC_IPV4, refusedIPv4Class(host));
    return host;
  }
  if (host.startsWith("[")) {
    throw new NonPublicHostError(PUBLIC_HOSTNAME, refusedIPv6Class(host.slice(1, -1)));
  }
  if (
    !host.includes(".") ||
    !/^[a-z0-9.-]+$/.test(host) ||
    /(?:^|\.)(?:localhost|local|internal|home|lan|test|invalid|example)$/.test(host) ||
    host.split(".").some((label) => !label || label.startsWith("-") || label.endsWith("-"))
  ) {
    throw new NonPublicHostError(PUBLIC_HOSTNAME, "internal-name");
  }
  return host;
}

/** Validate every A answer, then return a numeric peer that callers must dial directly. */
export async function resolvePublicAddress(hostname: string): Promise<string> {
  const host = assertPublicHostname(hostname);
  if (isIP(host) === 4) return host;
  const answers = await resolveIPv4(host);
  const first = answers[0];
  if (!first) throw new Error(PUBLIC_DNS);
  const refused = answers.find((answer) => !isPublicIPv4(answer));
  if (refused) throw new NonPublicHostError(PUBLIC_DNS, refusedIPv4Class(refused));
  return first;
}

async function resolveIPv4(host: string): Promise<string[]> {
  const fromHostsFile = (await hostsFileAnswers()).get(host);
  if (fromHostsFile) return fromHostsFile;
  const deadline = Date.now() + DNS_TIMEOUT_MS;
  const fromSystem = joinedSystemLookup(host, deadline);
  if (fromSystem) return beforeDeadline(fromSystem, deadline);
  return resolveWithCares(host).catch(() =>
    beforeDeadline(
      joinedSystemLookup(host, deadline) ??
        keptLookup(recentSystemFailures, host) ??
        systemLookupInTurn(host, deadline),
      deadline,
    ),
  );
}

let hostsFile: Promise<Map<string, string[]>> | undefined;

function hostsFileAnswers(): Promise<Map<string, string[]>> {
  const path =
    process.platform === "win32"
      ? `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\drivers\\etc\\hosts`
      : "/etc/hosts";
  hostsFile ??= readFile(path, "utf8").then(parseHostsFile, () => new Map());
  return hostsFile;
}

function parseHostsFile(text: string): Map<string, string[]> {
  const answers = new Map<string, string[]>();
  for (const line of text.split(/\r?\n/)) {
    const [address, ...names] = line.replace(/#.*/, "").trim().split(/\s+/);
    if (!address || isIP(address) !== 4) continue;
    for (const name of names) {
      const key = name.toLowerCase().replace(/\.$/, "");
      answers.set(key, [...(answers.get(key) ?? []), address]);
    }
  }
  return answers;
}

class DnsTimedOutError extends Error {
  constructor() {
    super("DNS timed out");
  }
}

function beforeDeadline<T>(work: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new DnsTimedOutError()), Math.max(0, deadline - Date.now()));
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

async function resolveWithCares(host: string): Promise<string[]> {
  const cancellableResolver = new dns.Resolver();
  const timer = setTimeout(() => cancellableResolver.cancel(), CARES_TIMEOUT_MS);
  try {
    return await cancellableResolver.resolve4(host);
  } finally {
    clearTimeout(timer);
  }
}

const SYSTEM_LOOKUPS_AT_ONCE = 8;
const SYSTEM_ANSWER_KEPT_MS = 5 * 60_000;
const SYSTEM_FAILURE_KEPT_MS = 30_000;
const KEPT_SYSTEM_LOOKUPS = 1_000;

type KeptLookup = {
  answers: Promise<string[]>;
  until: number;
  waitingUntil?: { deadline: number };
};
const sharedSystemLookups = new Map<string, KeptLookup>();
const recentSystemFailures = new Map<string, KeptLookup>();

function keptLookup(lookups: Map<string, KeptLookup>, host: string): Promise<string[]> | undefined {
  const kept = lookups.get(host);
  if (kept && kept.until <= Date.now()) lookups.delete(host);
  return lookups.get(host)?.answers;
}

function keepLookup(
  lookups: Map<string, KeptLookup>,
  host: string,
  answers: Promise<string[]>,
  forMs: number,
): void {
  lookups.delete(host);
  lookups.set(host, { answers, until: Date.now() + forMs });
  for (const oldest of lookups.keys()) {
    if (lookups.size <= KEPT_SYSTEM_LOOKUPS) break;
    lookups.delete(oldest);
  }
}

function joinedSystemLookup(host: string, deadline: number): Promise<string[]> | undefined {
  const answers = keptLookup(sharedSystemLookups, host);
  const kept = sharedSystemLookups.get(host);
  if (kept?.waitingUntil && kept.waitingUntil.deadline < deadline) {
    kept.waitingUntil.deadline = deadline;
    kept.until = deadline;
  }
  return answers;
}

let systemLookupsRunning = 0;
const systemLookupsWaiting: (() => void)[] = [];

function systemLookupInTurn(host: string, deadline: number): Promise<string[]> {
  const waitingUntil = { deadline };
  let waitsItsTurn = false;
  const lookup = async () => {
    if (systemLookupsRunning >= SYSTEM_LOOKUPS_AT_ONCE) {
      waitsItsTurn = true;
      await new Promise<void>((turn) => systemLookupsWaiting.push(turn));
    } else {
      systemLookupsRunning += 1;
    }
    try {
      const timeLeft = waitingUntil.deadline - Date.now();
      const kept = sharedSystemLookups.get(host);
      if (kept?.waitingUntil === waitingUntil) kept.waitingUntil = undefined;
      if (timeLeft <= 0) throw new DnsTimedOutError();
      return await systemLookupInKillableChild(host, timeLeft);
    } finally {
      const next = systemLookupsWaiting.shift();
      if (next) next();
      else systemLookupsRunning -= 1;
    }
  };
  const answers = lookup();
  const joinableUntilItsDeadline = Math.max(0, deadline - Date.now());
  keepLookup(sharedSystemLookups, host, answers, joinableUntilItsDeadline);
  const kept = sharedSystemLookups.get(host);
  if (kept?.answers === answers && waitsItsTurn) kept.waitingUntil = waitingUntil;
  answers.then(
    () => keepLookup(sharedSystemLookups, host, answers, SYSTEM_ANSWER_KEPT_MS),
    (failure: unknown) => {
      if (sharedSystemLookups.get(host)?.answers === answers) sharedSystemLookups.delete(host);
      const ranOutOfTime = failure instanceof DnsTimedOutError;
      if (!ranOutOfTime) keepLookup(recentSystemFailures, host, answers, SYSTEM_FAILURE_KEPT_MS);
    },
  );
  return answers;
}

const SYSTEM_LOOKUP = `require("node:dns").lookup(process.argv[2], { all: true, family: 4 }, (error, answers) =>
  error ? process.stderr.write(String(error.code)) : process.stdout.write(JSON.stringify(answers.map((a) => a.address))))`;

const liveLookups = new Set<ChildProcess>();

function helperEnded(error: ExecFileException | null): string {
  if (!error) return "the lookup helper printed no answer";
  return error.signal
    ? `the lookup helper was ended by ${error.signal}`
    : `the lookup helper exited with code ${error.code}`;
}

export function systemLookupInKillableChild(host: string, timeoutMs: number): Promise<string[]> {
  if (!process.listeners("exit").includes(killLiveLookups)) process.on("exit", killLiveLookups);
  return new Promise<string[]>((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ["-", host],
      {
        timeout: Math.max(1, timeoutMs),
        killSignal: "SIGKILL",
        windowsHide: true,
        env: { ...process.env, NODE_OPTIONS: "" },
      },
      (error, stdout, stderr) => {
        if (error?.killed) reject(new DnsTimedOutError());
        else if (!stdout) reject(new Error(`DNS failed: ${stderr || helperEnded(error)}`));
        else {
          try {
            resolve(JSON.parse(stdout) as string[]);
          } catch (parseError) {
            reject(parseError);
          }
        }
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(SYSTEM_LOOKUP);
    liveLookups.add(child);
    child.once("exit", () => liveLookups.delete(child));
  });
}

function killLiveLookups(): void {
  for (const child of liveLookups) child.kill("SIGKILL");
}

type Route = { options: RequestOptions; tunnel?: Socket };

async function pinnedRoute(target: URL, signal: AbortSignal): Promise<Route> {
  const address = await new Promise<string>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    resolvePublicAddress(target.hostname)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
  signal.throwIfAborted();
  return {
    options: {
      hostname: address,
      port: target.port || undefined,
      agent: false,
      servername: target.hostname,
      rejectUnauthorized: true,
    },
  };
}

async function upstreamRoute(
  target: URL,
  proxy: UpstreamProxy,
  headers: Headers,
  signal: AbortSignal,
): Promise<Route> {
  assertPublicHostname(target.hostname);
  if (target.protocol === "http:") {
    if (proxy.authorization) headers.set("proxy-authorization", proxy.authorization);
    const path = `${target.origin}${target.pathname}${target.search}`;
    return { options: { hostname: proxy.host, port: proxy.port, agent: false, path } };
  }
  const tunnel = await openUpstreamTunnel(proxy, connectAuthority(target), { signal });
  return {
    tunnel,
    options: {
      createConnection: () =>
        tlsConnect({ socket: tunnel, servername: target.hostname, rejectUnauthorized: true }),
    },
  };
}

/** Pinned asset transport, or the opt-in upstream proxy; redirects are returned for caller validation. */
export async function publicRequest(
  url: string | URL,
  init: RequestInit = {},
  upstream: UpstreamProxy | null = captureUpstreamProxy() ?? null,
): Promise<Response> {
  const target = new URL(url);
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) {
    throw new Error("Only an HTTP(S) URL without credentials is allowed");
  }
  const method = (init.method ?? "GET").toUpperCase();
  if (!["GET", "HEAD"].includes(method) || init.body != null) {
    throw new Error("Public requests support only GET and HEAD without a body");
  }
  // Video callers budget the entire body transfer; a default must not shorten it.
  const signal = init.signal ?? AbortSignal.timeout(30_000);
  signal.throwIfAborted();
  const headers = new Headers(init.headers);
  for (const name of [
    "connection",
    "proxy-authorization",
    "proxy-connection",
    "transfer-encoding",
    "upgrade",
    "content-length",
  ])
    headers.delete(name);
  headers.set("host", target.host);
  headers.set("accept-encoding", "identity");
  const { options, tunnel } = upstream
    ? await upstreamRoute(target, upstream, headers, signal)
    : await pinnedRoute(target, signal);
  return new Promise<Response>((resolve, reject) => {
    const request = target.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(
      {
        protocol: target.protocol,
        path: `${target.pathname}${target.search}`,
        ...options,
        method,
        headers: Object.fromEntries(headers),
        signal,
      },
      (incoming) => {
        try {
          resolve(assetResponse(incoming, req, method));
        } catch (error) {
          incoming.destroy();
          reject(error);
        }
      },
    );
    req.once("error", (error) => {
      tunnel?.destroy();
      reject(error);
    });
    req.end();
  });
}

function responseHeaders(incoming: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  return headers;
}

function assetResponse(incoming: IncomingMessage, req: ClientRequest, method: string): Response {
  // Even discarded/null bodies can emit errors during socket teardown.
  incoming.on("error", () => {});
  const headers = responseHeaders(incoming);
  const encoding = headers.get("content-encoding")?.toLowerCase();
  if (encoding && encoding !== "identity") {
    throw new Error("The server ignored identity content encoding");
  }
  const status = incoming.statusCode ?? 502;
  if (method === "HEAD" || [204, 205, 304].includes(status)) {
    incoming.resume();
    return new Response(null, { status, headers });
  }
  return new Response(responseBody(incoming, req), { status, headers });
}

function responseBody(incoming: IncomingMessage, req: ClientRequest): ReadableStream<Uint8Array> {
  let finished = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      incoming.on("data", (chunk: Buffer) => {
        if (finished) return;
        controller.enqueue(chunk);
        incoming.pause();
      });
      incoming.once("end", () => {
        if (finished) return;
        finished = true;
        controller.close();
      });
      const fail = (error: Error) => {
        if (finished) return;
        finished = true;
        controller.error(error);
      };
      incoming.once("error", fail);
      incoming.once("aborted", () => fail(new Error("The response was aborted")));
      incoming.pause();
    },
    pull() {
      incoming.resume();
    },
    cancel() {
      finished = true;
      incoming.destroy();
      req.destroy();
    },
  });
}
