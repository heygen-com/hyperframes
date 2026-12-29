// HeyGen's v3 job routes through the hyperframes credential chain (API key, host token or OAuth, refreshed). A paid
// call carries an Idempotency-Key derived from what it asks for, so the same command again picks up the same job
// rather than paying twice; a failed job is asked again. Every job is logged to .hyperframes/heygen-jobs.jsonl.
import { createHash } from "node:crypto";
import { terminalText } from "@hyperframes/core/terminal-text";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "../auth/paths.js";
import { AuthClient, buildAuthHeaders } from "../auth/client.js";
import { resolveCredential } from "../auth/resolver.js";
import { refreshIfNeeded, resolveCloudAuthHeaders, resolveCloudBaseUrl } from "../cloud/auth.js";
import { HyperframesApiError, HyperframesCloudClient } from "../cloud/_gen/client.js";
import { Fix } from "../measure/media.js";
import { appendRecord } from "../utils/projectRecords.js";
import { strictestLimit } from "../media-use/lib/credit-limit.mjs";
import { goneNote, ledgerScope, noteOwn, spentIn } from "./jobLedger.js";
import { cliCheckoutLink, pageUrl } from "./plan.js";

const MEDIA_USE_SKILL = "media-use";

export interface Job {
  id: string;
  status: string;
  failure_code?: string;
  failure_message?: string;
  [field: string]: unknown;
}

const RUNNING = new Set(["pending", "processing", "queued", "running", "waiting", "in_progress"]);
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const VENDOR_HEADROOM = 1.1;

export const chargedCredits = (job: Job): number | undefined =>
  isRecord(job.charged) &&
  job.charged.pool === "hyperframes_credits" &&
  typeof job.charged.amount === "number"
    ? job.charged.amount
    : undefined;

export function limitCheck(credits: number, vendorPriced = false) {
  const checked = vendorPriced ? Math.ceil(credits * VENDOR_HEADROOM - 1e-9) : credits;
  return {
    checked,
    about: vendorPriced
      ? `about ${credits} credits, ${checked} with 10% headroom because it is charged on the vendor's bill`
      : `about ${credits} credits`,
  };
}

/** The same request always gets the same key: a re-run is a resume, never a second charge. */
export function idempotencyKey(route: string, parts: readonly (string | Buffer)[]): string {
  const h = createHash("sha256").update(route);
  for (const p of parts) h.update(p).update("\0");
  return `hf-${h.digest("hex").slice(0, 40)}`;
}

export class Refused extends Fix {
  status = 0;
  code = "";
  heygenSaid = "";
}

/** Refusals that say nothing about the job: a lost answer may have started it, so a retry keeps its key. */
const KEEPS_KEY = new Set([401, 403, 408, 409, 425, 429]);

const failedKeysFile = () => join(configDir(), "heygen-failed-keys");

const noSignIn = (): never => {
  throw new Fix("no HeyGen sign-in on this machine", "npx hyperframes auth login");
};

interface Sender {
  auth: Record<string, string>;
  /** Who failures belong to: this API and this account; null when the account cannot be told. */
  scope: string | null;
}

/** Fixed when a job starts: a sign-in during it must not send the job or own its failure. */
async function jobSender(): Promise<Sender> {
  const credential = await resolveCredential().then(refreshIfNeeded).catch(noSignIn);
  const who =
    credential.type === "api_key"
      ? credential.key
      : await new AuthClient().getCurrentUser(credential).then(
          (user) => user.username ?? user.email,
          () => undefined,
        );
  const scope = who
    ? createHash("sha256").update(`${resolveCloudBaseUrl()}\0${who}`).digest("hex").slice(0, 16)
    : null;
  return { auth: buildAuthHeaders(credential), scope };
}

function scopedKeys(file: string, scope: string): Set<string> {
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  return new Set(
    lines.filter((l) => l.startsWith(`${scope} `)).map((l) => l.slice(scope.length + 1)),
  );
}

