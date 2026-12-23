import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import {
  detectFaceBoxes,
  initOpenCvFromDir,
  loadFaceCascades,
  type FaceCascade,
  type FaceCv,
} from "./faceDetect.js";

interface WorkerInit {
  opencvDir: string;
  cascades: readonly string[];
}

interface DetectRequest {
  id: number;
  pixels: ArrayBuffer;
  w: number;
  h: number;
  min: number;
}

function handleFrame(
  port: MessagePort,
  cv: FaceCv,
  cascades: readonly FaceCascade[],
  { id, pixels, w, h, min }: DetectRequest,
): void {
  try {
    const boxes = detectFaceBoxes(cv, cascades, new Uint8Array(pixels), w, h, min);
    port.postMessage({ type: "result", id, boxes });
  } catch (err) {
    port.postMessage({
      type: "error",
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function startWorker(port: MessagePort, init: WorkerInit): Promise<void> {
  const cv = (await initOpenCvFromDir(init.opencvDir, init.cascades)) as FaceCv;
  const cascades = loadFaceCascades(cv, init.cascades);
  port.on("message", (req: DetectRequest) => handleFrame(port, cv, cascades, req));
  port.postMessage({ type: "ready" });
}

if (parentPort) {
  const port = parentPort;
  void startWorker(port, workerData as WorkerInit).catch((err: unknown) => {
    port.postMessage({
      type: "error",
      error: err instanceof Error ? err.message : String(err),
    });
  });
}
