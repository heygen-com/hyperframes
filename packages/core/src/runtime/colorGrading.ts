import { createStillImageTracker, type StillImageTracker } from "./imageStillness";
import { wallClearTimeout, wallSetTimeout } from "./wallClock";
import { registerSeekCompletion } from "./adapters/seek-dispatch";
import { PREVIEW_SEEK_HOLD_ATTR } from "../studioPreviewMark";
import type {
  RuntimeColorGradingApi,
  RuntimeColorGradingPreviewBatch,
  RuntimeColorGradingPreviewCandidate,
  RuntimeColorGradingStatus,
} from "./colorGradingApi";
import {
  HF_COLOR_GRADING_ADJUST_KEYS,
  HF_COLOR_GRADING_ANIMATABLE_PROPERTIES,
  HF_COLOR_GRADING_ATTR,
  HF_COLOR_GRADING_CANVAS_ID_PREFIX,
  HF_COLOR_GRADING_DETAIL_KEYS,
  HF_COLOR_GRADING_EFFECT_KEYS,
  HF_COLOR_GRADING_SOURCE_TAGS,
  hasHfColorGradingHueCurveValues,
  hasHfColorGradingRgbCurveValues,
  hasHfColorGradingSecondaryValues,
  isHfColorGradingActive,
  normalizeHfColorGrading,
  normalizeHfColorGradingWithVariables,
  type HfColorGradingAdjustKey,
  type HfColorGradingAnimatablePath,
  type HfColorGradingDetailKey,
  type HfColorGradingEffectKey,
  type HfColorGradingTarget,
  type NormalizedHfColorGradingCurves,
  type NormalizedHfColorGradingHueCurves,
  type NormalizedHfColorGradingSecondary,
  type NormalizedHfColorGradingWheels,
  type ResolvedHfColorGrading,
  COLOR_GRADING_SOURCE_HIDDEN_ATTR,
  COLOR_GRADING_AUTHORED_OPACITY_ATTR,
} from "../colorGrading";
import { effectiveColorGrading, HF_COLOR_GROUP_ATTR, HF_COLOR_GROUP_TAG } from "../colorGroups";
import {
  compileHfColorCurve,
  compileHfHueCurve,
  HF_COLOR_CURVE_LUT_SIZE,
  type HfHueCurvePoint,
} from "../colorGradingCurves";
import {
  DEFAULT_MAX_CUBE_LUT_SIZE,
  fitCubeLutToTexture,
  packCubeLutToRgba8,
  parseCubeLut,
  unitFloatToByte,
  type CubeLut3D,
  type CubeLutVec3,
} from "../colorLuts";
import {
  copyMediaVisualStyles,
  MEDIA_VISUAL_STYLE_PROPERTIES,
} from "../inline-scripts/parityContract";
import { readVariablesForElement } from "./variableScope";
import { isWebKit, mediaElementTime, playInPage, browserReadyState } from "./mediaClock";
import { swallow } from "./diagnostics";
import { createRecordFilter } from "./mutationRecords";
import { findInjectedRenderFrame } from "./renderFrameSibling";
import { getPausedVideoFrame } from "./pausedVideoFrames";
import { frameCallbacksHiddenFromPage } from "./pausedVideoCallbacks";
import {
  isCanvasElement,
  isElementNode,
  isHtmlElement,
  isImageElement,
  isVideoElement,
} from "./domRealm";

type ColorGradingMediaElement = HTMLVideoElement | HTMLImageElement | HTMLCanvasElement;

type EntrySource = "attribute" | "live";

interface VideoFrameCallbackMetadata {
  mediaTime: number;
  presentedFrames: number;
  expectedDisplayTime: number;
  width: number;
  height: number;
}

type VideoFrameCallback = (now: number, metadata: VideoFrameCallbackMetadata) => void;

interface VideoFrameCallbackHost {
  requestVideoFrameCallback?: (callback: VideoFrameCallback) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
}

type FloatUniformBinding<K extends string> = readonly [key: K, location: WebGLUniformLocation];

interface ProgramInfo {
  texture: WebGLTexture;
  lutTexture: WebGLTexture;
  advancedTexture: WebGLTexture;
  advancedSignature: string | null;
  quad: WebGLBuffer;
  shaders: Map<string, MainShader>;
  failedStageDefines: Set<string>;
}

interface MainShader {
  program: WebGLProgram;
  position: number;
  source: WebGLUniformLocation | null;
  blurSource: WebGLUniformLocation | null;
  bloomSource: WebGLUniformLocation | null;
  kuwaharaSource: WebGLUniformLocation | null;
  lut: WebGLUniformLocation | null;
  advanced: WebGLUniformLocation | null;
  resolution: WebGLUniformLocation | null;
  uvScale: WebGLUniformLocation | null;
  uvOffset: WebGLUniformLocation | null;
  blurReady: WebGLUniformLocation | null;
  bloomReady: WebGLUniformLocation | null;
  kuwaharaReady: WebGLUniformLocation | null;
  lutEnabled: WebGLUniformLocation | null;
  lutSize: WebGLUniformLocation | null;
  lutTextureSize: WebGLUniformLocation | null;
  lutDomainMin: WebGLUniformLocation | null;
  lutDomainMax: WebGLUniformLocation | null;
  lutIntensity: WebGLUniformLocation | null;
  shadowWheel: WebGLUniformLocation | null;
  midtoneWheel: WebGLUniformLocation | null;
  highlightWheel: WebGLUniformLocation | null;
  rgbCurvesEnabled: WebGLUniformLocation | null;
  hueCurvesEnabled: WebGLUniformLocation | null;
  secondaryCount: WebGLUniformLocation | null;
  adjustUniforms: readonly FloatUniformBinding<HfColorGradingAdjustKey>[];
  detailUniforms: readonly FloatUniformBinding<HfColorGradingDetailKey>[];
  effectUniforms: readonly FloatUniformBinding<HfColorGradingEffectKey>[];
  grainSeed: WebGLUniformLocation | null;
  effectTime: WebGLUniformLocation | null;
  paletteSize: WebGLUniformLocation | null;
  palette0: WebGLUniformLocation | null;
  palette1: WebGLUniformLocation | null;
  palette2: WebGLUniformLocation | null;
  palette3: WebGLUniformLocation | null;
  palette4: WebGLUniformLocation | null;
  palette5: WebGLUniformLocation | null;
  intensity: WebGLUniformLocation | null;
  compareEnabled: WebGLUniformLocation | null;
  comparePosition: WebGLUniformLocation | null;
  compareSoftness: WebGLUniformLocation | null;
  compareLineWidth: WebGLUniformLocation | null;
}

interface BlurProgramInfo {
  program: WebGLProgram;
  quad: WebGLBuffer;
  position: number;
  source: WebGLUniformLocation | null;
  resolution: WebGLUniformLocation | null;
  direction: WebGLUniformLocation | null;
  radius: WebGLUniformLocation | null;
  threshold: WebGLUniformLocation | null;
}

interface RenderTarget {
  texture: WebGLTexture;
  framebuffer: WebGLFramebuffer;
  type: number;
  width: number;
  height: number;
}

interface EffectTargets {
  blurProgram: BlurProgramInfo | null;
  bloomThresholdProgram: BlurProgramInfo | null;
  bloomBlurProgram: BlurProgramInfo | null;
  scratch: RenderTarget;
  blur: RenderTarget;
  bloom: RenderTarget | null;
}

interface KuwaharaHorizontalProgramInfo {
  program: WebGLProgram;
  quad: WebGLBuffer;
  position: number;
  source: WebGLUniformLocation | null;
  blurSource: WebGLUniformLocation | null;
  texel: WebGLUniformLocation | null;
  uvScale: WebGLUniformLocation | null;
  uvOffset: WebGLUniformLocation | null;
  blurReady: WebGLUniformLocation | null;
  blur: WebGLUniformLocation | null;
  radius: WebGLUniformLocation | null;
}

interface KuwaharaResolveProgramInfo {
  program: WebGLProgram;
  quad: WebGLBuffer;
  position: number;
  moments: WebGLUniformLocation | null;
  texel: WebGLUniformLocation | null;
  radius: WebGLUniformLocation | null;
  sharpness: WebGLUniformLocation | null;
  saturation: WebGLUniformLocation | null;
}

interface KuwaharaTargets {
  horizontalProgram: KuwaharaHorizontalProgramInfo;
  resolveProgram: KuwaharaResolveProgramInfo;
  moments: RenderTarget;
  output: RenderTarget;
}

interface RuntimeColorGradingCompareState {
  enabled: boolean;
  position: number;
  softness: number;
  lineWidth: number;
}

interface EffectRenderState {
  gl: WebGLRenderingContext;
  program: ProgramInfo;
  effectTargets: EffectTargets | null;
  kuwaharaTargets: KuwaharaTargets | null;
  effectError: string | null;
}

const CONTEXT_RESTORE_GRACE_MS = 3000;

interface ColorGradingRenderer extends EffectRenderState {
  canvas: HTMLCanvasElement;
  glCanvas: HTMLCanvasElement;
}

interface LastColorGradingRender {
  pixels: HTMLImageElement;
  key: string;
}

interface ColorGradingEntry extends ColorGradingRenderer {
  element: ColorGradingMediaElement;
  grading: ResolvedHfColorGrading;
  compare: RuntimeColorGradingCompareState;
  lut: RuntimeLutTexture | null;
  lutLoadingSrc: string | null;
  lutError: string | null;
  drawError: string | null;
  lastRender: LastColorGradingRender | null;
  stillImages: StillImageTracker;
  source: EntrySource;
  animationFrame: number | null;
  videoFrameHandle: number | null;
  resizeObserver: ResizeObserver | null;
  cleanup: Array<() => void>;
  touchedParent: HTMLElement | null;
  parentInlinePosition: string | null;
  sourceHidden: boolean;
  hiddenFrame: HTMLElement | null;
  sourceOpacityForCanvas: string;
  sourceVisibleForCanvas: boolean;
  hasDrawn: boolean;
  seeksAwaitingDraw: Array<() => void>;
  contextLost: boolean;
  grainSeed: number;
  destroyed: boolean;
}

interface ColorGradingPreviewRenderer extends ColorGradingRenderer {
  lut: RuntimeLutTexture | null;
}

type WindowWithColorGrading = Window & {
  __player?: {
    getTime?: () => number;
  };
  __hf?: {
    colorGrading?: RuntimeColorGradingApi;
  };
  __hyperframes?: {
    getVariables?: () => Partial<Record<string, unknown>>;
  };
  __hfVariables?: Record<string, unknown>;
  __hfVariablesByComp?: Record<string, Record<string, unknown>>;
};

interface RuntimeLutTexture {
  src: string;
  size: number;
  domainMin: CubeLutVec3;
  domainMax: CubeLutVec3;
  textureWidth: number;
  textureHeight: number;
}

type LutCacheEntry =
  | { state: "pending"; promise: Promise<CubeLut3D> }
  | { state: "ready"; lut: CubeLut3D }
  | { state: "error"; message: string };

const LUT_CACHE = new Map<string, LutCacheEntry>();

export function resetColorGradingLutCacheForTests(): void {
  LUT_CACHE.clear();
}
const COLOR_GRADING_CANVAS_ATTR = "data-hf-color-grading-canvas";
const COLOR_GRADING_CANVAS_CLASS = "__hf_color_grading_canvas__";
const MAX_GRADING_CANVAS_PIXELS = 1 << 24;
const MAX_GRADING_CANVAS_SIDE = 8192;

/** Captures authored media opacity before animation or grading can mutate it. */
export function installAuthoredOpacityCapture(): void {
  if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
  const root = document.documentElement;
  if (!root) return;
  const stamp = (el: Element): void => {
    if (!isHtmlElement(el)) return;
    if (el.hasAttribute(COLOR_GRADING_AUTHORED_OPACITY_ATTR)) return;
    el.setAttribute(COLOR_GRADING_AUTHORED_OPACITY_ATTR, el.style.opacity);
  };
  const scan = (node: Node): void => {
    if (!isElementNode(node)) return;
    if (node.matches("video, img")) stamp(node);
    for (const el of node.querySelectorAll("video, img")) stamp(el);
  };
  scan(root);
  new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) scan(node);
    }
  }).observe(root, {
    childList: true,
    subtree: true,
  });
}

// Map insertion order gives us simple FIFO eviction for authoring sessions that cycle LUTs.
const MAX_LUT_CACHE_ENTRIES = 16;
const MAX_IDLE_COLOR_GRADING_RENDERERS = 4;
const DEFAULT_COMPARE: RuntimeColorGradingCompareState = {
  enabled: false,
  position: 0.5,
  softness: 0,
  lineWidth: 2,
};
const DEFAULT_EFFECT_PALETTE = ["#000000", "#ffffff"] as const;
const DEFAULT_ART_PALETTE = ["#1a1a1a", "#f5f5dc"] as const;
const ADVANCED_TEXTURE_HEIGHT = 3;
const ADVANCED_CONFIG_ROW = ADVANCED_TEXTURE_HEIGHT - 1;
const ADVANCED_SECONDARY_TEXELS = 5;
const ADVANCED_TEXTURE_WIDTH_GLSL = `${HF_COLOR_CURVE_LUT_SIZE}.0`;
const ADVANCED_TEXTURE_MAX_X_GLSL = `${HF_COLOR_CURVE_LUT_SIZE - 1}.0`;
const ADVANCED_TEXTURE_HEIGHT_GLSL = `${ADVANCED_TEXTURE_HEIGHT}.0`;
const ADVANCED_CONFIG_Y_GLSL = `${(ADVANCED_CONFIG_ROW + 0.5) / ADVANCED_TEXTURE_HEIGHT}`;

// The member's own grade, else its grade group's — normalized in the member's variable scope.
function readColorGradingAttribute(element: Element): ResolvedHfColorGrading | null {
  const raw = effectiveColorGrading(element, element.ownerDocument);
  if (raw == null) return null;
  return normalizeHfColorGradingWithVariables(raw, readVariablesForElement(element));
}

const VERTEX_SHADER = [
  "attribute vec2 a_pos;",
  "varying vec2 v_uv;",
  "void main(){",
  "  v_uv = a_pos * 0.5 + 0.5;",
  "  gl_Position = vec4(a_pos, 0.0, 1.0);",
  "}",
].join("\n");

