/**
 * Custom help renderer for the hyperframes CLI.
 *
 * Root-level: grouped command categories + examples.
 * Subcommands: citty's standard USAGE/ARGUMENTS/OPTIONS + appended examples.
 */
import { renderUsage } from "citty";
import type { ArgsDef, CommandDef } from "citty";
import { stripVTControlCharacters } from "node:util";
import { c, isColorSupported } from "./ui/colors.js";
import { VERSION } from "./version.js";
import { loadExamples } from "./helpExamples.js";

// ── Root-level command groups
// Every registered command is listed here unless it is in HIDDEN_COMMANDS
// (help.test.ts holds the two lists against cli.ts). ──────────────────────────────────────────────
interface Group {
  title: string;
  commands: [name: string, description: string][];
}

/** Registered but not for people: skills call `events` to report their own usage. */
export const HIDDEN_COMMANDS: readonly string[] = ["events"];

export const GROUPS: Group[] = [
  {
    title: "Getting Started",
    commands: [
      ["init", "Scaffold a new composition project"],
      ["add", "Install a block or component from the registry"],
      ["capture", "Capture a website for video production"],
      ["catalog", "Browse and install blocks and components"],
      ["preview", "Start the studio for previewing compositions"],
      ["play", "Play a composition in a lightweight browser player"],
      ["present", "Open a slideshow deck in presenter mode (with audience sync)"],
      ["share", "Share a rendered video for review"],
      ["publish", "Deprecated for new projects. Use share for new video reviews."],
      ["render", "Render a composition to MP4 or WebM"],
      ["open", "Open a project in the HyperFrames desktop app"],
      ["catch-up", "See what was done in the desktop app since you last looked"],
    ],
  },
  {
    title: "Project",
    commands: [
      ["lint", "Validate a composition for common mistakes"],
      ["check", "Run lint, runtime validation, and layout inspection as one gate"],
      ["validate", "Deprecated, use check. Runtime-validate a composition in headless Chrome"],
      ["beats", "Detect beats in the music track and write beats/<audio>.json"],
      ["audio", "Measure where sounds land: onsets, hits, loudness, silence, in film time"],
      ["inspect", "Deprecated, use check. Inspect rendered visual layout across the timeline"],
      ["layout", "Deprecated, use check. Same as inspect"],
      ["keyframes", "Inspect keyframes and render onion-shot diagnostics"],
      ["snapshot", "Capture key frames of a project or one HTML page as PNG screenshots"],
      [
        "media-treatment",
        "Discover, apply, or clear deterministic media treatments on media elements",
      ],
      [
        "normalize-audio",
        "Match one authored audio clip's loudness to another using integrated LUFS",
      ],
      [
        "grade-compare",
        "Render candidate color grades onto a reference frame as one labeled comparison PNG",
      ],
      ["compare", "Render composition variants into one labeled comparison sheet"],
      ["diff", "Score a render or a project against the original video, frame by frame"],
      [
        "measure",
        "Measure a video file: clock, cuts, events, frames, motion, crops, boxes, eases, look",
      ],
      ["reverse", "Open a reverse-any-video run: note it with HeyGen, then probe the video"],
      ["templates", "List style templates, or pull one into this project (HyperFrames Pro)"],
      ["info", "Print project metadata"],
      ["compositions", "List all compositions in a project"],
      ["timeline", "Print the project's tracks and clips"],
      ["history", "List, undo and restore the project's recorded changes"],
      ["docs", "View inline documentation in the terminal"],
    ],
  },
  {
    title: "Tooling",
    commands: [
      [
        "benchmark",
        "Render with preset fps/quality/worker configs and compare speed and file size",
      ],
      ["browser", "Manage the Chrome browser used for rendering"],
      ["doctor", "Check system dependencies and environment"],
      ["clean", "Find and remove what HyperFrames left on disk"],
      ["upgrade", "Check for updates and show upgrade instructions"],
      ["update", "Check the CLI and the skills for updates in one call, and install them"],
    ],
  },
  {
    title: "Deploy",
    commands: [
      ["cloud", "Render compositions on HeyGen's cloud (no local Chrome/ffmpeg)"],
      ["lambda", "Deploy and drive distributed renders on AWS Lambda"],
      ["cloudrun", "Deploy and drive distributed renders on Google Cloud Run"],
    ],
  },
  {
    title: "AI & Integrations",
    commands: [
      ["skills", "Install, check, and update HyperFrames skills for AI coding tools"],
      ["auto", "Effects and captions across a talking-head clip, chosen for what is said"],
      [
        "media-use",
        "Get or make media for a video: music, SFX, images, voiceover, avatars, grades",
      ],
      ["figma", "Import Figma assets, tokens, and components (REST, needs FIGMA_TOKEN)"],
      [
        "transcribe",
        "Transcribe audio/video to word-level timestamps, or import an existing transcript",
      ],
      [
        "models",
        "List on-device models and whether each is downloaded (models list, models install parakeet)",
      ],
      ["tts", "Generate speech audio from text using a local AI model (Kokoro-82M)"],
      ["narration", "Keep each voice-over line, its audio clip and its captions in step"],
      ["remove-background", "Remove background from a video or image to produce transparent media"],
    ],
  },
  {
    title: "Account",
    commands: [
      ["auth", "Sign in to HeyGen and manage credentials"],
      ["billing", "Show your plan and where to manage or cancel it, or buy a plan or credits"],
      ["usage", "Read the remaining subscription usage of your AI coding harness"],
    ],
  },
  {
    title: "Settings",
    commands: [
      ["feedback", "Submit feedback about your experience"],
      ["telemetry", "Manage usage telemetry"],
      ["memory", "Remember your preferences for agents across every project on this machine"],
    ],
  },
];

