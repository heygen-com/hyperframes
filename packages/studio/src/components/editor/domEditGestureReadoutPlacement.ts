import type { GestureReadoutState } from "./domEditGestureReadoutState";
import type { OverlayRect } from "./domEditOverlayGeometry";

const GAP_PX = 8;
const EDGE_PX = 4;
const SNAP_TOOLBAR_BAND_PX = 36;
const SNAP_TOOLBAR_WIDTH_PX = 180;
const CHIP_HEIGHT_PX = 32;
const CHAR_PX = 8;
const CHIP_PADDING_PX = 36;

interface Box {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  toolbarBottom: number;
  toolbarLeft: number;
}

export interface ChipPlacement {
  right: number;
  top: number;
}

function visibleBox(readout: GestureReadoutState): Box {
  const bounds = readout.basis.overlayRect;
  const stage = readout.basis.iframeRect;
  const stageLeft = stage.left - bounds.left;
  const stageTop = stage.top - bounds.top;
  const minY = Math.max(0, -bounds.top, stageTop) + EDGE_PX;
  const maxX =
    Math.min(bounds.width, readout.viewportWidth - bounds.left, stageLeft + stage.width) - EDGE_PX;
  return {
    minX: Math.max(0, -bounds.left, stageLeft) + EDGE_PX,
    minY,
    toolbarBottom: minY + SNAP_TOOLBAR_BAND_PX,
    toolbarLeft: maxX - SNAP_TOOLBAR_WIDTH_PX,
    maxX,
    maxY:
      Math.min(bounds.height, readout.viewportHeight - bounds.top, stageTop + stage.height) -
      EDGE_PX,
  };
}

function clearOfToolbar(box: Box, right: number, top: number): boolean {
  return right <= box.toolbarLeft || top >= box.toolbarBottom;
}

function paintedBox(rect: OverlayRect): OverlayRect {
  const radians = ((rect.angle ?? 0) * Math.PI) / 180;
  const cos = Math.abs(Math.cos(radians));
  const sin = Math.abs(Math.sin(radians));
  const width = rect.width * cos + rect.height * sin;
  const height = rect.width * sin + rect.height * cos;
  return {
    ...rect,
    left: rect.left + (rect.width - width) / 2,
    top: rect.top + (rect.height - height) / 2,
    width,
    height,
  };
}

export function placeChip(readout: GestureReadoutState, text: string): ChipPlacement {
  const box = visibleBox(readout);
  const width = text.length * CHAR_PX + CHIP_PADDING_PX;
  const rect = paintedBox(readout.rect);
  const right = Math.max(box.minX + width, Math.min(rect.left + rect.width, box.maxX));
  const floor = clearOfToolbar(box, right, box.minY) ? box.minY : box.toolbarBottom;
  const below = rect.top + rect.height + GAP_PX;
  const above = rect.top - GAP_PX - CHIP_HEIGHT_PX;
  const top = below + CHIP_HEIGHT_PX <= box.maxY || above < floor ? below : above;
  return { right, top: Math.min(box.maxY - CHIP_HEIGHT_PX, Math.max(floor, top)) };
}