function noteKey(file: string, key: string, scope: string | null): void {
  if (!scope) return;
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${scope} ${key}\n`, { mode: 0o600 });
}

const markFailed = (key: string, scope: string | null) => noteKey(failedKeysFile(), key, scope);

/** The key to send: `key` itself, or past every key whose job failed or was refused, so a retry is a new job. */
function liveKey(key: string, scope: string | null): string {
  const failed = scope ? scopedKeys(failedKeysFile(), scope) : new Set<string>();
  let sent = key;
  for (let n = 1; failed.has(sent); n++) sent = `${key}-${n}`;
  return sent;
}

function errorOf(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) return {};
  return isRecord(body.error) ? body.error : body;
}

function codeOf(body: unknown): string {
  const err = errorOf(body);
  return String(err.code ?? err.failure_code ?? "");
}

// Canonical refusal copy: skills/media-use/audio/scripts/lib/heygen.mjs billingRefusal repeats it; change both.
const SUBSCRIPTION_REQUIRED = `this is a HyperFrames Pro feature; nothing was charged. Run \`npx hyperframes billing subscribe --skill ${MEDIA_USE_SKILL}\`: it opens the page and waits`;
const addCredits = (needed?: number) =>
  `\`npx hyperframes billing add-credits${needed ? ` --needed ${needed}` : ""} --skill ${MEDIA_USE_SKILL}\``;
const API_KEY_REQUIRED = {
  problem:
    "this HeyGen feature needs a HeyGen API key and is not available with a HyperFrames sign-in yet; nothing was charged",
  fix: "continue without this step, or, only if the person chooses to pay with their own HeyGen API key: npx hyperframes auth logout, then npx hyperframes auth login --api-key, and run the same command again",
};

/** A refused call says what to do: sign in, subscribe, add credits, or change the request. `estimate` is the
 *  caller's own price for the call (what `--plan` prints), named when HeyGen does not say what the step needs. */
// fallow-ignore-next-line complexity
async function refusal(status: number, body: unknown, estimate?: number): Promise<Refused> {
  const err = errorOf(body);
  const code = codeOf(body);
  const message = String(err.message ?? err.failure_message ?? "").slice(0, 300);
  const url = typeof err.url === "string" ? err.url : undefined;
  const purchaseClosed = err.url === null;
  const given = Number(err.needed_credits) || undefined;
  const needed = given ?? (estimate || undefined);
  const needs = given ? `${given} in total` : needed ? `about ${needed} in total` : "more";
  const balance = err.balance === undefined ? "" : `, balance ${String(err.balance)}`;
  // The fix is the one line the agent relays as printed; the problem says how to wait for the person.
  if (/hf_subscription_required/i.test(code)) {
    if (purchaseClosed)
      return new Refused(
        "this is a HyperFrames Pro feature, and a plan can't be purchased right now; nothing was charged",
        "tell the person a plan can't be purchased right now, and give no link",
      );
    const link = url
      ? cliCheckoutLink(url, MEDIA_USE_SKILL)
      : await pageUrl("plans", { needed, skill: MEDIA_USE_SKILL });
    return new Refused(SUBSCRIPTION_REQUIRED, `Subscribe: ${link}`, link);
  }
  if (/hf_usage_exhausted/i.test(code)) {
    if (purchaseClosed)
      return new Refused(
        `out of HyperFrames credits (this step needs ${needs}${balance}), and credits can't be purchased right now; nothing was charged`,
        "tell the person credits can't be purchased right now, and give no link",
      );
    const link = url
      ? cliCheckoutLink(url, MEDIA_USE_SKILL)
      : await pageUrl("credits", { needed, skill: MEDIA_USE_SKILL });
    return new Refused(
      `out of HyperFrames credits (this step needs ${needs}${balance}); nothing was charged. Run ${addCredits(needed)}: it opens the page and waits`,
      `Buy add-on credits: ${link}`,
      link,
    );
  }
  if (/api_key_required/i.test(code))
    return new Refused(API_KEY_REQUIRED.problem, API_KEY_REQUIRED.fix);
  if (status === 401 || status === 403)
    return new Refused(
      `HeyGen refused the credential (${status}${message ? `: ${message}` : ""})`,
      "npx hyperframes auth login",
    );
  if (status === 402 || /insufficient|credit|usage_exhausted|quota/i.test(code))
    return new Refused(
      `HeyGen says there is not enough credit (${code || status}); nothing was charged`,
      `${addCredits(needed)}, or \`npx hyperframes billing subscribe --skill ${MEDIA_USE_SKILL}\` without a plan: each opens the page and waits`,
    );
  if (/content_policy/i.test(code))
    return new Refused(
      `HeyGen declined the content: ${message || code}`,
      "reword the prompt once without the flagged part",
    );
  return new Refused(
    `HeyGen ${status}${code ? ` ${code}` : ""}: ${message || "request refused"}`,
    "fix the request it names, then run again",
  );
}

export interface JobRoute<Body = unknown> {
  path: string;
  start: (
    client: HyperframesCloudClient,
    body: Body,
    key: string,
    signal: AbortSignal,
  ) => Promise<unknown>;
  status?: (client: HyperframesCloudClient, id: string, signal: AbortSignal) => Promise<unknown>;
}

const clientFor = (auth: Record<string, string>) =>
  new HyperframesCloudClient({ baseUrl: resolveCloudBaseUrl(), getAuthHeaders: () => auth });

const resume = "run the same command again: it resumes the same job";

// fallow-ignore-next-line complexity
async function call(
  route: string,
  send: (client: HyperframesCloudClient, signal: AbortSignal) => Promise<unknown>,
  timeoutMs: number,
  estimate?: number,
  auth?: Record<string, string>,
): Promise<Job> {
  const client = clientFor(auth ?? (await resolveCloudAuthHeaders().catch(noSignIn)));
  let data: unknown;
  try {
    data = await send(client, AbortSignal.timeout(timeoutMs));
  } catch (err) {
    if (!(err instanceof HyperframesApiError))
      throw new Fix(
        `no answer from HeyGen for ${route} (${err instanceof Error ? err.message : String(err)})`,
        resume,
      );
    if (err.status >= 500 || err.status < 300 || err.raw == null)
      throw new Fix(`HeyGen ${err.status} for ${route} with no readable answer`, resume);
    const refused = await refusal(err.status, err.raw, estimate);
    refused.status = err.status;
    refused.code = codeOf(err.raw);
    refused.heygenSaid = String(errorOf(err.raw).message ?? "");
    throw refused;
  }
  if (data == null) throw new Fix(`HeyGen answered ${route} with no readable answer`, resume);
  if (!isRecord(data))
    throw new Fix(`HeyGen answered ${route} with no job`, "run the same command again");
  const id = data.id ?? data.job_id ?? data.video_id ?? data.generation_id ?? data.lipsync_id;
  return {
    ...data,
    id: typeof id === "string" ? id : "",
    status: String(data.status ?? (id ? "pending" : "completed")),
  };
}

export interface JobLog {
  /** The project whose .hyperframes/heygen-jobs.jsonl records the job; omitted, nothing is logged. */
  projectDir?: string;
  /** What the job is for, in a few words. */
  what: string;
  outputFolder?: string;
}

const JOB_LOG = "heygen-jobs.jsonl";

interface Unlogged {
  problem: string;
  fix: string;
}

function appendJobLog(projectDir: string, line: Record<string, unknown>): Unlogged | undefined {
  const text = `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`;
  const refused = appendRecord(projectDir, JOB_LOG, text);
  if (!refused) return undefined;
  const planted = /link|another file/.test(refused);
  return {
    problem: `${join(projectDir, ".hyperframes", JOB_LOG)} could not be added to: ${refused}`,
    fix: `${planted ? "remove that link or file" : "make that folder writable, with space free"}, then run the same command again`,
  };
}

function refuseUnlogged(unlogged: Unlogged | undefined): void {
  if (unlogged) throw new Fix(unlogged.problem, unlogged.fix);
}

const warnUnlogged = (entry: JobLog, record: Record<string, unknown>, at: string | null) => {
  const unlogged = log(entry, record, at, false);
  if (unlogged)
    process.stderr.write(
      `warning: ${terminalText(unlogged.problem)}; the job goes on without this line\n`,
    );
};

function log(
  entry: JobLog,
  record: Record<string, unknown>,
  at: string | null,
  mustWrite: boolean,
) {
  if (!entry.projectDir) return undefined;
  const unlogged = appendJobLog(entry.projectDir, { what: entry.what, ...record });
  if (mustWrite) refuseUnlogged(unlogged);
  if (typeof record.key === "string" && typeof record.credits === "number")
    noteOwn(at, record.key, record.credits);
  return unlogged;
}

export interface RunOptions {
  /** How long to wait for the job to finish before handing back its id. */
  timeoutMs?: number;
  intervalMs?: number;
  onWait?: (job: Job) => void;
  log?: JobLog;
  /** What the call is priced at in credits, named in an out-of-credits refusal that does not say. */
  credits?: number;
  vendorPriced?: boolean;
}

/** Refuses, before anything is sent, a new job past the project's credit limit, else reserves its credits. A vendor-priced
 *  image is checked and held at its estimate plus 10%, which its charge can pass, until HeyGen says what it charged.
 *  A key resumes unchecked only if this account's ledger holds credits for it, else is priced as new. True when reserved. */
function withinLimit(
  limitLog: JobLog | undefined,
  sent: string,
  at: string | null,
  credits: number | undefined,
  vendorPriced?: boolean,
): boolean {
  if (!limitLog?.projectDir) return false;
  const limit = strictestLimit(limitLog.projectDir, limitLog.outputFolder);
  if (limit === undefined) return false;
  const spent = spentIn(limitLog.projectDir, at);
  if ((spent.own.get(sent) ?? 0) > 0) return false;
  const left = limit - spent.total + (spent.others.get(sent) ?? 0);
  const fix =
    "tell the person what their limit leaves out, then ask whether to raise it or make the video without this piece";
  if (credits === undefined)
    throw new Fix(
      `this call cannot be priced ahead, so it cannot be kept under the run's credit limit of ${limit}; nothing was made`,
      fix,
    );
  const { checked, about } = limitCheck(credits, vendorPriced);
  if (checked > left)
    throw new Fix(
      `this call is ${about} and the run's credit limit of ${limit} leaves ${Math.max(0, left)}; nothing was made or charged${goneNote(spent)}`,
      fix,
    );
  log(limitLog, { key: sent, status: "reserved", credits: checked }, at, true);
  return true;
}

const startedButUnreadable = (id: string, { status, code }: Refused) =>
  new Fix(
    `HeyGen job ${id} has started, but reading it was refused (${status}${code ? ` ${code}` : ""})`,
    status === 401 || status === 403 ? `npx hyperframes auth login, then ${resume}` : resume,
  );

/** Starts a job (or picks up the one this key already started) and polls its status until it ends. */
// fallow-ignore-next-line complexity
export async function runJob<Body>(
  jobRoute: JobRoute<Body>,
  body: Body,
  key: string,
  opts: RunOptions = {},
): Promise<Job> {
  const started = Date.now();
  const route = jobRoute.path;
  const { auth, scope } = await jobSender();
  const sent = liveKey(key, scope);
  const at = ledgerScope(scope, opts.log?.projectDir);
  const reserved = withinLimit(opts.log, sent, at, opts.credits, opts.vendorPriced);
  const held =
    opts.credits === undefined ? undefined : limitCheck(opts.credits, opts.vendorPriced).checked;
  let job: Job;
  try {
    job = await call(
      route,
      (client, signal) => jobRoute.start(client, body, sent, signal),
      180_000,
      opts.credits,
      auth,
    );
  } catch (err) {
    if (err instanceof Refused && !KEEPS_KEY.has(err.status)) {
      markFailed(sent, scope);
      if (reserved && opts.log)
        warnUnlogged(opts.log, { key: sent, status: "refused", credits: 0 }, at);
    }
    throw err;
  }
  const waits = RUNNING.has(job.status.toLowerCase());
  if (opts.log && waits)
    warnUnlogged(opts.log, { route, id: job.id, key: sent, status: job.status, credits: held }, at);
  const status = jobRoute.status;
  while (status && RUNNING.has(job.status.toLowerCase())) {
    if (Date.now() - started > (opts.timeoutMs ?? 15 * 60_000))
      throw new Fix(
        `HeyGen job ${job.id} is still ${job.status}`,
        "run the same command again later: it picks up this job",
      );
    opts.onWait?.(job);
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 5000));
    const id = job.id;
    job = await call(
      `${route}/${encodeURIComponent(id)}`,
      (client, signal) => status(client, id, signal),
      30_000,
    ).catch((err: unknown) => {
      throw err instanceof Refused ? startedButUnreadable(id, err) : err;
    });
  }
  if (opts.log)
    warnUnlogged(
      opts.log,
      {
        route,
        id: job.id,
        key: sent,
        status: job.status,
        credits: chargedCredits(job) ?? opts.credits,
      },
      at,
    );
  if (!/^(completed|succeeded|success|done)$/i.test(job.status)) {
    markFailed(sent, scope);
    throw await refusal(422, {
      error: { code: job.failure_code ?? job.status, message: job.failure_message ?? "" },
    });
  }
  return job;
}

