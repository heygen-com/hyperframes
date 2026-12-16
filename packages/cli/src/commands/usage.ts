import { terminalText } from "@hyperframes/core";
import { defineCommand } from "../utils/defineCommand.js";
import type { Example } from "./_examples.js";

export const examples: Example[] = [
  ["Read the current harness's remaining subscription usage", "hyperframes usage"],
  ["Read Codex's usage as JSON", "hyperframes usage --harness codex --json"],
  ["Let agents read it from now on", "hyperframes usage --allow"],
];

export default defineCommand({
  meta: {
    name: "usage",
    description: "Read remaining harness subscription usage without telemetry",
  },
  args: {
    harness: {
      type: "string",
      description:
        "Harness to read (claude-code, codex, grok); otherwise detect the current harness",
    },
    json: { type: "boolean", description: "Print subscription usage as JSON", default: false },
    allow: {
      type: "boolean",
      description: "Remember that agents may read coding-tool logins (all harnesses), then read",
      default: false,
    },
    deny: {
      type: "boolean",
      description: "Remember that agents may not read coding-tool logins",
      default: false,
    },
  },
  async run({ args }) {
    const detected = detectHarness();
    const harness = args.harness ?? detected;
    const refusal = await consentRefusal(args, detected);
    const usage = refusal
      ? ({ status: "unknown", reason: refusal } as const)
      : await (await import("../utils/harnessUsage.js")).readHarnessUsage(harness);
    if (args.json) console.log(JSON.stringify(usage));
    else if (usage.status === "unknown")
      console.log(`Usage unknown (${terminalText(usage.reason)}).`);
    else console.log(JSON.stringify(usage, null, 2));
  },
});

async function consentRefusal(
  args: { allow: boolean; deny: boolean },
  detected: string,
): Promise<string | undefined> {
  const config = await import("../telemetry/config.js");
  if (args.allow || args.deny) return storeAnswer(config, args.allow && !args.deny);
  if (process.stdout.isTTY && !(await agentDetected(detected))) return undefined;
  return REFUSAL[String(config.readConfig().harnessUsageAllowed)];
}

const REFUSAL: Record<string, string | undefined> = {
  undefined: "consent_required",
  false: "consent_denied",
};

function storeAnswer(
  config: { setHarnessUsageAllowed: (next: boolean) => boolean },
  answer: boolean,
): string | undefined {
  if (!config.setHarnessUsageAllowed(answer)) return "consent_not_saved";
  return REFUSAL[String(answer)];
}

async function agentDetected(detected: string): Promise<boolean> {
  if (detected !== "unknown") return true;
  const { getSystemMeta } = await import("../telemetry/system.js");
  const { agent_runtime, agent_hint } = getSystemMeta();
  return agent_runtime !== null || agent_hint !== null;
}

function detectHarness(): string {
  if (process.env.CODEX_THREAD_ID) return "codex";
  if (process.env.GROK_AGENT === "1") return "grok";
  if (process.env.CLAUDECODE) return "claude-code";
  return "unknown";
}
