import { terminalLines } from "@hyperframes/core/terminal-text";
import {
  CONFIG_PATH,
  getIdentityPersistence,
  getIdentityWriteOutcome,
  readConfig,
  setTelemetryChoice,
  writeConfig,
} from "./config.js";
import { getInvocationId } from "./runId.js";
import { VERSION } from "../version.js";
import { c } from "../ui/colors.js";
import { diag } from "../ui/diagnostics.js";
import { getSystemMeta } from "./system.js";
import { canaryEventProperties } from "./canary.js";
import { signedInHeygenUsername } from "./signedInUser.js";
import { heygenUserId } from "../auth/telemetryIdentity.js";
import { enqueue, type EventProperties } from "./transport.js";
import { configuredTelemetryStatus, telemetryRuntimeOverride } from "./policy.js";
import { mayBeBackgroundJob } from "../utils/attendedTerminal.js";

// ---------------------------------------------------------------------------
// CLI-facing telemetry policy: opt-out checks, system-metadata enrichment, and
// the first-run disclosure notice. The reliability-critical delivery layer
// (the event queue, `flush()`, and the exit-time `flushSync()`) lives in
// transport.ts. `flush` / `flushSync` are re-exported here so existing callers
// (events.ts, index.ts, the cli.ts exit handlers) keep importing from
// `./client.js` unchanged.
// ---------------------------------------------------------------------------

export { flush, flushSync, sendThenExit, sendWhileRunning } from "./transport.js";

let telemetryEnabled: boolean | null = null;

/**
 * Check if telemetry should be active.
 * Disabled when: a privacy env var is set, this is a development or
 * telemetry-disabled build, the persisted preference is off, consent is required
 * and not given, or this is the run that printed the first-run notice.
 */
export function shouldTrack(): boolean {
  if (telemetryEnabled !== null) return telemetryEnabled;

  telemetryEnabled =
    telemetryRuntimeOverride() === null && configuredTelemetryStatus(readConfig()).enabled;
  return telemetryEnabled;
}

/**
 * Drop the cached posture so the next `shouldTrack()` re-reads the persisted
 * preference.
 *
 * The memo is right for a CLI command — one process, one answer, and the
 * question is asked per event. It is wrong for `hyperframes preview`, which
 * lives for hours: run `hyperframes telemetry disable` in another terminal and
 * this process kept the old answer indefinitely, still resolving canaries and
 * still injecting the CLI id into every page load. Callers that serve requests
 * refresh at a request boundary; see `refreshTelemetryPosture` in
 * server/telemetryIdentity.ts, which invalidates this and the config cache
 * together so the two cannot disagree.
 */
export function resetTelemetryPostureCache(): void {
  telemetryEnabled = null;
}

/**
 * Queue a telemetry event. Non-blocking, fail-silent.
 * Enriches the event with system metadata, then hands it to the transport
 * queue (which stamps the dedup uuid + timestamp).
 */
export function trackEvent(
  event: string,
  properties: EventProperties = {},
  distinctId?: string,
): void {
  if (!shouldTrack()) return;

  const sys = getSystemMeta();
  const heygenUsername = signedInHeygenUsername();
  enqueue(
    event,
    {
      ...properties,
      cli_version: VERSION,
      os: process.platform,
      arch: process.arch,
      node_version: process.version,
      os_release: sys.os_release,
      cpu_count: sys.cpu_count,
      cpu_model: sys.cpu_model ?? undefined,
      cpu_speed: sys.cpu_speed ?? undefined,
      memory_total_mb: sys.memory_total_mb,
      is_docker: sys.is_docker,
      is_ci: sys.is_ci,
      ci_name: sys.ci_name ?? undefined,
      is_wsl: sys.is_wsl,
      is_tty: sys.is_tty,
      sandbox_runtime: sys.sandbox_runtime ?? undefined,
      agent_runtime: sys.agent_runtime ?? undefined,
      execution_harness_hint: sys.execution_harness_hint ?? undefined,
      // New-agent discovery signals — populated only when agent_runtime is null.
      agent_hint: sys.agent_hint ?? undefined,
      term_program: sys.term_program ?? undefined,
      // Did this install's mint find a previous install's state marker?
      // The fleet-wide rate of `true` IS the recoverable-churn fraction —
      // the share of "new" ids that are really a config re-mint on a machine
      // we already knew. Absent (not false) when the config predates the
      // marker. Resolved after the shouldTrack guard.
      install_predecessor_found: readConfig().predecessorFound,
      // Splits the `true` share above: a machine we knew but whose record we
      // could not read. Without it a partial disk write is indistinguishable
      // from a genuinely fresh install. Absent in the normal case.
      install_state_file_corrupt: readConfig().stateFileCorrupt,
      // Whether this process's anonymousId can be trusted to survive to the
      // next run: `durable` (loaded from a preexisting config), `unknown`
      // (minted+persisted this run — an ephemeral HOME is indistinguishable
      // from a genuine first run), `process_only` (not persisted). Install-
      // grain metrics must also consider environment and repeated-day use:
      // a short-lived container can persist its id between two CLI processes.
      identity_persistence: getIdentityPersistence(),
      // Outcome of the identity-establishing config write; absent when that
      // path did not write (including a durable id loaded from disk).
      config_write_outcome: getIdentityWriteOutcome(),
      // Groups one invocation's events even when the install identity is
      // untrustworthy. Always present, unlike the orchestrator-set run_id.
      invocation_id: getInvocationId(),
      // Canary assignments as `$feature/canary-<name>` — PostHog's native flag
      // property shape, so breakdowns and experiment analysis work on a canary
      // with nothing configured server-side. On EVERY event, not just renders:
      // a staged rollout is only as good as the ability to split any metric by
      // cohort. Resolved after the shouldTrack guard, so opted-out installs
      // never pay for it. See telemetry/canary.ts.
      ...canaryEventProperties(),
      agent_env_hints: sys.agent_env_hints ?? undefined,
      client: sys.client ?? undefined,
      heygen_username: heygenUsername,
    },
    distinctId ?? (heygenUsername ? heygenUserId(heygenUsername) : undefined),
  );
}