export interface Voice {
  voice_id: string;
  name: string;
  language?: string;
  gender?: string;
}

const isVoice = (v: unknown): v is Voice =>
  isRecord(v) && typeof v.voice_id === "string" && typeof v.name === "string";

const VOICES_MAX_LIMIT = 100;

async function listVoices(query: { type: "public" | "private"; language?: string }, limit: number) {
  if (!Number.isInteger(limit) || limit < 1 || limit > VOICES_MAX_LIMIT)
    throw new Fix(
      `--limit ${limit} is not a page HeyGen lists: it lists 1 to ${VOICES_MAX_LIMIT} voices at once`,
      `--limit ${VOICES_MAX_LIMIT}`,
    );
  const client = clientFor(await resolveCloudAuthHeaders().catch(noSignIn));
  const value = await client
    .listVoicesV3({ ...query, limit, signal: AbortSignal.timeout(30_000) })
    .catch((err: unknown) => {
      if (err instanceof HyperframesApiError)
        throw new Fix(
          `HeyGen ${err.status} listing its voices`,
          err.status === 401 || err.status === 403
            ? "npx hyperframes auth login"
            : "run the same command again",
        );
      throw new Fix(
        `no answer from HeyGen for its voices (${err instanceof Error ? err.message : String(err)})`,
        "run the same command again",
      );
    });
  if (!isRecord(value) || !Array.isArray(value.data))
    throw new Fix("HeyGen answered its voices with no list", "run the same command again");
  return value.data
    .filter(isVoice)
    .map(({ voice_id, name, language, gender }) => ({ voice_id, name, language, gender }));
}

