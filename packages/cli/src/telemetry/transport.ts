import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { POSTHOG_API_KEY } from "./posthogKey.js";
import { CONFIG_PATH, readConfig } from "./config.js";
import { fetchGoesThroughEnvProxy } from "@hyperframes/core/env-proxy";
import { hostAnswers } from "../utils/hostAnswers.js";
import { hyperframesConfigDir } from "../utils/configDir.js";

// This is a public project API key — safe to embed in client-side code.
// It only allows writing events, not reading data.

const POSTHOG_HOST = "https://us.i.posthog.com";
const FLUSH_TIMEOUT_MS = 5_000;

// ---------------------------------------------------------------------------
// Lightweight PostHog transport — talks to the HTTP batch API directly to
// avoid pulling in the full posthog-node SDK and its dependencies. Owns the
// in-memory event queue and the two delivery paths: the async `flush()` used
// during a live process, and the exit-time `flushSync()` that hands the queue
// to a detached child which outlives the parent.
//
// This is the reliability-critical layer — telemetry must never break the CLI,
// and events must survive the render command's abrupt `process.exit()` teardown
// (see `flush()` for the exit-race that made this subtle). The CLI-facing policy
// (opt-out, system-metadata enrichment, first-run notice) lives in client.ts.
// ---------------------------------------------------------------------------

// Scalars cover almost every event. String arrays and numeric maps are allowed
// too because some facts are inherently a set (which lint rule codes fired) or
// a histogram (how many findings per code), and flattening those into dynamic
// top-level keys would make them unqueryable. PostHog stores both natively:
// `arrayJoin(properties.codes)` for the array, `JSONExtractInt` for the map.
export type EventPropertyValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly string[]
  | Readonly<Record<string, number>>
  | Readonly<Record<string, string>>;

export interface EventProperties {
  [key: string]: EventPropertyValue;
}

interface QueuedEvent {
  // Client-generated event id. PostHog dedupes on it, so an event that gets
  // sent by an interrupted flush() AND re-sent by the exit-time flushSync()
  // fallback still counts once.
  uuid: string;
  event: string;
  properties: EventProperties;
  timestamp: string;
  // Override for the batch distinct_id. Defaults to the install's anonymousId.
  // Used to attribute server-side studio renders to the browser user who
  // triggered them, so the render funnel is joinable across processes.
  distinctId?: string;
}

let eventQueue: QueuedEvent[] = [];

/**
 * Append an event to the in-memory queue, stamping it with a client-generated
 * `uuid` (PostHog's dedup key) and an ISO timestamp. Non-blocking; the caller
 * is responsible for enrichment (system metadata, cli_version, …).
 */
export function enqueue(event: string, properties: EventProperties, distinctId?: string): void {
  eventQueue.push({
    uuid: randomUUID(),
    event,
    distinctId,
    properties,
    timestamp: new Date().toISOString(),
  });
}

/**
 * Serialize events into a PostHog `/batch/` payload string. Pure — the queue
 * is untouched, so callers decide when events count as delivered.
 *
 * Each event carries its client-generated `uuid`, which PostHog treats as the
 * event id — re-sending the same event is idempotent, not a duplicate.
 *
 * $ip:null tells PostHog not to record the request IP for any of these events.
 * Server-side "Discard client IP data" is also enabled in project settings.
 */
function buildPayload(events: readonly QueuedEvent[]): string | null {
  if (events.length === 0) return null;
  const config = readConfig();
  const batch = events.map((e) => ({
    uuid: e.uuid,
    event: e.event,
    properties: { ...e.properties, $ip: null },
    distinct_id: e.distinctId ?? config.anonymousId,
    timestamp: e.timestamp,
  }));
  return JSON.stringify({ api_key: POSTHOG_API_KEY, batch });
}

let inFlight: Promise<boolean> | undefined;

/**
 * Flush all queued events to PostHog via async HTTP POST.
 * Call sites: eager sends right after high-value events (trackRenderComplete /
 * trackRenderError), which also serve long-lived preview processes.
 *
 * Events are only removed from the queue once the request has completed.
 * The old drain-first version silently lost the whole batch whenever the
 * process died with the fetch in flight — which is the NORMAL exit path for
 * `render`: an agent pipe closing triggers the EPIPE `process.exit(0)`, and
 * error paths call `process.exit(1)` directly, both killing the in-flight
 * request that `beforeExit` had just started. Keeping the queue intact until
 * delivery lets the exit-time flushSync() child (which survives the parent)
 * re-send anything unconfirmed; event uuids make that re-send idempotent.
 */
export async function flush(): Promise<void> {
  // One request at a time; one queued behind a failed send leaves the batch to flushSync().
  const run = inFlight
    ? inFlight.then((sent) => (sent ? sendQueued() : false), sendQueued)
    : sendQueued();
  const current = run.finally(() => {
    if (inFlight === current) inFlight = undefined;
  });
  inFlight = current;
  await current;
}