const FRAGMENT_SHADER = [
  "#ifdef GL_FRAGMENT_PRECISION_HIGH",
  "precision highp float;",
  "#else",
  "precision mediump float;",
  "#endif",
  "varying vec2 v_uv;",
  "uniform sampler2D u_source;",
  "uniform sampler2D u_blurSource;",
  "uniform sampler2D u_bloomSource;",
  "uniform sampler2D u_kuwaharaSource;",
  "uniform sampler2D u_lut;",
  "uniform sampler2D u_advanced;",
  "uniform vec2 u_resolution;",
  "uniform vec2 u_uvScale;",
  "uniform vec2 u_uvOffset;",
  "uniform float u_blurReady;",
  "uniform float u_bloomReady;",
  "uniform float u_kuwaharaReady;",
  "uniform float u_lutEnabled;",
  "uniform float u_lutSize;",
  "uniform vec2 u_lutTextureSize;",
  "uniform vec3 u_lutDomainMin;",
  "uniform vec3 u_lutDomainMax;",
  "uniform float u_lutIntensity;",
  "uniform vec3 u_shadowWheel;",
  "uniform vec3 u_midtoneWheel;",
  "uniform vec3 u_highlightWheel;",
  "uniform float u_rgbCurvesEnabled;",
  "uniform float u_hueCurvesEnabled;",
  "uniform float u_secondaryCount;",
  "uniform float u_exposure;",
  "uniform float u_contrast;",
  "uniform float u_highlights;",
  "uniform float u_shadows;",
  "uniform float u_whites;",
  "uniform float u_blacks;",
  "uniform float u_temperature;",
  "uniform float u_tint;",
  "uniform float u_vibrance;",
  "uniform float u_saturation;",
  "uniform float u_vignette;",
  "uniform float u_vignetteMidpoint;",
  "uniform float u_vignetteRoundness;",
  "uniform float u_vignetteFeather;",
  "uniform float u_grain;",
  "uniform float u_grainSize;",
  "uniform float u_grainRoughness;",
  "uniform float u_grainSeed;",
  "uniform float u_effectTime;",
  "uniform float u_blur;",
  "uniform float u_bloom;",
  "uniform float u_kuwahara;",
  "uniform float u_pixelate;",
  "uniform float u_chromaBleed;",
  "uniform float u_tapeDamage;",
  "uniform float u_tapeTracking;",
  "uniform float u_tapeNoise;",
  "uniform float u_tapeSpeed;",
  "uniform float u_filmArtifacts;",
  "uniform float u_halftone;",
  "uniform float u_halftoneSize;",
  "uniform float u_twoInkPrint;",
  "uniform float u_twoInkPrintSize;",
  "uniform float u_ascii;",
  "uniform float u_asciiSize;",
  "uniform float u_asciiInvert;",
  "uniform float u_asciiStyle;",
  "uniform float u_asciiColor;",
  "uniform float u_asciiRotation;",
  "uniform float u_dither;",
  "uniform float u_ditherSize;",
  "uniform float u_monoScreen;",
  "uniform float u_monoScreenSize;",
  "uniform float u_monoScreenAngle;",
  "uniform float u_monoScreenSpread;",
  "uniform float u_monoScreenShape;",
  "uniform float u_monoScreenInvert;",
  "uniform float u_scanlines;",
  "uniform float u_scanlineCount;",
  "uniform float u_scanlineSoftness;",
  "uniform float u_chromaticAberration;",
  "uniform float u_chromaticAngle;",
  "uniform float u_crtCurvature;",
  "uniform float u_digitalGlitch;",
  "uniform float u_digitalGlitchColorSplit;",
  "uniform float u_digitalGlitchLineTear;",
  "uniform float u_digitalGlitchPixelate;",
  "uniform float u_digitalGlitchBlockAmount;",
  "uniform float u_digitalGlitchBlockDisplacement;",
  "uniform float u_digitalGlitchBlockOpacity;",
  "uniform float u_digitalGlitchSpeed;",
  "uniform float u_engraving;",
  "uniform float u_engravingSpacing;",
  "uniform float u_engravingMinThickness;",
  "uniform float u_engravingMaxThickness;",
  "uniform float u_engravingAngle;",
  "uniform float u_engravingContrast;",
  "uniform float u_engravingSharpness;",
  "uniform float u_engravingWave;",
  "uniform float u_engravingWaveFrequency;",
  "uniform float u_crosshatch;",
  "uniform float u_crosshatchSpacing;",
  "uniform float u_crosshatchThickness;",
  "uniform float u_crosshatchAngle;",
  "uniform float u_crosshatchContrast;",
  "uniform float u_crosshatchEdges;",
  "uniform float u_crosshatchLineWeight;",
  "uniform float u_crosshatchWave;",
  "uniform float u_crosshatchWaveFrequency;",
  "uniform float u_paletteSize;",
  "uniform vec3 u_palette0;",
  "uniform vec3 u_palette1;",
  "uniform vec3 u_palette2;",
  "uniform vec3 u_palette3;",
  "uniform vec3 u_palette4;",
  "uniform vec3 u_palette5;",
  "uniform float u_intensity;",
  "uniform float u_compareEnabled;",
  "uniform float u_comparePosition;",
  "uniform float u_compareSoftness;",
  "uniform float u_compareLineWidth;",
  "const float PI = 3.14159265359;",
  "float lumaOf(vec3 c){ return dot(c, vec3(0.2126, 0.7152, 0.0722)); }",
  "float bt601Luma(vec3 c){ return dot(c, vec3(0.299, 0.587, 0.114)); }",
  "float grainHash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }",
  "float digitalHash(vec2 p){",
  "  vec2 q = mod(floor(p), 251.0);",
  "  float x = mod(q.x * q.x * 157.0 + q.x * 89.0, 251.0);",
  "  float y = mod(q.y * q.y * 113.0 + q.y * 47.0, 251.0);",
  "  float xy = mod(q.x * q.y * 71.0, 251.0);",
  "  return mod(x + y + xy + 19.0, 251.0) / 251.0;",
  "}",
  "float colorSaturation(vec3 c){ return max(max(c.r, c.g), c.b) - min(min(c.r, c.g), c.b); }",
  "vec2 clampUv(vec2 uv){ return clamp(uv, vec2(0.0), vec2(1.0)); }",
  "vec2 applyCrtWarp(vec2 uv){",
  "  vec2 centered = uv * 2.0 - 1.0;",
  "  float curvature = clamp(u_crtCurvature, 0.0, 1.0) * 0.5;",
  "  float dist = dot(centered, centered);",
  "  centered *= 1.0 + curvature * dist;",
  "  return centered * 0.5 + 0.5;",
  "}",
  "vec4 sampleSource(vec2 uv){ return texture2D(u_source, clampUv(uv)); }",
  "vec4 sampleBlur(vec2 uv){ return texture2D(u_blurSource, clampUv(uv)); }",
  "vec3 sampleBloom(vec2 uv){ return texture2D(u_bloomSource, clampUv(uv)).rgb; }",
  "vec3 sampleKuwahara(vec2 uv){",
  "  vec2 displayUv = uv * u_uvScale + u_uvOffset;",
  "  return texture2D(u_kuwaharaSource, clampUv(displayUv)).rgb;",
  "}",
  "vec4 samplePrepared(vec2 uv){",
  "  vec4 base = sampleSource(uv);",
  "#ifdef HF_STAGE_BLUR",
  "  float blur = clamp(u_blur, 0.0, 1.0);",
  "  if (blur > 0.0 && u_blurReady > 0.5) base = mix(base, sampleBlur(uv), blur);",
  "#endif",
  "#ifdef HF_STAGE_KUWAHARA",
  "  float kuwahara = clamp(u_kuwahara, 0.0, 1.0);",
  "  if (kuwahara > 0.0 && u_kuwaharaReady > 0.5) {",
  "    base.rgb = mix(base.rgb, sampleKuwahara(uv), kuwahara);",
  "  }",
  "#endif",
  "  return base;",
  "}",
  "float tapeTrackingBand(float y, float center, float width){",
  "  float offset = fract(y - center + 0.5) - 0.5;",
  "  float triangle = max(0.0, 1.0 - abs(offset) / max(width, 0.0001));",
  "  return triangle * triangle * (3.0 - 2.0 * triangle);",
  "}",
  "vec4 sampleMedia(vec2 uv){",
  "  float pixel = clamp(u_pixelate, 0.0, 1.0);",
  "  vec2 sampleUv = uv;",
  "#ifdef HF_STAGE_PIXELATE",
  "  if (pixel > 0.0) {",
  "    float blockSize = mix(1.0, 48.0, pixel);",
  "    vec2 cells = max(u_resolution / blockSize, vec2(1.0));",
  "    sampleUv = (floor(clamp(uv, vec2(0.0), vec2(0.999999)) * cells) + 0.5) / cells;",
  "  }",
  "#endif",
  "#ifdef HF_STAGE_TAPE",
  "  float tapeDamage = clamp(u_tapeDamage, 0.0, 1.0);",
  "  float tapeTracking = clamp(u_tapeTracking, 0.0, 1.0);",
  "  float tapeNoise = clamp(u_tapeNoise, 0.0, 1.0);",
  "  float tapeTime = u_effectTime * mix(0.0, 2.0, clamp(u_tapeSpeed, 0.0, 1.0));",
  "  float tapeFrame = floor(tapeTime * 60.0);",
  "  float tapeLine = floor(sampleUv.y * u_resolution.y * 0.5);",
  "  float lineJitter = (digitalHash(vec2(tapeLine, floor(tapeFrame * 0.5))) - 0.5) * 1.8 * tapeNoise;",
  "  float slowWobble = sin(sampleUv.y * 32.0 + tapeTime * 2.6) * 0.55;",
  "  float headSwitch = smoothstep(0.88, 1.0, sampleUv.y) * sin(sampleUv.y * 240.0 + tapeTime * 8.0) * 4.0;",
  "  float trackingShift = tapeTrackingBand(sampleUv.y, fract(0.08 + tapeTime * 0.083), 0.035);",
  "  trackingShift -= tapeTrackingBand(sampleUv.y, fract(0.28 + tapeTime * 0.061), 0.03) * 0.8;",
  "  trackingShift += tapeTrackingBand(sampleUv.y, fract(0.5 + tapeTime * 0.047), 0.04) * 0.75;",
  "  trackingShift -= tapeTrackingBand(sampleUv.y, fract(0.72 + tapeTime * 0.037), 0.028) * 0.65;",
  "  trackingShift += tapeTrackingBand(sampleUv.y, fract(0.89 + tapeTime * 0.029), 0.032) * 0.55;",
  "  trackingShift *= tapeTracking * 48.0;",
  "  float tapeShift = (lineJitter + slowWobble + headSwitch + trackingShift) * tapeDamage;",
  "#endif",
  "  float texelX = 1.0 / max(u_resolution.x * max(u_uvScale.x, 0.00001), 1.0);",
  "#ifdef HF_STAGE_TAPE",
  "  vec2 tapeUv = sampleUv + vec2(tapeShift * texelX, 0.0);",
  "#else",
  "  vec2 tapeUv = sampleUv;",
  "#endif",
  "  vec4 base = samplePrepared(tapeUv);",
  "#ifdef HF_STAGE_TAPE",
  "  if (tapeDamage > 0.0) {",
  "    vec2 lumaStep = vec2(texelX * mix(1.0, 3.5, tapeDamage), 0.0);",
  "    vec3 leftTape = samplePrepared(tapeUv - lumaStep).rgb;",
  "    vec3 rightTape = samplePrepared(tapeUv + lumaStep).rgb;",
  "    float tapeLuma = (bt601Luma(leftTape) + bt601Luma(base.rgb) * 2.0 + bt601Luma(rightTape)) * 0.25;",
  "    vec3 centerChroma = base.rgb - vec3(bt601Luma(base.rgb));",
  "    vec3 tapeColor = vec3(tapeLuma) + centerChroma;",
  "    vec3 ghost = samplePrepared(tapeUv - vec2(texelX * 12.0, 0.0)).rgb;",
  "    tapeColor = mix(tapeColor, ghost, 0.045 * tapeDamage);",
  "    float fineNoise = digitalHash(floor(gl_FragCoord.xy) + vec2(tapeFrame * 17.0, tapeFrame * 3.0)) - 0.5;",
  "    float band = digitalHash(vec2(floor(sampleUv.y * 92.0), floor(tapeFrame / 3.0)));",
  "    float dropout = smoothstep(0.985, 1.0, band) * (digitalHash(vec2(floor(sampleUv.x * 18.0), tapeLine)) - 0.5);",
  "    tapeColor += (fineNoise * 0.035 + dropout * 0.12) * tapeDamage * tapeNoise;",
  "    base.rgb = mix(base.rgb, clamp(tapeColor, 0.0, 1.0), tapeDamage);",
  "  }",
  "#endif",
  "#ifdef HF_STAGE_CHROMA_BLEED",
  "  float chromaBleed = clamp(u_chromaBleed, 0.0, 1.0);",
  "  if (chromaBleed > 0.0) {",
  "    float radius = mix(1.0, 4.0, chromaBleed);",
  "    vec2 stepUv = vec2(texelX * radius, 0.0);",
  "    vec3 c0 = base.rgb;",
  "    vec3 c1 = samplePrepared(tapeUv - stepUv).rgb;",
  "    vec3 c2 = samplePrepared(tapeUv + stepUv).rgb;",
  "    vec3 c3 = samplePrepared(tapeUv - stepUv * 2.0).rgb;",
  "    vec3 c4 = samplePrepared(tapeUv + stepUv * 2.0).rgb;",
  "    float centerLuma = lumaOf(base.rgb);",
  "    vec3 blurredChroma = ((c0 - vec3(lumaOf(c0))) * 6.0 + (c1 - vec3(lumaOf(c1))) * 4.0 + (c2 - vec3(lumaOf(c2))) * 4.0 + (c3 - vec3(lumaOf(c3))) + (c4 - vec3(lumaOf(c4)))) / 16.0;",
  "    base.rgb = mix(base.rgb, clamp(vec3(centerLuma) + blurredChroma, 0.0, 1.0), chromaBleed);",
  "  }",
  "#endif",
  "  return base;",
  "}",
  "#ifdef HF_STAGE_CHROMATIC",
  "vec4 sampleChromaticMedia(vec2 uv, vec4 center){",
  "  float amount = clamp(u_chromaticAberration, 0.0, 1.0);",
  "  if (amount <= 0.0) return center;",
  "  float angle = clamp(u_chromaticAngle, 0.0, 1.0) * PI * 2.0;",
  "  vec2 offset = vec2(cos(angle), sin(angle)) * amount * 0.02;",
  "  vec4 positive = sampleMedia(uv + offset);",
  "  vec4 negative = sampleMedia(uv - offset);",
  "  vec3 split = vec3(positive.r, center.g, negative.b);",
  "  return vec4(split, center.a);",
  "}",
  "#else",
  "vec4 sampleChromaticMedia(vec2 uv, vec4 center){ return center; }",
  "#endif",
  "vec3 sampleDigitalSplit(vec2 uv, vec2 block, float time, float amount){",
  "  float split = amount * 0.06;",
  "  float direction = digitalHash(block * 0.4 + vec2(floor(time * 3.7), floor(time * 5.3)));",
  "  vec2 axis = direction > 0.66 ? vec2(1.0, 0.0) : direction > 0.33 ? vec2(0.0, 1.0) : vec2(0.7071);",
  "  vec4 center = sampleMedia(uv);",
  "  return vec3(sampleMedia(uv + axis * split).r, center.g, sampleMedia(uv - axis * split).b);",
  "}",
  "#ifdef HF_STAGE_GLITCH",
  "vec3 applyDigitalGlitch(vec2 uv, vec3 source){",
  "  float amount = clamp(u_digitalGlitch, 0.0, 1.0);",
  "  if (amount <= 0.0) return source;",
  "  float colorSplit = clamp(u_digitalGlitchColorSplit, 0.0, 1.0) * 2.0;",
  "  float lineTear = clamp(u_digitalGlitchLineTear, 0.0, 1.0) * 2.0;",
  "  float pixelate = clamp(u_digitalGlitchPixelate, 0.0, 1.0) * 2.0;",
  "  float blockAmount = clamp(u_digitalGlitchBlockAmount, 0.0, 1.0);",
  "  float blockDisplacement = clamp(u_digitalGlitchBlockDisplacement, 0.0, 1.0) * 2.0;",
  "  float blockOpacity = clamp(u_digitalGlitchBlockOpacity, 0.0, 1.0);",
  "  float speed = clamp(u_digitalGlitchSpeed, 0.0, 1.0) * 2.0;",
  "  float time = u_effectTime * speed;",
  "  float blockCount = 8.0 + blockAmount * 60.0;",
  "  vec2 block = floor(uv * blockCount);",
  "  float randomA = digitalHash(block + vec2(floor(time * 7.3), floor(time * 11.1)));",
  "  float randomB = digitalHash(block * 0.7 + vec2(17.3 + floor(time * 6.6), 29.1));",
  "  float randomC = digitalHash(block + vec2(floor(time * 5.7) * 13.0, 41.0));",
  "  float randomD = digitalHash(block * 1.3 + vec2(7.0, floor(time * 3.2) * 7.0));",
  "  vec2 displaced = uv;",
  "  if (blockDisplacement > 0.0 && blockOpacity > 0.0) {",
  "    float threshold = 1.0 - blockDisplacement * 0.4;",
  "    if (randomA > threshold) {",
  "      displaced += vec2((randomB - 0.5) * blockDisplacement * 0.5, (randomC - 0.5) * blockDisplacement * 0.3);",
  "    }",
  "    if (randomD > 0.92 && blockDisplacement > 0.5) {",
  "      displaced.x += (digitalHash(vec2(block.y, floor(time * 8.0))) - 0.5) * blockDisplacement;",
  "    }",
  "    displaced = mix(uv, displaced, blockOpacity);",
  "  }",
  "  if (lineTear > 0.0) {",
  "    float row = floor(uv.y * (50.0 + lineTear * 150.0));",
  "    float tearA = digitalHash(vec2(row * 7.3 + floor(time * 12.0 + row * 0.1) * 3.7, 13.0));",
  "    float tearB = digitalHash(vec2(row * 13.7 + floor(time * 8.3) * 5.1, 31.0));",
  "    if (tearA > 1.0 - lineTear * 0.5) displaced.x += (tearB - 0.5) * lineTear * 0.4;",
  "    if (tearB > 0.95 && lineTear > 0.3) displaced.x += (tearA - 0.5) * lineTear * 0.8;",
  "  }",
  "  if (pixelate > 0.0) {",
  "    float pixelRandom = digitalHash(block * 0.5 + vec2(floor(time * 4.9), 53.0));",
  "    if (pixelRandom > 1.0 - pixelate * 0.35) {",
  "      float cells = 4.0 + (1.0 - pixelRandom) * pixelate * 40.0;",
  "      displaced = (floor(clampUv(displaced) * cells) + 0.5) / cells;",
  "    }",
  "  }",
  "  displaced = clampUv(displaced);",
  "  vec3 glitch = sampleDigitalSplit(displaced, block, time, colorSplit);",
  "  if (blockDisplacement > 0.2 && blockOpacity > 0.0) {",
  "    float corruption = digitalHash(block * 1.1 + vec2(floor(time * 11.9), 67.0));",
  "    vec3 changed = glitch;",
  "    if (corruption > 0.9) changed = 1.0 - glitch;",
  "    else if (corruption > 0.85) changed = corruption > 0.875 ? glitch.gbr : glitch.brg;",
  "    else if (corruption > 0.8) {",
  "      float channel = digitalHash(block + vec2(73.0));",
  "      if (channel > 0.66) changed.r = min(changed.r * 2.0, 1.0);",
  "      else if (channel > 0.33) changed.g = min(changed.g * 2.0, 1.0);",
  "      else changed.b = min(changed.b * 2.0, 1.0);",
  "    }",
  "    glitch = mix(glitch, changed, blockOpacity);",
  "  }",
  "  if (blockOpacity > 0.0) {",
  "    float flash = digitalHash(block * 0.8 + vec2(floor(time * 14.7), 83.0));",
  "    vec3 flashed = flash > 0.97 ? min(glitch * 1.8, vec3(1.0)) : flash > 0.94 ? glitch * 0.3 : glitch;",
  "    glitch = mix(glitch, flashed, blockOpacity * 0.6);",
  "  }",
  "  if (lineTear > 0.1) {",
  "    float interference = pow(sin(uv.y * (300.0 + randomA * 200.0) + time * 30.0) * 0.5 + 0.5, 6.0);",
  "    glitch -= interference * 0.08 * lineTear;",
  "  }",
  "  return mix(source, clamp(glitch, 0.0, 1.0), amount);",
  "}",
  "#else",
  "vec3 applyDigitalGlitch(vec2 uv, vec3 source){ return source; }",
  "#endif",
  "float dustMask(vec2 uv, float frameBucket){",
  "  vec2 grid = vec2(128.0, 72.0);",
  "  vec2 cell = floor(uv * grid);",
  "  vec2 local = fract(uv * grid) - 0.5;",
  "  float chance = grainHash(cell + frameBucket * 19.13);",
  "  float radius = mix(0.05, 0.34, grainHash(cell + 7.1));",
  "  return step(0.9975, chance) * (1.0 - smoothstep(radius, radius + 0.08, length(local)));",
  "}",
  "float screenDot(vec2 p, float ink, float angle, float sharpness){",
  "  float c = cos(angle);",
  "  float s = sin(angle);",
  "  vec2 q = mat2(c, -s, s, c) * p;",
  "  vec2 d = fract(q) - 0.5;",
  "  float radius = sqrt(clamp(ink, 0.0, 1.0)) * 0.68;",
  "  float edge = mix(0.16, 0.025, sharpness);",
  "  return 1.0 - smoothstep(radius - edge, radius + edge, length(d));",
  "}",
  "vec3 paletteColor(float index);",
  "float monoScreenMask(vec2 local, float radius, float shape, float softness){",
  "  vec2 centered = local - 0.5;",
  "  float distanceToInk = length(centered);",
  "  if (shape > 0.5 && shape < 1.5) distanceToInk = max(abs(centered.x), abs(centered.y));",
  "  if (shape > 1.5 && shape < 2.5) distanceToInk = abs(centered.x) + abs(centered.y);",
  "  if (shape > 2.5 && shape < 3.5) distanceToInk = max(abs(centered.x) * 0.86 + centered.y * 0.5, -centered.y);",
  "  if (shape > 3.5) distanceToInk = abs(centered.y);",
  "  float shapeRadius = shape > 3.5 ? radius * 0.45 : radius;",
  "  return 1.0 - smoothstep(shapeRadius, shapeRadius + softness, distanceToInk);",
  "}",
  "#ifdef HF_STAGE_MONO_SCREEN",
  "vec3 applyMonoScreen(vec3 source, float amount){",
  "  if (amount <= 0.0) return source;",
  "  float invert = step(0.5, u_monoScreenInvert);",
  "  float coverage = mix(1.0 - lumaOf(source), lumaOf(source), invert);",
  "  coverage = pow(clamp(coverage, 0.0, 1.0), mix(1.7, 0.58, clamp(u_monoScreenSpread, 0.0, 1.0)));",
  "  float scale = max(min(u_resolution.x, u_resolution.y) / 540.0, 0.25);",
  "  float cellPx = mix(4.0, 18.0, clamp(u_monoScreenSize, 0.0, 1.0)) * scale;",
  "  float angle = clamp(u_monoScreenAngle, 0.0, 1.0) * PI * 0.5;",
  "  float cosine = cos(angle);",
  "  float sine = sin(angle);",
  "  vec2 point = mat2(cosine, -sine, sine, cosine) * gl_FragCoord.xy / max(cellPx, 1.0);",
  "  float radius = sqrt(coverage) * 0.68;",
  "  float inkMask = monoScreenMask(fract(point), radius, floor(u_monoScreenShape + 0.5), 0.035);",
  "  vec3 ink = paletteColor(0.0);",
  "  vec3 paper = paletteColor(max(u_paletteSize - 1.0, 1.0));",
  "  return mix(source, mix(paper, ink, inkMask), amount);",
  "}",
  "#else",
  "vec3 applyMonoScreen(vec3 source, float amount){ return source; }",
  "#endif",
  "#ifdef HF_STAGE_ENGRAVING",
  "vec3 applyEngraving(vec3 source, float amount){",
  "  if (amount <= 0.0) return source;",
  "  float spacing = mix(3.0, 20.0, clamp(u_engravingSpacing, 0.0, 1.0));",
  "  float minThickness = mix(0.0, 2.0, clamp(u_engravingMinThickness, 0.0, 1.0));",
  "  float maxThickness = mix(1.0, 8.0, clamp(u_engravingMaxThickness, 0.0, 1.0));",
  "  float angle = clamp(u_engravingAngle, 0.0, 1.0) * PI;",
  "  vec2 alongAxis = vec2(cos(angle), sin(angle));",
  "  vec2 acrossAxis = vec2(-alongAxis.y, alongAxis.x);",
  "  float along = dot(gl_FragCoord.xy, alongAxis);",
  "  float across = dot(gl_FragCoord.xy, acrossAxis);",
  "  float frequency = mix(1.0, 10.0, clamp(u_engravingWaveFrequency, 0.0, 1.0));",
  "  float wave = sin(along * frequency * 0.01);",
  "  across += wave * clamp(u_engravingWave, 0.0, 1.0) * 3.0;",
  "  float lineIndex = floor(across / max(spacing, 1.0));",
  "  float lineDistance = abs(fract(across / max(spacing, 1.0)) - 0.5) * spacing;",
  "  float contrast = mix(0.5, 2.0, clamp(u_engravingContrast, 0.0, 1.0));",
  "  float darkness = 1.0 - pow(clamp(lumaOf(source), 0.0, 1.0), contrast);",
  "  float variation = mix(0.88, 1.12, digitalHash(vec2(lineIndex, 73.0)));",
  "  float thickness = mix(minThickness, maxThickness, darkness) * variation;",
  "  float edge = mix(1.0, 0.3, clamp(u_engravingSharpness, 0.0, 1.0));",
  "  float inkMask = 1.0 - smoothstep(max(thickness * 0.5 - edge, 0.0), thickness * 0.5 + edge, lineDistance);",
  "  inkMask *= smoothstep(0.015, 0.12, darkness);",
  "  vec3 ink = paletteColor(0.0);",
  "  vec3 paper = paletteColor(max(u_paletteSize - 1.0, 1.0));",
  "  return mix(source, mix(paper, ink, inkMask), amount);",
  "}",
  "#else",
  "vec3 applyEngraving(vec3 source, float amount){ return source; }",
  "#endif",
  "float crosshatchLine(vec2 pixel, float angle, float spacing, float thickness, float seed){",
  "  vec2 alongAxis = vec2(cos(angle), sin(angle));",
  "  vec2 acrossAxis = vec2(-alongAxis.y, alongAxis.x);",
  "  float along = dot(pixel, alongAxis);",
  "  float across = dot(pixel, acrossAxis);",
  "  float frequency = mix(1.0, 10.0, clamp(u_crosshatchWaveFrequency, 0.0, 1.0));",
  "  across += sin(along * frequency * 0.02 + u_effectTime + seed) * clamp(u_crosshatchWave, 0.0, 1.0) * 5.0;",
  "  float lineIndex = floor(across / max(spacing, 1.0));",
  "  float distanceToLine = abs(fract(across / max(spacing, 1.0)) - 0.5) * spacing;",
  "  float variation = mix(1.0, 0.5 + digitalHash(vec2(lineIndex, seed)), clamp(u_crosshatchLineWeight, 0.0, 1.0));",
  "  float halfWidth = thickness * variation * 0.5;",
  "  return 1.0 - smoothstep(max(halfWidth - 0.5, 0.0), halfWidth + 0.5, distanceToLine);",
  "}",
  "float crosshatchEdge(vec2 uv){",
  "  vec2 texel = 1.0 / max(u_resolution * u_uvScale, vec2(1.0));",
  "  float tl = lumaOf(sampleMedia(uv + texel * vec2(-1.0, -1.0)).rgb);",
  "  float tc = lumaOf(sampleMedia(uv + texel * vec2( 0.0, -1.0)).rgb);",
  "  float tr = lumaOf(sampleMedia(uv + texel * vec2( 1.0, -1.0)).rgb);",
  "  float ml = lumaOf(sampleMedia(uv + texel * vec2(-1.0,  0.0)).rgb);",
  "  float mr = lumaOf(sampleMedia(uv + texel * vec2( 1.0,  0.0)).rgb);",
  "  float bl = lumaOf(sampleMedia(uv + texel * vec2(-1.0,  1.0)).rgb);",
  "  float bc = lumaOf(sampleMedia(uv + texel * vec2( 0.0,  1.0)).rgb);",
  "  float br = lumaOf(sampleMedia(uv + texel * vec2( 1.0,  1.0)).rgb);",
  "  float gx = -tl - 2.0 * ml - bl + tr + 2.0 * mr + br;",
  "  float gy = -tl - 2.0 * tc - tr + bl + 2.0 * bc + br;",
  "  return length(vec2(gx, gy));",
  "}",
  "#ifdef HF_STAGE_CROSSHATCH",
  "vec3 applyCrosshatch(vec2 uv, vec3 source, float amount){",
  "  if (amount <= 0.0) return source;",
  "  float spacing = mix(5.0, 30.0, clamp(u_crosshatchSpacing, 0.0, 1.0));",
  "  float thickness = mix(1.0, 5.0, clamp(u_crosshatchThickness, 0.0, 1.0));",
  "  float baseAngle = -clamp(u_crosshatchAngle, 0.0, 1.0) * PI;",
  "  float contrast = mix(0.5, 2.0, clamp(u_crosshatchContrast, 0.0, 1.0));",
  "  float darkness = 1.0 - pow(clamp(lumaOf(source), 0.0, 1.0), contrast);",
  "  vec3 ink = paletteColor(0.0);",
  "  vec3 paper = paletteColor(max(u_paletteSize - 1.0, 1.0));",
  "  vec3 result = paper;",
  "  float layer = crosshatchLine(gl_FragCoord.xy, baseAngle, spacing, thickness, 1.0) * smoothstep(0.2, 0.4, darkness);",
  "  result = mix(result, ink, layer);",
  "  layer = crosshatchLine(gl_FragCoord.xy, baseAngle + PI * 0.5, spacing * 0.95, thickness * 0.9, 2.0) * smoothstep(0.4, 0.6, darkness);",
  "  result = mix(result, ink, layer);",
  "  layer = crosshatchLine(gl_FragCoord.xy, baseAngle + PI * 0.25, spacing * 0.9, thickness * 0.8, 3.0) * smoothstep(0.6, 0.8, darkness);",
  "  result = mix(result, ink, layer);",
  "  layer = crosshatchLine(gl_FragCoord.xy, baseAngle - PI * 0.25, spacing * 0.85, thickness * 0.7, 4.0) * smoothstep(0.75, 0.9, darkness);",
  "  result = mix(result, ink, layer);",
  "  result = mix(result, ink, smoothstep(0.9, 1.0, darkness) * 0.8);",
  "  float edgeStrength = mix(0.0, 2.0, clamp(u_crosshatchEdges, 0.0, 1.0));",
  "  float edge = smoothstep(0.1, 0.3, crosshatchEdge(uv)) * edgeStrength;",
  "  result = mix(result, ink, clamp(edge, 0.0, 1.0));",
  "  return mix(source, result, amount);",
  "}",
  "#else",
  "vec3 applyCrosshatch(vec2 uv, vec3 source, float amount){ return source; }",
  "#endif",
  "#ifdef HF_STAGE_HALFTONE",
  "vec3 applyHalftone(vec3 source, float amount){",
  "  if (amount <= 0.0) return source;",
  "  vec3 cmy = 1.0 - source;",
  "  float k = min(cmy.r, min(cmy.g, cmy.b));",
  "  vec3 inks = max(cmy - vec3(k * 0.72), 0.0);",
  "  float scale = min(u_resolution.x, u_resolution.y) / 540.0;",
  "  float cellPx = mix(5.0, 14.0, clamp(u_halftoneSize, 0.0, 1.0)) * max(scale, 0.25);",
  "  vec2 p = gl_FragCoord.xy / max(cellPx, 1.0);",
  "  float cyan = screenDot(p, inks.r, 0.261799, 0.78);",
  "  float magenta = screenDot(p, inks.g, 1.308997, 0.78);",
  "  float yellow = screenDot(p, inks.b, 0.0, 0.78);",
  "  float blackInk = screenDot(p, k, 0.785398, 0.82);",
  "  vec3 printColor = vec3(0.975, 0.962, 0.925);",
  "  printColor *= mix(vec3(1.0), vec3(0.05, 0.79, 0.86), cyan);",
  "  printColor *= mix(vec3(1.0), vec3(0.91, 0.08, 0.48), magenta);",
  "  printColor *= mix(vec3(1.0), vec3(0.98, 0.83, 0.08), yellow);",
  "  printColor *= mix(vec3(1.0), vec3(0.035), blackInk * 0.92);",
  "  return mix(source, printColor, amount);",
  "}",
  "#else",
  "vec3 applyHalftone(vec3 source, float amount){ return source; }",
  "#endif",
  "#ifdef HF_STAGE_TWO_INK_PRINT",
  "vec3 applyTwoInkPrint(vec3 source, float amount){",
  "  if (amount <= 0.0) return source;",
  "  float sourceLuma = lumaOf(source);",
  "  float darkness = 1.0 - sourceLuma;",
  "  float warmBias = clamp(source.r - (source.g + source.b) * 0.5, -0.35, 0.35);",
  "  float coolBias = clamp((source.g + source.b) * 0.5 - source.r, -0.35, 0.35);",
  "  float redTone = smoothstep(0.08, 0.72, darkness) * (1.0 - 0.68 * smoothstep(0.66, 1.0, darkness));",
  "  float tealTone = smoothstep(0.30, 0.92, darkness);",
  "  float redCoverage = clamp(redTone + warmBias * 1.35 - coolBias * 0.35, 0.0, 1.0);",
  "  float tealCoverage = clamp(tealTone + coolBias * 1.1 - warmBias * 0.45, 0.0, 1.0);",
  "  float scale = min(u_resolution.x, u_resolution.y) / 540.0;",
  "  float cellPx = mix(4.5, 12.0, clamp(u_twoInkPrintSize, 0.0, 1.0)) * max(scale, 0.25);",
  "  vec2 p = gl_FragCoord.xy / max(cellPx, 1.0);",
  "  float redDot = screenDot(p, redCoverage, 0.261799, 0.84);",
  "  float tealDot = screenDot(p + vec2(0.12, -0.08), tealCoverage, 1.308997, 0.84);",
  "  float paperNoise = grainHash(floor(gl_FragCoord.xy * 0.5)) - 0.5;",
  "  vec3 paper = vec3(0.955, 0.910, 0.795) + paperNoise * 0.018;",
  "  vec3 vermilion = vec3(0.88, 0.13, 0.075);",
  "  vec3 teal = vec3(0.035, 0.285, 0.355);",
  "  vec3 overprint = vec3(0.045, 0.055, 0.052);",
  "  vec3 printColor = paper * (1.0 - redDot) * (1.0 - tealDot);",
  "  printColor += vermilion * redDot * (1.0 - tealDot);",
  "  printColor += teal * (1.0 - redDot) * tealDot;",
  "  printColor += overprint * redDot * tealDot;",
  "  return mix(source, clamp(printColor, 0.0, 1.0), amount);",
  "}",
  "#else",
  "vec3 applyTwoInkPrint(vec3 source, float amount){ return source; }",
  "#endif",
  "vec3 paletteColor(float index){",
  "  if (index < 0.5) return u_palette0;",
  "  if (index < 1.5) return u_palette1;",
  "  if (index < 2.5) return u_palette2;",
  "  if (index < 3.5) return u_palette3;",
  "  if (index < 4.5) return u_palette4;",
  "  return u_palette5;",
  "}",
  "float bayer4(vec2 point){",
  "  vec2 cell = mod(floor(point), 4.0);",
  "  if (cell.y < 0.5) {",
  "    if (cell.x < 0.5) return 0.5 / 16.0;",
  "    if (cell.x < 1.5) return 8.5 / 16.0;",
  "    if (cell.x < 2.5) return 2.5 / 16.0;",
  "    return 10.5 / 16.0;",
  "  }",
  "  if (cell.y < 1.5) {",
  "    if (cell.x < 0.5) return 12.5 / 16.0;",
  "    if (cell.x < 1.5) return 4.5 / 16.0;",
  "    if (cell.x < 2.5) return 14.5 / 16.0;",
  "    return 6.5 / 16.0;",
  "  }",
  "  if (cell.y < 2.5) {",
  "    if (cell.x < 0.5) return 3.5 / 16.0;",
  "    if (cell.x < 1.5) return 11.5 / 16.0;",
  "    if (cell.x < 2.5) return 1.5 / 16.0;",
  "    return 9.5 / 16.0;",
  "  }",
  "  if (cell.x < 0.5) return 15.5 / 16.0;",
  "  if (cell.x < 1.5) return 7.5 / 16.0;",
  "  if (cell.x < 2.5) return 13.5 / 16.0;",
  "  return 5.5 / 16.0;",
  "}",
  "float standardAsciiSample(float brightness, vec2 grid){",
  "  if (brightness < 0.1) return 0.0;",
  "  if (brightness < 0.2) return grid.x == 2.0 && grid.y == 5.0 ? 1.0 : 0.0;",
  "  if (brightness < 0.3) return grid.x == 2.0 && (grid.y == 2.0 || grid.y == 4.0) ? 1.0 : 0.0;",
  "  if (brightness < 0.4) return (grid.y == 2.0 || grid.y == 4.0) && grid.x >= 1.0 && grid.x <= 3.0 ? 1.0 : 0.0;",
  "  if (brightness < 0.5) {",
  "    bool cross = (grid.x == 2.0 && grid.y >= 2.0 && grid.y <= 4.0) || (grid.y == 3.0 && grid.x >= 1.0 && grid.x <= 3.0);",
  "    bool diagonals = (grid.x == 1.0 || grid.x == 3.0) && (grid.y == 2.0 || grid.y == 4.0);",
  "    return cross || diagonals ? 1.0 : 0.0;",
  "  }",
  "  if (brightness < 0.6) {",
  "    bool ring = ((grid.y == 2.0 || grid.y == 4.0) && grid.x >= 1.0 && grid.x <= 3.0) || ((grid.x == 1.0 || grid.x == 3.0) && grid.y == 3.0);",
  "    return ring ? 1.0 : 0.0;",
  "  }",
  "  bool outline = ((grid.y == 1.0 || grid.y == 5.0) && grid.x >= 1.0 && grid.x <= 3.0) || ((grid.x == 0.0 || grid.x == 4.0) && grid.y >= 2.0 && grid.y <= 4.0) || ((grid.x == 1.0 || grid.x == 3.0) && grid.y >= 1.0 && grid.y <= 5.0);",
  "  if (brightness < 0.7) return outline ? 1.0 : 0.0;",
  "  if (brightness < 0.8) {",
  "    bool slash = abs(grid.x - 2.0) == abs(grid.y - 3.0) && grid.x >= 1.0 && grid.x <= 3.0;",
  "    return outline || slash ? 1.0 : 0.0;",
  "  }",
  "  if (brightness < 0.9) {",
  "    bool loops = ((grid.y == 1.0 || grid.y == 3.0 || grid.y == 5.0) && grid.x >= 1.0 && grid.x <= 3.0) || ((grid.x == 1.0 || grid.x == 3.0) && (grid.y == 2.0 || grid.y == 4.0));",
  "    return loops ? 1.0 : 0.0;",
  "  }",
  "  return 1.0;",
  "}",
  "float asciiStyleSample(float style, float brightness, vec2 uv){",
  "  vec2 grid = floor(uv * vec2(5.0, 7.0));",
  "  if (style < 0.5) return standardAsciiSample(brightness, grid);",
  "  if (style < 1.5) {",
  "    float checker = mod(grid.x + grid.y, 2.0);",
  "    float ruled = mod(grid.x, 2.0) == 0.0 || mod(grid.y, 2.0) == 0.0 ? 1.0 : 0.0;",
  "    if (brightness < 0.125) return 0.0;",
  "    if (brightness < 0.25) return checker == 0.0 ? 0.5 : 0.0;",
  "    if (brightness < 0.375) return ruled * 0.6;",
  "    if (brightness < 0.5) return checker == 0.0 ? 1.0 : 0.0;",
  "    if (brightness < 0.625) return ruled > 0.5 ? 1.0 : 0.3;",
  "    if (brightness < 0.75) return checker == 0.0 ? 1.0 : 0.7;",
  "    if (brightness < 0.875) return ruled > 0.5 ? 1.0 : 0.85;",
  "    return 1.0;",
  "  }",
  "  if (style < 2.5) {",
  "    if (brightness < 0.14) return 0.0;",
  "    if (brightness < 0.28) return grid.x == 2.0 && grid.y == 1.0 ? 1.0 : 0.0;",
  "    if (brightness < 0.42) return grid.x == 2.0 && grid.y == 5.0 ? 1.0 : 0.0;",
  "    if (brightness < 0.56) return grid.y == 3.0 && grid.x >= 1.0 && grid.x <= 3.0 ? 1.0 : 0.0;",
  "    if (brightness < 0.7) return (grid.x == 2.0 && grid.y >= 2.0 && grid.y <= 4.0) || (grid.y == 3.0 && grid.x >= 1.0 && grid.x <= 3.0) ? 1.0 : 0.0;",
  "    if (brightness < 0.84) return abs(grid.x - 2.0) == abs(grid.y - 3.0) && grid.y >= 2.0 && grid.y <= 4.0 ? 1.0 : 0.0;",
  "    return grid.x == 1.0 || grid.x == 3.0 || grid.y == 2.0 || grid.y == 4.0 ? 1.0 : 0.0;",
  "  }",
  "  if (style < 3.5) return grid.y >= 6.0 - brightness * 7.0 ? 1.0 : 0.0;",
  "  if (style < 4.5) {",
  "    vec2 dots = floor(uv * vec2(2.0, 4.0));",
  "    if (brightness < 0.125) return 0.0;",
  "    if (brightness < 0.25) return dots.y == 3.0 ? 1.0 : 0.0;",
  "    if (brightness < 0.375) return dots.y >= 2.0 ? 1.0 : 0.0;",
  "    if (brightness < 0.5) return dots.y >= 1.0 ? 1.0 : 0.0;",
  "    if (brightness < 0.625) return dots.y >= 1.0 || dots.x == 1.0 ? 1.0 : 0.0;",
  "    if (brightness < 0.75) return 1.0;",
  "    if (brightness < 0.875) return mod(grid.x + grid.y, 2.0) < 1.5 ? 1.0 : 0.7;",
  "    return 1.0;",
  "  }",
  "  if (style < 5.5) {",
  "    if (brightness < 0.125) return 0.0;",
  "    if (brightness < 0.25) return grid.x == 2.0 && grid.y == 3.0 ? 1.0 : 0.0;",
  "    if (brightness < 0.375) return grid.y == 3.0 && grid.x >= 1.0 && grid.x <= 3.0 ? 1.0 : 0.0;",
  "    if (brightness < 0.5) return grid.x + grid.y == 5.0 || grid.x + grid.y == 6.0 ? 1.0 : 0.0;",
  "    if (brightness < 0.625) return grid.x == 2.0 ? 1.0 : 0.0;",
  "    if (brightness < 0.75) return abs(grid.x - grid.y / 1.4) < 0.7 && grid.x >= 1.0 && grid.x <= 3.0 ? 1.0 : 0.0;",
  "    if (brightness < 0.875) return grid.x == 2.0 || grid.y == 3.0 ? 1.0 : 0.0;",
  "    return grid.x == 1.0 || grid.x == 3.0 || grid.y == 2.0 || grid.y == 4.0 ? 1.0 : 0.0;",
  "  }",
  "  if (style < 6.5) {",
  "    bool top = grid.y == 0.0 && grid.x >= 1.0 && grid.x <= 3.0;",
  "    bool topLeft = grid.x == 1.0 && grid.y <= 3.0;",
  "    bool topRight = grid.x == 3.0 && grid.y <= 3.0;",
  "    bool middle = grid.y == 3.0 && grid.x >= 1.0 && grid.x <= 3.0;",
  "    bool bottomLeft = grid.x == 1.0 && grid.y >= 3.0;",
  "    bool bottomRight = grid.x == 3.0 && grid.y >= 3.0;",
  "    bool bottom = grid.y == 6.0 && grid.x >= 1.0 && grid.x <= 3.0;",
  "    if (brightness < 0.1) return 0.0;",
  "    if (brightness < 0.2) return topRight || bottomRight ? 1.0 : 0.0;",
  "    if (brightness < 0.3) return top || topRight || middle || bottomLeft || bottom ? 1.0 : 0.0;",
  "    if (brightness < 0.4) return top || topRight || middle || bottomRight || bottom ? 1.0 : 0.0;",
  "    if (brightness < 0.5) return topLeft || middle || topRight || bottomRight ? 1.0 : 0.0;",
  "    if (brightness < 0.6) return top || topLeft || middle || bottomRight || bottom ? 1.0 : 0.0;",
  "    if (brightness < 0.7) return top || topLeft || middle || bottomLeft || bottomRight || bottom ? 1.0 : 0.0;",
  "    if (brightness < 0.8) return top || topRight || bottomRight ? 1.0 : 0.0;",
  "    if (brightness < 0.9) return top || topLeft || topRight || middle || bottomLeft || bottomRight || bottom ? 1.0 : 0.0;",
  "    return top || topLeft || topRight || middle || bottomRight || bottom ? 1.0 : 0.0;",
  "  }",
  "  float slash = grid.x - grid.y;",
  "  float backslash = grid.x + grid.y;",
  "  if (brightness < 0.16) return 0.0;",
  "  if (brightness < 0.33) return mod(slash, 3.0) < 0.5 ? 1.0 : 0.0;",
  "  if (brightness < 0.5) return mod(slash, 2.0) < 0.5 ? 1.0 : 0.0;",
  "  bool diagonalA = mod(slash, 2.0) < 0.5;",
  "  bool diagonalB = mod(backslash, 2.0) < 0.5;",
  "  if (brightness < 0.66) return diagonalA || diagonalB ? 1.0 : 0.0;",
  "  if (brightness < 0.83) return mod(slash, 1.5) < 0.5 || mod(backslash, 1.5) < 0.5 ? 1.0 : 0.2;",
  "  return mod(slash, 1.0) < 0.6 || mod(backslash, 1.0) < 0.6 ? 1.0 : 0.5;",
  "}",
  "vec3 rgbToHsv(vec3 color){",
  "  float maximum = max(max(color.r, color.g), color.b);",
  "  float minimum = min(min(color.r, color.g), color.b);",
  "  float delta = maximum - minimum;",
  "  float hue = 0.0;",
  "  if (delta > 0.00001) {",
  "    if (maximum == color.r) hue = mod((color.g - color.b) / delta, 6.0);",
  "    else if (maximum == color.g) hue = (color.b - color.r) / delta + 2.0;",
  "    else hue = (color.r - color.g) / delta + 4.0;",
  "    hue = fract(hue / 6.0);",
  "  }",
  "  return vec3(hue, maximum > 0.00001 ? delta / maximum : 0.0, maximum);",
  "}",
  "vec3 hsvToRgb(vec3 color){",
  "  vec3 bands = abs(fract(color.xxx + vec3(0.0, 0.6666667, 0.3333333)) * 6.0 - 3.0);",
  "  return color.z * mix(vec3(1.0), clamp(bands - 1.0, 0.0, 1.0), color.y);",
  "}",
  "vec4 sampleAdvancedCurve(float coordinate, float row){",
  `  float position = clamp(coordinate, 0.0, 1.0) * ${ADVANCED_TEXTURE_MAX_X_GLSL};`,
  "  float lower = floor(position);",
  `  float upper = min(lower + 1.0, ${ADVANCED_TEXTURE_MAX_X_GLSL});`,
  `  float y = (row + 0.5) / ${ADVANCED_TEXTURE_HEIGHT_GLSL};`,
  `  vec4 before = texture2D(u_advanced, vec2((lower + 0.5) / ${ADVANCED_TEXTURE_WIDTH_GLSL}, y));`,
  `  vec4 after = texture2D(u_advanced, vec2((upper + 0.5) / ${ADVANCED_TEXTURE_WIDTH_GLSL}, y));`,
  "  return mix(before, after, position - lower);",
  "}",
  "vec4 sampleHueCurve(float coordinate){",
  `  float position = fract(coordinate) * ${ADVANCED_TEXTURE_WIDTH_GLSL};`,
  "  float lower = floor(position);",
  `  float upper = mod(lower + 1.0, ${ADVANCED_TEXTURE_WIDTH_GLSL});`,
  `  float y = 1.5 / ${ADVANCED_TEXTURE_HEIGHT_GLSL};`,
  `  vec4 before = texture2D(u_advanced, vec2((lower + 0.5) / ${ADVANCED_TEXTURE_WIDTH_GLSL}, y));`,
  `  vec4 after = texture2D(u_advanced, vec2((upper + 0.5) / ${ADVANCED_TEXTURE_WIDTH_GLSL}, y));`,
  "  return mix(before, after, position - lower);",
  "}",
  "vec4 advancedConfig(float index){",
  `  return texture2D(u_advanced, vec2((index + 0.5) / ${ADVANCED_TEXTURE_WIDTH_GLSL}, ${ADVANCED_CONFIG_Y_GLSL}));`,
  "}",
  "vec3 wheelDirection(float hue){",
  "  vec3 direction = hsvToRgb(vec3(fract(hue), 1.0, 1.0));",
  "  direction -= vec3(lumaOf(direction));",
  "  return direction / max(max(max(abs(direction.r), abs(direction.g)), abs(direction.b)), 0.0001);",
  "}",
  "#ifdef HF_STAGE_TONAL_WHEELS",
  "vec3 applyTonalWheels(vec3 color){",
  "  float luma = lumaOf(color);",
  "  float shadows = 1.0 - smoothstep(0.0, 0.6, luma);",
  "  float highlights = smoothstep(0.4, 1.0, luma);",
  "  float midtones = max(0.0, 1.0 - shadows - highlights);",
  "  float total = max(shadows + midtones + highlights, 0.0001);",
  "  vec3 weights = vec3(shadows, midtones, highlights) / total;",
  "  color += wheelDirection(u_shadowWheel.x) * u_shadowWheel.y * weights.x * 0.18;",
  "  color += wheelDirection(u_midtoneWheel.x) * u_midtoneWheel.y * weights.y * 0.18;",
  "  color += wheelDirection(u_highlightWheel.x) * u_highlightWheel.y * weights.z * 0.18;",
  "  color += u_shadowWheel.z * weights.x * 0.25;",
  "  color += u_midtoneWheel.z * weights.y * 0.25;",
  "  color += u_highlightWheel.z * weights.z * 0.25;",
  "  return color;",
  "}",
  "#else",
  "vec3 applyTonalWheels(vec3 color){ return color; }",
  "#endif",
  "#ifdef HF_STAGE_RGB_CURVES",
  "vec3 applyRgbCurves(vec3 color){",
  "  if (u_rgbCurvesEnabled < 0.5) return color;",
  "  vec3 master = vec3(",
  "    sampleAdvancedCurve(color.r, 0.0).a,",
  "    sampleAdvancedCurve(color.g, 0.0).a,",
  "    sampleAdvancedCurve(color.b, 0.0).a",
  "  );",
  "  return vec3(",
  "    sampleAdvancedCurve(master.r, 0.0).r,",
  "    sampleAdvancedCurve(master.g, 0.0).g,",
  "    sampleAdvancedCurve(master.b, 0.0).b",
  "  );",
  "}",
  "#else",
  "vec3 applyRgbCurves(vec3 color){ return color; }",
  "#endif",
  "float decodeSigned(float value){ return (value * 255.0 - 128.0) / 127.0; }",
  "#ifdef HF_STAGE_HUE_CURVES",
  "vec3 applyHueCurves(vec3 color){",
  "  if (u_hueCurvesEnabled < 0.5) return color;",
  "  vec3 hsv = rgbToHsv(clamp(color, 0.0, 1.0));",
  "  vec3 curves = sampleHueCurve(hsv.x).rgb;",
  "  float originalLuma = lumaOf(color);",
  "  hsv.x = fract(hsv.x + decodeSigned(curves.r) * 0.5);",
  "  hsv.y = clamp(hsv.y * max(0.0, 1.0 + decodeSigned(curves.g)), 0.0, 1.0);",
  "  vec3 shifted = hsvToRgb(hsv);",
  "  shifted += vec3(originalLuma - lumaOf(shifted) + decodeSigned(curves.b));",
  "  return shifted;",
  "}",
  "#else",
  "vec3 applyHueCurves(vec3 color){ return color; }",
  "#endif",
  "float softRangeMask(float value, float minimum, float maximum, float softness){",
  "  if (value < minimum) {",
  "    if (softness <= 0.0) return 0.0;",
  "    return smoothstep(minimum - softness, minimum, value);",
  "  }",
  "  if (value > maximum) {",
  "    if (softness <= 0.0) return 0.0;",
  "    return 1.0 - smoothstep(maximum, maximum + softness, value);",
  "  }",
  "  return 1.0;",
  "}",
  "float hueRangeMask(float hue, float saturation, vec3 key){",
  "  float distance = abs(fract(hue - key.x + 0.5) - 0.5) * 360.0;",
  "  float range = key.y * 180.0;",
  "  float softness = key.z * 180.0;",
  "  if (range < 179.999 && saturation < 0.001) return 0.0;",
  "  if (distance <= range) return 1.0;",
  "  if (softness <= 0.0) return 0.0;",
  "  return 1.0 - smoothstep(range, range + softness, distance);",
  "}",
  "vec3 applySecondary(vec3 color, float index){",
  "  float base = index * 5.0;",
  "  vec4 hueKey = advancedConfig(base);",
  "  vec4 saturationKey = advancedConfig(base + 1.0);",
  "  vec4 lumaKey = advancedConfig(base + 2.0);",
  "  vec4 correction = advancedConfig(base + 3.0);",
  "  vec4 tintCorrection = advancedConfig(base + 4.0);",
  "  vec3 hsv = rgbToHsv(clamp(color, 0.0, 1.0));",
  "  float luma = lumaOf(color);",
  "  float mask = hueRangeMask(hsv.x, hsv.y, hueKey.rgb);",
  "  mask *= softRangeMask(hsv.y, saturationKey.x, saturationKey.y, saturationKey.z * 0.5);",
  "  mask *= softRangeMask(luma, lumaKey.x, lumaKey.y, lumaKey.z * 0.5);",
  "  if (mask <= 0.0) return color;",
  "  hsv.x = fract(hsv.x + decodeSigned(correction.x) * 0.5);",
  "  vec3 corrected = hsvToRgb(hsv);",
  "  float correctedLuma = lumaOf(corrected);",
  "  corrected = mix(vec3(correctedLuma), corrected, max(0.0, 1.0 + decodeSigned(correction.y)));",
  "  corrected += vec3(decodeSigned(correction.z));",
  "  float temperature = decodeSigned(correction.w);",
  "  float tint = decodeSigned(tintCorrection.x);",
  "  corrected.r += temperature * 0.08 + tint * 0.04;",
  "  corrected.b -= temperature * 0.08 - tint * 0.04;",
  "  corrected.g -= tint * 0.08;",
  "  return mix(color, corrected, mask);",
  "}",
  "vec3 applyAdvancedGrade(vec3 color){",
  "  color = applyTonalWheels(color);",
  "  color = applyRgbCurves(color);",
  "  color = applyHueCurves(color);",
  "#ifdef HF_STAGE_SECONDARIES",
  "  if (u_secondaryCount > 0.5) color = applySecondary(color, 0.0);",
  "  if (u_secondaryCount > 1.5) color = applySecondary(color, 1.0);",
  "  if (u_secondaryCount > 2.5) color = applySecondary(color, 2.0);",
  "  if (u_secondaryCount > 3.5) color = applySecondary(color, 3.0);",
  "#endif",
  "  return color;",
  "}",
  "vec3 sampleLut(float r, float g, float b){",
  "  float size = max(u_lutSize, 2.0);",
  "  float x = (r + b * size + 0.5) / max(u_lutTextureSize.x, 1.0);",
  "  float y = (g + 0.5) / max(u_lutTextureSize.y, 1.0);",
  "  return texture2D(u_lut, vec2(x, y)).rgb;",
  "}",
  "#ifdef HF_STAGE_LUT",
  "vec3 applyLut(vec3 color){",
  "  if (u_lutEnabled < 0.5) return color;",
  "  float size = max(u_lutSize, 2.0);",
  "  vec3 span = max(u_lutDomainMax - u_lutDomainMin, vec3(0.00001));",
  "  vec3 scaled = clamp((color - u_lutDomainMin) / span, 0.0, 1.0) * (size - 1.0);",
  "  vec3 lo = floor(scaled);",
  "  vec3 hi = min(lo + 1.0, vec3(size - 1.0));",
  "  vec3 f = scaled - lo;",
  "  vec3 c000 = sampleLut(lo.r, lo.g, lo.b);",
  "  vec3 c100 = sampleLut(hi.r, lo.g, lo.b);",
  "  vec3 c010 = sampleLut(lo.r, hi.g, lo.b);",
  "  vec3 c110 = sampleLut(hi.r, hi.g, lo.b);",
  "  vec3 c001 = sampleLut(lo.r, lo.g, hi.b);",
  "  vec3 c101 = sampleLut(hi.r, lo.g, hi.b);",
  "  vec3 c011 = sampleLut(lo.r, hi.g, hi.b);",
  "  vec3 c111 = sampleLut(hi.r, hi.g, hi.b);",
  "  vec3 c00 = mix(c000, c100, f.r);",
  "  vec3 c10 = mix(c010, c110, f.r);",
  "  vec3 c01 = mix(c001, c101, f.r);",
  "  vec3 c11 = mix(c011, c111, f.r);",
  "  vec3 c0 = mix(c00, c10, f.g);",
  "  vec3 c1 = mix(c01, c11, f.g);",
  "  vec3 lutColor = mix(c0, c1, f.b);",
  "  return mix(color, lutColor, clamp(u_lutIntensity, 0.0, 1.0));",
  "}",
  "#else",
  "vec3 applyLut(vec3 color){ return color; }",
  "#endif",
  "vec3 applyPrimaryGrade(vec3 color){",
  "  color *= pow(2.0, u_exposure);",
  "  float y = lumaOf(color);",
  "  float shadowMask = 1.0 - smoothstep(0.0, 0.65, y);",
  "  float highlightMask = smoothstep(0.35, 1.0, y);",
  "  color += u_shadows * 0.35 * shadowMask;",
  "  color += u_highlights * 0.35 * highlightMask;",
  "  float blackPoint = clamp(u_blacks * 0.18, -0.18, 0.18);",
  "  float whitePoint = clamp(1.0 - u_whites * 0.18, 0.82, 1.18);",
  "  color = (color - blackPoint) / max(whitePoint - blackPoint, 0.2);",
  "  color.r += u_temperature * 0.08 + u_tint * 0.04;",
  "  color.b -= u_temperature * 0.08 - u_tint * 0.04;",
  "  color.g -= u_tint * 0.08;",
  "  color = (color - 0.5) * max(0.0, 1.0 + u_contrast) + 0.5;",
  "  float satLuma = lumaOf(color);",
  "  float currentSat = clamp(colorSaturation(color), 0.0, 1.0);",
  "  float skinLike = smoothstep(0.02, 0.18, color.r - color.g) * smoothstep(0.0, 0.16, color.g - color.b) * smoothstep(0.18, 0.82, satLuma);",
  "  float vibranceWeight = (1.0 - currentSat * 0.72) * mix(1.0, 0.55, skinLike);",
  "  color = mix(vec3(satLuma), color, max(0.0, 1.0 + u_vibrance * vibranceWeight));",
  "  color = mix(vec3(satLuma), color, max(0.0, 1.0 + u_saturation));",
  "  return color;",
  "}",
  "vec3 applyColorGrade(vec3 color){",
  "  color = applyPrimaryGrade(color);",
  "  color = applyAdvancedGrade(color);",
  "  return clamp(applyLut(clamp(color, 0.0, 1.0)), 0.0, 1.0);",
  "}",
  "#ifdef HF_STAGE_DITHER",
  "vec3 applyDither(vec3 source, float amount){",
  "  if (amount <= 0.0) return source;",
  "  float scale = max(min(u_resolution.x, u_resolution.y) / 540.0, 0.25);",
  "  float pixelSize = mix(1.0, 5.0, clamp(u_ditherSize, 0.0, 1.0)) * scale;",
  "  vec2 block = floor(gl_FragCoord.xy / max(pixelSize, 1.0));",
  "  float levels = clamp(u_paletteSize, 2.0, 6.0);",
  "  float index = floor(clamp(lumaOf(source) * (levels - 1.0) + bayer4(block), 0.0, levels - 1.0));",
  "  return mix(source, paletteColor(index), amount);",
  "}",
  "#else",
  "vec3 applyDither(vec3 source, float amount){ return source; }",
  "#endif",
  "vec2 asciiEdgeDirection(vec2 uv, vec2 stepUv){",
  "  float topLeft = bt601Luma(sampleMedia(uv + vec2(-stepUv.x, -stepUv.y)).rgb);",
  "  float top = bt601Luma(sampleMedia(uv + vec2(0.0, -stepUv.y)).rgb);",
  "  float topRight = bt601Luma(sampleMedia(uv + vec2(stepUv.x, -stepUv.y)).rgb);",
  "  float left = bt601Luma(sampleMedia(uv + vec2(-stepUv.x, 0.0)).rgb);",
  "  float right = bt601Luma(sampleMedia(uv + vec2(stepUv.x, 0.0)).rgb);",
  "  float bottomLeft = bt601Luma(sampleMedia(uv + vec2(-stepUv.x, stepUv.y)).rgb);",
  "  float bottom = bt601Luma(sampleMedia(uv + vec2(0.0, stepUv.y)).rgb);",
  "  float bottomRight = bt601Luma(sampleMedia(uv + stepUv).rgb);",
  "  float x = -topLeft - 2.0 * left - bottomLeft + topRight + 2.0 * right + bottomRight;",
  "  float y = -topLeft - 2.0 * top - topRight + bottomLeft + 2.0 * bottom + bottomRight;",
  "  return vec2(x, y);",
  "}",
  "vec2 rotateAsciiUv(vec2 uv, float angle){",
  "  float cosine = cos(angle);",
  "  float sine = sin(angle);",
  "  vec2 centered = uv - 0.5;",
  "  return vec2(centered.x * cosine - centered.y * sine, centered.x * sine + centered.y * cosine) + 0.5;",
  "}",
  "#ifdef HF_STAGE_ASCII",
  "vec3 applyAscii(vec3 source, float amount){",
  "  if (amount <= 0.0) return source;",
  "  float scale = max(min(u_resolution.x, u_resolution.y) / 540.0, 0.25);",
  "  float cellHeight = mix(4.0, 80.0, clamp(u_asciiSize, 0.0, 1.0)) * scale;",
  "  vec2 cellSize = vec2(cellHeight);",
  "  vec2 cell = floor(gl_FragCoord.xy / cellSize);",
  "  vec2 cellVuv = (cell + 0.5) * cellSize / max(u_resolution, vec2(1.0));",
  "  vec2 cellUv = (cellVuv - u_uvOffset) / u_uvScale;",
  "  cellUv = applyCrtWarp(cellUv);",
  "  vec3 cellColor = applyColorGrade(sampleMedia(cellUv).rgb);",
  "  float brightness = bt601Luma(cellColor);",
  "  float invert = step(0.5, u_asciiInvert);",
  "  brightness = mix(brightness, 1.0 - brightness, invert);",
  "  vec2 glyphUv = fract(gl_FragCoord.xy / cellSize);",
  "  float rotation = clamp(u_asciiRotation, 0.0, 1.0);",
  "  if (rotation > 0.0) {",
  "    vec2 cellStepUv = cellSize / max(u_resolution * u_uvScale, vec2(1.0));",
  "    vec2 edge = asciiEdgeDirection(cellUv, cellStepUv);",
  "    if (length(edge) > 0.1) glyphUv = mix(glyphUv, rotateAsciiUv(glyphUv, atan(edge.y, edge.x)), rotation);",
  "  }",
  "  float ink = asciiStyleSample(floor(u_asciiStyle + 0.5), brightness, glyphUv);",
  "  vec3 background = paletteColor(0.0);",
  "  vec3 inkColor = mix(paletteColor(max(u_paletteSize - 1.0, 1.0)), cellColor, clamp(u_asciiColor, 0.0, 1.0));",
  "  vec3 asciiColor = mix(background, inkColor, ink);",
  "  return mix(source, asciiColor, amount);",
  "}",
  "#else",
  "vec3 applyAscii(vec3 source, float amount){ return source; }",
  "#endif",
  "#ifdef HF_STAGE_SCANLINES",
  "vec3 applyScanlines(vec3 source, float amount){",
  "  if (amount <= 0.0) return source;",
  "  float count = mix(50.0, 500.0, clamp(u_scanlineCount, 0.0, 1.0));",
  "  float softness = clamp(u_scanlineSoftness, 0.0, 1.0);",
  "  float wave = 0.5 + 0.5 * sin(v_uv.y * count * PI);",
  "  float line = mix(1.0 - wave, pow(1.0 - wave, 2.2), softness);",
  "  return source * (1.0 - line * amount);",
  "}",
  "#else",
  "vec3 applyScanlines(vec3 source, float amount){ return source; }",
  "#endif",
  "void main(){",
  "  vec2 uv = (v_uv - u_uvOffset) / u_uvScale;",
  "  if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) {",
  "    gl_FragColor = vec4(0.0);",
  "    return;",
  "  }",
  "#ifdef HF_STAGE_COMPARE",
  "  vec4 originalSample = sampleSource(uv);",
  "#endif",
  "  uv = applyCrtWarp(uv);",
  "#ifdef HF_STAGE_CRT",
  "  vec2 displayEdge = smoothstep(vec2(0.0), vec2(0.006), uv) * (1.0 - smoothstep(vec2(0.994), vec2(1.0), uv));",
  "  float displayMask = displayEdge.x * displayEdge.y;",
  "#endif",
  "  vec4 sampleColor = sampleMedia(uv);",
  "  sampleColor = sampleChromaticMedia(uv, sampleColor);",
  "  sampleColor.rgb = applyDigitalGlitch(uv, sampleColor.rgb);",
  "#ifdef HF_STAGE_COMPARE",
  "  vec3 original = originalSample.rgb;",
  "#endif",
  "  vec3 color = mix(sampleColor.rgb, applyColorGrade(sampleColor.rgb), u_intensity);",
  "#ifdef HF_STAGE_GRAIN",
  "  float grainAmount = clamp(u_grain, 0.0, 1.0);",
  "  if (grainAmount > 0.0) {",
  "    float grainPixelSize = mix(1.0, 6.0, clamp(u_grainSize, 0.0, 1.0));",
  "    vec2 grainCoord = floor(gl_FragCoord.xy / grainPixelSize) + vec2(u_grainSeed, u_grainSeed * 1.37);",
  "    float grainBase = grainHash(grainCoord) - grainHash(grainCoord + vec2(19.19, 73.31));",
  "    float grainFine = grainHash(gl_FragCoord.xy + vec2(u_grainSeed * 2.11, u_grainSeed * 0.71)) - 0.5;",
  "    float grain = mix(grainBase * 0.7, grainBase + grainFine * 0.35, clamp(u_grainRoughness, 0.0, 1.0));",
  "    float grainLuma = lumaOf(color);",
  "    float grainMask = smoothstep(0.02, 0.55, grainLuma) * (1.0 - smoothstep(0.88, 1.0, grainLuma));",
  "    color += grain * grainAmount * mix(0.025, 0.08, grainMask);",
  "  }",
  "#endif",
  "#ifdef HF_STAGE_FILM_ARTIFACTS",
  "  float filmArtifacts = clamp(u_filmArtifacts, 0.0, 1.0);",
  "  if (filmArtifacts > 0.0) {",
  "    float filmFrame = floor(u_grainSeed);",
  "    float dust = dustMask(v_uv, floor(filmFrame / 3.0));",
  "    float dustTone = grainHash(vec2(floor(filmFrame / 3.0), 8.0));",
  "    color = mix(color, vec3(dustTone > 0.5 ? 0.95 : 0.02), dust * 0.72 * filmArtifacts);",
  "    float scratchBucket = floor(filmFrame / 12.0);",
  "    float scratchX = grainHash(vec2(scratchBucket, 4.2));",
  "    float scratchLife = step(0.78, grainHash(vec2(scratchBucket, 8.4)));",
  "    float scratch = (1.0 - smoothstep(0.0, 1.4 / max(u_resolution.x, 1.0), abs(v_uv.x - scratchX))) * scratchLife;",
  "    color = mix(color, vec3(0.94, 0.88, 0.76), scratch * 0.28 * filmArtifacts);",
  "  }",
  "#endif",
  "  color = applyMonoScreen(clamp(color, 0.0, 1.0), clamp(u_monoScreen, 0.0, 1.0));",
  "  color = applyEngraving(clamp(color, 0.0, 1.0), clamp(u_engraving, 0.0, 1.0));",
  "  color = applyCrosshatch(uv, clamp(color, 0.0, 1.0), clamp(u_crosshatch, 0.0, 1.0));",
  "  color = applyHalftone(clamp(color, 0.0, 1.0), clamp(u_halftone, 0.0, 1.0));",
  "  color = applyTwoInkPrint(clamp(color, 0.0, 1.0), clamp(u_twoInkPrint, 0.0, 1.0));",
  "  color = applyDither(clamp(color, 0.0, 1.0), clamp(u_dither, 0.0, 1.0));",
  "  color = applyAscii(clamp(color, 0.0, 1.0), clamp(u_ascii, 0.0, 1.0));",
  "#ifdef HF_STAGE_BLOOM",
  "  if (u_bloomReady > 0.5 && u_bloom > 0.0) color += sampleBloom(uv) * u_bloom;",
  "#endif",
  "  color = applyScanlines(clamp(color, 0.0, 1.0), clamp(u_scanlines, 0.0, 1.0));",
  "#ifdef HF_STAGE_VIGNETTE",
  "  vec2 vignetteAspect = u_resolution.x > u_resolution.y",
  "    ? vec2(u_resolution.x / max(u_resolution.y, 1.0), 1.0)",
  "    : vec2(1.0, u_resolution.y / max(u_resolution.x, 1.0));",
  "  vec2 vignetteUv = abs((v_uv - vec2(0.5)) * 2.0) * vignetteAspect;",
  "  float vignettePower = mix(8.0, 1.8, clamp(u_vignetteRoundness * 0.5 + 0.5, 0.0, 1.0));",
  "  float vignetteDistance = pow(pow(vignetteUv.x, vignettePower) + pow(vignetteUv.y, vignettePower), 1.0 / vignettePower);",
  "  float vignetteMidpoint = mix(0.22, 1.08, clamp(u_vignetteMidpoint, 0.0, 1.0));",
  "  float vignetteFeather = mix(0.08, 0.72, clamp(u_vignetteFeather, 0.0, 1.0));",
  "  float vignetteMask = smoothstep(vignetteMidpoint, vignetteMidpoint + vignetteFeather, vignetteDistance);",
  "  color *= 1.0 - vignetteMask * clamp(u_vignette, 0.0, 1.0) * 0.75;",
  "#endif",
  "#ifdef HF_STAGE_CRT",
  "  float warpActive = step(0.0001, u_crtCurvature);",
  "  color *= mix(1.0, displayMask, warpActive);",
  "#endif",
  "  vec3 graded = clamp(color, 0.0, 1.0);",
  "#ifdef HF_STAGE_COMPARE",
  "  if (u_compareEnabled > 0.5) {",
  "    float pos = clamp(u_comparePosition, 0.0, 1.0);",
  "    float softness = max(u_compareSoftness, 0.00001);",
  "    float afterMask = smoothstep(pos - softness, pos + softness, v_uv.x);",
  "    vec3 splitColor = mix(original, graded, afterMask);",
  "    float lineMask = 0.0;",
  "    if (u_compareLineWidth > 0.0) {",
  "      float lineWidth = max(u_compareLineWidth / max(u_resolution.x, 1.0), 0.00001);",
  "      lineMask = 1.0 - smoothstep(lineWidth, lineWidth * 1.8, abs(v_uv.x - pos));",
  "    }",
  "    gl_FragColor = vec4(mix(splitColor, vec3(1.0), lineMask * 0.82), sampleColor.a);",
  "    return;",
  "  }",
  "#endif",
  "  gl_FragColor = vec4(graded, sampleColor.a);",
  "}",
].join("\n");