export function hasShownTelemetryNotice(): boolean {
  return shouldTrack() && readConfig().telemetryNoticeShown;
}

const PRIVACY_PAGE = "https://hyperframes.heygen.com/privacy";

function printCollectedLines(): void {
  diag.notice(
    `  ${c.dim("Hyperframes collects usage data to improve the tool, pseudonymous (a random id) until you sign in.")}`,
  );
  diag.notice(`  ${c.dim("File paths and composition content are never collected.")}`);
  diag.notice(
    `  ${c.dim("If you sign in to HeyGen, your usage is linked to your account through an id derived from your")}`,
  );
  diag.notice(
    `  ${c.dim("username, so HeyGen can see CLI, web and Desktop use together. Your email is not sent.")}`,
  );
}

function printDetailsLine(): void {
  diag.notice(`  ${c.dim(`Details: ${PRIVACY_PAGE}`)}`);
  diag.notice();
}

function printOffUntilYesLines(): void {
  diag.notice();
  diag.notice(`  ${c.dim("Usage data is off in your region until you turn it on.")}`);
  printCollectedLines();
  diag.notice();
}

function printEnableLine(): void {
  diag.notice(`  ${c.dim("To share usage data:")} ${c.accent("hyperframes telemetry enable")}`);
}

/** The opt-out a person can set, so the canary check and any CLI process this run starts stay silent too. */
function silenceThisRun(): void {
  process.env.HYPERFRAMES_NO_TELEMETRY = "1";
  telemetryEnabled = false;
}

const ANSWER_WITHIN_MS = 60_000;

/** Where usage data waits for a yes, ask for it once. The caller checks that a person is at the terminal. */
export async function askUsageData(): Promise<"not_asked" | "asked" | "interrupted"> {
  if (telemetryRuntimeOverride() !== null) return "not_asked";
  const config = readConfig();
  if (config.telemetryConsentAsked) return "not_asked";
  if (configuredTelemetryStatus(config).source !== "consent_required") return "not_asked";
  // The shell stops a job started with `&` when it reads the terminal, so the time limit could not end the wait.
  if (mayBeBackgroundJob()) return "not_asked";
  config.telemetryConsentAsked = true;
  config.telemetryConsentNoticeShown = true;
  // A question that cannot be remembered would come back on every run.
  if (!writeConfig(config)) return "not_asked";
  silenceThisRun();

  printOffUntilYesLines();
  printDetailsLine();
  diag.notice(
    "  It shows us which commands fail and which renders are slow on setups like yours, so we know what to fix.",
  );
  const { askTypedYesOrNo } = await import("../ui/prompts.js");
  const answer = await askTypedYesOrNo(
    "  Share usage data with HeyGen? Type y or n: ",
    ANSWER_WITHIN_MS,
  );
  if (answer === "interrupted") return "interrupted";
  if (answer === "none") printEnableLine();
  else saveAnswer(answer === "yes");
  diag.notice();
  return "asked";
}

function saveAnswer(enabled: boolean): void {
  const result = setTelemetryChoice(enabled);
  if (result.ok) {
    const preference = enabled ? c.success("enabled") : c.bold("disabled");
    diag.notice(`  ${c.success("\u2713")}  Telemetry ${preference}`);
    return;
  }
  diag.notice(
    `  ${c.error("\u2717")}  Could not persist telemetry preference to ${c.accent(terminalLines(CONFIG_PATH))}`,
  );
  diag.notice(`  ${c.dim("Reason:")} ${terminalLines(result.error)}`);
}

/** Where usage data waits for a yes: say once that it is off and how to turn it on. Sends nothing. */
function showConsentNotice(): boolean {
  if (telemetryRuntimeOverride() !== null) return false;
  const config = readConfig();
  if (config.telemetryConsentNoticeShown) return false;
  if (configuredTelemetryStatus(config).source !== "consent_required") return false;

  config.telemetryConsentNoticeShown = true;
  writeConfig(config);

  printOffUntilYesLines();
  printEnableLine();
  printDetailsLine();
  return true;
}

/**
 * Show the first-run telemetry notice if it hasn't been shown yet.
 * The run that prints it sends nothing; events start on the next run unless
 * the person turned telemetry off in between.
 */
export function showTelemetryNotice(): boolean {
  if (showConsentNotice()) return true;
  if (!shouldTrack()) return false;

  const config = readConfig();
  if (config.telemetryNoticeShown) return false;

  silenceThisRun();
  config.telemetryNoticeShown = true;
  writeConfig(config);

  // stderr (via diag), not stdout: this first-run disclosure is not gated by
  // --json (the guard in cli.ts filters by command only), so a stdout banner
  // would corrupt the JSON envelope of the very first `check --json` etc.
  diag.notice();
  printCollectedLines();
  diag.notice();
  diag.notice(`  ${c.dim("Nothing is sent on this first run. To keep it that way:")}`);
  diag.notice(`  ${c.accent("hyperframes telemetry disable")}`);
  diag.notice(`  ${c.dim("or set HYPERFRAMES_NO_TELEMETRY=1")}`);
  printDetailsLine();

  return true;
}
