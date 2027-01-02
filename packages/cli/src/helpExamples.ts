/**
 * Where `--help` finds each command's examples.
 *
 * Every import below is a string literal, so the bundler sees it and the
 * examples ship in the published build; a template-string `import()` resolves
 * against files that only exist in `src/`, and the help silently lost every
 * example once bundled. Each loader imports only the command it names.
 *
 * Keys are the command path below `hyperframes`: `render` for a top-level
 * command, `cloud render` for a subcommand. A subcommand never borrows the
 * examples of the top-level command of the same name.
 */
import type { Example } from "./commands/_examples.js";

type ExamplesLoader = () => Promise<Example[]>;

export const EXAMPLE_LOADERS: Record<string, ExamplesLoader> = {
  add: () => import("./commands/add.js").then((m) => m.examples),
  audio: () => import("./commands/audio.js").then((m) => m.examples),
  auth: () => import("./commands/auth.js").then((m) => m.examples),
  auto: () => import("./commands/auto.js").then((m) => m.examples),
  "auto cutout": () => import("./commands/auto/cutout.js").then((m) => m.examples),
  "auto faults": () => import("./commands/auto/faults.js").then((m) => m.examples),
  "auto layout": () => import("./commands/auto/layout.js").then((m) => m.examples),
  "auto finish": () => import("./commands/auto/finish.js").then((m) => m.examples),
  "auto look": () => import("./commands/auto/look.js").then((m) => m.examples),
  "auto next": () => import("./commands/auto/next.js").then((m) => m.examples),
  "auto parts": () => import("./commands/auto/parts.js").then((m) => m.examples),
  "auto place": () => import("./commands/auto/place.js").then((m) => m.examples),
  "auto read": () => import("./commands/auto/read.js").then((m) => m.examples),
  "auto run": () => import("./commands/auto/run.js").then((m) => m.examples),
  billing: () => import("./commands/billing.js").then((m) => m.examples),
  beats: () => import("./commands/beats.js").then((m) => m.examples),
  benchmark: () => import("./commands/benchmark.js").then((m) => m.examples),
  browser: () => import("./commands/browser.js").then((m) => m.examples),
  capture: () => import("./commands/capture.js").then((m) => m.examples),
  catalog: () => import("./commands/catalog.js").then((m) => m.examples),
  "catch-up": () => import("./commands/catch-up.js").then((m) => m.examples),
  check: () => import("./commands/check.js").then((m) => m.examples),
  clean: () => import("./commands/clean.js").then((m) => m.examples),
  cloud: () => import("./commands/cloud.js").then((m) => m.examples),
  "cloud render": () => import("./commands/cloud/render.js").then((m) => m.examples),
  cloudrun: () => import("./commands/cloudrun.js").then((m) => m.examples),
  compare: () => import("./commands/compare.js").then((m) => m.examples),
  compositions: () => import("./commands/compositions.js").then((m) => m.examples),
  diff: () => import("./commands/diff.js").then((m) => m.examples),
  docs: () => import("./commands/docs.js").then((m) => m.examples),
  doctor: () => import("./commands/doctor.js").then((m) => m.examples),
  feedback: () => import("./commands/feedback.js").then((m) => m.examples),
  figma: () => import("./commands/figma.js").then((m) => m.examples),
  "grade-compare": () => import("./commands/grade-compare.js").then((m) => m.examples),
  history: () => import("./commands/history.js").then((m) => m.examples),
  info: () => import("./commands/info.js").then((m) => m.examples),
  init: () => import("./commands/init.js").then((m) => m.examples),
  inspect: () => import("./commands/inspect.js").then((m) => m.examples),
  keyframes: () => import("./commands/keyframes.js").then((m) => m.examples),
  lambda: () => import("./commands/lambda.js").then((m) => m.examples),
  layout: () => import("./commands/layout.js").then((m) => m.examples),
  lint: () => import("./commands/lint.js").then((m) => m.examples),
  measure: () => import("./commands/measure.js").then((m) => m.examples),
  "measure curve": () => import("./commands/measure/curve.js").then((m) => m.examples),
  "measure cuts": () => import("./commands/measure/cuts.js").then((m) => m.examples),
  "measure energy": () => import("./commands/measure/energy.js").then((m) => m.examples),
  "measure events": () => import("./commands/measure/events.js").then((m) => m.examples),
  "measure extract": () => import("./commands/measure/extract.js").then((m) => m.examples),
  "measure face": () => import("./commands/measure/face.js").then((m) => m.examples),
  "measure frames": () => import("./commands/measure/frames.js").then((m) => m.examples),
  "measure hands": () => import("./commands/measure/hands.js").then((m) => m.examples),
  "measure ink": () => import("./commands/measure/ink.js").then((m) => m.examples),
  "measure look": () => import("./commands/measure/look.js").then((m) => m.examples),
  "measure probe": () => import("./commands/measure/probe.js").then((m) => m.examples),
  "measure sync": () => import("./commands/measure/sync.js").then((m) => m.examples),
  "media-treatment": () => import("./commands/media-treatment.js").then((m) => m.examples),
  "media-use": () => import("./commands/media-use.js").then((m) => m.examples),
  "media-use avatars": () => import("./commands/media-use/avatars.js").then((m) => m.examples),
  "media-use generate": () => import("./commands/media-use/generate.js").then((m) => m.examples),
  "media-use voices": () => import("./commands/media-use/voices.js").then((m) => m.examples),
  memory: () => import("./commands/memory.js").then((m) => m.examples),
  models: () => import("./commands/models.js").then((m) => m.examples),
  narration: () => import("./commands/narration.js").then((m) => m.examples),
  "normalize-audio": () => import("./commands/normalize-audio.js").then((m) => m.examples),
  open: () => import("./commands/open.js").then((m) => m.examples),
  play: () => import("./commands/play.js").then((m) => m.examples),
  present: () => import("./commands/present.js").then((m) => m.examples),
  preview: () => import("./commands/preview.js").then((m) => m.examples),
  publish: () => import("./commands/publish.js").then((m) => m.examples),
  "remove-background": () => import("./commands/remove-background.js").then((m) => m.examples),
  render: () => import("./commands/render.js").then((m) => m.examples),
  reverse: () => import("./commands/reverse.js").then((m) => m.examples),
  "reverse start": () => import("./commands/reverse/start.js").then((m) => m.examples),
  share: () => import("./commands/share.js").then((m) => m.examples),
  skills: () => import("./commands/skills.js").then((m) => m.examples),
  snapshot: () => import("./commands/snapshot.js").then((m) => m.examples),
  templates: () => import("./commands/templates.js").then((m) => m.examples),
  telemetry: () => import("./commands/telemetry.js").then((m) => m.examples),
  timeline: () => import("./commands/timeline.js").then((m) => m.examples),
  transcribe: () => import("./commands/transcribe.js").then((m) => m.examples),
  tts: () => import("./commands/tts.js").then((m) => m.examples),
  update: () => import("./commands/update.js").then((m) => m.examples),
  upgrade: () => import("./commands/upgrade.js").then((m) => m.examples),
  usage: () => import("./commands/usage.js").then((m) => m.examples),
  validate: () => import("./commands/validate.js").then((m) => m.examples),
};

/** The key a command's examples are filed under, given its own name and its parent's. */
export function examplesKey(name: string, parentName: string | undefined): string {
  return !parentName || parentName === "hyperframes" ? name : `${parentName} ${name}`;
}

export async function loadExamples(
  name: string,
  parentName: string | undefined,
): Promise<Example[] | undefined> {
  const load = EXAMPLE_LOADERS[examplesKey(name, parentName)];
  return load ? await load() : undefined;
}