type FragmentShaderStage = readonly [
  define: string,
  active: (grading: ResolvedHfColorGrading, compare: RuntimeColorGradingCompareState) => boolean,
];

/** Software GL pays for a stage even at 0, so each grade compiles only the stages it enables. */
const FRAGMENT_SHADER_STAGES: readonly FragmentShaderStage[] = [
  ["HF_STAGE_BLUR", (grading) => grading.effects.blur > 0],
  ["HF_STAGE_KUWAHARA", (grading) => grading.effects.kuwahara > 0],
  ["HF_STAGE_PIXELATE", (grading) => grading.effects.pixelate > 0],
  ["HF_STAGE_TAPE", (grading) => grading.effects.tapeDamage > 0],
  ["HF_STAGE_CHROMA_BLEED", (grading) => grading.effects.chromaBleed > 0],
  ["HF_STAGE_CHROMATIC", (grading) => grading.effects.chromaticAberration > 0],
  ["HF_STAGE_CRT", (grading) => grading.effects.crtCurvature > 0],
  ["HF_STAGE_GLITCH", (grading) => grading.effects.digitalGlitch > 0],
  ["HF_STAGE_GRAIN", (grading) => grading.details.grain > 0],
  ["HF_STAGE_FILM_ARTIFACTS", (grading) => grading.effects.filmArtifacts > 0],
  ["HF_STAGE_MONO_SCREEN", (grading) => grading.effects.monoScreen > 0],
  ["HF_STAGE_ENGRAVING", (grading) => grading.effects.engraving > 0],
  ["HF_STAGE_CROSSHATCH", (grading) => grading.effects.crosshatch > 0],
  ["HF_STAGE_HALFTONE", (grading) => grading.effects.halftone > 0],
  ["HF_STAGE_TWO_INK_PRINT", (grading) => grading.effects.twoInkPrint > 0],
  ["HF_STAGE_DITHER", (grading) => grading.effects.dither > 0],
  ["HF_STAGE_ASCII", (grading) => grading.effects.ascii > 0],
  ["HF_STAGE_BLOOM", (grading) => grading.effects.bloom > 0],
  ["HF_STAGE_SCANLINES", (grading) => grading.effects.scanlines > 0],
  ["HF_STAGE_VIGNETTE", (grading) => grading.details.vignette > 0],
  [
    "HF_STAGE_TONAL_WHEELS",
    (grading) =>
      grading.wheels.shadows.amount !== 0 ||
      grading.wheels.shadows.level !== 0 ||
      grading.wheels.midtones.amount !== 0 ||
      grading.wheels.midtones.level !== 0 ||
      grading.wheels.highlights.amount !== 0 ||
      grading.wheels.highlights.level !== 0,
  ],
  ["HF_STAGE_RGB_CURVES", (grading) => advancedGradeState(grading).rgbCurvesEnabled],
  ["HF_STAGE_HUE_CURVES", (grading) => advancedGradeState(grading).hueCurvesEnabled],
  ["HF_STAGE_SECONDARIES", (grading) => advancedGradeState(grading).secondaryCount > 0],
  ["HF_STAGE_LUT", (grading) => grading.lut !== null],
  ["HF_STAGE_COMPARE", (_grading, compare) => compare.enabled],
];

