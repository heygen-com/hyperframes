import { statSync } from "node:fs";
import { dirname } from "node:path";
import { defineCommand } from "../utils/defineCommand.js";
import * as clack from "../ui/prompts.js";
import type { Example } from "./_examples.js";
import { terminalLines, terminalText } from "@hyperframes/core";
import { c } from "../ui/colors.js";
import { formatBytes } from "../ui/format.js";
import { failCommand, failUsage, setCommandExitCode } from "../utils/commandResult.js";
import { createRenderCancellationScope } from "../utils/renderCancellation.js";
import { PARAKEET_INSTALL_COMMAND, PARAKEET_MODEL_LABEL } from "../whisper/parakeet.js";
import type { ParakeetRunner } from "../whisper/parakeetRunner.js";
import { jsonFailure } from "../utils/jsonError.js";

export const examples: Example[] = [
  [
    "List every on-device model, the command that uses it, and whether it is downloaded",
    "hyperframes models list",
  ],
  ["The same list as JSON", "hyperframes models list --json"],
  ["Download the Parakeet speech model that transcribe uses", PARAKEET_INSTALL_COMMAND],
];

function fail(message: string, json: boolean, usage = false): never {
  if (json)
    console.log(JSON.stringify(jsonFailure(usage ? "usage_error" : "runtime_error", message)));
  else console.error(c.error(terminalLines(message)));
  if (usage) failUsage();
  failCommand();
}

/** A cancel is the user's choice, not a command failure: exit 130 without a cli_error. */
function reportCancel(json: boolean): void {
  const message = "Parakeet install cancelled; nothing partial was kept.";
  if (json) console.log(JSON.stringify(jsonFailure("cancelled", message)));
  else console.error(c.warn(message));
  setCommandExitCode(130);
}

function downloadProgress(spin: Spinner) {
  let lastPct = -1;
  return (done: number, total: number) => {
    const pct = Math.floor((done / total) * 100);
    if (pct <= lastPct) return;
    lastPct = pct;
    spin?.message(
      `Downloading Parakeet TDT 0.6B v3 — ${c.progress(pct + "%")} ${c.dim("(" + formatBytes(done) + " / " + formatBytes(total) + ")")}`,
    );
  };
}

type Sherpa = typeof import("../whisper/sherpa.js");
type Spinner = ReturnType<typeof clack.spinner> | null;

/** Installs missing pieces and carries the selected runtime provenance into the result. */
async function installMissing(sherpa: Sherpa, spin: Spinner, signal: AbortSignal) {
  const runtime = await sherpa.installSherpaRuntime({ signal });
  spin?.message("Verifying the Parakeet model...");
  const modelFetched = await sherpa.ensureParakeetModel({
    signal,
    onBytes: downloadProgress(spin),
  });
  return { changed: runtime.installed || modelFetched, runtimePath: runtime.runtimePath };
}

/** Cancellation can reach the child before the scope observes the signal. */
const wasCancelled = (err: unknown, signal: AbortSignal, sherpa: Sherpa) =>
  signal.aborted || err instanceof sherpa.DecodeCancelled;

async function installParakeet(json: boolean): Promise<void> {
  const sherpa = await import("../whisper/sherpa.js");
  const unsupported = sherpa.sherpaUnsupportedReason();
  if (unsupported) fail(unsupported, json);

  const spin = json ? null : clack.spinner({ output: process.stderr });
  // Ctrl-C must stop a 650 MB download, not just print "Canceled" over it.
  const cancellation = createRenderCancellationScope();
  spin?.start("Checking the sherpa-onnx runtime (installing it from npm if it does not load)...");
  try {
    const { changed, runtimePath } = await installMissing(sherpa, spin, cancellation.signal);
    spin?.stop(c.success(changed ? "Parakeet installed" : "Parakeet is already installed"));
    if (json) {
      const { SHERPA_RUNTIME_DIR: runtimeDir, PARAKEET_MODEL_DIR: modelDir } = sherpa;
      console.log(
        JSON.stringify({
          ok: true,
          model: PARAKEET_MODEL_LABEL,
          changed,
          runtimeDir,
          runtimePath,
          modelDir,
        }),
      );
    }
  } catch (err) {
    const cancelled = wasCancelled(err, cancellation.signal, sherpa);
    spin?.stop(
      cancelled ? c.warn("Parakeet install cancelled") : c.error("Parakeet install failed"),
    );
    if (cancelled) return reportCancel(json);
    fail(err instanceof Error ? err.message : String(err), json);
  } finally {
    cancellation.dispose();
  }
}

