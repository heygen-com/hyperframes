import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { runCommand, type CommandDef } from "citty";
import { afterEach, expect, it, vi } from "vitest";
import { showUsage } from "../help.js";

const execFileAsync = promisify(execFile);

const loads = vi.hoisted(() => ({ harnessUsage: 0 }));
vi.mock("../utils/harnessUsage.js", async (original) => {
  loads.harnessUsage += 1;
  return original();
});

it("`usage --help` leaves the harness reader, and the parsers it compiles as it loads, unloaded", async () => {
  const usage = (await import("./usage.js")).default as CommandDef;
  let help = "";
  await showUsage(usage, { meta: { name: "hyperframes" } }, (text) => (help += text));
  expect(help).toContain("USAGE");
  expect(loads.harnessUsage).toBe(0);
});

/** The test runner's own environment without the variables that name a coding agent. */
function envWithoutHarness(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["CLAUDECODE", "CODEX_THREAD_ID", "GROK_AGENT"]) delete env[key];
  return env;
}

/** A settings root of the test's own, holding stored answers when given. */
function settingsRoot(profile: string, settings?: Record<string, unknown>): string {
  const root = join(profile, "settings");
  mkdirSync(root);
  if (settings)
    writeFileSync(
      join(root, "config.json"),
      JSON.stringify({ telemetryEnabled: false, ...settings }),
    );
  return root;
}

const fixtureTiers: Record<string, string> = {
  "claude-code": "max",
  codex: "plus",
  grok: "SuperGrok",
};

it.concurrent.each(
  [
    {
      harness: "claude-code",
      path: ".credentials.json",
      auth: {
        claudeAiOauth: {
          accessToken: "fixture-token",
          subscriptionType: "max",
          scopes: ["user:profile"],
        },
      },
      url: "https://api.anthropic.com/api/oauth/usage",
      response: { five_hour: { utilization: 90 }, seven_day: { utilization: 20 } },
    },
    {
      harness: "codex",
      path: "auth.json",
      auth: { tokens: { access_token: "fixture-token", account_id: "fixture-account" } },
      url: "https://chatgpt.com/backend-api/wham/usage",
      response: {
        plan_type: "plus",
        rate_limit: {
          primary_window: { used_percent: 90, limit_window_seconds: 18000 },
          secondary_window: { used_percent: 20, limit_window_seconds: 604800 },
        },
      },
    },
    {
      harness: "grok",
      path: "auth.json",
      auth: {
        fixture: { key: "fixture-token", auth_mode: "oidc", oidc_issuer: "https://auth.x.ai" },
      },
      url: "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
      response: {
        config: {
          currentPeriod: {
            type: "USAGE_PERIOD_TYPE_WEEKLY",
            start: "2026-10-01T00:00:00Z",
            end: "2026-10-08T00:00:00Z",
          },
          creditUsagePercent: 90,
        },
      },
    },
  ].flatMap((fixture) => {
    if (fixture.harness === "grok")
      return [
        { ...fixture, settingsFail: false, missingTier: false },
        { ...fixture, settingsFail: true, missingTier: false },
      ];
    if (fixture.harness === "claude-code")
      return [
        { ...fixture, settingsFail: false, missingTier: false },
        {
          ...fixture,
          settingsFail: false,
          missingTier: true,
          auth: {
            claudeAiOauth: {
              accessToken: "fixture-token",
              subscriptionType: null,
              scopes: ["user:profile"],
            },
          },
        },
      ];
    return [{ ...fixture, settingsFail: false, missingTier: false }];
  }),
)(
  "prints the real $harness CLI usage and subscription tier without exposing tokens",
  async ({ harness, path, auth, url, response, settingsFail, missingTier }) => {
    const profile = mkdtempSync(join(tmpdir(), "hf-usage-"));
    try {
      const originalAuth = JSON.stringify(auth);
      writeFileSync(join(profile, path), originalAuth);
      const requests = join(profile, "requests.jsonl");
      const env: NodeJS.ProcessEnv = {
        ...envWithoutHarness(),
        HYPERFRAMES_CONFIG_DIR: settingsRoot(profile, { harnessUsageConsent: { [harness]: true } }),
        HF_USAGE_FORBID_REQUESTS: "false",
        HF_USAGE_REQUESTS: requests,
        HF_USAGE_HARNESS: harness,
        HF_USAGE_URL: url,
        HF_USAGE_RESPONSE: JSON.stringify(response),
        HF_USAGE_SETTINGS_FAIL: String(settingsFail),
        CLAUDE_CONFIG_DIR: profile,
        CODEX_HOME: profile,
        GROK_AUTH_PATH: join(profile, path),
      };
      for (const key of [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "CLAUDE_CODE_CUSTOM_OAUTH_URL",
        "USE_LOCAL_OAUTH",
        "USE_STAGING_OAUTH",
      ])
        delete env[key];
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--import",
          new URL("./fixtures/usage-transport.mjs", import.meta.url).href,
          resolve("src/cli.ts"),
          "usage",
          "--harness",
          harness,
          "--json",
        ],
        {
          cwd: resolve("."),
          env,
          encoding: "utf8",
          timeout: 15000,
        },
      );
      expect(JSON.parse(stdout)).toMatchObject({
        status: "known",
        planTier: settingsFail || missingTier ? null : fixtureTiers[harness],
        weekly: {
          usedPercent: harness === "grok" ? 90 : 20,
          remainingPercent: harness === "grok" ? 10 : 80,
        },
      });
      expect(stdout).not.toContain("fixture-token");
      expect(readFileSync(join(profile, path), "utf8")).toBe(originalAuth);
      const expectedRequests = [url];
      if (harness === "grok") expectedRequests.push("https://cli-chat-proxy.grok.com/v1/settings");
      expect(readFileSync(requests, "utf8").trim().split("\n")).toEqual(
        expectedRequests.map((request) => JSON.stringify(request)),
      );
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  },
);