function fragmentShaderStageDefines(
  grading: ResolvedHfColorGrading,
  compare: RuntimeColorGradingCompareState,
): string {
  let defines = "";
  for (const [define, active] of FRAGMENT_SHADER_STAGES) {
    if (active(grading, compare)) defines += `#define ${define}\n`;
  }
  return defines;
}

const ALL_FRAGMENT_SHADER_STAGE_DEFINES = FRAGMENT_SHADER_STAGES.map(
  ([define]) => `#define ${define}\n`,
).join("");

const MAX_PREVIEW_CANDIDATES = 32;

const MAX_CACHED_MAIN_SHADERS = MAX_PREVIEW_CANDIDATES;

const BLUR_FRAGMENT_SHADER = [
  "#ifdef GL_FRAGMENT_PRECISION_HIGH",
  "precision highp float;",
  "#else",
  "precision mediump float;",
  "#endif",
  "varying vec2 v_uv;",
  "uniform sampler2D u_source;",
  "uniform vec2 u_resolution;",
  "uniform vec2 u_direction;",
  "uniform float u_radius;",
  "uniform float u_threshold;",
  "#ifdef HF_BLOOM_PASS",
  "vec3 readBloomSource(vec2 uv){",
  "  vec3 rgb = texture2D(u_source, clamp(uv, vec2(0.0), vec2(1.0))).rgb;",
  "#ifdef HF_BLOOM_THRESHOLD",
  "  if (dot(rgb, vec3(0.299, 0.587, 0.114)) <= u_threshold) return vec3(0.0);",
  "#endif",
  "  return rgb;",
  "}",
  "void main(){",
  "  vec2 stepUv = u_direction * max(u_radius, 0.0) / max(u_resolution, vec2(1.0)) * 0.5;",
  "  vec3 bloom = readBloomSource(v_uv) * 0.227027;",
  "  bloom += readBloomSource(v_uv + stepUv) * 0.1945946;",
  "  bloom += readBloomSource(v_uv - stepUv) * 0.1945946;",
  "  bloom += readBloomSource(v_uv + stepUv * 2.0) * 0.1216216;",
  "  bloom += readBloomSource(v_uv - stepUv * 2.0) * 0.1216216;",
  "  bloom += readBloomSource(v_uv + stepUv * 3.0) * 0.054054;",
  "  bloom += readBloomSource(v_uv - stepUv * 3.0) * 0.054054;",
  "  bloom += readBloomSource(v_uv + stepUv * 4.0) * 0.016216;",
  "  bloom += readBloomSource(v_uv - stepUv * 4.0) * 0.016216;",
  "  gl_FragColor = vec4(bloom, 1.0);",
  "}",
  "#else",
  "vec4 readSource(vec2 uv){",
  "  vec4 color = texture2D(u_source, clamp(uv, vec2(0.0), vec2(1.0)));",
  "  color.rgb *= color.a;",
  "  return color;",
  "}",
  "void main(){",
  "  vec2 stepUv = u_direction * max(u_radius, 0.0) / max(u_resolution, vec2(1.0)) / 12.0;",
  "  vec4 color = readSource(v_uv) * 0.08077993;",
  "  color += readSource(v_uv + stepUv * 1.0) * 0.07918038;",
  "  color += readSource(v_uv - stepUv * 1.0) * 0.07918038;",
  "  color += readSource(v_uv + stepUv * 2.0) * 0.07456928;",
  "  color += readSource(v_uv - stepUv * 2.0) * 0.07456928;",
  "  color += readSource(v_uv + stepUv * 3.0) * 0.06747307;",
  "  color += readSource(v_uv - stepUv * 3.0) * 0.06747307;",
  "  color += readSource(v_uv + stepUv * 4.0) * 0.05865827;",
  "  color += readSource(v_uv - stepUv * 4.0) * 0.05865827;",
  "  color += readSource(v_uv + stepUv * 5.0) * 0.04899551;",
  "  color += readSource(v_uv - stepUv * 5.0) * 0.04899551;",
  "  color += readSource(v_uv + stepUv * 6.0) * 0.03931982;",
  "  color += readSource(v_uv - stepUv * 6.0) * 0.03931982;",
  "  color += readSource(v_uv + stepUv * 7.0) * 0.03031761;",
  "  color += readSource(v_uv - stepUv * 7.0) * 0.03031761;",
  "  color += readSource(v_uv + stepUv * 8.0) * 0.02245983;",
  "  color += readSource(v_uv - stepUv * 8.0) * 0.02245983;",
  "  color += readSource(v_uv + stepUv * 9.0) * 0.01598624;",
  "  color += readSource(v_uv - stepUv * 9.0) * 0.01598624;",
  "  color += readSource(v_uv + stepUv * 10.0) * 0.01093238;",
  "  color += readSource(v_uv - stepUv * 10.0) * 0.01093238;",
  "  color += readSource(v_uv + stepUv * 11.0) * 0.00718308;",
  "  color += readSource(v_uv - stepUv * 11.0) * 0.00718308;",
  "  color += readSource(v_uv + stepUv * 12.0) * 0.00453456;",
  "  color += readSource(v_uv - stepUv * 12.0) * 0.00453456;",
  "  if (color.a > 0.0001) color.rgb /= color.a;",
  "  gl_FragColor = color;",
  "}",
  "#endif",
].join("\n");

const KUWAHARA_HORIZONTAL_FRAGMENT_SHADER = [
  "#ifdef GL_FRAGMENT_PRECISION_HIGH",
  "precision highp float;",
  "#else",
  "precision mediump float;",
  "#endif",
  "varying vec2 v_uv;",
  "uniform sampler2D u_source;",
  "uniform sampler2D u_blurSource;",
  "uniform vec2 u_texel;",
  "uniform vec2 u_uvScale;",
  "uniform vec2 u_uvOffset;",
  "uniform float u_blurReady;",
  "uniform float u_blur;",
  "uniform float u_kuwaharaRadius;",
  "vec3 readPrepared(vec2 displayUv){",
  "  vec2 uv = (displayUv - u_uvOffset) / u_uvScale;",
  "  vec3 color = texture2D(u_source, clamp(uv, vec2(0.0), vec2(1.0))).rgb;",
  "  if (u_blurReady > 0.5 && u_blur > 0.0) {",
  "    vec3 blurred = texture2D(u_blurSource, clamp(uv, vec2(0.0), vec2(1.0))).rgb;",
  "    color = mix(color, blurred, clamp(u_blur, 0.0, 1.0));",
  "  }",
  "  return color;",
  "}",
  "void main(){",
  "  float radius = floor(mix(2.0, 16.0, clamp(u_kuwaharaRadius, 0.0, 1.0)) + 0.5);",
  "  vec3 sum = vec3(0.0);",
  "  float sumSquares = 0.0;",
  "  float count = 0.0;",
  "  for (int offset = 0; offset <= 16; offset++) {",
  "    if (float(offset) > radius) continue;",
  "    vec3 color = readPrepared(v_uv + vec2(float(offset), 0.0) * u_texel);",
  "    sum += color;",
  "    sumSquares += dot(color, color) / 3.0;",
  "    count += 1.0;",
  "  }",
  "  gl_FragColor = vec4(sum / count, sumSquares / count);",
  "}",
].join("\n");

const KUWAHARA_RESOLVE_FRAGMENT_SHADER = [
  "#ifdef GL_FRAGMENT_PRECISION_HIGH",
  "precision highp float;",
  "#else",
  "precision mediump float;",
  "#endif",
  "varying vec2 v_uv;",
  "uniform sampler2D u_kuwaharaMoments;",
  "uniform vec2 u_texel;",
  "uniform float u_kuwaharaRadius;",
  "uniform float u_kuwaharaSharpness;",
  "uniform float u_kuwaharaSaturation;",
  "void main(){",
  "  float radius = floor(mix(2.0, 16.0, clamp(u_kuwaharaRadius, 0.0, 1.0)) + 0.5);",
  "  vec2 origins[4];",
  "  origins[0] = vec2(-radius, -radius);",
  "  origins[1] = vec2(0.0, -radius);",
  "  origins[2] = vec2(-radius, 0.0);",
  "  origins[3] = vec2(0.0, 0.0);",
  "  vec3 means[4];",
  "  float variances[4];",
  "  float minVariance = 1.0;",
  "  for (int quadrant = 0; quadrant < 4; quadrant++) {",
  "    vec4 moment = vec4(0.0);",
  "    float count = 0.0;",
  "    for (int offset = 0; offset <= 16; offset++) {",
  "      if (float(offset) > radius) continue;",
  "      vec2 sampleOffset = origins[quadrant] + vec2(0.0, float(offset));",
  "      moment += texture2D(u_kuwaharaMoments, clamp(v_uv + sampleOffset * u_texel, vec2(0.0), vec2(1.0)));",
  "      count += 1.0;",
  "    }",
  "    moment /= count;",
  "    vec3 mean = moment.rgb;",
  "    float meanSquare = moment.a * 3.0;",
  "    float variance = max(meanSquare - dot(mean, mean), 0.0);",
  "    means[quadrant] = mean;",
  "    variances[quadrant] = variance;",
  "    minVariance = min(minVariance, variance);",
  "  }",
  "  float exponent = 1.0 + clamp(u_kuwaharaSharpness, 0.0, 1.0) * 8.0;",
  "  vec3 result = vec3(0.0);",
  "  float totalWeight = 0.0;",
  "  for (int quadrant = 0; quadrant < 4; quadrant++) {",
  "    float weight = pow((minVariance + 0.0001) / (variances[quadrant] + 0.0001), exponent);",
  "    result += means[quadrant] * weight;",
  "    totalWeight += weight;",
  "  }",
  "  result /= max(totalWeight, 0.0001);",
  "  float luma = dot(result, vec3(0.2126, 0.7152, 0.0722));",
  "  float saturation = clamp(u_kuwaharaSaturation, 0.0, 1.0) * 2.0;",
  "  gl_FragColor = vec4(clamp(mix(vec3(luma), result, saturation), 0.0, 1.0), 1.0);",
  "}",
].join("\n");

const COLOR_GRADING_SOURCE_SELECTOR = HF_COLOR_GRADING_SOURCE_TAGS.flatMap((tag) => [
  `${tag}[${HF_COLOR_GRADING_ATTR}]`,
  `${tag}[${HF_COLOR_GROUP_ATTR}]`,
]).join(", ");

function isColorGradingMediaElement(value: Element): value is ColorGradingMediaElement {
  return (
    isHtmlElement(value) &&
    (HF_COLOR_GRADING_SOURCE_TAGS as readonly string[]).includes(value.localName)
  );
}

function isVisibleForColorGrading(element: ColorGradingMediaElement): boolean {
  const style = window.getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden";
}

