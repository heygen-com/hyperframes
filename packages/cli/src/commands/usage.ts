import { terminalText } from "@hyperframes/core";
import { defineCommand } from "../utils/defineCommand.js";
import { isUnattended } from "../utils/attendedTerminal.js";
import type { Example } from "./_examples.js";

export const examples: Example[] = [
  ["Read the current harness's remaining subscription usage", "hyperframes usage"],
  ["Read Codex's usage as JSON", "hyperframes usage --harness codex --json"],
  ["Let agents read Codex's usage from now on", "hyperframes usage --harness codex --allow"],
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
      description:
        "Remember that agents may read the sign-in of the tool being read (--harness or the detected one), then read",
      default: false,
    },
    deny: {
      type: "boolean",
      description:
        "Remember that agents may not read the sign-in of the tool being read (--harness or the detected one)",
      default: false,
    },
  },
  async run({ args }) {
    const detected = detectHarness();
    const harness = args.harness ?? detected;
    const refusal = await consentRefusal(args, harness, detected);
    const usage = refusal
      ? ({ status: "unknown", reason: refusal } as const)
      : await (await import("../utils/harnessUsage.js")).readHarnessUsage(harness);
    if (args.json) console.log(JSON.stringify(usage));
    else if (usage.status === "unknown")
      console.log(
        `Usage unknown (${terminalText(usage.reason)})${terminalText(refusalDetail(usage.reason, harness))}.`,
      );
    else console.log(JSON.stringify(usage, null, 2));
  },
});

const TOOLS = { "claude-code": "Claude Code", codex: "Codex", grok: "Grok" } as const;
type Tool = keyof typeof TOOLS;

function toolOf(harness: string): Tool | undefined {
  return Object.keys(TOOLS).find((name): name is Tool => name === harness);
}

function refusalDetail(reason: string, harness: string): string {
  if (reason === CONSENT_REQUIRED)
    return `: no stored yes for ${toolLabel(harness)}, so its sign-in was not read`;
  return reason === REFUSAL.false
    ? `: you said no for ${toolLabel(harness)}; --allow with --harness changes it`
    : "";
}

function toolLabel(harness: string): string {
  const tool = toolOf(harness);
  return tool ? TOOLS[tool] : "this tool";
}

type Config = typeof import("../telemetry/config.js");

async function consentRefusal(
  args: { allow: boolean; deny: boolean; json: boolean },
  harness: string,
  detected: string,
): Promise<string | undefined> {
  const config = await import("../telemetry/config.js");
  const tool = toolOf(harness);
  if (args.allow || args.deny)
    return tool ? storeAnswer(config, tool, args.allow && !args.deny) : "unsupported_harness";
  const personPresent = !isUnattended() && !(await agentDetected(detected));
  if (!tool) return personPresent ? undefined : CONSENT_REQUIRED;
  return storedOrAsked(config, tool, personPresent && !args.json);
}

async function storedOrAsked(
  config: Config,
  tool: Tool,
  canAsk: boolean,
): Promise<string | undefined> {
  const stored = config.harnessUsageAnswer(tool);
  if (stored !== undefined) return REFUSAL[String(stored)];
  return canAsk ? askPerson(config, tool) : CONSENT_REQUIRED;
}

const CONSENT_REQUIRED = "consent_required";
const REFUSAL: Record<string, string | undefined> = { false: "consent_denied" };

async function askPerson(config: Config, tool: Tool): Promise<string | undefined> {
  const { confirm, isCancel } = await import("../ui/prompts.js");
  const where = tool === "claude-code" ? " (macOS keychain or ~/.claude/.credentials.json)" : "";
  const answer = await confirm({
    message: `Read ${TOOLS[tool]}'s sign-in${where} on this machine to show its remaining plan usage?`,
    initialValue: false,
  });
  return isCancel(answer) ? CONSENT_REQUIRED : storeAnswer(config, tool, answer);
}

function storeAnswer(config: Config, tool: Tool, answer: boolean): string | undefined {
  if (!config.setHarnessUsageConsent(tool, answer)) return "consent_not_saved";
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