// ── Root-level examples ────────────────────────────────────────────────────
import type { Example } from "./commands/_examples.js";

const ROOT_EXAMPLES: Example[] = [
  ["Create a new project", "hyperframes init my-video"],
  ["Start the live preview studio", "hyperframes preview"],
  ["Share a video for review", "hyperframes share"],
  ["Render to MP4", "hyperframes render -o out.mp4"],
  ["Transparent WebM overlay", "hyperframes render --format webm -o out.webm"],
  ["Validate your composition", "hyperframes lint"],
  ["Run the full gate (lint, runtime, layout)", "hyperframes check"],
  ["Check system dependencies", "hyperframes doctor"],
];

// ── Render root help ───────────────────────────────────────────────────────
function renderRootHelp(): string {
  const NAME_COL = 19;
  const CMD_COL = 46;
  const lines: string[] = [];

  lines.push(
    `${c.bold("hyperframes")} ${c.dim(`v${VERSION}`)} — Create and render HTML video compositions`,
  );
  lines.push("");
  lines.push(`${c.bold("Usage:")}  hyperframes ${c.cyan("<command>")} [options]`);
  lines.push("");

  for (const group of GROUPS) {
    lines.push(c.bold(`${group.title}:`));
    for (const [name, desc] of group.commands) {
      lines.push(`  ${c.cyan(name.padEnd(NAME_COL))}${desc}`);
    }
    lines.push("");
  }

  lines.push(c.bold("Examples:"));
  for (const [comment, command] of ROOT_EXAMPLES) {
    lines.push(`  ${c.dim("$")} ${command.padEnd(CMD_COL)} ${c.dim(comment)}`);
  }
  lines.push("");

  lines.push(
    `Run ${c.cyan("hyperframes help <command>")} (or ${c.cyan("<command> --help")}) for more information about a command.`,
  );

  return lines.join("\n");
}

// ── Format examples section (comment + command style) ────────────────────────────────
function formatExamples(examples: Example[]): string {
  const lines: string[] = [];
  lines.push(c.bold("Examples:"));
  for (const [comment, command] of examples) {
    lines.push(`  ${c.gray(`# ${comment}`)}`);
    lines.push(`  ${command}`);
    lines.push("");
  }
  return lines.join("\n");
}

// ── Main showUsage override ────────────────────────────────────────────────
// fallow-ignore-next-line complexity
export async function showUsage(
  cmd: CommandDef,
  parent?: CommandDef,
  print: (text: string) => void = console.log,
): Promise<void> {
  if (!parent) {
    print(renderRootHelp() + "\n");
    return;
  }

  const meta = await (typeof cmd.meta === "function" ? cmd.meta() : cmd.meta);
  const args = await (typeof cmd.args === "function" ? cmd.args() : cmd.args);
  const usage = await renderUsage({ ...cmd, args: args && aliasesAsTyped(args) }, parent);
  print((isColorSupported ? usage : stripVTControlCharacters(usage)) + "\n");

  const name = meta?.name;
  if (name) {
    const parentMeta = await (typeof parent.meta === "function" ? parent.meta() : parent.meta);
    const examples = await loadExamples(name, parentMeta?.name);
    if (examples?.length) {
      print(formatExamples(examples) + "\n");
    }
  }
}

// ── Aliases as they are typed ──────────────────────────────────────────────
// citty prints every alias with one dash, but its parser reads only a
// one-letter alias that way: `-from` is refused, `--from` works. A longer
// alias is handed to citty already carrying one dash, so it prints as
// `--from`. A flag citty also prints as `--no-<alias>` drops its longer
// aliases from the help rather than print `--no--from`.
export function aliasesAsTyped(args: ArgsDef): ArgsDef {
  const out: ArgsDef = {};
  for (const [name, arg] of Object.entries(args)) {
    if (!("alias" in arg) || arg.alias === undefined) {
      out[name] = arg;
      continue;
    }
    const negatable =
      arg.type === "boolean" && (arg.default === true || arg.negativeDescription !== undefined);
    const aliases: string[] = Array.isArray(arg.alias) ? arg.alias : [arg.alias];
    const alias = aliases.flatMap((a) => (a.length === 1 ? [a] : negatable ? [] : [`-${a}`]));
    out[name] = { ...arg, alias };
  }
  return out;
}