function compileShader(
  gl: WebGLRenderingContext,
  source: string,
  type: number,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    swallow("runtime.colorGrading.compileShader", gl.getShaderInfoLog(shader));
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function createProgram(
  gl: WebGLRenderingContext,
  fragmentSource = FRAGMENT_SHADER,
): WebGLProgram | null {
  const vertex = compileShader(gl, VERTEX_SHADER, gl.VERTEX_SHADER);
  const fragment = compileShader(gl, fragmentSource, gl.FRAGMENT_SHADER);
  if (!vertex || !fragment) {
    if (vertex) gl.deleteShader(vertex);
    if (fragment) gl.deleteShader(fragment);
    return null;
  }
  const program = gl.createProgram();
  if (!program) return null;
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    swallow("runtime.colorGrading.linkProgram", gl.getProgramInfoLog(program));
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

function createTexture(
  gl: WebGLRenderingContext,
  filter: number = gl.LINEAR,
  type: number = gl.UNSIGNED_BYTE,
): WebGLTexture | null {
  const texture = gl.createTexture();
  if (!texture) return null;
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, type, null);
  return texture;
}

function createBlurProgramInfo(
  gl: WebGLRenderingContext,
  quad: WebGLBuffer,
  defines = "",
): BlurProgramInfo | null {
  const program = createProgram(gl, `${defines}${BLUR_FRAGMENT_SHADER}`);
  if (!program) return null;
  return {
    program,
    quad,
    position: gl.getAttribLocation(program, "a_pos"),
    source: gl.getUniformLocation(program, "u_source"),
    resolution: gl.getUniformLocation(program, "u_resolution"),
    direction: gl.getUniformLocation(program, "u_direction"),
    radius: gl.getUniformLocation(program, "u_radius"),
    threshold: gl.getUniformLocation(program, "u_threshold"),
  };
}

function createKuwaharaHorizontalProgramInfo(
  gl: WebGLRenderingContext,
  quad: WebGLBuffer,
): KuwaharaHorizontalProgramInfo | null {
  const program = createProgram(gl, KUWAHARA_HORIZONTAL_FRAGMENT_SHADER);
  if (!program) return null;
  return {
    program,
    quad,
    position: gl.getAttribLocation(program, "a_pos"),
    source: gl.getUniformLocation(program, "u_source"),
    blurSource: gl.getUniformLocation(program, "u_blurSource"),
    texel: gl.getUniformLocation(program, "u_texel"),
    uvScale: gl.getUniformLocation(program, "u_uvScale"),
    uvOffset: gl.getUniformLocation(program, "u_uvOffset"),
    blurReady: gl.getUniformLocation(program, "u_blurReady"),
    blur: gl.getUniformLocation(program, "u_blur"),
    radius: gl.getUniformLocation(program, "u_kuwaharaRadius"),
  };
}

function createKuwaharaResolveProgramInfo(
  gl: WebGLRenderingContext,
  quad: WebGLBuffer,
): KuwaharaResolveProgramInfo | null {
  const program = createProgram(gl, KUWAHARA_RESOLVE_FRAGMENT_SHADER);
  if (!program) return null;
  return {
    program,
    quad,
    position: gl.getAttribLocation(program, "a_pos"),
    moments: gl.getUniformLocation(program, "u_kuwaharaMoments"),
    texel: gl.getUniformLocation(program, "u_texel"),
    radius: gl.getUniformLocation(program, "u_kuwaharaRadius"),
    sharpness: gl.getUniformLocation(program, "u_kuwaharaSharpness"),
    saturation: gl.getUniformLocation(program, "u_kuwaharaSaturation"),
  };
}

function createRenderTarget(
  gl: WebGLRenderingContext,
  type: number = gl.UNSIGNED_BYTE,
  filter: number = gl.LINEAR,
): RenderTarget | null {
  const texture = createTexture(gl, filter, type);
  const framebuffer = gl.createFramebuffer();
  if (!texture || !framebuffer) {
    if (texture) gl.deleteTexture(texture);
    if (framebuffer) gl.deleteFramebuffer(framebuffer);
    return null;
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  if (status !== gl.FRAMEBUFFER_COMPLETE) {
    gl.deleteTexture(texture);
    gl.deleteFramebuffer(framebuffer);
    return null;
  }
  return { texture, framebuffer, type, width: 1, height: 1 };
}

function resizeRenderTarget(
  gl: WebGLRenderingContext,
  target: RenderTarget,
  width: number,
  height: number,
): void {
  if (target.width === width && target.height === height) return;
  target.width = width;
  target.height = height;
  gl.bindTexture(gl.TEXTURE_2D, target.texture);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, target.type, null);
}

function createFloatUniformBindings<K extends string>(
  gl: WebGLRenderingContext,
  program: WebGLProgram,
  keys: readonly K[],
): readonly FloatUniformBinding<K>[] {
  const bindings: FloatUniformBinding<K>[] = [];
  for (const key of keys) {
    const location = gl.getUniformLocation(program, `u_${key}`);
    if (location !== null) bindings.push([key, location]);
  }
  return bindings;
}

function deleteTextures(
  gl: WebGLRenderingContext,
  textures: readonly (WebGLTexture | null)[],
): void {
  for (const texture of textures) {
    if (texture) gl.deleteTexture(texture);
  }
}

function createMainShader(gl: WebGLRenderingContext, stageDefines: string): MainShader | null {
  const program = createProgram(gl, stageDefines + FRAGMENT_SHADER);
  if (!program) return null;
  return {
    program,
    position: gl.getAttribLocation(program, "a_pos"),
    source: gl.getUniformLocation(program, "u_source"),
    blurSource: gl.getUniformLocation(program, "u_blurSource"),
    bloomSource: gl.getUniformLocation(program, "u_bloomSource"),
    kuwaharaSource: gl.getUniformLocation(program, "u_kuwaharaSource"),
    lut: gl.getUniformLocation(program, "u_lut"),
    advanced: gl.getUniformLocation(program, "u_advanced"),
    resolution: gl.getUniformLocation(program, "u_resolution"),
    uvScale: gl.getUniformLocation(program, "u_uvScale"),
    uvOffset: gl.getUniformLocation(program, "u_uvOffset"),
    blurReady: gl.getUniformLocation(program, "u_blurReady"),
    bloomReady: gl.getUniformLocation(program, "u_bloomReady"),
    kuwaharaReady: gl.getUniformLocation(program, "u_kuwaharaReady"),
    lutEnabled: gl.getUniformLocation(program, "u_lutEnabled"),
    lutSize: gl.getUniformLocation(program, "u_lutSize"),
    lutTextureSize: gl.getUniformLocation(program, "u_lutTextureSize"),
    lutDomainMin: gl.getUniformLocation(program, "u_lutDomainMin"),
    lutDomainMax: gl.getUniformLocation(program, "u_lutDomainMax"),
    lutIntensity: gl.getUniformLocation(program, "u_lutIntensity"),
    shadowWheel: gl.getUniformLocation(program, "u_shadowWheel"),
    midtoneWheel: gl.getUniformLocation(program, "u_midtoneWheel"),
    highlightWheel: gl.getUniformLocation(program, "u_highlightWheel"),
    rgbCurvesEnabled: gl.getUniformLocation(program, "u_rgbCurvesEnabled"),
    hueCurvesEnabled: gl.getUniformLocation(program, "u_hueCurvesEnabled"),
    secondaryCount: gl.getUniformLocation(program, "u_secondaryCount"),
    adjustUniforms: createFloatUniformBindings(gl, program, HF_COLOR_GRADING_ADJUST_KEYS),
    detailUniforms: createFloatUniformBindings(gl, program, HF_COLOR_GRADING_DETAIL_KEYS),
    effectUniforms: createFloatUniformBindings(gl, program, HF_COLOR_GRADING_EFFECT_KEYS),
    grainSeed: gl.getUniformLocation(program, "u_grainSeed"),
    effectTime: gl.getUniformLocation(program, "u_effectTime"),
    paletteSize: gl.getUniformLocation(program, "u_paletteSize"),
    palette0: gl.getUniformLocation(program, "u_palette0"),
    palette1: gl.getUniformLocation(program, "u_palette1"),
    palette2: gl.getUniformLocation(program, "u_palette2"),
    palette3: gl.getUniformLocation(program, "u_palette3"),
    palette4: gl.getUniformLocation(program, "u_palette4"),
    palette5: gl.getUniformLocation(program, "u_palette5"),
    intensity: gl.getUniformLocation(program, "u_intensity"),
    compareEnabled: gl.getUniformLocation(program, "u_compareEnabled"),
    comparePosition: gl.getUniformLocation(program, "u_comparePosition"),
    compareSoftness: gl.getUniformLocation(program, "u_compareSoftness"),
    compareLineWidth: gl.getUniformLocation(program, "u_compareLineWidth"),
  };
}

function createProgramInfo(canvas: HTMLCanvasElement): {
  gl: WebGLRenderingContext;
  program: ProgramInfo;
} | null {
  const gl = canvas.getContext("webgl", {
    alpha: true,
    premultipliedAlpha: false,
  });
  if (!gl) return null;
  const program = createProgramResources(gl);
  return program ? { gl, program } : null;
}

function createProgramResources(gl: WebGLRenderingContext): ProgramInfo | null {
  const baseShader = createMainShader(gl, "");
  if (!baseShader) return null;
  const resources = createMainResources(gl);
  if (!resources) {
    gl.deleteProgram(baseShader.program);
    return null;
  }
  return { ...resources, shaders: new Map([["", baseShader]]), failedStageDefines: new Set() };
}

function createMainResources(
  gl: WebGLRenderingContext,
): Omit<ProgramInfo, "shaders" | "failedStageDefines"> | null {
  const texture = createTexture(gl);
  const lutTexture = createTexture(gl, gl.NEAREST);
  const advancedTexture = createTexture(gl, gl.NEAREST);
  if (!texture || !lutTexture || !advancedTexture) {
    deleteTextures(gl, [texture, lutTexture, advancedTexture]);
    return null;
  }
  const quad = gl.createBuffer();
  if (!quad) {
    deleteTextures(gl, [texture, lutTexture, advancedTexture]);
    return null;
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  return { texture, lutTexture, advancedTexture, advancedSignature: null, quad };
}

function useMainShader(
  gl: WebGLRenderingContext,
  program: ProgramInfo,
  grading: ResolvedHfColorGrading,
  compare: RuntimeColorGradingCompareState,
): MainShader {
  const shader = mainShaderFor(gl, program, fragmentShaderStageDefines(grading, compare));
  gl.useProgram(shader.program);
  return shader;
}

function mainShaderFor(
  gl: WebGLRenderingContext,
  program: ProgramInfo,
  requested: string,
): MainShader {
  const stageDefines = program.failedStageDefines.has(requested)
    ? ALL_FRAGMENT_SHADER_STAGE_DEFINES
    : requested;
  if (program.failedStageDefines.has(stageDefines)) {
    throw new Error("Color grading shader failed to compile");
  }
  const cached = program.shaders.get(stageDefines);
  if (cached) {
    // Re-inserting a hit keeps the Map in least-recently-used order for eviction.
    program.shaders.delete(stageDefines);
    program.shaders.set(stageDefines, cached);
    return cached;
  }
  const compiled = createMainShader(gl, stageDefines);
  if (!compiled) {
    program.failedStageDefines.add(stageDefines);
    return mainShaderFor(gl, program, ALL_FRAGMENT_SHADER_STAGE_DEFINES);
  }
  if (program.shaders.size >= MAX_CACHED_MAIN_SHADERS) {
    for (const [key, evicted] of program.shaders) {
      gl.deleteProgram(evicted.program);
      program.shaders.delete(key);
      break;
    }
  }
  program.shaders.set(stageDefines, compiled);
  return compiled;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeCompare(raw: unknown): RuntimeColorGradingCompareState {
  if (!isRecord(raw)) return { ...DEFAULT_COMPARE };
  const clampNumber = (value: unknown, fallback: number, min: number, max: number): number => {
    const parsed = typeof value === "number" ? value : Number(value);
    return Math.min(max, Math.max(min, Number.isFinite(parsed) ? parsed : fallback));
  };
  return {
    enabled: raw.enabled === true,
    position: clampNumber(raw.position, DEFAULT_COMPARE.position, 0, 1),
    softness: clampNumber(raw.softness, DEFAULT_COMPARE.softness, 0, 0.25),
    lineWidth: clampNumber(raw.lineWidth, DEFAULT_COMPARE.lineWidth, 0, 12),
  };
}

function resolveLutUrl(src: string): { href: string } | { error: string } {
  try {
    const url = new URL(src, document.baseURI);
    if (url.protocol === "data:") return { href: url.href };
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { error: "LUT must be project-local or a data URL" };
    }
    if (url.origin !== window.location.origin) {
      return { error: "Remote LUT URLs are not supported" };
    }
    return { href: url.href };
  } catch {
    return { error: "Invalid LUT URL" };
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "LUT failed to load";
}

function hashStringSeed(value: string): number {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 10000;
}

function seedForElement(element: ColorGradingMediaElement): number {
  const key =
    element.id ||
    (!isCanvasElement(element) && element.currentSrc) ||
    element.getAttribute("src") ||
    `${element.tagName}:${Array.prototype.indexOf.call(element.parentNode?.children ?? [], element)}`;
  return hashStringSeed(key);
}

function getCubeLut(src: string): LutCacheEntry {
  const resolved = resolveLutUrl(src);
  if ("error" in resolved) return { state: "error", message: resolved.error };
  const cached = LUT_CACHE.get(resolved.href);
  if (cached) return cached;

  const promise = fetch(resolved.href, { credentials: "same-origin" })
    .then((response) => {
      if (!response.ok) throw new Error(`Failed to load LUT (${response.status})`);
      return response.text();
    })
    .then((text) => parseCubeLut(text, { maxSize: DEFAULT_MAX_CUBE_LUT_SIZE }));

  const pending: LutCacheEntry = { state: "pending", promise };
  while (LUT_CACHE.size >= MAX_LUT_CACHE_ENTRIES) {
    const oldest = LUT_CACHE.keys().next().value;
    if (!oldest) break;
    LUT_CACHE.delete(oldest);
  }
  LUT_CACHE.set(resolved.href, pending);
  promise.then(
    (lut) => {
      if (LUT_CACHE.get(resolved.href) === pending) {
        LUT_CACHE.set(resolved.href, { state: "ready", lut });
      }
    },
    (err) => {
      if (LUT_CACHE.get(resolved.href) === pending) {
        LUT_CACHE.set(resolved.href, { state: "error", message: errorMessage(err) });
      }
    },
  );
  return pending;
}

function uploadEntryLut(
  entry: ColorGradingEntry,
  src: string,
  lut: CubeLut3D,
): RuntimeLutTexture | null {
  if (entry.lut?.src === src) return entry.lut;
  const { gl, program } = entry;
  const fitted = fitCubeLutToTexture(lut, gl.getParameter(gl.MAX_TEXTURE_SIZE));
  const packed = packCubeLutToRgba8(fitted);
  try {
    uploadLutTexture(gl, program.lutTexture, packed);
    entry.lut = {
      src,
      size: fitted.size,
      domainMin: lut.domainMin,
      domainMax: lut.domainMax,
      textureWidth: packed.width,
      textureHeight: packed.height,
    };
    entry.lutError = null;
    entry.lutLoadingSrc = null;
    return entry.lut;
  } catch (err) {
    entry.lut = null;
    entry.lutError = errorMessage(err);
    entry.lutLoadingSrc = null;
    swallow("runtime.colorGrading.uploadLut", err);
    return null;
  }
}

async function loadCubeLut(src: string): Promise<CubeLut3D> {
  const cached = getCubeLut(src);
  if (cached.state === "ready") return cached.lut;
  if (cached.state === "pending") return cached.promise;
  throw new Error(cached.message);
}

function uploadLutTexture(
  gl: WebGLRenderingContext,
  texture: WebGLTexture,
  packed: ReturnType<typeof packCubeLutToRgba8>,
): void {
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    packed.width,
    packed.height,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    packed.data,
  );
}

function uploadPreviewLut(
  renderer: ColorGradingPreviewRenderer,
  src: string,
  lut: CubeLut3D,
): RuntimeLutTexture {
  const { gl, program } = renderer;
  const fitted = fitCubeLutToTexture(lut, gl.getParameter(gl.MAX_TEXTURE_SIZE));
  const packed = packCubeLutToRgba8(fitted);
  uploadLutTexture(gl, program.lutTexture, packed);
  return {
    src,
    size: fitted.size,
    domainMin: lut.domainMin,
    domainMax: lut.domainMax,
    textureWidth: packed.width,
    textureHeight: packed.height,
  };
}

function destroyRenderTarget(gl: WebGLRenderingContext, target: RenderTarget): void {
  gl.deleteTexture(target.texture);
  gl.deleteFramebuffer(target.framebuffer);
}

function destroyEffectTargets(state: EffectRenderState): void {
  const targets = state.effectTargets;
  if (!targets) return;
  if (targets.blurProgram) state.gl.deleteProgram(targets.blurProgram.program);
  if (targets.bloomThresholdProgram) state.gl.deleteProgram(targets.bloomThresholdProgram.program);
  if (targets.bloomBlurProgram) state.gl.deleteProgram(targets.bloomBlurProgram.program);
  destroyRenderTarget(state.gl, targets.scratch);
  destroyRenderTarget(state.gl, targets.blur);
  if (targets.bloom) destroyRenderTarget(state.gl, targets.bloom);
  state.effectTargets = null;
}

function destroyKuwaharaTargets(state: EffectRenderState): void {
  const targets = state.kuwaharaTargets;
  if (!targets) return;
  state.gl.deleteProgram(targets.horizontalProgram.program);
  state.gl.deleteProgram(targets.resolveProgram.program);
  destroyRenderTarget(state.gl, targets.moments);
  destroyRenderTarget(state.gl, targets.output);
  state.kuwaharaTargets = null;
}

function destroyProgramResources(renderer: ColorGradingRenderer, loseContext = false): void {
  destroyEffectTargets(renderer);
  destroyKuwaharaTargets(renderer);
  destroyMainProgramResources(renderer.gl, renderer.program);
  if (loseContext) renderer.gl.getExtension("WEBGL_lose_context")?.loseContext();
}

function destroyMainProgramResources(gl: WebGLRenderingContext, program: ProgramInfo): void {
  gl.deleteTexture(program.texture);
  gl.deleteTexture(program.lutTexture);
  gl.deleteTexture(program.advancedTexture);
  gl.deleteBuffer(program.quad);
  for (const shader of program.shaders.values()) gl.deleteProgram(shader.program);
  program.shaders.clear();
}

function replaceProgramResources(entry: ColorGradingEntry): boolean {
  const program = createProgramResources(entry.gl);
  if (!program) return false;
  destroyProgramResources(entry);
  entry.program = program;
  entry.lut = null;
  entry.lutLoadingSrc = null;
  entry.lutError = null;
  entry.effectError = null;
  return true;
}

function moveToContext(
  entry: ColorGradingEntry,
  context: { canvas: HTMLCanvasElement; gl: WebGLRenderingContext },
): boolean {
  const program = createProgramResources(context.gl);
  if (!program) return false;
  destroyProgramResources(entry);
  entry.gl = context.gl;
  entry.glCanvas = context.canvas;
  entry.program = program;
  entry.lut = null;
  entry.lutLoadingSrc = null;
  entry.lutError = null;
  entry.effectError = null;
  return true;
}

function adoptContext(
  entry: ColorGradingEntry,
  context: { canvas: HTMLCanvasElement; gl: WebGLRenderingContext },
): void {
  entry.lastRender = null;
  entry.contextLost = !moveToContext(entry, context);
  entry.drawError = entry.contextLost ? "WebGL context rebuild failed" : null;
  if (entry.contextLost) restoreSourceElement(entry);
  else drawEntry(entry);
}

const HIDE_STYLE_ATTR = "data-hf-color-grading-hide";

// A hidden source keeps its own opacity, which the canvas copies, and its hit area, so a click still picks it.
function hideFromView(element: HTMLElement): void {
  const doc = element.ownerDocument;
  if (!doc.querySelector(`style[${HIDE_STYLE_ATTR}]`)) {
    const style = doc.createElement("style");
    style.setAttribute(HIDE_STYLE_ATTR, "");
    style.textContent = `[${COLOR_GRADING_SOURCE_HIDDEN_ATTR}] { filter: opacity(0) !important; }`;
    (doc.head ?? doc.documentElement).appendChild(style);
  }
  if (element.getAttribute(COLOR_GRADING_SOURCE_HIDDEN_ATTR) !== "true") {
    element.setAttribute(COLOR_GRADING_SOURCE_HIDDEN_ATTR, "true");
  }
}

const SAFE_NON_STYLING_CSS_RULE_NAMES = new Set([
  "CSSFontFaceRule",
  "CSSKeyframesRule",
  "CSSCharsetRule",
  "CSSNamespaceRule",
  "CSSPropertyRule",
  "CSSLayerStatementRule",
]);

const SAFE_GROUPING_CSS_RULE_NAMES = new Set([
  "CSSMediaRule",
  "CSSSupportsRule",
  "CSSLayerBlockRule",
]);

function selectorMatchesElement(selectorText: string, element: HTMLElement): boolean {
  try {
    return element.matches(selectorText);
  } catch {
    return true;
  }
}

function flatStyleRuleIsSafe(styleRule: CSSStyleRule, element: HTMLElement): boolean {
  const childRules = (styleRule as CSSStyleRule & { cssRules?: CSSRuleList }).cssRules;
  if (childRules && childRules.length > 0) return false;
  if (styleRule.style.getPropertyValue("all") !== "") return false;
  if (styleRule.style.getPropertyValue("filter") === "") return true;
  return !selectorMatchesElement(styleRule.selectorText, element);
}

function ruleIsKnownFilterFree(rule: CSSRule, element: HTMLElement): boolean {
  const ctorName = rule.constructor?.name ?? "";
  if (SAFE_NON_STYLING_CSS_RULE_NAMES.has(ctorName)) return true;
  if (ctorName === "CSSStyleRule" && "style" in rule && "selectorText" in rule) {
    return flatStyleRuleIsSafe(rule as CSSStyleRule, element);
  }
  if (SAFE_GROUPING_CSS_RULE_NAMES.has(ctorName) && "cssRules" in rule) {
    return ruleListIsKnownFilterFree((rule as CSSGroupingRule).cssRules, element);
  }
  return false;
}

function ruleListIsKnownFilterFree(rules: CSSRuleList, element: HTMLElement): boolean {
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (!rule || !ruleIsKnownFilterFree(rule, element)) return false;
  }
  return true;
}

function hasDirectAuthorFilter(element: HTMLElement): boolean {
  if (element.style.filter !== "" || element.style.getPropertyValue("all") !== "") return true;
  if (element.hasAttribute("filter")) return true;
  return typeof element.getAnimations === "function" && element.getAnimations().length > 0;
}

function sheetIsKnownFilterFree(
  sheet: CSSStyleSheet,
  hideSheet: CSSStyleSheet,
  element: HTMLElement,
): boolean {
  if (sheet === hideSheet || sheet.disabled) return true;
  try {
    return ruleListIsKnownFilterFree(sheet.cssRules, element);
  } catch {
    return false;
  }
}

function mayHaveAuthorFilter(element: HTMLElement, hideSheet: CSSStyleSheet): boolean {
  const doc = element.ownerDocument;
  if (hasDirectAuthorFilter(element)) return true;
  if (element.getRootNode() !== doc || (doc.adoptedStyleSheets?.length ?? 0) > 0) return true;
  for (let i = 0; i < doc.styleSheets.length; i += 1) {
    const sheet = doc.styleSheets[i];
    if (!sheet || !sheetIsKnownFilterFree(sheet, hideSheet, element)) return true;
  }
  return false;
}

/** The filter the page gives `element`, read with grading's hide lifted only when an author filter can apply. */
function ownFilter(element: HTMLElement): string {
  const sheet = element.ownerDocument.querySelector<HTMLStyleElement>(
    `style[${HIDE_STYLE_ATTR}]`,
  )?.sheet;
  if (!sheet || !element.hasAttribute(COLOR_GRADING_SOURCE_HIDDEN_ATTR)) {
    return window.getComputedStyle(element).filter;
  }
  if (!mayHaveAuthorFilter(element, sheet)) {
    return "none";
  }
  sheet.disabled = true;
  try {
    return window.getComputedStyle(element).filter;
  } finally {
    sheet.disabled = false;
  }
}

function hideFrame(entry: ColorGradingEntry, frame: HTMLElement): void {
  if (entry.hiddenFrame !== frame) restoreFrame(entry);
  entry.hiddenFrame = frame;
  hideFromView(frame);
}

function restoreFrame(entry: ColorGradingEntry): void {
  entry.hiddenFrame?.removeAttribute(COLOR_GRADING_SOURCE_HIDDEN_ATTR);
  entry.hiddenFrame = null;
}

function restoreSourceElement(entry: ColorGradingEntry): void {
  restoreFrame(entry);
  if (!entry.sourceHidden) return;
  entry.element.removeAttribute(COLOR_GRADING_SOURCE_HIDDEN_ATTR);
  entry.sourceHidden = false;
}

function ensureEffectTargets(state: EffectRenderState): EffectTargets | null {
  if (state.effectTargets) return state.effectTargets;
  const { gl } = state;
  const scratch = createRenderTarget(gl);
  const blur = createRenderTarget(gl);
  if (!scratch || !blur) {
    if (scratch) destroyRenderTarget(gl, scratch);
    if (blur) destroyRenderTarget(gl, blur);
    state.effectError = "Framebuffer effects unavailable";
    return null;
  }
  state.effectError = null;
  state.effectTargets = {
    blurProgram: null,
    bloomThresholdProgram: null,
    bloomBlurProgram: null,
    scratch,
    blur,
    bloom: null,
  };
  return state.effectTargets;
}

function ensureBloomOutput(state: EffectRenderState, targets: EffectTargets): RenderTarget | null {
  if (targets.bloom) return targets.bloom;
  targets.bloom = createRenderTarget(state.gl);
  state.effectError = targets.bloom ? null : "Framebuffer effects unavailable";
  return targets.bloom;
}

function destroyBloomOutput(state: EffectRenderState): void {
  const targets = state.effectTargets;
  if (!targets?.bloom) return;
  destroyRenderTarget(state.gl, targets.bloom);
  targets.bloom = null;
}

function ensureKuwaharaTargets(state: EffectRenderState): KuwaharaTargets | null {
  if (state.kuwaharaTargets) return state.kuwaharaTargets;
  const { gl } = state;
  const halfFloat = gl.getExtension("OES_texture_half_float");
  const colorBufferHalfFloat = gl.getExtension("EXT_color_buffer_half_float");
  if (!halfFloat || !colorBufferHalfFloat) {
    state.effectError = "Kuwahara requires half-float framebuffer support";
    return null;
  }
  const horizontalProgram = createKuwaharaHorizontalProgramInfo(gl, state.program.quad);
  const resolveProgram = createKuwaharaResolveProgramInfo(gl, state.program.quad);
  const moments = createRenderTarget(gl, halfFloat.HALF_FLOAT_OES, gl.NEAREST);
  const output = createRenderTarget(gl);
  if (!horizontalProgram || !resolveProgram || !moments || !output) {
    destroyIncompleteKuwaharaTargets(gl, horizontalProgram, resolveProgram, moments, output);
    state.effectError = "Kuwahara framebuffer effects unavailable";
    return null;
  }
  state.kuwaharaTargets = { horizontalProgram, resolveProgram, moments, output };
  return state.kuwaharaTargets;
}

function destroyIncompleteKuwaharaTargets(
  gl: WebGLRenderingContext,
  horizontalProgram: KuwaharaHorizontalProgramInfo | null,
  resolveProgram: KuwaharaResolveProgramInfo | null,
  moments: RenderTarget | null,
  output: RenderTarget | null,
): void {
  if (horizontalProgram) gl.deleteProgram(horizontalProgram.program);
  if (resolveProgram) gl.deleteProgram(resolveProgram.program);
  if (moments) destroyRenderTarget(gl, moments);
  if (output) destroyRenderTarget(gl, output);
}

function resizeEffectTargetPair(
  gl: WebGLRenderingContext,
  scratch: RenderTarget,
  output: RenderTarget,
  width: number,
  height: number,
): { width: number; height: number } {
  const targetWidth = Math.max(1, Math.ceil(width));
  const targetHeight = Math.max(1, Math.ceil(height));
  resizeRenderTarget(gl, scratch, targetWidth, targetHeight);
  resizeRenderTarget(gl, output, targetWidth, targetHeight);
  return { width: targetWidth, height: targetHeight };
}

function renderBlurPass(
  gl: WebGLRenderingContext,
  program: BlurProgramInfo,
  input: WebGLTexture,
  output: RenderTarget,
  layout: { width: number; height: number },
  direction: { x: number; y: number },
  radius: number,
  threshold = -1,
): void {
  gl.bindFramebuffer(gl.FRAMEBUFFER, output.framebuffer);
  gl.viewport(0, 0, layout.width, layout.height);
  gl.useProgram(program.program);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, input);
  gl.uniform1i(program.source, 0);
  gl.uniform2f(program.resolution, layout.width, layout.height);
  gl.uniform2f(program.direction, direction.x, direction.y);
  gl.uniform1f(program.radius, radius);
  gl.uniform1f(program.threshold, threshold);
  drawFullscreenQuad(gl, program);
}

