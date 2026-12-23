import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

export const FACE_STEP = 1.1;
export const FACE_CASCADES = [
  "haarcascade_frontalface_alt2.xml",
  "haarcascade_profileface.xml",
] as const;

export interface FaceCascade {
  load(path: string): boolean;
  detectMultiScale(
    gray: { delete(): void },
    out: {
      size(): number;
      get(i: number): { x: number; y: number; width: number; height: number };
      delete(): void;
    },
    scale: number,
    neighbours: number,
    flags: number,
    min: unknown,
  ): void;
  delete(): void;
}

export interface FaceCv {
  RectVector: new () => {
    size(): number;
    get(i: number): { x: number; y: number; width: number; height: number };
    delete(): void;
  };
  Size: new (w: number, h: number) => unknown;
  CascadeClassifier: new () => FaceCascade;
  matFromArray(
    rows: number,
    cols: number,
    type: number,
    data: ArrayLike<number>,
  ): { delete(): void };
  FS_createDataFile(
    parent: string,
    name: string,
    data: Uint8Array,
    read: boolean,
    write: boolean,
    own: boolean,
  ): void;
  CV_8UC1: number;
}

/** Loads opencv.js from a verified cache folder and mounts its cascade XML files in memory. */
export async function initOpenCvFromDir(
  dir: string,
  xmlFiles: readonly string[],
): Promise<unknown> {
  const mod: unknown = createRequire(import.meta.url)(join(dir, "opencv.js"));
  if (typeof mod !== "object" || mod === null) throw new Error("opencv.js did not load");
  // Wait on its init hook, never on the module: it is a thenable that does not settle under await.
  await new Promise<void>((resolve) => {
    if ("Mat" in mod) resolve();
    else Object.assign(mod, { onRuntimeInitialized: () => resolve() });
  });
  // Ready now; without its `then`, promises can carry it like any other object.
  Reflect.deleteProperty(mod, "then");
  const fs = mod as Pick<FaceCv, "FS_createDataFile">;
  if (typeof fs.FS_createDataFile === "function") {
    for (const name of xmlFiles) {
      fs.FS_createDataFile("/", name, readFileSync(join(dir, name)), true, false, false);
    }
  }
  return mod;
}

export function loadFaceCascades(
  cv: Pick<FaceCv, "CascadeClassifier">,
  names: readonly string[] = FACE_CASCADES,
): FaceCascade[] {
  return names.map((name) => {
    const cascade = new cv.CascadeClassifier();
    cascade.load(name);
    return cascade;
  });
}

/** Runs every loaded Haar cascade on one grey frame and returns [x, y, w, h] frame shares. */
export function detectFaceBoxes(
  cv: FaceCv,
  cascades: readonly FaceCascade[],
  pixels: Uint8Array,
  w: number,
  h: number,
  min: number,
): number[][] {
  const gray = cv.matFromArray(h, w, cv.CV_8UC1, pixels);
  const boxes: number[][] = [];
  try {
    for (const cascade of cascades) {
      const found = new cv.RectVector();
      cascade.detectMultiScale(gray, found, FACE_STEP, 5, 0, new cv.Size(min, min));
      for (let j = 0; j < found.size(); j++) {
        const r = found.get(j);
        boxes.push([r.x / w, r.y / h, r.width / w, r.height / h]);
      }
      found.delete();
    }
  } finally {
    gray.delete();
  }
  return boxes;
}
