import { defineCommand } from "../utils/defineCommand.js";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { finishCommand } from "../utils/commandResult.js";
import { withMediaAuthEnvironment } from "../auth/media-environment.js";
import {
  PROJECT_ENV_ORIGINS,
  PROJECT_ENV_YIELDED,
  projectEnvOrigins,
  projectEnvYielded,
} from "../utils/dotEnv.js";
import {
  skipWorkingDirectoryInExeSearch,
  withOnlyTrustedPathFolders,
} from "../utils/windowsExeSearch.js";
import type { Example } from "./_examples.js";

export const examples: Example[] = [
  [
    "Find background music for this project and freeze a local copy",
    'hyperframes media-use resolve --type bgm --intent "upbeat tech launch" --project .',
  ],
  [
    "Price a generated image before paying for it",
    'hyperframes media-use generate --type image --prompt "a sunlit desk, top-down" --out assets/desk.png --plan',
  ],
  [
    "Bring in a logo file you already have",
    "hyperframes media-use resolve --from ./acme-logo.svg --type logo",
  ],
  ["List the voice clones the account's workspace can speak with", "hyperframes media-use voices"],
  ["List the avatar looks the account can present with", "hyperframes media-use avatars"],
  ["Check the local tools and sign-in media-use relies on", "hyperframes media-use doctor"],
];

const MEDIA_USE_ARGS = {
  type: { type: "string", description: "What to find: bgm, sfx, image, icon, logo, voice" },
  intent: { type: "string", description: "What it should be, in plain words" },
  entity: { type: "string", description: "The brand or thing a logo belongs to" },
  project: { type: "string", alias: "p", description: "The project folder (default: here)" },
  adopt: { type: "boolean", description: "Keep a file you found yourself, with --from" },
  candidates: { type: "boolean", description: "List reusable assets instead of resolving one" },
  doctor: { type: "boolean" },
  stats: { type: "boolean" },
  days: { type: "string" },
  "dry-run": { type: "boolean" },
  reuse: {
    type: "string",
    description: "Import the global-cache asset with this sha, from --candidates",
  },
  from: { type: "string", description: "Bring in this file or URL instead of searching" },
  params: { type: "string" },
  for: { type: "string" },
  analyze: { type: "boolean" },
  "local-only": { type: "boolean" },
  provider: {
    type: "string",
    description: "Skip the caches and use this provider only, e.g. heygen",
  },
  "avatar-id": { type: "string" },
  "voice-id": { type: "string" },
  json: { type: "boolean", description: "One JSON result on stdout" },
  help: { type: "boolean", alias: "h" },
} as const;

export const MEDIA_USE_VERBS = [
  "resolve",
  "doctor",
  "stats",
  "adopt",
  "candidates",
  "reuse",
  "from",
  "params",
  "analyze",
] as const;
export type MediaUseVerb = (typeof MEDIA_USE_VERBS)[number];

export function resolveMediaUseEnginePath(
  here: string,
  fileExists: (path: string) => boolean = existsSync,
): string {
  const candidates = [
    join(here, "..", "media-use", "resolve.mjs"),
    join(here, "skills", "media-use", "scripts", "resolve.mjs"),
  ];
  const engine = candidates.find((candidate) => fileExists(candidate));
  if (!engine) {
    throw new Error(
      "media-use engine is missing from this CLI build; reinstall the CLI or run from a source checkout",
    );
  }
  return engine;
}

export function mediaUsePassthroughArgs(argv: readonly string[]): string[] {
  const commandIndex = argv.indexOf("media-use");
  return argv.slice(commandIndex + 2);
}

export function mediaUseVerbFlags(verb: MediaUseVerb): string[] {
  return verb === "resolve" ? [] : [`--${verb}`];
}

export function mediaUseEngineEnv(
  env: NodeJS.ProcessEnv,
  entry: string | undefined = process.argv[1],
  platform: NodeJS.Platform = process.platform,
  origins: Record<string, string> = projectEnvOrigins(),
  yielded: [string, string][] = projectEnvYielded(),
): NodeJS.ProcessEnv {
  const scoped = withOnlyTrustedPathFolders(env, platform);
  skipWorkingDirectoryInExeSearch(scoped, platform);
  if (Object.keys(origins).length > 0) scoped[PROJECT_ENV_ORIGINS] = JSON.stringify(origins);
  if (yielded.length > 0) scoped[PROJECT_ENV_YIELDED] = JSON.stringify(yielded);
  if (!entry || /\.[cm]?ts$/.test(entry)) return scoped;
  return { ...scoped, HYPERFRAMES_CLI_ENTRY: resolve(entry) };
}

type InvokeMediaUse = (verb: MediaUseVerb) => never | Promise<never>;

async function invokeEngine(verb: MediaUseVerb): Promise<never> {
  const here = dirname(fileURLToPath(import.meta.url));
  const passed = mediaUsePassthroughArgs(process.argv);
  const flag = mediaUseVerbFlags(verb);
  const result = await withMediaAuthEnvironment((env) =>
    spawnSync(process.execPath, [resolveMediaUseEnginePath(here), ...flag, ...passed], {
      stdio: "inherit",
      env: mediaUseEngineEnv(env),
    }),
  );
  if (result.error) throw result.error;
  finishCommand(result.status ?? 1);
}

function subcommand(name: MediaUseVerb, invoke: InvokeMediaUse) {
  return defineCommand({
    meta: { name, description: `media-use ${name}` },
    args: MEDIA_USE_ARGS,
    run: () => invoke(name),
  });
}

export function createMediaUseCommand(invoke: InvokeMediaUse = invokeEngine) {
  const subCommands = {
    ...Object.fromEntries(MEDIA_USE_VERBS.map((name) => [name, () => subcommand(name, invoke)])),
    generate: () => import("./media-use/generate.js").then((m) => m.default),
    voices: () => import("./media-use/voices.js").then((m) => m.default),
    avatars: () => import("./media-use/avatars.js").then((m) => m.default),
  };
  return defineCommand({
    meta: { name: "media-use", description: "Resolve and operate on project media" },
    subCommands,
    run: ({ args }) => {
      if (!args._?.[0])
        console.log("Run `hyperframes media-use <resolve|generate|doctor|stats|...> --help`");
    },
  });
}

export default createMediaUseCommand();