type ModelRow = {
  engine: "parakeet" | "whisper" | "kokoro" | "u2net" | "bge" | "mediapipe" | "opencv";
  model: string;
  /** The command that runs this model. */
  usedBy: string;
  installed: boolean;
  runner?: ParakeetRunner;
  path?: string;
  unsupported?: string;
};

/** A cached file and its pinned size. */
interface CachedFile {
  path: string;
  bytes: number;
}

/** Present at its pinned size: a cheap check that hashes nothing; the command that uses the model verifies it. */
const allCached = (files: readonly CachedFile[]): boolean =>
  files.every(({ path, bytes }) => statSync(path, { throwIfNoEntry: false })?.size === bytes);

function parakeetRow(
  runner: ParakeetRunner | null,
  unsupported: string | null,
  modelDir: string,
): ModelRow {
  const row: ModelRow = {
    engine: "parakeet",
    model: PARAKEET_MODEL_LABEL,
    usedBy: "transcribe",
    installed: !!runner,
  };
  if (runner) row.runner = runner;
  // parakeet-mlx keeps its model in its own cache; this is where models install puts ours.
  if (runner !== "parakeet-mlx") row.path = modelDir;
  if (!runner && unsupported) row.unsupported = unsupported;
  return row;
}

/** A model the command that needs it downloads on its first run, cached at its pinned files. */
function downloadedRow(
  engine: ModelRow["engine"],
  model: string,
  usedBy: string,
  files: readonly CachedFile[],
): ModelRow {
  const [first] = files;
  return {
    engine,
    model,
    usedBy,
    installed: allCached(files),
    ...(first && { path: dirname(first.path) }),
  };
}

function describeState(m: ModelRow): string {
  if (m.installed)
    return c.success(m.runner === "parakeet-mlx" ? "installed (parakeet-mlx)" : "installed");
  if (m.engine === "parakeet")
    return c.dim(m.unsupported ?? `not installed: ${PARAKEET_INSTALL_COMMAND}`);
  return c.dim(`not installed: downloads on the first ${m.usedBy}`);
}

async function listModels(json: boolean): Promise<void> {
  const [sherpa, { parakeetRunner }, { listWhisperModels }, tts, cutout, local, hands, opencv] =
    await Promise.all([
      import("../whisper/sherpa.js"),
      import("../whisper/parakeetRunner.js"),
      import("../whisper/manager.js"),
      import("../tts/manager.js"),
      import("../background-removal/manager.js"),
      import("../registry/localModel.js"),
      import("../measure/hands.js"),
      import("../measure/opencv.js"),
    ]);
  const unsupported = sherpa.sherpaUnsupportedReason();
  const models: ModelRow[] = [
    parakeetRow(parakeetRunner({ unsupported }), unsupported, sherpa.PARAKEET_MODEL_DIR),
    ...listWhisperModels().map(({ model, path }) => ({
      engine: "whisper" as const,
      model,
      usedBy: "transcribe",
      installed: true,
      path,
    })),
    downloadedRow("kokoro", tts.DEFAULT_MODEL, "tts", tts.ttsModelFiles()),
    downloadedRow("u2net", cutout.DEFAULT_MODEL, "remove-background", cutout.modelFiles()),
    downloadedRow(
      "bge",
      local.LOCAL_MODEL_ID,
      "catalog search",
      local.LOCAL_MODEL_ARTIFACTS.map((file) => ({ path: file.dest(), bytes: file.bytes })),
    ),
    downloadedRow("mediapipe", "hand-landmarker", "measure hands", hands.handModelFiles()),
    downloadedRow("opencv", "haar-face-cascades", "measure face", opencv.openCvFiles()),
  ];
  if (json) {
    console.log(JSON.stringify({ ok: true, models }));
    return;
  }
  for (const m of models) {
    const name = terminalText(m.model).padEnd(22);
    console.log(`${m.engine.padEnd(11)}${name}${m.usedBy.padEnd(19)}${describeState(m)}`);
  }
}

export default defineCommand({
  meta: {
    name: "models",
    description:
      "List on-device models and whether each is downloaded (models list, models install parakeet)",
  },
  args: {
    action: { type: "positional", description: "list or install", required: true },
    name: { type: "positional", description: "Model to install: parakeet", required: false },
    json: { type: "boolean", description: "Print one JSON result, no progress", default: false },
  },
  async run({ args }) {
    if (args.action === "list") return listModels(args.json);
    if (args.action !== "install" || args.name !== "parakeet") {
      fail(
        `Unknown: models ${[args.action, args.name].filter(Boolean).join(" ")}. Try: hyperframes models list, or ${PARAKEET_INSTALL_COMMAND}`,
        args.json,
        true,
      );
    }
    return installParakeet(args.json);
  },
});
