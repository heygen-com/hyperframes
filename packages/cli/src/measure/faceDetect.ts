import { greyMat, type Cv } from "./opencv.js";

export const FACE_STEP = 1.1;
const FACE_CASCADES = ["haarcascade_frontalface_alt2.xml", "haarcascade_profileface.xml"] as const;

export type FaceCascade = InstanceType<Cv["CascadeClassifier"]>;

export function loadFaceCascades(cv: Cv): FaceCascade[] {
  return FACE_CASCADES.map((name) => {
    const cascade = new cv.CascadeClassifier();
    cascade.load(name);
    return cascade;
  });
}

/** Runs every loaded Haar cascade on one grey frame and returns [x, y, w, h] frame shares. */
export function detectFaceBoxes(
  cv: Cv,
  cascades: readonly FaceCascade[],
  pixels: Uint8Array,
  w: number,
  h: number,
  min: number,
): number[][] {
  const gray = greyMat(cv, pixels, w, h);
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
