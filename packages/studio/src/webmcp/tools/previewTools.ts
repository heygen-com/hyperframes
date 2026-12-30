import { buildFrameCaptureUrl } from "../../utils/frameCapture";
import { studioApiFetch } from "../../utils/studioApiFetch";
import { runToolBody, toolFailure, toolOk } from "../toolResult";
import type { ModelContextTool } from "../types";
import type { StudioAgentToolsDeps } from "../useStudioAgentTools";

type PreviewDeps = Pick<
  StudioAgentToolsDeps,
  "readPlayhead" | "getProjectId" | "getCompositionPath" | "getCurrentSelection"
>;
type Scope = "selection" | "frame";
type Box = { x: number; y: number; width: number; height: number };

// A tab can restrict its tools without changing the preference for other tabs.
function previewMode() {
  try {
    return window.sessionStorage.getItem("hf-preview-mcp");
  } catch {
    return null;
  }
}

function state(deps: PreviewDeps) {
  const path = deps.getCompositionPath();
  return {
    projectId: deps.getProjectId(),
    compositionPath: !path || path === "master" ? "index.html" : path,
    ...deps.readPlayhead(),
  };
}

function crop(bitmap: ImageBitmap, box: Box | undefined) {
  const { x, y, width, height } = box ?? { x: 0, y: 0, width: bitmap.width, height: bitmap.height };
  const left = Math.max(0, Math.floor(x));
  const top = Math.max(0, Math.floor(y));
  const w = Math.min(bitmap.width, Math.ceil(x + width)) - left;
  const h = Math.min(bitmap.height, Math.ceil(y + height)) - top;
  if (
    ![x, y, width, height].every(Number.isFinite) ||
    width <= 0 ||
    height <= 0 ||
    w <= 0 ||
    h <= 0
  ) {
    throw new Error("The selection is outside the frame or empty.");
  }
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas is unavailable.");
  context.drawImage(bitmap, left, top, w, h, 0, 0, w, h);
  const data = canvas.toDataURL("image/png").split(",")[1];
  if (!data) throw new Error("Could not encode the frame.");
  return { data, region: { x: left, y: top, width: w, height: h } };
}

async function capture(url: string, box: Box | undefined, signal: AbortSignal) {
  const response = await studioApiFetch(url, { signal, redirect: "error" });
  if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== "image/png") {
    throw new Error(`Studio could not render a PNG (HTTP ${response.status}).`);
  }
  const bitmap = await createImageBitmap(await response.blob());
  try {
    signal.throwIfAborted();
    return crop(bitmap, box);
  } finally {
    bitmap.close();
  }
}

function sampleTime(input: object, currentTime: number, duration: number) {
  if (!(duration > 0)) return null;
  const requested: unknown = "time" in input ? input.time : currentTime;
  if (
    Object.keys(input).some((key) => key !== "time") ||
    typeof requested !== "number" ||
    !Number.isFinite(requested) ||
    requested < 0 ||
    requested > duration
  ) {
    return null;
  }
  return Number(requested.toFixed(3));
}

// A render can finish after the user changes projects, clears the selection or revokes access.
function stillShared(
  deps: PreviewDeps,
  scope: Scope,
  projectId: string,
  compositionPath: string,
  selection: ReturnType<PreviewDeps["getCurrentSelection"]>,
) {
  const latest = state(deps);
  return (
    previewMode() === scope &&
    latest.projectId === projectId &&
    latest.compositionPath === compositionPath &&
    (scope === "frame" || deps.getCurrentSelection() === selection)
  );
}

async function sample(read: () => PreviewDeps, scope: Scope, input: object, signal: AbortSignal) {
  const deps = read();
  const { projectId, compositionPath, currentTime, duration } = state(deps);
  if (!projectId)
    return toolFailure("blocked", "Open a composition and wait for playback to load.");
  const time = sampleTime(input, currentTime, duration);
  if (time === null) {
    return toolFailure("invalid", "Supply only a time in seconds within the composition.");
  }
  const selection = scope === "selection" ? deps.getCurrentSelection() : null;
  if (scope === "selection" && !selection?.boundingBox)
    return toolFailure("blocked", "Select an element in Studio first.");
  const url = buildFrameCaptureUrl({ projectId, compositionPath, currentTime: time });
  const { data, region } = await capture(url, selection?.boundingBox, signal);
  if (!stillShared(read(), scope, projectId, compositionPath, selection)) {
    return toolFailure("blocked", "The preview or selection changed during capture.");
  }
  const metadata = { projectId, compositionPath, time, region };
  return toolOk({
    ...metadata,
    content: [
      { type: "text", text: JSON.stringify(metadata) },
      { type: "image", mimeType: "image/png", data },
    ],
  });
}

/** null preserves the usual Studio tools. An invalid opt-in must never enable editing. */
export function previewTools(
  read: () => PreviewDeps,
  lifetime: AbortSignal,
): ModelContextTool[] | null {
  const scope = previewMode();
  if (scope === null) return null;
  if (
    (scope !== "frame" && scope !== "selection") ||
    !["localhost", "127.0.0.1", "[::1]"].includes(location.hostname) ||
    !["http:", "https:"].includes(location.protocol)
  )
    return [];
  const annotations = { readOnlyHint: true, untrustedContentHint: true };
  return [
    {
      name: "preview_state",
      description:
        "Read the active Studio composition, playback status, duration and playhead in seconds.",
      annotations,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () =>
        lifetime.aborted || previewMode() !== scope
          ? toolFailure("blocked", "Preview access ended.")
          : toolOk({ ...state(read()), scope }),
    },
    {
      name: "preview_frame",
      description: `Render a PNG of the saved composition at the playhead or a given time without seeking. Capture scope: ${scope}. Returns timestamp and pixel bounds.`,
      annotations,
      inputSchema: {
        type: "object",
        properties: {
          time: {
            type: "number",
            minimum: 0,
            description: "Seconds. Defaults to the current playhead.",
          },
        },
        additionalProperties: false,
      },
      execute: (input, options) =>
        runToolBody("preview_frame", async () => {
          if (previewMode() !== scope) return toolFailure("blocked", "Preview access ended.");
          const signal = options?.signal ? AbortSignal.any([lifetime, options.signal]) : lifetime;
          signal.throwIfAborted();
          return sample(read, scope, input, signal);
        }),
    },
  ];
}
