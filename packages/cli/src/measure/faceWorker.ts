import { parentPort, type MessagePort } from "node:worker_threads";
import { detectFaceBoxes, loadFaceCascades, type FaceCascade } from "./faceDetect.js";
import { loadOpenCv, type Cv } from "./opencv.js";

interface DetectRequest {
  id: number;
  pixels: ArrayBuffer;
  w: number;
  h: number;
  min: number;
}

function handleFrame(
  port: MessagePort,
  cv: Cv,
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

async function startWorker(port: MessagePort): Promise<void> {
  // Files were verified on the main thread; abort immediately if missing so workers never stall on a download.
  const cv = await loadOpenCv(undefined, AbortSignal.abort(new Error("OpenCV files are missing")));
  const cascades = loadFaceCascades(cv);
  port.on("message", (req: DetectRequest) => handleFrame(port, cv, cascades, req));
  port.postMessage({ type: "ready" });
}

if (parentPort) {
  const port = parentPort;
  void startWorker(port).catch((err: unknown) => {
    port.postMessage({
      type: "error",
      error: err instanceof Error ? err.message : String(err),
    });
  });
}
