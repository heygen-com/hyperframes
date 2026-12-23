import { terminalText } from "@hyperframes/core";
import { defineCommand } from "../utils/defineCommand.js";
import {
  setTelemetryChoice,
  readConfigFresh,
  CONFIG_PATH,
  STATE_PATH,
} from "../telemetry/config.js";
import {
  CONSENT_REQUIRED_HINT,
  effectiveTelemetryStatus,
  type TelemetryStatusSource,
} from "../telemetry/policy.js";
import { dropKeptEvents } from "../telemetry/transport.js";
import { c } from "../ui/colors.js";
import { CliUsageError, failCommand, failUsage } from "../utils/commandResult.js";
import { printFailureLine } from "../utils/jsonError.js";
import type { Example } from "./_examples.js";

export const examples: Example[] = [
  ["Check current telemetry status", "hyperframes telemetry status"],
  ["Disable telemetry", "hyperframes telemetry disable"],
  ["Enable telemetry", "hyperframes telemetry enable"],
];

function describeOverride(
  source: Exclude<TelemetryStatusSource, "config" | "consent_required">,
): string {
  switch (source) {
    case "HYPERFRAMES_NO_TELEMETRY":
    case "DO_NOT_TRACK":
      return `${source} is set`;
    case "dev_mode":
      return "this is a development build";
    case "managed_sandbox":
      return "this is a vendor-managed cloud sandbox";
    case "ci":
      return "this is a CI environment";
    case "telemetry_disabled_build":
      return "this build has no telemetry key";
  }
}

function setTelemetryEnabled(enabled: boolean): void {
  const result = setTelemetryChoice(enabled);
  if (!result.ok) {
    printFailureLine(
      (show) =>
        `\n  ${c.error("\u2717")}  Could not persist telemetry preference to ${c.accent(show(CONFIG_PATH))}\n` +
        `  ${c.dim("Reason:")} ${show(String(result.error))}\n`,
    );
    failCommand();
  }
  if (!enabled) dropKeptEvents();
  const effective = effectiveTelemetryStatus(readConfigFresh());
  const preference = enabled ? c.success("enabled") : c.bold("disabled");
  const noun = enabled && !effective.enabled ? "Telemetry preference" : "Telemetry";
  console.log(`\n  ${c.success("\u2713")}  ${noun} ${preference}`);
  if (effective.source !== "config" && effective.source !== "consent_required") {
    console.log(
      `  ${c.dim("Note:")} Telemetry remains disabled because ${describeOverride(effective.source)}.`,
    );
  }
  console.log();
}

function runStatus(json: boolean): void {
  const config = readConfigFresh();
  const effective = effectiveTelemetryStatus(config);
  const consentHint = effective.source === "consent_required" ? CONSENT_REQUIRED_HINT : undefined;
  if (json) {
    console.log(
      JSON.stringify(
        {
          ...effective,
          hint: consentHint,
          configPath: CONFIG_PATH,
          statePath: STATE_PATH,
          commandCount: config.commandCount,
        },
        null,
        2,
      ),
    );
    return;
  }
  const status = effective.enabled ? c.success("enabled") : c.dim("disabled");
  console.log();
  console.log(`  ${c.dim("Status:")}     ${status}`);
  console.log(`  ${c.dim("Source:")}     ${effective.source}`);
  if (consentHint) console.log(`  ${c.dim(consentHint)}`);
  console.log(`  ${c.dim("Config:")}     ${c.accent(terminalText(CONFIG_PATH))}`);
  // Machine-local safety state (no identity): survives a config wipe so a
  // tripped experiment circuit breaker stays tripped. Listed for transparency.
  console.log(`  ${c.dim("State:")}      ${c.accent(terminalText(STATE_PATH))}`);
  console.log(
    `  ${c.dim("Tracked commands:")} ${c.bold(terminalText(String(config.commandCount)))}`,
  );
  console.log();
  console.log(`  ${c.dim("Disable:")}    ${c.accent("hyperframes telemetry disable")}`);
  console.log(
    `  ${c.dim("Env var:")}    ${c.accent("HYPERFRAMES_NO_TELEMETRY=1")} ${c.dim("or")} ${c.accent("DO_NOT_TRACK=1")}`,
  );
  console.log();
}

export default defineCommand({
  meta: { name: "telemetry", description: "Manage usage telemetry" },
  args: {
    json: { type: "boolean", description: "Output status as JSON", default: false },
    subcommand: {
      type: "positional",
      description: "Subcommand: enable, disable, status",
      required: false,
    },
  },
  async run({ args }) {
    const subcommand = args.subcommand;
    if (args.json && subcommand !== "status") {
      throw new CliUsageError("--json is only supported for telemetry status");
    }

    if (!subcommand || subcommand === "") {
      console.log(`
${c.bold("hyperframes telemetry")} ${c.dim("<subcommand>")}

Manage usage data collection (pseudonymous until you sign in to HeyGen).

${c.bold("SUBCOMMANDS:")}
  ${c.accent("status")}    ${c.dim("Show current telemetry status")}
  ${c.accent("enable")}    ${c.dim("Enable usage telemetry")}
  ${c.accent("disable")}   ${c.dim("Disable usage telemetry")}

${c.bold("WHAT WE COLLECT:")}
  ${c.dim("\u2022")} Command names (init, render, preview, etc.)
  ${c.dim("\u2022")} Render performance (duration, fps, quality)
  ${c.dim("\u2022")} Template choices
  ${c.dim("\u2022")} OS, architecture, Node.js version, CLI version
  ${c.dim("\u2022")} Once you sign in to HeyGen: your username (your email is not sent)

${c.bold("WHAT WE DON'T COLLECT:")}
  ${c.dim("\u2022")} File paths, project names, or video content
  ${c.dim("\u2022")} IP addresses (discarded by our analytics provider)
  ${c.dim("\u2022")} Anything that identifies you before you sign in

${c.dim("You can also set")} ${c.accent("HYPERFRAMES_NO_TELEMETRY=1")} ${c.dim("or")} ${c.accent("DO_NOT_TRACK=1")} ${c.dim("to disable.")}
`);
      return;
    }

    switch (subcommand) {
      case "enable":
        return setTelemetryEnabled(true);
      case "disable":
        return setTelemetryEnabled(false);
      case "status":
        return runStatus(args.json);
      default:
        printFailureLine(
          (show) =>
            `${c.error("Unknown subcommand:")} ${show(String(subcommand))}\n\nRun ${c.accent("hyperframes telemetry --help")} for usage.`,
        );
        failUsage();
    }
  },
});