it.concurrent.each([
  {
    harness: "codex",
    auth: { tokens: { access_token: "fixture.eyJleHAiOjF9.signature" } },
    reason: "expired_login",
  },
  {
    harness: "grok",
    auth: {
      fixture: {
        key: "fixture-token",
        auth_mode: "oidc",
        oidc_issuer: "https://auth.x.ai",
        expires_at: "2000-01-01T00:00:00Z",
      },
    },
    reason: "expired_login",
  },
  {
    harness: "grok",
    auth: { fixture: { key: "fixture-token", auth_mode: "api_key" } },
    reason: "unsupported_auth",
  },
  {
    harness: "grok",
    auth: {
      a: { key: "fixture-token", auth_mode: "oidc", oidc_issuer: "https://auth.x.ai" },
      b: { key: "fixture-token-2", auth_mode: "oidc", oidc_issuer: "https://auth.x.ai" },
    },
    reason: "ambiguous_login",
  },
])(
  "keeps $harness $reason unknown without requests or auth writes",
  async ({ harness, auth, reason }) => {
    const profile = mkdtempSync(join(tmpdir(), "hf-usage-"));
    try {
      const authFile = join(profile, "auth.json");
      const originalAuth = JSON.stringify(auth);
      writeFileSync(authFile, originalAuth);
      const requests = join(profile, "requests.jsonl");
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--import",
          new URL("./fixtures/usage-transport.mjs", import.meta.url).href,
          resolve("src/cli.ts"),
          "usage",
          "--harness",
          harness,
          "--json",
        ],
        {
          env: {
            ...envWithoutHarness(),
            HYPERFRAMES_CONFIG_DIR: settingsRoot(profile, {
              harnessUsageConsent: { [harness]: true },
            }),
            HF_USAGE_REQUESTS: requests,
            HF_USAGE_FORBID_REQUESTS: "true",
            CODEX_HOME: profile,
            GROK_AUTH_PATH: authFile,
          },
          encoding: "utf8",
          timeout: 15000,
        },
      );
      expect(JSON.parse(stdout)).toEqual({
        status: "unknown",
        reason,
      });
      expect(stdout).not.toContain("fixture-token");
      expect(readFileSync(authFile, "utf8")).toBe(originalAuth);
      expect(existsSync(requests)).toBe(false);
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  },
);