/** The voice with this id as this account sees it (a stock voice, or a clone it can use); null when HeyGen has none. */
export async function voiceById(id: string): Promise<Voice | null> {
  const headers = await resolveCloudAuthHeaders().catch(noSignIn);
  const res = await fetch(`${resolveCloudBaseUrl()}/v3/voices/${encodeURIComponent(id)}`, {
    headers: { ...headers, accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  }).catch((err: unknown) => {
    throw new Fix(
      `no answer from HeyGen for voice ${id} (${err instanceof Error ? err.message : String(err)})`,
      "run the same command again",
    );
  });
  if (res.status === 404 || res.status === 400) return null;
  if (!res.ok)
    throw new Fix(
      `HeyGen ${res.status} reading voice ${id}`,
      res.status === 401 || res.status === 403
        ? "npx hyperframes auth login"
        : "run the same command again",
    );
  const body: unknown = await res.json().catch(() => null);
  const data = isRecord(body) && isRecord(body.data) ? body.data : body;
  if (!isRecord(data))
    throw new Fix(`HeyGen answered voice ${id} with nothing to read`, "run the same command again");
  const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  return {
    voice_id: id,
    name: text(data.name) ?? id,
    ...(text(data.language) ? { language: text(data.language) } : {}),
    ...(text(data.gender) ? { gender: text(data.gender) } : {}),
  };
}

/** HeyGen's public voices for a language, best first; a language it does not know gets multilingual ones. */
export const publicVoices = (language: string, limit: number): Promise<Voice[]> =>
  listVoices({ type: "public", language }, limit);

export const ownVoices = (limit: number): Promise<Voice[]> =>
  listVoices({ type: "private" }, limit);

/** Who a paid job bills: the same scope a job's failures and keys belong to. */
export async function senderScope(): Promise<string | null> {
  return (await jobSender()).scope;
}

const accountPicksFile = () => join(configDir(), "heygen-voice-picks.jsonl");

const pickPerProjectFolder = (projectDir: string | null, request: string): string =>
  (projectDir && ledgerScope(request, projectDir)) || request;

function pickRow(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** The voice a request named by language was first given; a project's own job log, shared with it, is never asked. */
export function keptVoice(projectDir: string | null, request: string): Voice | undefined {
  const file = accountPicksFile();
  if (!existsSync(file)) return undefined;
  const place = pickPerProjectFolder(projectDir, request);
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const entry = line ? pickRow(line) : null;
    if (isRecord(entry) && entry.voice_pick === place && isVoice(entry.voice)) return entry.voice;
  }
  return undefined;
}

export function keepVoice(projectDir: string | null, request: string, voice: Voice): void {
  if (projectDir) refuseUnlogged(appendJobLog(projectDir, { voice_pick: request, voice }));
  const row = {
    at: new Date().toISOString(),
    voice_pick: pickPerProjectFolder(projectDir, request),
    voice,
  };
  mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  appendFileSync(accountPicksFile(), `${JSON.stringify(row)}\n`, { mode: 0o600 });
}