/** Whether nothing is left undelivered from what was queued when it started. */
async function sendQueued(): Promise<boolean> {
  // Copy, not alias — events queued while the request is in flight must not
  // be swept into the "delivered" set below.
  const snapshot = eventQueue.slice();
  const payload = buildPayload(snapshot);
  if (payload == null) return true;
  // Left queued: the exit-time flushSync() sends it from a detached child.
  if (!(await hostAnswers(new URL(POSTHOG_HOST).hostname))) return false;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FLUSH_TIMEOUT_MS);

  try {
    await postWithFetch(payload, controller.signal);
    // Delivered — forget exactly what was sent (events queued while the
    // request was in flight stay for the next flush).
    const sent = new Set(snapshot);
    eventQueue = eventQueue.filter((e) => !sent.has(e));
    return true;
  } catch {
    // Silently ignore — telemetry must never break the CLI. The events stay
    // queued so the exit-time flushSync() fallback can still deliver them.
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

async function postWithFetch(body: string, signal: AbortSignal): Promise<void> {
  const res = await fetch(`${POSTHOG_HOST}/batch/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Connection: "close" },
    body,
    signal,
  });
  // Nothing reads the reply; drop it so a stalled body cannot hold the socket open.
  await res.body?.cancel();
}

/**
 * Fire-and-forget flush for use in the `exit` event handler.
 * Spawns a detached child process that sends the HTTP request independently,
 * so the parent process exits immediately without waiting. On Windows no
 * child is started: the next command sends them.
 */
export function flushSync(): void {
  const payload = buildPayload(eventQueue);
  if (payload == null) return;
  eventQueue = [];
  if (process.platform === "win32") return keepForNextCommand(payload);

  // The batch rides in a file, not the command line: Windows caps a command line at 32,767 chars
  // and a render's batch is larger, so the spawn threw and every event was lost.
  const file = join(tmpdir(), `hyperframes-telemetry-${randomUUID()}.json`);
  try {
    writeFileSync(file, payload, { mode: 0o600 });
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const f=require("node:fs"),b=f.readFileSync(process.argv[1],"utf8");f.unlinkSync(process.argv[1]);fetch(${JSON.stringify(`${POSTHOG_HOST}/batch/`)},{method:"POST",headers:{"Content-Type":"application/json"},body:b,signal:AbortSignal.timeout(${FLUSH_TIMEOUT_MS})}).catch(()=>{})`,
        file,
      ],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    // Let the parent exit without waiting for the child
    child.unref();
  } catch {
    try {
      unlinkSync(file);
    } catch {}
  }
}

const KEPT_FILES = 20;
const KEPT_FILE_BYTES = 256 * 1024;
const keptDir = () => hyperframesConfigDir("unsent-events");

function keepForNextCommand(payload: string): void {
  if (Buffer.byteLength(payload) > KEPT_FILE_BYTES) return;
  try {
    // The person may have opted out in another window since this command started.
    if (JSON.parse(readFileSync(CONFIG_PATH, "utf8")).telemetryEnabled !== true) return;
    mkdirSync(keptDir(), { recursive: true, mode: 0o700 });
    // Names start with the time, so the oldest come first.
    const older = readdirSync(keptDir())
      .sort()
      .slice(0, 1 - KEPT_FILES);
    for (const name of older) rmSync(join(keptDir(), name), { force: true });
    const file = join(keptDir(), `${Date.now()}-${randomUUID()}`);
    writeFileSync(file, payload, { mode: 0o600 });
    renameSync(file, `${file}.json`);
  } catch {
    // expected: a home folder that cannot be written; usage events never fail a command
  }
}

/** For a person who opted out: what earlier commands kept is never sent. */
export function dropKeptEvents(): void {
  try {
    rmSync(keptDir(), { recursive: true, force: true });
  } catch {
    // expected: a file held open by another command; it is dropped by the next one
  }
}

/** Sends what earlier commands kept. The answer stops it, so the end of a command never waits. */
export function sendKeptEvents(): () => void {
  const stop = new AbortController();
  void sendKept(stop.signal).catch(() => {});
  return () => stop.abort();
}

async function sendKept(signal: AbortSignal): Promise<void> {
  // Only `fetch` takes the proxy, and an aborted one would hold the end of the command.
  if (fetchGoesThroughEnvProxy()) return;
  const files = await keptFiles();
  if (files.length === 0 || !(await hostAnswers(new URL(POSTHOG_HOST).hostname, signal))) return;
  await sendFiles(files, (body) => post(body, signal));
}

/** For a process nobody waits for: the system's own lookup and a proxy reach more networks, but can hold a command. */
export async function sendKeptFromBackground(): Promise<void> {
  const inTime = AbortSignal.timeout(FLUSH_TIMEOUT_MS);
  await sendFiles(await keptFiles(), (body) => postWithFetch(body, inTime));
}

async function keptFiles(): Promise<string[]> {
  const names = await readdir(keptDir()).catch(() => []);
  return names.filter((name) => name.endsWith(".json")).map((name) => join(keptDir(), name));
}

async function sendFiles(files: string[], send: (body: string) => Promise<unknown>): Promise<void> {
  const read = (await Promise.all(files.map(keptBatch))).filter((kept) => kept !== undefined);
  const batch = read.flatMap((kept) => kept.batch);
  if (batch.length > 0) await send(JSON.stringify({ api_key: POSTHOG_API_KEY, batch }));
  for (const { file } of read) await rm(file, { force: true });
}

async function keptBatch(file: string): Promise<{ file: string; batch: unknown[] } | undefined> {
  // Another command may have sent it, or another program holds it: then it is not this command's to remove.
  const text = await readFile(file, "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    return { file, batch: [JSON.parse(text).batch ?? []].flat() };
  } catch {
    // expected: a damaged file is removed unsent
    return { file, batch: [] };
  }
}

/** Not `fetch`: an aborted one holds the process until its connection attempt times out, 10 s later. */
function post(body: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const headers = {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    };
    const options = { method: "POST", headers, agent: false, signal, timeout: FLUSH_TIMEOUT_MS };
    const sending = request(`${POSTHOG_HOST}/batch/`, options, (response) => {
      response.resume().once("end", resolve).once("error", reject);
    });
    sending.once("timeout", () => sending.destroy(new Error("no answer")));
    sending.once("error", reject).end(body);
  });
}