const codexUrl = "https://chatgpt.com/backend-api/wham/usage";

/** A Codex profile with a valid sign-in: a run that reaches the reader opens the file and asks the provider. */
function codexProfile(settings?: Record<string, unknown>) {
  const profile = mkdtempSync(join(tmpdir(), "hf-usage-"));
  const authFile = join(profile, "auth.json");
  writeFileSync(
    authFile,
    JSON.stringify({ tokens: { access_token: "fixture-token", account_id: "fixture-account" } }),
  );
  const requests = join(profile, "requests.jsonl");
  const reads = join(profile, "reads.jsonl");
  const env: NodeJS.ProcessEnv = {
    ...envWithoutHarness(),
    HYPERFRAMES_CONFIG_DIR: settingsRoot(profile, settings),
    HF_USAGE_FORBID_REQUESTS: "false",
    HF_USAGE_REQUESTS: requests,
    HF_USAGE_READS: reads,
    HF_USAGE_HARNESS: "codex",
    HF_USAGE_URL: codexUrl,
    HF_USAGE_RESPONSE: JSON.stringify({
      plan_type: "plus",
      rate_limit: { secondary_window: { used_percent: 20, limit_window_seconds: 604800 } },
    }),
    CODEX_HOME: profile,
  };
  const run = async (...flags: string[]) => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--import",
        new URL("./fixtures/usage-transport.mjs", import.meta.url).href,
        resolve("src/cli.ts"),
        "usage",
        "--harness",
        "codex",
        "--json",
        ...flags,
      ],
      { cwd: resolve("."), env, encoding: "utf8", timeout: 15000 },
    );
    return JSON.parse(stdout);
  };
  const signInFileOpened = () =>
    existsSync(reads) && readFileSync(reads, "utf8").includes(JSON.stringify(authFile));
  const storedChoice = () =>
    JSON.parse(readFileSync(join(profile, "settings", "config.json"), "utf8")).harnessUsageConsent
      ?.codex;
  return { profile, requests, run, signInFileOpened, storedChoice };
}