function renderBloomTexture(
  state: EffectRenderState,
  targets: EffectTargets,
  input: WebGLTexture,
  output: RenderTarget,
  width: number,
  height: number,
  radius: number,
): boolean {
  const { gl } = state;
  targets.bloomThresholdProgram ??= createBlurProgramInfo(
    gl,
    state.program.quad,
    "#define HF_BLOOM_PASS\n#define HF_BLOOM_THRESHOLD\n",
  );
  targets.bloomBlurProgram ??= createBlurProgramInfo(
    gl,
    state.program.quad,
    "#define HF_BLOOM_PASS\n",
  );
  if (!targets.bloomThresholdProgram || !targets.bloomBlurProgram) {
    state.effectError = "Framebuffer effects unavailable";
    return false;
  }
  const layout = resizeEffectTargetPair(gl, targets.scratch, output, width / 2, height / 2);
  const passRadius = radius / 2;
  renderBlurPass(
    gl,
    targets.bloomThresholdProgram,
    input,
    targets.scratch,
    layout,
    { x: 1, y: 0 },
    passRadius,
    0.5,
  );
  renderBlurPass(
    gl,
    targets.bloomBlurProgram,
    targets.scratch.texture,
    output,
    layout,
    { x: 0, y: 1 },
    passRadius,
  );
  return true;
}

function renderGaussianTexture(
  state: EffectRenderState,
  targets: EffectTargets,
  input: WebGLTexture,
  output: RenderTarget,
  layout: { width: number; height: number },
  radius: number,
  iterations: number,
): boolean {
  const { gl } = state;
  targets.blurProgram ??= createBlurProgramInfo(gl, state.program.quad);
  if (!targets.blurProgram) {
    state.effectError = "Framebuffer effects unavailable";
    return false;
  }
  let source = input;
  for (let pass = 0; pass < Math.max(1, Math.floor(iterations)); pass++) {
    renderBlurPass(
      gl,
      targets.blurProgram,
      source,
      targets.scratch,
      layout,
      { x: 1, y: 0 },
      radius,
    );
    renderBlurPass(
      gl,
      targets.blurProgram,
      targets.scratch.texture,
      output,
      layout,
      { x: 0, y: 1 },
      radius,
    );
    source = output.texture;
  }
  return true;
}

function drawFullscreenQuad(
  gl: WebGLRenderingContext,
  program: { quad: WebGLBuffer; position: number },
): void {
  gl.bindBuffer(gl.ARRAY_BUFFER, program.quad);
  gl.enableVertexAttribArray(program.position);
  gl.vertexAttribPointer(program.position, 2, gl.FLOAT, false, 0, 0);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
}

function renderKuwaharaTexture(
  gl: WebGLRenderingContext,
  targets: KuwaharaTargets,
  source: WebGLTexture,
  blurSource: WebGLTexture,
  layout: { width: number; height: number },
  uv: { scaleX: number; scaleY: number; offsetX: number; offsetY: number },
  blurReady: boolean,
  effects: ResolvedHfColorGrading["effects"],
): void {
  resizeRenderTarget(gl, targets.moments, layout.width, layout.height);
  resizeRenderTarget(gl, targets.output, layout.width, layout.height);

  const horizontal = targets.horizontalProgram;
  gl.bindFramebuffer(gl.FRAMEBUFFER, targets.moments.framebuffer);
  gl.viewport(0, 0, layout.width, layout.height);
  gl.useProgram(horizontal.program);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, source);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, blurSource);
  gl.uniform1i(horizontal.source, 0);
  gl.uniform1i(horizontal.blurSource, 1);
  gl.uniform2f(horizontal.texel, 1 / layout.width, 1 / layout.height);
  gl.uniform2f(horizontal.uvScale, uv.scaleX, uv.scaleY);
  gl.uniform2f(horizontal.uvOffset, uv.offsetX, uv.offsetY);
  gl.uniform1f(horizontal.blurReady, blurReady ? 1 : 0);
  gl.uniform1f(horizontal.blur, effects.blur);
  gl.uniform1f(horizontal.radius, effects.kuwaharaRadius);
  drawFullscreenQuad(gl, horizontal);

  const resolve = targets.resolveProgram;
  gl.bindFramebuffer(gl.FRAMEBUFFER, targets.output.framebuffer);
  gl.useProgram(resolve.program);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, targets.moments.texture);
  gl.uniform1i(resolve.moments, 0);
  gl.uniform2f(resolve.texel, 1 / layout.width, 1 / layout.height);
  gl.uniform1f(resolve.radius, effects.kuwaharaRadius);
  gl.uniform1f(resolve.sharpness, effects.kuwaharaSharpness);
  gl.uniform1f(resolve.saturation, effects.kuwaharaSaturation);
  drawFullscreenQuad(gl, resolve);
}

interface PreparedEffectTextures {
  blurReady: boolean;
  bloomReady: boolean;
  kuwaharaReady: boolean;
  blurTexture: WebGLTexture;
  bloomTexture: WebGLTexture;
  kuwaharaTexture: WebGLTexture;
}

function prepareBlurTexture(
  state: EffectRenderState,
  targets: EffectTargets,
  amount: number,
  layout: { width: number; height: number },
): boolean {
  if (amount <= 0) return false;
  const blurLayout = resizeEffectTargetPair(
    state.gl,
    targets.scratch,
    targets.blur,
    layout.width,
    layout.height,
  );
  return renderGaussianTexture(
    state,
    targets,
    state.program.texture,
    targets.blur,
    blurLayout,
    0.75 + Math.pow(amount, 1.35) * 32,
    amount > 0.55 ? 3 : 2,
  );
}

function prepareBloomTexture(
  state: EffectRenderState,
  targets: EffectTargets,
  amount: number,
  radius: number,
  layout: { width: number; height: number },
  blurReady: boolean,
): WebGLTexture | null {
  if (amount <= 0) {
    destroyBloomOutput(state);
    return null;
  }
  if (!blurReady) destroyBloomOutput(state);
  const output = blurReady ? ensureBloomOutput(state, targets) : targets.blur;
  if (!output) return null;
  if (
    !renderBloomTexture(
      state,
      targets,
      state.program.texture,
      output,
      layout.width,
      layout.height,
      radius,
    )
  ) {
    return null;
  }
  return output.texture;
}

function prepareBlurAndBloomTextures(
  state: EffectRenderState,
  grading: ResolvedHfColorGrading,
  layout: { width: number; height: number },
  releaseIdleTargets: boolean,
): Pick<PreparedEffectTextures, "blurReady" | "bloomReady" | "blurTexture" | "bloomTexture"> {
  const { program } = state;
  const blurAmount = grading.effects.blur;
  const bloomAmount = grading.effects.bloom;
  if (blurAmount <= 0 && bloomAmount <= 0) {
    if (state.effectTargets && releaseIdleTargets) destroyEffectTargets(state);
    return {
      blurReady: false,
      bloomReady: false,
      blurTexture: program.texture,
      bloomTexture: program.texture,
    };
  }

  const targets = ensureEffectTargets(state);
  if (!targets) {
    return {
      blurReady: false,
      bloomReady: false,
      blurTexture: program.texture,
      bloomTexture: program.texture,
    };
  }

  const blurReady = prepareBlurTexture(state, targets, blurAmount, layout);
  const bloomTexture = prepareBloomTexture(
    state,
    targets,
    bloomAmount,
    grading.effects.bloomRadius,
    layout,
    blurReady,
  );
  return {
    blurReady,
    bloomReady: bloomTexture !== null,
    blurTexture: targets.blur.texture,
    bloomTexture: bloomTexture ?? program.texture,
  };
}

function prepareKuwaharaTexture(
  state: EffectRenderState,
  grading: ResolvedHfColorGrading,
  layout: { width: number; height: number },
  uv: { scaleX: number; scaleY: number; offsetX: number; offsetY: number },
  blurReady: boolean,
  preserve: boolean,
  releaseIdleTargets: boolean,
): Pick<PreparedEffectTextures, "kuwaharaReady" | "kuwaharaTexture"> {
  const amount = grading.effects.kuwahara;
  if (amount <= 0 && !preserve) {
    if (state.kuwaharaTargets && releaseIdleTargets) destroyKuwaharaTargets(state);
    return { kuwaharaReady: false, kuwaharaTexture: state.program.texture };
  }

  const targets = ensureKuwaharaTargets(state);
  if (!targets || amount <= 0) {
    return {
      kuwaharaReady: false,
      kuwaharaTexture: targets?.output.texture ?? state.program.texture,
    };
  }
  renderKuwaharaTexture(
    state.gl,
    targets,
    state.program.texture,
    state.effectTargets?.blur.texture ?? state.program.texture,
    layout,
    uv,
    blurReady,
    grading.effects,
  );
  return { kuwaharaReady: true, kuwaharaTexture: targets.output.texture };
}

function prepareEffectTextures(
  state: EffectRenderState,
  grading: ResolvedHfColorGrading,
  layout: { width: number; height: number },
  uv: { scaleX: number; scaleY: number; offsetX: number; offsetY: number },
  options: { preserveKuwahara?: boolean; releaseIdleTargets?: boolean } = {},
): PreparedEffectTextures {
  const releaseIdleTargets = options.releaseIdleTargets ?? true;
  state.effectError = null;
  const blurAndBloom = prepareBlurAndBloomTextures(state, grading, layout, releaseIdleTargets);
  const kuwahara = prepareKuwaharaTexture(
    state,
    grading,
    layout,
    uv,
    blurAndBloom.blurReady,
    options.preserveKuwahara ?? false,
    releaseIdleTargets,
  );
  return { ...blurAndBloom, ...kuwahara };
}

// fallow-ignore-next-line complexity
function ensureEntryLut(entry: ColorGradingEntry): RuntimeLutTexture | null {
  const src = entry.grading.lut?.src.trim() ?? "";
  const intensity = entry.grading.lut?.intensity ?? 1;
  if (!src || intensity <= 0) {
    entry.lut = null;
    entry.lutLoadingSrc = null;
    entry.lutError = null;
    return null;
  }

  const resolved = resolveLutUrl(src);
  if ("error" in resolved) {
    entry.lut = null;
    entry.lutLoadingSrc = null;
    entry.lutError = resolved.error;
    return null;
  }
  if (entry.lut?.src === resolved.href) return entry.lut;
  entry.lut = null;

  const cached = getCubeLut(src);
  if (cached.state === "ready") return uploadEntryLut(entry, resolved.href, cached.lut);
  if (cached.state === "error") {
    entry.lutError = cached.message;
    entry.lutLoadingSrc = null;
    return null;
  }

  if (entry.lutLoadingSrc !== resolved.href) {
    entry.lutLoadingSrc = resolved.href;
    entry.lutError = null;
    cached.promise.then(
      (lut) => {
        if (entry.destroyed || entry.grading.lut?.src.trim() !== src) return;
        uploadEntryLut(entry, resolved.href, lut);
        drawEntry(entry);
      },
      (err) => {
        if (entry.destroyed || entry.grading.lut?.src.trim() !== src) return;
        entry.lut = null;
        entry.lutError = errorMessage(err);
        entry.lutLoadingSrc = null;
        drawEntry(entry);
      },
    );
  }
  return null;
}

// fallow-ignore-next-line complexity
function resolveTarget(
  target: HfColorGradingTarget | string | null | undefined,
): ColorGradingMediaElement | null {
  if (!target) return null;
  if (typeof target === "string") {
    const trimmed = target.trim();
    if (!trimmed) return null;
    const byId = document.getElementById(trimmed.replace(/^#/, ""));
    if (byId && isColorGradingMediaElement(byId)) return byId;
    try {
      const bySelector = document.querySelector(trimmed);
      return bySelector && isColorGradingMediaElement(bySelector) ? bySelector : null;
    } catch {
      return null;
    }
  }
  if (target.hfId) {
    const byHfId = document.querySelector(`[data-hf-id="${CSS.escape(target.hfId)}"]`);
    if (byHfId && isColorGradingMediaElement(byHfId)) return byHfId;
  }
  if (target.id) {
    const byId = document.getElementById(target.id);
    if (byId && isColorGradingMediaElement(byId)) return byId;
  }
  if (!target.selector) return null;
  try {
    const matches = Array.from(document.querySelectorAll(target.selector));
    const index = Math.max(0, Math.floor(Number(target.selectorIndex ?? 0) || 0));
    const match = matches[index] ?? null;
    return match && isColorGradingMediaElement(match) ? match : null;
  } catch {
    return null;
  }
}

function readSourceSize(source: TexImageSource): { width: number; height: number } | null {
  const [width, height] = isVideoElement(source)
    ? [source.videoWidth, source.videoHeight]
    : isImageElement(source)
      ? [source.naturalWidth, source.naturalHeight]
      : isCanvasElement(source)
        ? [source.width, source.height]
        : [0, 0];
  return width > 0 && height > 0 ? { width, height } : null;
}

function isDrawableSource(source: TexImageSource): boolean {
  if (isVideoElement(source) && browserReadyState(source) < HTMLMediaElement.HAVE_CURRENT_DATA) {
    return false;
  }
  if (isImageElement(source) && !source.complete) return false;
  return readSourceSize(source) !== null;
}

function findRenderFrameImage(video: HTMLVideoElement): HTMLImageElement | null {
  const frame = findInjectedRenderFrame(video);
  return frame && isDrawableSource(frame) ? frame : null;
}

function isShownForColorGrading(element: ColorGradingMediaElement): boolean {
  return isVisibleForColorGrading(element) || hasInjectedRenderFrame(element);
}

function hasInjectedRenderFrame(element: ColorGradingMediaElement): boolean {
  if (!isVideoElement(element)) return false;
  const frame = findInjectedRenderFrame(element);
  if (!frame) return false;
  const style = window.getComputedStyle(frame);
  return style.display !== "none" && style.visibility !== "hidden";
}

function isRenderFrameImage(source: TexImageSource): source is HTMLImageElement {
  return isImageElement(source) && source.classList.contains("__render_frame__");
}

function keepCanvasAboveSource(entry: ColorGradingEntry, source: HTMLImageElement): void {
  if (source.parentNode && source.nextSibling !== entry.canvas) {
    source.parentNode.insertBefore(entry.canvas, source.nextSibling);
  }
}

const corsCopiesForOpaqueDocuments = new WeakMap<
  HTMLImageElement,
  { image: HTMLImageElement; waiting: Set<ColorGradingEntry> }
>();

function readablePixels(
  source: TexImageSource,
  waiter: ColorGradingEntry | null,
): TexImageSource | null {
  if (!isImageElement(source) || window.origin !== "null" || source.crossOrigin !== null)
    return source;
  if (!/^https?:/i.test(source.currentSrc)) return source;
  let copy = corsCopiesForOpaqueDocuments.get(source);
  if (copy?.image.src !== source.currentSrc) {
    const next = {
      image: source.ownerDocument.createElement("img"),
      waiting: new Set<ColorGradingEntry>(),
    };
    const settle = () => {
      const waiting = [...next.waiting];
      next.waiting.clear();
      waiting.forEach(drawEntry);
    };
    next.image.crossOrigin = "anonymous";
    next.image.addEventListener("load", settle, { once: true });
    next.image.addEventListener("error", settle, { once: true });
    next.image.src = source.currentSrc;
    corsCopiesForOpaqueDocuments.set(source, (copy = next));
  }
  if (copy.image.complete) return copy.image.naturalWidth > 0 ? copy.image : source;
  if (waiter) copy.waiting.add(waiter);
  return null;
}

function getDrawableSource(element: ColorGradingMediaElement): TexImageSource | null {
  if (isVideoElement(element)) {
    const renderFrame = findRenderFrameImage(element);
    if (renderFrame) return renderFrame;
    const previewFrame = getPausedVideoFrame(element);
    if (previewFrame) return previewFrame;
  }
  return isDrawableSource(element) ? element : null;
}

function parseObjectPositionPart(value: string, axis: "x" | "y"): number | null {
  const lower = value.toLowerCase();
  if (lower === "center") return 0.5;
  if (axis === "x") {
    if (lower === "left") return 0;
    if (lower === "right") return 1;
  } else {
    if (lower === "top") return 0;
    if (lower === "bottom") return 1;
  }
  if (lower.endsWith("%")) {
    const parsed = Number.parseFloat(lower);
    return Number.isFinite(parsed) ? parsed / 100 : null;
  }
  return null;
}

// fallow-ignore-next-line complexity
function parseObjectPosition(value: string): { x: number; y: number } {
  const tokens = value.trim().split(/\s+/).filter(Boolean);
  let x = 0.5;
  let y = 0.5;
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] ?? "";
    const xValue = parseObjectPositionPart(token, "x");
    const yValue = parseObjectPositionPart(token, "y");
    if (
      xValue !== null &&
      (token === "left" || token === "right" || (token.endsWith("%") && index === 0))
    ) {
      x = xValue;
      continue;
    }
    if (
      yValue !== null &&
      (token === "top" || token === "bottom" || (token.endsWith("%") && index > 0))
    ) {
      y = yValue;
      continue;
    }
  }
  return { x, y };
}

// fallow-ignore-next-line complexity
export function calculateObjectFitUv(
  boxWidth: number,
  boxHeight: number,
  sourceWidth: number,
  sourceHeight: number,
  objectFit: string,
  objectPosition: string,
): { scaleX: number; scaleY: number; offsetX: number; offsetY: number } {
  if (boxWidth <= 0 || boxHeight <= 0 || sourceWidth <= 0 || sourceHeight <= 0) {
    return { scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 };
  }
  const fit = objectFit || "fill";
  let drawWidth = boxWidth;
  let drawHeight = boxHeight;
  if (fit === "contain" || fit === "cover" || fit === "scale-down") {
    const scale =
      fit === "cover"
        ? Math.max(boxWidth / sourceWidth, boxHeight / sourceHeight)
        : Math.min(boxWidth / sourceWidth, boxHeight / sourceHeight);
    drawWidth = sourceWidth * scale;
    drawHeight = sourceHeight * scale;
    if (fit === "scale-down" && drawWidth > sourceWidth && drawHeight > sourceHeight) {
      drawWidth = sourceWidth;
      drawHeight = sourceHeight;
    }
  } else if (fit === "none") {
    drawWidth = sourceWidth;
    drawHeight = sourceHeight;
  }
  const position = parseObjectPosition(objectPosition || "center");
  const offsetX = ((boxWidth - drawWidth) * position.x) / boxWidth;
  const positionFromBottom = 1 - position.y;
  const offsetY = ((boxHeight - drawHeight) * positionFromBottom) / boxHeight;
  return {
    scaleX: drawWidth / boxWidth,
    scaleY: drawHeight / boxHeight,
    offsetX,
    offsetY,
  };
}

function ensureParentPosition(entry: ColorGradingEntry, parent: HTMLElement): void {
  const computed = window.getComputedStyle(parent);
  if (computed.position !== "static") return;
  if (!entry.touchedParent) {
    entry.touchedParent = parent;
    entry.parentInlinePosition = parent.style.position || null;
  }
  parent.style.position = "relative";
}

function resolvedLayoutSize(primary: number, fallback: number): number {
  return Math.max(0, Math.round(primary > 0 ? primary : fallback));
}

function fitToGpuLimits(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(
    1,
    Math.sqrt(MAX_GRADING_CANVAS_PIXELS / (width * height)),
    MAX_GRADING_CANVAS_SIDE / Math.max(width, height),
  );
  const fitted = { width: Math.floor(width * scale), height: Math.floor(height * scale) };
  return scale < 1 ? fitted : { width: Math.round(width), height: Math.round(height) };
}

const COLOR_GRADING_OVERRIDDEN_STYLE_PROPERTIES = new Set<string>([
  "width",
  "height",
  "top",
  "left",
  "right",
  "bottom",
  "inset",
  "opacity",
  "visibility",
  "filter",
  "border-style",
]);

const COLOR_GRADING_COPIED_STYLE_PROPERTIES = MEDIA_VISUAL_STYLE_PROPERTIES.filter(
  (property) => !COLOR_GRADING_OVERRIDDEN_STYLE_PROPERTIES.has(property),
);

function setStyleProp(style: CSSStyleDeclaration, prop: string, value: string): void {
  if (style.getPropertyValue(prop) !== value) {
    style.setProperty(prop, value);
  }
}

function updateCanvasLayout(
  entry: ColorGradingEntry,
  styleSource: HTMLElement,
): { width: number; height: number } | null {
  const { element, canvas } = entry;
  const parent = element.parentElement;
  if (parent) ensureParentPosition(entry, parent);

  const computed = window.getComputedStyle(styleSource);
  copyMediaVisualStyles(canvas.style, computed, COLOR_GRADING_COPIED_STYLE_PROPERTIES);
  setStyleProp(canvas.style, "filter", ownFilter(element));
  setStyleProp(canvas.style, "border-style", "none");
  setStyleProp(canvas.style, "pointer-events", "none");
  setStyleProp(canvas.style, "position", "absolute");
  setStyleProp(canvas.style, "left", `${element.offsetLeft}px`);
  setStyleProp(canvas.style, "top", `${element.offsetTop}px`);
  setStyleProp(canvas.style, "right", "auto");
  setStyleProp(canvas.style, "bottom", "auto");
  setStyleProp(canvas.style, "width", `${element.offsetWidth}px`);
  setStyleProp(canvas.style, "height", `${element.offsetHeight}px`);
  setStyleProp(canvas.style, "display", "block");
  setStyleProp(canvas.style, "opacity", entry.sourceOpacityForCanvas);
  setStyleProp(canvas.style, "visibility", entry.sourceVisibleForCanvas ? "visible" : "hidden");

  const rect = element.getBoundingClientRect();
  const cssWidth = resolvedLayoutSize(element.offsetWidth, rect.width);
  const cssHeight = resolvedLayoutSize(element.offsetHeight, rect.height);
  if (cssWidth <= 0 || cssHeight <= 0) {
    canvas.style.display = "none";
    return null;
  }
  const pixelRatio = Math.max(1, window.devicePixelRatio || 1);
  const { width, height } = fitToGpuLimits(cssWidth * pixelRatio, cssHeight * pixelRatio);
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  return { width, height };
}

function setPaletteColorUniform(
  gl: WebGLRenderingContext,
  location: WebGLUniformLocation | null,
  color: string,
): void {
  gl.uniform3f(
    location,
    Number.parseInt(color.slice(1, 3), 16) / 255,
    Number.parseInt(color.slice(3, 5), 16) / 255,
    Number.parseInt(color.slice(5, 7), 16) / 255,
  );
}

function writeAdvancedTexel(
  data: Float32Array,
  row: number,
  column: number,
  value: readonly [number, number, number, number],
): void {
  data.set(value, (row * HF_COLOR_CURVE_LUT_SIZE + column) * 4);
}

function signedUnit(value: number, range: number): number {
  return Math.min(1, Math.max(1 / 255, (value * (127 / range) + 128) / 255));
}

function compileHueCurveOrIdentity(
  points: readonly HfHueCurvePoint[],
  outputMin: number,
  outputMax: number,
): Float32Array {
  return points.length >= 3
    ? compileHfHueCurve(points, outputMin, outputMax)
    : new Float32Array(HF_COLOR_CURVE_LUT_SIZE);
}

function sampleAt(samples: Float32Array, index: number): number {
  return samples[index] ?? 0;
}

function writeAdvancedCurveRows(
  data: Float32Array,
  curves: NormalizedHfColorGradingCurves,
  hueCurves: NormalizedHfColorGradingHueCurves,
): void {
  const red = compileHfColorCurve(curves.red);
  const green = compileHfColorCurve(curves.green);
  const blue = compileHfColorCurve(curves.blue);
  const master = compileHfColorCurve(curves.master);
  const hueVsHue = compileHueCurveOrIdentity(hueCurves.hueVsHue, -180, 180);
  const hueVsSaturation = compileHueCurveOrIdentity(hueCurves.hueVsSaturation, -1, 1);
  const hueVsLuma = compileHueCurveOrIdentity(hueCurves.hueVsLuma, -1, 1);

  for (let index = 0; index < HF_COLOR_CURVE_LUT_SIZE; index += 1) {
    writeAdvancedTexel(data, 0, index, [
      sampleAt(red, index),
      sampleAt(green, index),
      sampleAt(blue, index),
      sampleAt(master, index),
    ]);
    writeAdvancedTexel(data, 1, index, [
      signedUnit(sampleAt(hueVsHue, index), 180),
      signedUnit(sampleAt(hueVsSaturation, index), 1),
      signedUnit(sampleAt(hueVsLuma, index), 1),
      1,
    ]);
  }
}

