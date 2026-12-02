import { defineCommand } from "../utils/defineCommand.js";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { CliUsageError, finishCommand } from "../utils/commandResult.js";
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

// Every type `media-use resolve` takes: the engine registry's ten, plus a named recipe bundle.
export const MEDIA_USE_TYPES = [
  "bgm",
  "sfx",
  "image",
  "icon",
  "logo",
  "voice",
  "video",
  "brand",
  "grade",
  "lut",
  "recipe",
] as const;

// Every flag the engine (media-use/resolve.mjs) parses, so the CLI passes each one through.
const MEDIA_USE_ARGS = {
  type: {
    type: "string",
    alias: "t",
    description: `What to resolve: ${MEDIA_USE_TYPES.join(", ")}`,
  },
  intent: {
    type: "string",
    alias: "i",
    description: "What it should be, in plain words (voice: the words spoken; video: the script)",
  },
  entity: {
    type: "string",
    alias: "e",
    description: "The brand or thing it belongs to, for reuse; logo: the brand to find",
  },
  variant: {
    type: "string",
    description:
      "logo: the brand's other artwork, e.g. wordmark, mono, light, dark (default: the full-colour mark)",
  },
  project: { type: "string", alias: "p", description: "The project folder (default: here)" },
  adopt: {
    type: "boolean",
    description: "Record the files already under assets/ in the media manifest",
  },
  candidates: {
    type: "boolean",
    description: "List reusable assets of --type instead of resolving one; changes nothing",
  },
  "dry-run": { type: "boolean", description: "Same as --candidates" },
  doctor: { type: "boolean", description: "Check what media-use needs on this machine" },
  stats: { type: "boolean", description: "Print local usage stats; changes nothing" },
  days: { type: "string", description: "stats: count only the last N days" },
  reuse: {
    type: "string",
    description: "Bring in the global-library asset with this content sha, from candidates",
  },
  from: {
    type: "string",
    description: "Bring in this file or direct media URL instead of searching",
  },
  source: {
    type: "string",
    description:
      "With --from: how the file was made (generated, search, bundled); a file inside the project is then recorded where it is",
  },
  params: {
    type: "string",
    description:
      'grade, lut: build it from these parameters, as JSON, e.g. \'{"temperature":0.2,"contrast":0.1}\'',
  },
  for: {
    type: "string",
    description:
      "grade: a picture or clip to measure, adding a measured exposure and colour adjust",
  },
  analyze: {
    type: "boolean",
    description: "With --type grade --for: print the measured adjust and record nothing",
  },
  "local-only": { type: "boolean", description: "Offline: skip every network provider" },
  provider: {
    type: "string",
    description:
      "Skip the caches and use this provider only, e.g. heygen, kokoro, mflux, codex, ltx, openverse, bundled",
  },
  "avatar-id": {
    type: "string",
    description:
      "video: your HeyGen avatar look id, from `hyperframes media-use avatars` (HeyGen avatar video needs one)",
  },
  "voice-id": {
    type: "string",
    description: "voice, video: a HeyGen voice id or a language (default: English)",
  },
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

const VERB_DESCRIPTIONS: Record<MediaUseVerb, string> = {
  resolve:
    "Turn a media need into a project file: reuses, finds or makes the --type you name from --intent",
  doctor:
    "Check what media-use needs here: bundled sound effects, ffmpeg, ffprobe, Node, the heygen CLI for catalog search, and the optional local generators",
  stats: "Print local usage stats from the project and the global media library; changes nothing",
  adopt: "Record the files already under assets/ in the project's media manifest",
  candidates:
    "List reusable assets of --type from the project and the global library, without fetching; bring one in with `media-use reuse <sha>`",
  reuse: "Bring a global-library asset into this project by its content sha, from candidates",
  from: "Bring in your own file or direct media URL as a --type asset instead of searching",
  params: "Build a colour grade or LUT from explicit parameters given as JSON",
  analyze:
    "Measure a picture or clip's exposure and colour and print the grade adjust it suggests; records nothing",
};

// Verbs that take one value: as an argument (`media-use from <file>`) or as their flag (`--from=<file>`).
const VERB_VALUES: Partial<
  Record<MediaUseVerb, { flag: string; name: string; what: string; usage: string }>
> = {
  from: {
    flag: "from",
    name: "input",
    what: "the file or direct media URL to bring in",
    usage: "hyperframes media-use from <path-or-url> --type <type>",
  },
  params: {
    flag: "params",
    name: "values",
    what: "the parameters as JSON",
    usage: `hyperframes media-use params '{"temperature":0.2}' --type grade`,
  },
  reuse: {
    flag: "reuse",
    name: "sha",
    what: "the content sha from `media-use candidates`",
    usage: "hyperframes media-use reuse <sha> --type <type>",
  },
  analyze: {
    flag: "for",
    name: "media",
    what: "the picture or clip to measure",
    usage: "hyperframes media-use analyze <picture-or-clip>",
  },
};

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

// Flags whose value is the next word when not written as --flag=value.
const VALUE_FLAGS = new Set(
  Object.entries(MEDIA_USE_ARGS).flatMap(([name, def]) =>
    def.type === "string" ? [`--${name}`, ...("alias" in def ? [`-${def.alias}`] : [])] : [],
  ),
);

const isFlag = (token: string) =>
  token.startsWith("-") && token !== "-" && !/^-(\d+\.?\d*|\.\d+)$/.test(token);

const gave = (tokens: readonly string[], flag: string) =>
  tokens.some((token) => token === flag || token.startsWith(`${flag}=`));

/** Splits a verb's words into flags (with the value each takes) and loose arguments. */
function splitFlags(passed: readonly string[]): { kept: string[]; loose: string[] } {
  const kept: string[] = [];
  const loose: string[] = [];
  for (let i = 0; i < passed.length; i++) {
    const token = passed[i] ?? "";
    if (token === "--") {
      loose.push(...passed.slice(i + 1));
      break;
    }
    if (!isFlag(token)) {
      loose.push(token);
      continue;
    }
    kept.push(token);
    const next = passed[i + 1];
    if (VALUE_FLAGS.has(token) && next !== undefined) {
      kept.push(next);
      i++;
    }
  }
  return { kept, loose };
}

/** `from x.png` -> `--from=x.png`: a value verb's argument moved onto its flag, unless the flag was given. */
function valueFlag(verb: MediaUseVerb, kept: readonly string[], loose: string[]): string[] {
  const value = VERB_VALUES[verb];
  if (!value || gave(kept, `--${value.flag}`)) return [];
  const given = loose.shift();
  if (given === undefined)
    throw new CliUsageError(`media-use ${verb} needs ${value.what}`, {
      hint: `Usage: ${value.usage}`,
    });
  return [`--${value.flag}=${given}`];
}

/** The engine flags that name a verb: its mode flag, its value flag, and analyze's default type. */
function verbFlags(verb: MediaUseVerb, kept: readonly string[], loose: string[]): string[] {
  // resolve is the engine's default; from, params and reuse are named by their value flag.
  const flagless = verb === "resolve" || VERB_VALUES[verb]?.flag === verb;
  const analyzeType = verb === "analyze" && !gave(kept, "--type") && !gave(kept, "-t");
  return [
    ...(flagless ? [] : [`--${verb}`]),
    ...valueFlag(verb, kept, loose),
    ...(analyzeType ? ["--type=grade"] : []),
  ];
}

/**
 * The engine's argv for a verb: its mode flag, and the value a value verb was given as an
 * argument moved onto its flag (`from x.png` -> `--from=x.png`). The engine parses strictly,
 * so a stray argument is refused here with the usage rather than as a parser stack.
 */
export function mediaUseEngineArgs(verb: MediaUseVerb, passed: readonly string[]): string[] {
  const { kept, loose } = splitFlags(passed);
  const engine = verbFlags(verb, kept, loose);
  if (loose.length > 0) {
    const value = VERB_VALUES[verb];
    throw new CliUsageError(`media-use ${verb} does not take "${loose[0]}"`, {
      hint: value
        ? `It takes one argument, ${value.what}: ${value.usage}`
        : 'Pass values with their flags, e.g. --type sfx --intent "door slam".',
    });
  }
  return [...engine, ...kept];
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

/**
 * Runs the engine. Under --json its stdout and stderr pass through this process, so the CLI
 * sees the engine's JSON answer and adds no second failure document of its own; when the
 * engine fails having printed no JSON, the CLI's one envelope carries what it said on stderr.
 */
export function runMediaUseEngine(
  command: string,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  json: boolean,
): Promise<number> {
  if (!json) {
    const result = spawnSync(command, argv, { stdio: "inherit", env });
    if (result.error) return Promise.reject(result.error);
    return Promise.resolve(result.status ?? 1);
  }
  return new Promise((done, fail) => {
    const child = spawn(command, argv, { stdio: ["inherit", "pipe", "pipe"], env });
    child.stdout.on("data", (chunk: Buffer) => process.stdout.write(chunk));
    child.stderr.on("data", (chunk: Buffer) => process.stderr.write(chunk));
    child.on("error", fail);
    child.on("close", (code) => done(code ?? 1));
  });
}

async function invokeEngine(verb: MediaUseVerb): Promise<never> {
  const here = dirname(fileURLToPath(import.meta.url));
  const argv = mediaUseEngineArgs(verb, mediaUsePassthroughArgs(process.argv));
  const json = argv.includes("--json");
  const status = await withMediaAuthEnvironment((env) =>
    runMediaUseEngine(
      process.execPath,
      [resolveMediaUseEnginePath(here), ...argv],
      mediaUseEngineEnv(env),
      json,
    ),
  );
  finishCommand(status);
}

function subcommand(name: MediaUseVerb, invoke: InvokeMediaUse) {
  const value = VERB_VALUES[name];
  return defineCommand({
    meta: { name, description: VERB_DESCRIPTIONS[name] },
    args: value
      ? {
          ...MEDIA_USE_ARGS,
          [value.name]: {
            type: "positional",
            required: false,
            description: `${value.what[0]?.toUpperCase()}${value.what.slice(1)} (or --${value.flag})`,
          },
        }
      : MEDIA_USE_ARGS,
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
        console.log("Run `hyperframes media-use <resolve|generate|from|doctor|...> --help`");
    },
  });
}

export default createMediaUseCommand();