it.concurrent("a run with no terminal and no stored yes leaves the sign-in file and the provider alone", async () => {
  const { profile, requests, run, signInFileOpened, storedChoice } = codexProfile();
  try {
    expect(await run()).toEqual({ status: "unknown", reason: "consent_required" });
    expect(signInFileOpened()).toBe(false);
    expect(existsSync(requests)).toBe(false);
    expect(storedChoice()).toBeUndefined();
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

// fails without the fix: a yes stored for one tool, or the old single yes, let usage read Codex's sign-in
it.concurrent("a yes for another tool, or the old single yes, does not let usage read Codex's sign-in", async () => {
  const { profile, requests, run, signInFileOpened } = codexProfile({
    harnessUsageAllowed: true,
    harnessUsageConsent: { "claude-code": true },
  });
  try {
    expect(await run()).toEqual({ status: "unknown", reason: "consent_required" });
    expect(signInFileOpened()).toBe(false);
    expect(existsSync(requests)).toBe(false);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

it.concurrent("`--allow` stores a yes, and a later plain run reads", async () => {
  const { profile, requests, run, signInFileOpened, storedChoice } = codexProfile();
  try {
    expect(await run("--allow")).toMatchObject({ status: "known", planTier: "plus" });
    expect(storedChoice()).toBe(true);
    expect(signInFileOpened()).toBe(true);
    expect(await run()).toMatchObject({ status: "known", weekly: { remainingPercent: 80 } });
    expect(readFileSync(requests, "utf8").trim().split("\n")).toEqual([
      JSON.stringify(codexUrl),
      JSON.stringify(codexUrl),
    ]);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

it.concurrent("`--deny` stores a no, also over an earlier yes, and a later plain run stays refused", async () => {
  const { profile, requests, run, signInFileOpened, storedChoice } = codexProfile({
    harnessUsageConsent: { codex: true },
  });
  try {
    expect(await run("--deny")).toEqual({ status: "unknown", reason: "consent_denied" });
    expect(storedChoice()).toBe(false);
    expect(await run()).toEqual({ status: "unknown", reason: "consent_denied" });
    expect(signInFileOpened()).toBe(false);
    expect(existsSync(requests)).toBe(false);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

// In this process, after the subprocess cases are declared: the reader module loads here.
const terminal = vi.hoisted(() => ({ attended: false }));
vi.mock("../utils/attendedTerminal.js", async (original) => ({
  ...(await original<object>()),
  isUnattended: () => !terminal.attended,
}));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  terminal.attended = false;
});

/** Runs `usage` here as if typed in a terminal, and returns what it printed (parsed under `--json`). */
async function usageInTerminal(
  harnessEnv: Record<string, string>,
  otherAgent: string | null = null,
  settings?: Record<string, unknown>,
  flags = ["--harness", "none", "--json"],
): Promise<unknown> {
  const profile = mkdtempSync(join(tmpdir(), "hf-usage-"));
  try {
    for (const key of ["CLAUDECODE", "CODEX_THREAD_ID", "GROK_AGENT"])
      vi.stubEnv(key, harnessEnv[key] ?? "");
    vi.stubEnv("HYPERFRAMES_CONFIG_DIR", settingsRoot(profile, settings));
    vi.stubEnv("CODEX_HOME", profile);
    terminal.attended = true;
    const printed = vi.spyOn(console, "log").mockImplementation(() => {});
    const { readConfigFresh } = await import("../telemetry/config.js");
    readConfigFresh();
    const system = await import("../telemetry/system.js");
    const meta = system.getSystemMeta();
    vi.spyOn(system, "getSystemMeta").mockReturnValue({
      ...meta,
      agent_runtime: null,
      agent_hint: otherAgent,
    });
    const usage = (await import("./usage.js")).default as CommandDef;
    // A harness name the reader does not know: reaching it answers without opening any file.
    await runCommand(usage, { rawArgs: flags });
    const text = String(printed.mock.calls[0]?.[0]);
    return flags.includes("--json") ? JSON.parse(text) : text;
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

it("a person typing it in a terminal reaches the reader with no stored answer", async () => {
  expect(await usageInTerminal({})).toEqual({ status: "unknown", reason: "unsupported_harness" });
});

it("an agent this command cannot read usage for still needs a stored yes in a terminal", async () => {
  expect(await usageInTerminal({}, "some-agent")).toEqual({
    status: "unknown",
    reason: "consent_required",
  });
});

it("an agent's run needs a stored yes even when its output is a terminal", async () => {
  const loadsBefore = loads.harnessUsage;
  expect(await usageInTerminal({ CLAUDECODE: "1" })).toEqual({
    status: "unknown",
    reason: "consent_required",
  });
  expect(loads.harnessUsage).toBe(loadsBefore);
});

it("a stored no for a tool holds in a terminal, without asking", async () => {
  const confirm = vi.spyOn(await import("../ui/prompts.js"), "confirm");
  const loadsBefore = loads.harnessUsage;
  expect(
    await usageInTerminal({}, null, { harnessUsageConsent: { codex: false } }, [
      "--harness",
      "codex",
      "--json",
    ]),
  ).toEqual({ status: "unknown", reason: "consent_denied" });
  expect(confirm).not.toHaveBeenCalled();
  expect(loads.harnessUsage).toBe(loadsBefore);
});

it("a person with no stored answer is asked about that tool, and a yes reads it", async () => {
  const confirm = vi.spyOn(await import("../ui/prompts.js"), "confirm").mockResolvedValue(true);
  const printed = await usageInTerminal({}, null, undefined, ["--harness", "codex"]);
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ initialValue: false }));
  expect(printed).toMatch(/^Usage unknown \((?!consent_)/);
});