function writeAdvancedSecondary(
  data: Float32Array,
  secondary: NormalizedHfColorGradingSecondary,
  index: number,
): void {
  const base = index * ADVANCED_SECONDARY_TEXELS;
  writeAdvancedTexel(data, 2, base, [
    secondary.key.hue.center / 360,
    secondary.key.hue.range / 180,
    secondary.key.hue.softness / 180,
    1,
  ]);
  writeAdvancedTexel(data, 2, base + 1, [
    secondary.key.saturation.min,
    secondary.key.saturation.max,
    secondary.key.saturation.softness / 0.5,
    0,
  ]);
  writeAdvancedTexel(data, 2, base + 2, [
    secondary.key.luma.min,
    secondary.key.luma.max,
    secondary.key.luma.softness / 0.5,
    0,
  ]);
  writeAdvancedTexel(data, 2, base + 3, [
    signedUnit(secondary.correction.hueShift, 180),
    signedUnit(secondary.correction.saturation, 1),
    signedUnit(secondary.correction.luma, 1),
    signedUnit(secondary.correction.temperature, 1),
  ]);
  writeAdvancedTexel(data, 2, base + 4, [signedUnit(secondary.correction.tint, 1), 0.5, 0.5, 1]);
}

function buildAdvancedTextureData(
  curves: NormalizedHfColorGradingCurves,
  hueCurves: NormalizedHfColorGradingHueCurves,
  secondaries: readonly NormalizedHfColorGradingSecondary[],
): Float32Array {
  const data = new Float32Array(HF_COLOR_CURVE_LUT_SIZE * ADVANCED_TEXTURE_HEIGHT * 4);
  writeAdvancedCurveRows(data, curves, hueCurves);
  let index = 0;
  for (const secondary of secondaries) {
    if (!secondary.enabled) continue;
    writeAdvancedSecondary(data, secondary, index);
    index += 1;
  }
  return data;
}

const ADVANCED_SIGNATURES = new WeakMap<
  NormalizedHfColorGradingCurves,
  {
    hueCurves: NormalizedHfColorGradingHueCurves;
    secondaries: readonly NormalizedHfColorGradingSecondary[];
    signature: string;
  }
>();
// Identity-keyed: normalized grading objects must be replaced, never mutated.

function advancedTextureSignature(
  curves: NormalizedHfColorGradingCurves,
  hueCurves: NormalizedHfColorGradingHueCurves,
  secondaries: readonly NormalizedHfColorGradingSecondary[],
): string {
  const cached = ADVANCED_SIGNATURES.get(curves);
  if (cached?.hueCurves === hueCurves && cached.secondaries === secondaries) {
    return cached.signature;
  }
  const signature = JSON.stringify([curves, hueCurves, secondaries]);
  ADVANCED_SIGNATURES.set(curves, { hueCurves, secondaries, signature });
  return signature;
}

function ensureAdvancedTexture(
  gl: WebGLRenderingContext,
  program: ProgramInfo,
  grading: ResolvedHfColorGrading,
  secondaries: readonly NormalizedHfColorGradingSecondary[],
): void {
  const { curves, hueCurves } = grading;
  const signature = advancedTextureSignature(curves, hueCurves, secondaries);
  if (program.advancedSignature === signature) return;

  const pixels = Uint8Array.from(
    buildAdvancedTextureData(curves, hueCurves, secondaries),
    unitFloatToByte,
  );
  gl.activeTexture(gl.TEXTURE5);
  gl.bindTexture(gl.TEXTURE_2D, program.advancedTexture);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    HF_COLOR_CURVE_LUT_SIZE,
    ADVANCED_TEXTURE_HEIGHT,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    pixels,
  );
  program.advancedSignature = signature;
}

function setWheelUniform(
  gl: WebGLRenderingContext,
  location: WebGLUniformLocation | null,
  wheel: NormalizedHfColorGradingWheels["shadows"],
): void {
  gl.uniform3f(location, wheel.hue / 360, wheel.amount, wheel.level);
}

function advancedGradeState(grading: ResolvedHfColorGrading): {
  rgbCurvesEnabled: boolean;
  hueCurvesEnabled: boolean;
  secondaryCount: number;
} {
  const { curves, hueCurves, secondaries } = grading;
  return {
    rgbCurvesEnabled: hasHfColorGradingRgbCurveValues(curves),
    hueCurvesEnabled: hasHfColorGradingHueCurveValues(hueCurves),
    secondaryCount: hasHfColorGradingSecondaryValues(secondaries)
      ? secondaries.reduce((count, secondary) => count + Number(secondary.enabled), 0)
      : 0,
  };
}

// fallow-ignore-next-line complexity
function applyUniforms(
  gl: WebGLRenderingContext,
  program: ProgramInfo,
  shader: MainShader,
  grading: ResolvedHfColorGrading,
  lut: RuntimeLutTexture | null,
  blurReady: boolean,
  bloomReady: boolean,
  kuwaharaReady: boolean,
  compare: RuntimeColorGradingCompareState,
  layout: { width: number; height: number },
  uv: { scaleX: number; scaleY: number; offsetX: number; offsetY: number },
  grainSeed: number,
  effectTime: number,
): void {
  gl.uniform1i(shader.source, 0);
  gl.uniform1i(shader.blurSource, 1);
  gl.uniform1i(shader.lut, 2);
  gl.uniform1i(shader.kuwaharaSource, 3);
  gl.uniform1i(shader.bloomSource, 4);
  gl.uniform1i(shader.advanced, 5);
  gl.uniform2f(shader.resolution, layout.width, layout.height);
  gl.uniform2f(shader.uvScale, uv.scaleX, uv.scaleY);
  gl.uniform2f(shader.uvOffset, uv.offsetX, uv.offsetY);
  gl.uniform1f(shader.blurReady, blurReady ? 1 : 0);
  gl.uniform1f(shader.bloomReady, bloomReady ? 1 : 0);
  gl.uniform1f(shader.kuwaharaReady, kuwaharaReady ? 1 : 0);
  gl.uniform1f(shader.lutEnabled, lut ? 1 : 0);
  gl.uniform1f(shader.lutSize, lut?.size ?? 2);
  gl.uniform2f(shader.lutTextureSize, lut?.textureWidth ?? 1, lut?.textureHeight ?? 1);
  gl.uniform3f(
    shader.lutDomainMin,
    lut?.domainMin[0] ?? 0,
    lut?.domainMin[1] ?? 0,
    lut?.domainMin[2] ?? 0,
  );
  gl.uniform3f(
    shader.lutDomainMax,
    lut?.domainMax[0] ?? 1,
    lut?.domainMax[1] ?? 1,
    lut?.domainMax[2] ?? 1,
  );
  gl.uniform1f(shader.lutIntensity, grading.lut?.intensity ?? 0);
  const { rgbCurvesEnabled, hueCurvesEnabled, secondaryCount } = advancedGradeState(grading);
  if (rgbCurvesEnabled || hueCurvesEnabled || secondaryCount > 0) {
    ensureAdvancedTexture(gl, program, grading, grading.secondaries);
  }
  setWheelUniform(gl, shader.shadowWheel, grading.wheels.shadows);
  setWheelUniform(gl, shader.midtoneWheel, grading.wheels.midtones);
  setWheelUniform(gl, shader.highlightWheel, grading.wheels.highlights);
  gl.uniform1f(shader.rgbCurvesEnabled, rgbCurvesEnabled ? 1 : 0);
  gl.uniform1f(shader.hueCurvesEnabled, hueCurvesEnabled ? 1 : 0);
  gl.uniform1f(shader.secondaryCount, secondaryCount);
  for (const [key, location] of shader.adjustUniforms) {
    gl.uniform1f(location, grading.adjust[key]);
  }
  for (const [key, location] of shader.detailUniforms) {
    gl.uniform1f(location, grading.details[key]);
  }
  gl.uniform1f(shader.grainSeed, grainSeed);
  gl.uniform1f(shader.effectTime, effectTime);
  for (const [key, location] of shader.effectUniforms) {
    gl.uniform1f(location, grading.effects[key]);
  }
  const palette =
    grading.palette ??
    (grading.effects.engraving > 0 || grading.effects.crosshatch > 0
      ? DEFAULT_ART_PALETTE
      : DEFAULT_EFFECT_PALETTE);
  const lastColor = palette[palette.length - 1] ?? DEFAULT_EFFECT_PALETTE[1];
  gl.uniform1f(shader.paletteSize, palette.length);
  setPaletteColorUniform(gl, shader.palette0, palette[0] ?? DEFAULT_EFFECT_PALETTE[0]);
  setPaletteColorUniform(gl, shader.palette1, palette[1] ?? lastColor);
  setPaletteColorUniform(gl, shader.palette2, palette[2] ?? lastColor);
  setPaletteColorUniform(gl, shader.palette3, palette[3] ?? lastColor);
  setPaletteColorUniform(gl, shader.palette4, palette[4] ?? lastColor);
  setPaletteColorUniform(gl, shader.palette5, palette[5] ?? lastColor);
  gl.uniform1f(shader.intensity, grading.intensity);
  gl.uniform1f(shader.compareEnabled, compare.enabled ? 1 : 0);
  gl.uniform1f(shader.comparePosition, compare.position);
  gl.uniform1f(shader.compareSoftness, compare.softness);
  gl.uniform1f(shader.compareLineWidth, compare.lineWidth);
}

function hideSourceElement(entry: ColorGradingEntry): void {
  hideFromView(entry.element);
  entry.sourceHidden = true;
}

type AnimatedProperty = {
  name: string;
  min: number;
  max: number;
};

function animatedProperty(path: HfColorGradingAnimatablePath): AnimatedProperty {
  const property = HF_COLOR_GRADING_ANIMATABLE_PROPERTIES.find(
    (candidate) => candidate.path === path,
  );
  if (!property) throw new Error(`Missing color-grading animation property: ${path}`);
  return property;
}

const ANIMATED_INTENSITY_PROPERTY = animatedProperty("intensity");
const ANIMATED_LUT_INTENSITY_PROPERTY = animatedProperty("lut.intensity");
const ANIMATED_EXPOSURE_PROPERTY = animatedProperty("adjust.exposure");
const ANIMATED_KUWAHARA_PROPERTY = animatedProperty("effects.kuwahara");
const ANIMATED_EFFECT_PROPERTIES = [
  ["blur", animatedProperty("effects.blur")],
  ["bloom", animatedProperty("effects.bloom")],
  ["kuwahara", ANIMATED_KUWAHARA_PROPERTY],
  ["pixelate", animatedProperty("effects.pixelate")],
  ["ascii", animatedProperty("effects.ascii")],
  ["dither", animatedProperty("effects.dither")],
] as const satisfies readonly (readonly [HfColorGradingEffectKey, AnimatedProperty])[];
const ANIMATED_GRADING_PROPERTIES = [
  ANIMATED_INTENSITY_PROPERTY,
  ANIMATED_LUT_INTENSITY_PROPERTY,
  ANIMATED_EXPOSURE_PROPERTY,
  ...ANIMATED_EFFECT_PROPERTIES.map(([, property]) => property),
];

function readAnimatedValue(element: HTMLElement, property: AnimatedProperty): number | null {
  const raw = getComputedStyle(element).getPropertyValue(property.name).trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.min(property.max, Math.max(property.min, value)) : null;
}

function isRuntimeColorGradingActive(
  element: ColorGradingMediaElement,
  grading: ResolvedHfColorGrading | null,
): grading is ResolvedHfColorGrading {
  return (
    grading !== null &&
    (isHfColorGradingActive(grading) ||
      ANIMATED_GRADING_PROPERTIES.some((property) => readAnimatedValue(element, property) !== null))
  );
}

function readAnimatedEffects(
  element: HTMLElement,
  grading: ResolvedHfColorGrading,
): ResolvedHfColorGrading["effects"] | null {
  let effects: ResolvedHfColorGrading["effects"] | null = null;
  for (const [key, property] of ANIMATED_EFFECT_PROPERTIES) {
    const value = readAnimatedValue(element, property);
    if (value === null) continue;
    effects ??= { ...grading.effects };
    effects[key] = value;
  }
  return effects;
}

function readAnimatedGrading(entry: ColorGradingEntry): ResolvedHfColorGrading {
  const { element, grading } = entry;
  const intensity = readAnimatedValue(element, ANIMATED_INTENSITY_PROPERTY);
  const lutIntensity = readAnimatedValue(element, ANIMATED_LUT_INTENSITY_PROPERTY);
  const exposure = readAnimatedValue(element, ANIMATED_EXPOSURE_PROPERTY);
  const effects = readAnimatedEffects(element, grading);
  const hasDirectOverride = [intensity, lutIntensity, exposure].some((value) => value !== null);
  if (!hasDirectOverride && effects === null) {
    return grading;
  }
  const animated = {
    ...grading,
    adjust: exposure === null ? grading.adjust : { ...grading.adjust, exposure },
    effects: effects ?? grading.effects,
  };
  if (intensity !== null) animated.intensity = intensity;
  if (grading.lut && lutIntensity !== null) {
    animated.lut = { ...grading.lut, intensity: lutIntensity };
  }
  return animated;
}

const CLI_SEEK_DRAW_GATE = Symbol.for("hyperframes.webglDrawGate");

function drawsGated(): boolean {
  const gate: unknown = Reflect.get(window, CLI_SEEK_DRAW_GATE);
  return typeof gate === "object" && gate !== null && Reflect.get(gate, "skip") === true;
}

function uploadSourceTexture(
  gl: WebGLRenderingContext,
  texture: WebGLTexture,
  source: TexImageSource,
): void {
  if (drawsGated()) return;
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
}

function bindProgramTextures(
  gl: WebGLRenderingContext,
  program: ProgramInfo,
  prepared: PreparedEffectTextures,
): void {
  const textures = [
    program.texture,
    prepared.blurTexture,
    program.lutTexture,
    prepared.kuwaharaTexture,
    prepared.bloomTexture,
    program.advancedTexture,
  ];
  for (const [unit, texture] of textures.entries()) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
  }
}

// fallow-ignore-next-line complexity
function fitSharedCanvas(entry: ColorGradingEntry, size: { width: number; height: number }): void {
  if (entry.glCanvas === entry.canvas) return;
  if (entry.glCanvas.width < size.width) entry.glCanvas.width = size.width;
  if (entry.glCanvas.height < size.height) entry.glCanvas.height = size.height;
}

function presentEntry(entry: ColorGradingEntry, size: { width: number; height: number }): void {
  if (entry.glCanvas === entry.canvas) return;
  const context = entry.canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable");
  const { width, height } = size;
  context.clearRect(0, 0, width, height);
  context.drawImage(
    entry.glCanvas,
    0,
    entry.glCanvas.height - height,
    width,
    height,
    0,
    0,
    width,
    height,
  );
}

type DrawableFrame = {
  source: TexImageSource;
  pixels: NonNullable<ReturnType<typeof readablePixels>>;
  size: { width: number; height: number };
};

function drawableFrame(entry: ColorGradingEntry): DrawableFrame | null {
  if (document.documentElement.hasAttribute(PREVIEW_SEEK_HOLD_ATTR)) return null;
  const source = getDrawableSource(entry.element);
  const pixels = source && readablePixels(source, entry);
  if (!source || !pixels) {
    if (!entry.hasDrawn) entry.canvas.style.display = "none";
    return null;
  }
  const size = readSourceSize(source);
  return size ? { source, pixels, size } : null;
}

function syncSourceAppearance(
  entry: ColorGradingEntry,
  source: TexImageSource,
  injectedFrameSource: boolean,
): void {
  const sourceVisibility = entry.element.style.getPropertyValue("visibility");
  const computed = window.getComputedStyle(
    injectedFrameSource ? (source as HTMLImageElement) : entry.element,
  );
  // Grading never writes `visibility`, so the source's computed visibility
  // always tracks the clip window and has to be re-read every frame.
  entry.sourceOpacityForCanvas = computed.opacity || "1";
  entry.sourceVisibleForCanvas =
    (injectedFrameSource || sourceVisibility !== "hidden") && computed.visibility !== "hidden";
}

function canonicalFrameTime(element: ColorGradingMediaElement): number {
  const runtimeTime = (window as WindowWithColorGrading).__player?.getTime?.();
  if (typeof runtimeTime === "number" && Number.isFinite(runtimeTime))
    return Math.max(0, runtimeTime);
  return isVideoElement(element) ? Math.max(0, element.currentTime) : 0;
}

function gradeUsesGrainSeed(grading: ResolvedHfColorGrading): boolean {
  return grading.details.grain > 0 || grading.effects.filmArtifacts > 0;
}

function gradeUsesEffectTime(grading: ResolvedHfColorGrading): boolean {
  return (
    grading.effects.tapeDamage > 0 ||
    grading.effects.digitalGlitch > 0 ||
    (grading.effects.crosshatch > 0 && grading.effects.crosshatchWave > 0)
  );
}

function lutKeyPart(
  lut: RuntimeLutTexture | null,
): readonly [string, number, number, number] | null {
  return lut ? [lut.src, lut.size, lut.textureWidth, lut.textureHeight] : null;
}

function compareKeyPart(
  compare: RuntimeColorGradingCompareState,
): readonly [number, number, number] | false {
  return compare.enabled ? [compare.position, compare.softness, compare.lineWidth] : false;
}

function cacheableImageSrc(
  entry: ColorGradingEntry,
  pixels: DrawableFrame["pixels"],
): string | null {
  if (entry.glCanvas === entry.canvas || !isImageElement(pixels) || drawsGated()) return null;
  const src = pixels.currentSrc || pixels.src || "";
  if (isRenderFrameImage(pixels)) return src;
  return entry.stillImages.check(src) === "still" ? src : null;
}

function computeImageRenderKey(
  entry: ColorGradingEntry,
  pixels: DrawableFrame["pixels"],
  layout: { width: number; height: number },
  uv: ReturnType<typeof calculateObjectFitUv>,
  grading: ResolvedHfColorGrading,
  lut: RuntimeLutTexture | null,
  frameTime: number,
  grainSeed: number,
): string | null {
  const src = cacheableImageSrc(entry, pixels);
  if (src === null) return null;
  const img = pixels as HTMLImageElement;
  return JSON.stringify([
    src,
    img.naturalWidth,
    img.naturalHeight,
    layout.width,
    layout.height,
    uv.scaleX,
    uv.scaleY,
    uv.offsetX,
    uv.offsetY,
    grading,
    lutKeyPart(lut),
    compareKeyPart(entry.compare),
    gradeUsesGrainSeed(grading) ? grainSeed : null,
    gradeUsesEffectTime(grading) ? frameTime : null,
  ]);
}

function matchesLastRender(
  entry: ColorGradingEntry,
  pixels: DrawableFrame["pixels"],
  renderKey: string | null,
): boolean {
  return (
    renderKey !== null &&
    entry.hasDrawn &&
    entry.lastRender?.pixels === pixels &&
    entry.lastRender.key === renderKey
  );
}

function rememberLastRender(
  entry: ColorGradingEntry,
  pixels: DrawableFrame["pixels"],
  renderKey: string | null,
): void {
  entry.lastRender =
    renderKey !== null && isImageElement(pixels) ? { pixels, key: renderKey } : null;
}

function renderGradedFrame(
  entry: ColorGradingEntry,
  pixels: DrawableFrame["pixels"],
  layout: { width: number; height: number },
  uv: ReturnType<typeof calculateObjectFitUv>,
): void {
  const { gl, program } = entry;
  const grading = readAnimatedGrading(entry);
  const lut = ensureEntryLut(entry);
  const frameTime = canonicalFrameTime(entry.element);
  const grainSeed = entry.grainSeed + Math.floor(frameTime * 60);
  const renderKey = computeImageRenderKey(
    entry,
    pixels,
    layout,
    uv,
    grading,
    lut,
    frameTime,
    grainSeed,
  );
  if (matchesLastRender(entry, pixels, renderKey)) return;

  fitSharedCanvas(entry, layout);
  // Browser media elements are top-left oriented; WebGL texture coordinates
  // are bottom-left oriented unless the upload is flipped.
  uploadSourceTexture(gl, program.texture, pixels);
  const hasAnimatedKuwahara = readAnimatedValue(entry.element, ANIMATED_KUWAHARA_PROPERTY) !== null;
  const prepared = prepareEffectTextures(entry, grading, layout, uv, {
    preserveKuwahara: hasAnimatedKuwahara,
  });

  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, layout.width, layout.height);
  const shader = useMainShader(gl, program, grading, entry.compare);
  bindProgramTextures(gl, program, prepared);
  applyUniforms(
    gl,
    program,
    shader,
    grading,
    lut,
    prepared.blurReady,
    prepared.bloomReady,
    prepared.kuwaharaReady,
    entry.compare,
    layout,
    uv,
    grainSeed,
    frameTime,
  );
  drawFullscreenQuad(gl, { quad: program.quad, position: shader.position });
  if (gl.drawingBufferWidth < layout.width || gl.drawingBufferHeight < layout.height) {
    restoreSourceElement(entry);
    entry.canvas.style.display = "none";
    throw new Error("The GPU's drawing buffer is smaller than the grading canvas");
  }
  presentEntry(entry, layout);
  rememberLastRender(entry, pixels, renderKey);
}

function placeCanvas(
  entry: ColorGradingEntry,
  source: TexImageSource,
  sourceSize: { width: number; height: number },
): {
  layout: { width: number; height: number };
  uv: ReturnType<typeof calculateObjectFitUv>;
} | null {
  const styleSource = isRenderFrameImage(source) ? source : entry.element;
  const layout = updateCanvasLayout(entry, styleSource);
  if (!layout) return null;
  const style = window.getComputedStyle(styleSource);
  const uv = calculateObjectFitUv(
    layout.width,
    layout.height,
    sourceSize.width,
    sourceSize.height,
    style.objectFit,
    style.objectPosition,
  );
  return { layout, uv };
}

function markDrawn(entry: ColorGradingEntry): void {
  entry.hasDrawn = true;
  entry.drawError = null;
  releaseSeeks(entry);
}

function drawEntry(entry: ColorGradingEntry): boolean {
  if (entry.destroyed || entry.contextLost) return false;
  const frame = drawableFrame(entry);
  if (!frame) return false;
  const { source, pixels, size: sourceSize } = frame;
  const injectedFrameSource = isRenderFrameImage(source);
  if (injectedFrameSource) keepCanvasAboveSource(entry, source);
  syncSourceAppearance(entry, source, injectedFrameSource);
  if (!entry.sourceVisibleForCanvas) {
    entry.canvas.style.visibility = "hidden";
    releaseSeeks(entry);
    return false;
  }
  const placed = placeCanvas(entry, source, sourceSize);
  if (!placed) return false;
  const { layout, uv } = placed;
  try {
    renderGradedFrame(entry, pixels, layout, uv);
    hideSourceElement(entry);
    if (injectedFrameSource) hideFrame(entry, source);
    markDrawn(entry);
    return true;
  } catch (err) {
    failDraw(entry, err);
    return false;
  }
}

function failDraw(entry: ColorGradingEntry, err: unknown): void {
  entry.lastRender = null;
  entry.drawError = err instanceof Error ? err.message : "Shader draw failed";
  entry.canvas.style.display = "none";
  restoreSourceElement(entry);
  swallow("runtime.colorGrading.drawEntry", err);
}

function previewDimensions(
  element: ColorGradingMediaElement,
  sourceSize: { width: number; height: number },
  rawMaxDimension: number | undefined,
): { width: number; height: number } {
  const rect = element.getBoundingClientRect();
  const boxWidth = element.offsetWidth || rect.width || sourceSize.width;
  const boxHeight = element.offsetHeight || rect.height || sourceSize.height;
  const maxDimension = Math.min(320, Math.max(64, Math.round(rawMaxDimension ?? 160)));
  const aspect =
    boxWidth > 0 && boxHeight > 0 ? boxWidth / boxHeight : sourceSize.width / sourceSize.height;
  return aspect >= 1
    ? { width: maxDimension, height: Math.max(1, Math.round(maxDimension / aspect)) }
    : { width: Math.max(1, Math.round(maxDimension * aspect)), height: maxDimension };
}

function createPreviewRenderer(): ColorGradingPreviewRenderer | null {
  const canvas = document.createElement("canvas");
  const created = createProgramInfo(canvas);
  return created
    ? {
        canvas,
        glCanvas: canvas,
        ...created,
        lut: null,
        effectTargets: null,
        kuwaharaTargets: null,
        effectError: null,
      }
    : null;
}

interface PreviewFrame {
  dimensions: { width: number; height: number };
  uv: { scaleX: number; scaleY: number; offsetX: number; offsetY: number };
  grainSeed: number;
  effectTime: number;
}

function previewEffectTime(element: ColorGradingMediaElement, useMediaTime: boolean): number {
  const runtimeTime = useMediaTime
    ? undefined
    : (window as WindowWithColorGrading).__player?.getTime?.();
  if (typeof runtimeTime === "number" && Number.isFinite(runtimeTime)) {
    return Math.max(0, runtimeTime);
  }
  return isVideoElement(element) ? Math.max(0, element.currentTime) : 0;
}

function preparePreviewFrame(
  renderer: ColorGradingPreviewRenderer,
  element: ColorGradingMediaElement,
  maxDimension: number | undefined,
  useMediaTime: boolean,
): PreviewFrame | null {
  const source = getDrawableSource(element);
  const pixels = source && readablePixels(source, null);
  if (!source || !pixels) return null;
  const sourceSize = readSourceSize(source);
  if (!sourceSize) return null;
  const dimensions = previewDimensions(element, sourceSize, maxDimension);
  renderer.canvas.width = dimensions.width;
  renderer.canvas.height = dimensions.height;
  const styleSource = isHtmlElement(source) ? source : element;
  const style = window.getComputedStyle(styleSource);
  const uv = calculateObjectFitUv(
    dimensions.width,
    dimensions.height,
    sourceSize.width,
    sourceSize.height,
    style.objectFit,
    style.objectPosition,
  );
  uploadSourceTexture(renderer.gl, renderer.program.texture, pixels);
  return {
    dimensions,
    uv,
    effectTime: previewEffectTime(element, useMediaTime),
    grainSeed:
      seedForElement(element) +
      (isVideoElement(element) ? Math.floor(element.currentTime * 60) : 0),
  };
}

