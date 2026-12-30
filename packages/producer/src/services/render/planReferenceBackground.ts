import { join } from "node:path";
import {
  closeCaptureSession,
  createCaptureSession,
  readReferenceBackground,
  referenceBackgroundResult,
  type CaptureOptions,
  type CaptureSession,
  type EngineConfig,
  type ReferenceBackgroundResult,
} from "@hyperframes/engine";
import {
  closeFileServerSafely,
  createFileServer,
  type FileServerHandle,
  type FileServerOptions,
  VIRTUAL_TIME_SHIM,
} from "../fileServer.js";
import type { ProducerLogger } from "../../logger.js";
import type { CompositionMetadata } from "./shared.js";
import { probeVideoHold } from "./stages/probeStage.js";

interface PlanReferenceInput {
  projectDir: string;
  workDir: string;
  cfg: EngineConfig;
  options: CaptureOptions;
  compositionVideos: CompositionMetadata["videos"];
  html: string;
  log: ProducerLogger;
  signal?: AbortSignal;
  onMissingFile?: FileServerOptions["onMissingFile"];
  alsoRead?: (page: CaptureSession["page"]) => Promise<void>;
}

/** Optional evidence: no capture capabilities for a browser-free planner; local video sizes are probed to hold them. */
export async function readPlanReferenceBackground(
  input: PlanReferenceInput,
): Promise<ReferenceBackgroundResult> {
  let server: FileServerHandle | undefined;
  let session: CaptureSession | undefined;
  if (input.signal?.aborted) return referenceBackgroundResult(undefined);
  try {
    server = await createFileServer({
      projectDir: input.projectDir,
      compiledDir: join(input.workDir, "compiled"),
      port: 0,
      preHeadScripts: [VIRTUAL_TIME_SHIM],
      fps: input.options.fps,
      captureOverrides: input.cfg.captureOverrides,
      fileNamesInErrors: input.cfg.fileNamesInErrors,
      onMissingFile: input.onMissingFile,
    });
    const videoHold = input.signal
      ? await probeVideoHold(
          input.compositionVideos,
          input.html,
          input.projectDir,
          join(input.workDir, "compiled"),
          input.signal,
        )
      : await probeVideoHold(
          input.compositionVideos,
          input.html,
          input.projectDir,
          join(input.workDir, "compiled"),
        );
    if (input.signal?.aborted) return referenceBackgroundResult(undefined);
    session = await createCaptureSession(
      server.url,
      join(input.workDir, "reference"),
      {
        ...input.options,
        ...videoHold,
        requiresWebGpu: false,
      },
      null,
      {
        ...input.cfg,
        forceScreenshot: true,
        useDrawElement: false,
        enablePageSideCompositing: false,
      },
    );
    const page = session.page;
    await page.goto(`${server.url}/index.html`, {
      waitUntil: "domcontentloaded",
      timeout: input.cfg.pageNavigationTimeout,
    });
    await page.evaluate("window.__hfFlushSync?.()");
    await page.waitForFunction(
      '!!(window.__hf && typeof window.__hf.seek === "function" && window.__hf.duration > 0)',
      { timeout: input.cfg.playerReadyTimeout, polling: 100 },
    );
    await input.alsoRead?.(page).catch((error: unknown) => {
      input.log.warn("Plan page read failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return referenceBackgroundResult(await readReferenceBackground(page));
  } catch (error) {
    input.log.debug("Reference background unavailable", {
      error: error instanceof Error ? error.message : String(error),
    });
    return referenceBackgroundResult(undefined);
  } finally {
    if (session) await closeCaptureSession(session).catch(() => undefined);
    if (server) closeFileServerSafely(server, "reference background", input.log);
  }
}