async function renderPreviewBatch(
  renderer: ColorGradingPreviewRenderer,
  element: ColorGradingMediaElement,
  candidates: readonly RuntimeColorGradingPreviewCandidate[],
  maxDimension: number | undefined,
  useMediaTime = false,
): Promise<RuntimeColorGradingPreviewBatch | null> {
  const frame = preparePreviewFrame(renderer, element, maxDimension, useMediaTime);
  if (!frame) return null;
  const { dimensions, uv, grainSeed, effectTime } = frame;
  const images: RuntimeColorGradingPreviewBatch["images"] = [];

  for (const candidate of candidates.slice(0, MAX_PREVIEW_CANDIDATES)) {
    const grading = normalizeHfColorGrading(candidate.grading);
    if (!grading) {
      images.push({ id: candidate.id, dataUrl: null, error: "Invalid grading" });
      continue;
    }
    let lut: RuntimeLutTexture | null = null;
    try {
      if (grading.lut) {
        if (renderer.lut?.src !== grading.lut.src) {
          renderer.lut = uploadPreviewLut(
            renderer,
            grading.lut.src,
            await loadCubeLut(grading.lut.src),
          );
        }
        lut = renderer.lut;
      }
      images.push({
        id: candidate.id,
        dataUrl: renderPreviewCandidate(
          renderer,
          grading,
          lut,
          dimensions,
          uv,
          grainSeed,
          effectTime,
        ),
      });
    } catch (err) {
      images.push({ id: candidate.id, dataUrl: null, error: errorMessage(err) });
    }
  }
  return { ...dimensions, images };
}

function renderPreviewCandidate(
  renderer: ColorGradingPreviewRenderer,
  grading: ResolvedHfColorGrading,
  lut: RuntimeLutTexture | null,
  dimensions: { width: number; height: number },
  uv: { scaleX: number; scaleY: number; offsetX: number; offsetY: number },
  grainSeed: number,
  effectTime: number,
): string {
  const { canvas, gl, program } = renderer;
  const prepared = prepareEffectTextures(renderer, grading, dimensions, uv, {
    releaseIdleTargets: false,
  });
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, dimensions.width, dimensions.height);
  const shader = useMainShader(gl, program, grading, DEFAULT_COMPARE);
  bindProgramTextures(gl, program, prepared);
  if (!lut) renderer.lut = null;
  applyUniforms(
    gl,
    program,
    shader,
    grading,
    lut,
    prepared.blurReady,
    prepared.bloomReady,
    prepared.kuwaharaReady,
    DEFAULT_COMPARE,
    dimensions,
    uv,
    grainSeed,
    effectTime,
  );
  drawFullscreenQuad(gl, { quad: program.quad, position: shader.position });
  return canvas.toDataURL("image/png");
}

function addListener(
  entry: ColorGradingEntry,
  target: EventTarget,
  type: string,
  listener: EventListener,
): void {
  target.addEventListener(type, listener);
  entry.cleanup.push(() => target.removeEventListener(type, listener));
}

function redrawsOnTransportTick(element: ColorGradingMediaElement): boolean {
  if (isCanvasElement(element)) return true;
  if (isVideoElement(element) && !element.paused && !element.ended) return false;
  return ANIMATED_GRADING_PROPERTIES.some(
    (property) => readAnimatedValue(element, property) !== null,
  );
}

function cancelScheduledFrame(entry: ColorGradingEntry): void {
  if (entry.animationFrame !== null) {
    window.cancelAnimationFrame(entry.animationFrame);
    entry.animationFrame = null;
  }
  if (entry.videoFrameHandle !== null && isVideoElement(entry.element)) {
    const videoFrameHost: VideoFrameCallbackHost = frameCallbacksHiddenFromPage(entry.element);
    videoFrameHost.cancelVideoFrameCallback?.(entry.videoFrameHandle);
    entry.videoFrameHandle = null;
  }
}

function scheduleVideoDraw(entry: ColorGradingEntry): void {
  if (entry.destroyed || !isVideoElement(entry.element)) return;
  if (entry.videoFrameHandle !== null || entry.animationFrame !== null) return;
  const video = entry.element;
  const videoFrameHost: VideoFrameCallbackHost = frameCallbacksHiddenFromPage(video);
  if (typeof videoFrameHost.requestVideoFrameCallback === "function") {
    entry.videoFrameHandle = videoFrameHost.requestVideoFrameCallback(() => {
      entry.videoFrameHandle = null;
      drawEntry(entry);
      if (!entry.destroyed && !video.paused && !video.ended) scheduleVideoDraw(entry);
    });
    return;
  }
  entry.animationFrame = window.requestAnimationFrame(() => {
    entry.animationFrame = null;
    drawEntry(entry);
    if (!entry.destroyed && !video.paused && !video.ended) scheduleVideoDraw(entry);
  });
}

function installEntryListeners(entry: ColorGradingEntry): void {
  const redraw = () => {
    drawEntry(entry);
  };
  const redrawOnPresentedFrame = () => {
    drawEntry(entry);
    scheduleVideoDraw(entry);
  };
  const redrawOnLoad = () => {
    entry.lastRender = null;
    if (isImageElement(entry.element)) {
      const src = entry.element.currentSrc || entry.element.src || "";
      if (src) entry.stillImages.check(src);
    }
    drawEntry(entry);
  };
  addListener(entry, entry.element, "load", redrawOnLoad);
  addListener(entry, entry.element, "loadedmetadata", redraw);
  addListener(entry, entry.element, "loadeddata", redrawOnPresentedFrame);
  addListener(entry, entry.element, "seeked", redrawOnPresentedFrame);
  addListener(entry, entry.element, "error", () => releaseSeeks(entry));
  addListener(entry, entry.element, "emptied", () => releaseSeeks(entry));
  addListener(entry, entry.element, "timeupdate", redraw);
  addListener(entry, window, "resize", redraw);
  if (isVideoElement(entry.element)) {
    addListener(entry, entry.element, "play", () => scheduleVideoDraw(entry));
    addListener(entry, entry.element, "pause", redraw);
  }
  if (typeof ResizeObserver !== "undefined") {
    entry.resizeObserver = new ResizeObserver(redraw);
    entry.resizeObserver.observe(entry.element);
  }
  // A studio drag/nudge moves the source via its inline transform — no media
  // event or ResizeObserver fires for that, so the graded canvas (the visible
  // pixels) froze in place until the next seek while the invisible source
  // followed the pointer. Track geometry-relevant inline style and re-sync the
  // canvas, rAF-throttled. The signature guard keeps the opacity/visibility
  // writes drawEntry itself makes (the source hide) from re-triggering a loop.
  if (typeof MutationObserver !== "undefined") {
    const geometrySignature = () => {
      const s = entry.element.style;
      return `${s.transform}|${s.translate}|${s.rotate}|${s.scale}|${s.left}|${s.top}|${s.width}|${s.height}`;
    };
    let lastGeometry = geometrySignature();
    let framePending = false;
    const styleObserver = new MutationObserver(() => {
      if (framePending) return;
      if (geometrySignature() === lastGeometry) return;
      framePending = true;
      requestAnimationFrame(() => {
        framePending = false;
        lastGeometry = geometrySignature();
        drawEntry(entry);
      });
    });
    styleObserver.observe(entry.element, { attributes: true, attributeFilter: ["style"] });
    entry.cleanup.push(() => styleObserver.disconnect());
  }
}

const SEEK_DRAW_LIMIT_MS = 2_000;

function nextDraw(entry: ColorGradingEntry): Promise<void> {
  return new Promise((resolve) => {
    const release = () => {
      wallClearTimeout(timer);
      const at = entry.seeksAwaitingDraw.indexOf(release);
      if (at >= 0) entry.seeksAwaitingDraw.splice(at, 1);
      resolve();
    };
    const timer = wallSetTimeout(release, SEEK_DRAW_LIMIT_MS);
    entry.seeksAwaitingDraw.push(release);
  });
}

const releaseSeeks = (entry: ColorGradingEntry) => {
  for (const release of entry.seeksAwaitingDraw.splice(0)) release();
};

const canDraw = (video: HTMLVideoElement) =>
  !video.error &&
  browserReadyState(video) >= HTMLMediaElement.HAVE_METADATA &&
  video.videoWidth > 0;

function detachEntry(entry: ColorGradingEntry): ColorGradingRenderer | null {
  if (entry.destroyed) return null;
  entry.destroyed = true;
  releaseSeeks(entry);
  cancelScheduledFrame(entry);
  entry.resizeObserver?.disconnect();
  for (const cleanup of entry.cleanup) cleanup();
  entry.cleanup.length = 0;
  entry.canvas.remove();
  destroyEffectTargets(entry);
  destroyKuwaharaTargets(entry);
  restoreSourceElement(entry);
  if (entry.touchedParent) {
    if (entry.parentInlinePosition === null) {
      entry.touchedParent.style.removeProperty("position");
    } else {
      entry.touchedParent.style.position = entry.parentInlinePosition;
    }
  }
  return {
    canvas: entry.canvas,
    glCanvas: entry.glCanvas,
    gl: entry.gl,
    program: entry.program,
    effectTargets: null,
    kuwaharaTargets: null,
    effectError: null,
  };
}

function attachCanvas(
  canvas: HTMLCanvasElement,
  element: ColorGradingMediaElement,
): HTMLCanvasElement {
  canvas.removeAttribute("style");
  if (element.id) canvas.id = `${HF_COLOR_GRADING_CANVAS_ID_PREFIX}${element.id}`;
  else canvas.removeAttribute("id");
  canvas.className = COLOR_GRADING_CANVAS_CLASS;
  canvas.setAttribute(COLOR_GRADING_CANVAS_ATTR, "true");
  canvas.setAttribute("data-hyperframes-ignore", "");
  canvas.setAttribute("data-hyperframes-picker-ignore", "");
  canvas.setAttribute("data-hf-ignore", "");
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.pointerEvents = "none";
  canvas.style.display = "none";
  element.parentNode?.insertBefore(canvas, element.nextSibling);
  return canvas;
}

function makeCanvas(element: ColorGradingMediaElement): HTMLCanvasElement {
  return attachCanvas(document.createElement("canvas"), element);
}

/** `pausedMediaLease` borrows an element's playback while the transport clock is
 *  stopped. Optional so this module stays constructible alone; without it the
 *  runtime's paused-side enforcement stops the preview. */
export function createColorGradingRuntime(pausedMediaLease?: {
  lease: (el: HTMLMediaElement) => void;
  release: (el: HTMLMediaElement) => void;
}): RuntimeColorGradingApi {
  const entries = new WeakMap<ColorGradingMediaElement, ColorGradingEntry>();
  const trackedElements = new Set<ColorGradingMediaElement>();
  const hiddenAtRefresh = new Set<ColorGradingMediaElement>();
  const idleRenderers: ColorGradingRenderer[] = [];
  const stillImages = createStillImageTracker();
  let observer: MutationObserver | null = null;
  let previewRenderer: ColorGradingPreviewRenderer | null = null;
  let previewQueue = Promise.resolve();
  let destroyed = false;
  let shared: { canvas: HTMLCanvasElement; gl: WebGLRenderingContext } | null = null;
  let rebuildTimer: ReturnType<typeof setTimeout> | undefined;
  let videoRedrawDeferred = false;
  const trackedEntries = () =>
    [...trackedElements].flatMap((element) => entries.get(element) ?? []);

  const sharedContext = () => {
    if (shared) return shared;
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl", { alpha: true, premultipliedAlpha: false });
    if (!gl) return null;
    canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      idleRenderers.length = 0;
      for (const entry of trackedEntries()) {
        entry.lastRender = null;
        entry.contextLost = true;
        entry.drawError = "WebGL context lost";
        entry.canvas.style.display = "none";
        restoreSourceElement(entry);
      }
      watchForRestore(canvas, gl);
    });
    canvas.addEventListener("webglcontextrestored", () => {
      if (shared?.canvas !== canvas) return;
      wallClearTimeout(rebuildTimer);
      for (const entry of trackedEntries()) {
        entry.lastRender = null;
        entry.contextLost = !replaceProgramResources(entry);
        entry.drawError = entry.contextLost ? "WebGL context restore failed" : null;
        if (entry.contextLost) restoreSourceElement(entry);
        else drawEntry(entry);
      }
      refresh();
    });
    shared = { canvas, gl };
    return shared;
  };

  const watchForRestore = (canvas: HTMLCanvasElement, gl: WebGLRenderingContext): void => {
    wallClearTimeout(rebuildTimer);
    rebuildTimer = wallSetTimeout(() => rebuildLostContext(canvas, gl), CONTEXT_RESTORE_GRACE_MS);
  };

  const rebuildLostContext = (canvas: HTMLCanvasElement, gl: WebGLRenderingContext): void => {
    if (destroyed || shared?.canvas !== canvas || !gl.isContextLost?.()) return;
    const stale = shared;
    shared = null;
    const next = sharedContext();
    if (!next) {
      shared = stale;
      watchForRestore(canvas, gl);
      return;
    }
    for (const entry of trackedEntries()) adoptContext(entry, next);
    refresh();
  };

  const ownContextRenderer = (element: ColorGradingMediaElement): ColorGradingRenderer | null => {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl", { alpha: true, premultipliedAlpha: false });
    const program = gl && createProgramResources(gl);
    if (!gl || !program) {
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
      return null;
    }
    canvas.addEventListener("webglcontextlost", () => {
      const idle = idleRenderers.findIndex((renderer) => renderer.canvas === canvas);
      if (idle >= 0) idleRenderers.splice(idle, 1);
      const entry = trackedEntries().find((tracked) => tracked.canvas === canvas);
      if (!entry) return;
      entry.contextLost = true;
      removeElement(entry.element);
    });
    return {
      canvas: attachCanvas(canvas, element),
      glCanvas: canvas,
      gl,
      program,
      effectTargets: null,
      kuwaharaTargets: null,
      effectError: null,
    };
  };

  const newRenderer = (element: ColorGradingMediaElement): ColorGradingRenderer | null => {
    if (isWebKit()) return ownContextRenderer(element);
    const context = sharedContext();
    const program = context && createProgramResources(context.gl);
    if (!context || !program) return null;
    return {
      canvas: makeCanvas(element),
      glCanvas: context.canvas,
      gl: context.gl,
      program,
      effectTargets: null,
      kuwaharaTargets: null,
      effectError: null,
    };
  };

  const upsert = (
    element: ColorGradingMediaElement,
    grading: ResolvedHfColorGrading,
    source: EntrySource,
  ): boolean => {
    hiddenAtRefresh.delete(element);
    const existing = entries.get(element);
    if (existing) {
      existing.grading = grading;
      existing.source = source;
      drawEntry(existing);
      if (isVideoElement(element) && !element.paused) scheduleVideoDraw(existing);
      return true;
    }
    let renderer = idleRenderers.pop();
    if (renderer) {
      attachCanvas(renderer.canvas, element);
    } else {
      const created = newRenderer(element);
      if (!created) return false;
      renderer = created;
    }
    const entry: ColorGradingEntry = {
      element,
      ...renderer,
      grading,
      compare: { ...DEFAULT_COMPARE },
      lut: null,
      lutLoadingSrc: null,
      lutError: null,
      drawError: null,
      lastRender: null,
      stillImages,
      effectTargets: null,
      kuwaharaTargets: null,
      effectError: null,
      source,
      animationFrame: null,
      videoFrameHandle: null,
      resizeObserver: null,
      cleanup: [],
      touchedParent: null,
      parentInlinePosition: null,
      sourceHidden: false,
      hiddenFrame: null,
      sourceOpacityForCanvas: window.getComputedStyle(element).opacity || "1",
      sourceVisibleForCanvas: window.getComputedStyle(element).visibility !== "hidden",
      hasDrawn: false,
      seeksAwaitingDraw: [],
      contextLost: false,
      grainSeed: seedForElement(element),
      destroyed: false,
    };
    entries.set(element, entry);
    trackedElements.add(element);
    installEntryListeners(entry);
    drawEntry(entry);
    if (isVideoElement(element)) scheduleVideoDraw(entry);
    return true;
  };

  const setCompare = (
    target: HfColorGradingTarget | string | null | undefined,
    rawCompare: unknown,
  ): boolean => {
    if (destroyed) return false;
    const element = resolveTarget(target);
    if (!element) return false;
    let entry = entries.get(element);
    if (!entry) {
      const grading = readColorGradingAttribute(element);
      if (
        !isRuntimeColorGradingActive(element, grading) ||
        !upsert(element, grading, "attribute")
      ) {
        return false;
      }
      entry = entries.get(element);
    }
    if (!entry) return false;
    entry.compare = normalizeCompare(rawCompare);
    drawEntry(entry);
    return true;
  };

  const removeElement = (element: ColorGradingMediaElement): void => {
    hiddenAtRefresh.delete(element);
    const entry = entries.get(element);
    if (!entry) return;
    const renderer = detachEntry(entry);
    if (renderer) {
      if (entry.contextLost || idleRenderers.length >= MAX_IDLE_COLOR_GRADING_RENDERERS) {
        destroyProgramResources(renderer, renderer.glCanvas === renderer.canvas);
      } else {
        idleRenderers.push(renderer);
      }
    }
    entries.delete(element);
    trackedElements.delete(element);
  };

  const refresh = (): number => {
    if (destroyed) return 0;
    const attributeElements = new Set<ColorGradingMediaElement>();
    hiddenAtRefresh.clear();
    const nodes = document.querySelectorAll(COLOR_GRADING_SOURCE_SELECTOR);
    nodes.forEach((node) => {
      if (!isColorGradingMediaElement(node)) return;
      attributeElements.add(node);
      const grading = readColorGradingAttribute(node);
      if (isRuntimeColorGradingActive(node, grading)) {
        if (isShownForColorGrading(node)) {
          upsert(node, grading, "attribute");
        } else {
          removeElement(node);
          hiddenAtRefresh.add(node);
          if (isImageElement(node)) {
            const src = node.currentSrc || node.src || "";
            if (src) stillImages.check(src);
          }
        }
      } else {
        removeElement(node);
      }
    });
    for (const element of trackedElements) {
      const entry = entries.get(element);
      if (!entry) continue;
      if (
        !element.isConnected ||
        (entry.source === "attribute" && !attributeElements.has(element))
      ) {
        removeElement(element);
      }
    }
    return trackedElements.size;
  };

  const adoptShownMedia = (skipVideos = false): void => {
    for (const element of hiddenAtRefresh) {
      if (skipVideos && isVideoElement(element)) {
        videoRedrawDeferred = true;
        continue;
      }
      if (element.isConnected && !isShownForColorGrading(element)) continue;
      hiddenAtRefresh.delete(element);
      const grading = readColorGradingAttribute(element);
      if (element.isConnected && isRuntimeColorGradingActive(element, grading)) {
        upsert(element, grading, "attribute");
      }
    }
  };

  const redraw = (options?: { skipVideos?: boolean }): number => {
    if (destroyed) return 0;
    const skipVideos = options?.skipVideos === true;
    if (!skipVideos) videoRedrawDeferred = false;
    adoptShownMedia(skipVideos);
    let drawn = 0;
    for (const element of trackedElements) {
      if (skipVideos && isVideoElement(element)) {
        videoRedrawDeferred = true;
        continue;
      }
      const entry = entries.get(element);
      if (!entry) continue;
      if (drawEntry(entry)) drawn += 1;
    }
    return drawn;
  };

  const flushDeferredVideos = (): number => {
    if (!videoRedrawDeferred) return 0;
    return redraw();
  };

  const holdSeekUntilDrawn = (): void => {
    const videos = trackedEntries().filter(
      (entry) => isVideoElement(entry.element) && canDraw(entry.element),
    );
    if (videos.length) registerSeekCompletion(Promise.all(videos.map(nextDraw)), "video-frame");
  };

  const waitForActiveLuts = async (): Promise<number> => {
    const pending = new Set<Promise<CubeLut3D>>();
    for (const element of trackedElements) {
      const lut = entries.get(element)?.grading.lut;
      if (!lut?.src.trim() || (lut.intensity ?? 1) <= 0) continue;
      const cached = getCubeLut(lut.src);
      if (cached.state === "pending") pending.add(cached.promise);
    }
    if (pending.size > 0) await Promise.allSettled(pending);
    // Capture awaits this method after every seek; this paint is required even
    // when no LUT is pending so the screenshot receives the current frame.
    redraw();
    return pending.size;
  };

  const redrawAnimated = (): number => {
    if (destroyed) return 0;
    adoptShownMedia();
    let drawn = 0;
    for (const element of trackedElements) {
      const entry = entries.get(element);
      if (!entry) continue;
      if (redrawsOnTransportTick(element) && drawEntry(entry)) drawn += 1;
    }
    return drawn;
  };

  const setGrading = (
    target: HfColorGradingTarget | string | null | undefined,
    rawGrading: unknown,
  ): boolean => {
    if (destroyed) return false;
    const element = resolveTarget(target);
    if (!element) return false;
    const grading = normalizeHfColorGrading(rawGrading);
    if (!isRuntimeColorGradingActive(element, grading)) {
      removeElement(element);
      return true;
    }
    return upsert(element, grading, "live");
  };

  const setSourceVisibility = (target: Element, visible: boolean): boolean => {
    if (!isColorGradingMediaElement(target)) return false;
    const entry = entries.get(target);
    if (!entry) {
      if (!visible) return false;
      const grading = readColorGradingAttribute(target);
      return isRuntimeColorGradingActive(target, grading) && upsert(target, grading, "attribute");
    }
    entry.sourceVisibleForCanvas = visible;
    if (!visible && entry.source === "attribute") {
      removeElement(target);
    }
    return true;
  };

  const isGraded = (target: Element): boolean =>
    isColorGradingMediaElement(target) && entries.has(target);

  // fallow-ignore-next-line complexity
  const getStatus = (
    target: HfColorGradingTarget | string | null | undefined,
  ): RuntimeColorGradingStatus => {
    const element = resolveTarget(target);
    if (!element) return { state: "missing", message: "Media not found" };
    const entry = entries.get(element);
    if (entry) {
      if (entry.effectError) {
        return { state: "unavailable", message: entry.effectError };
      }
      if (entry.drawError) {
        return { state: "unavailable", message: entry.drawError };
      }
      if (entry.lutError) {
        return { state: "unavailable", message: `LUT error: ${entry.lutError}` };
      }
      if (entry.grading.lut && entry.lutLoadingSrc) {
        return { state: "pending", message: "Loading LUT" };
      }
      if (entry.canvas.style.display === "none") {
        return { state: "pending", message: "Waiting for media frame" };
      }
      return {
        state: "active",
        message: entry.lut ? "Shader + LUT active" : "Shader active",
      };
    }
    const grading = readColorGradingAttribute(element);
    if (isRuntimeColorGradingActive(element, grading)) {
      if (!isShownForColorGrading(element)) {
        return { state: "pending", message: "Waiting for visible media" };
      }
      return { state: "unavailable", message: "WebGL unavailable" };
    }
    return { state: "inactive", message: "No grading applied" };
  };

  const renderPreviews = async (
    target: HfColorGradingTarget | string | null | undefined,
    candidates: readonly RuntimeColorGradingPreviewCandidate[],
    options?: { maxDimension?: number; useMediaTime?: boolean },
  ): Promise<RuntimeColorGradingPreviewBatch | null> => {
    const run = async () => {
      if (destroyed || candidates.length === 0) return null;
      const element = resolveTarget(target);
      if (!element) return null;
      previewRenderer ??= createPreviewRenderer();
      if (!previewRenderer) return null;
      return renderPreviewBatch(
        previewRenderer,
        element,
        candidates,
        options?.maxDimension,
        options?.useMediaTime,
      );
    };
    const result = previewQueue.then(run, run);
    previewQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const startPreviewPlayback = (
    target: HfColorGradingTarget | string | null | undefined,
  ): (() => void) | null => {
    const element = resolveTarget(target);
    if (!isVideoElement(element)) return null;
    if (!element.paused) return () => undefined;
    const time = element.currentTime;
    const loop = element.loop;
    const muted = element.muted;
    element.loop = true;
    element.muted = true;
    if (element.ended || (Number.isFinite(element.duration) && time >= element.duration)) {
      element.currentTime = 0;
    }
    // Borrowed before play(): the runtime stops anything running under a paused
    // clock, and the capture-phase `play` listener makes that immediate.
    pausedMediaLease?.lease(element);
    void playInPage(element).catch(() => undefined);
    return () => {
      pausedMediaLease?.release(element);
      element.pause();
      element.loop = loop;
      element.muted = muted;
      element.currentTime = mediaElementTime(time);
    };
  };

  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    videoRedrawDeferred = false;
    stillImages.dispose();
    wallClearTimeout(rebuildTimer);
    observer?.disconnect();
    observer = null;
    for (const element of trackedElements) removeElement(element);
    hiddenAtRefresh.clear();
    for (const renderer of idleRenderers)
      destroyProgramResources(renderer, renderer.glCanvas === renderer.canvas);
    idleRenderers.length = 0;
    shared?.gl.getExtension("WEBGL_lose_context")?.loseContext();
    shared = null;
    if (previewRenderer) {
      destroyProgramResources(previewRenderer, true);
      previewRenderer = null;
    }
  };

  if (document.body) {
    // A grade group's element joining or leaving regrades its members, so it counts too.
    const recordsTouchGrading = createRecordFilter(
      `${COLOR_GRADING_SOURCE_SELECTOR}, ${HF_COLOR_GROUP_TAG}`,
      (node) => Array.from(trackedElements).some((element) => node.contains(element)),
    );
    observer = new MutationObserver((records) => {
      if (recordsTouchGrading(records)) refresh();
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [HF_COLOR_GRADING_ATTR, HF_COLOR_GROUP_ATTR],
    });
  }

  const api: RuntimeColorGradingApi = {
    refresh,
    redraw,
    flushDeferredVideos,
    redrawAnimated,
    holdSeekUntilDrawn,
    waitForActiveLuts,
    setGrading,
    setCompare,
    setSourceVisibility,
    isGraded,
    getStatus,
    renderPreviews,
    startPreviewPlayback,
    destroy,
  };
  const win = window as WindowWithColorGrading;
  win.__hf = win.__hf || {};
  win.__hf.colorGrading = api;
  refresh();
  return api;
}
