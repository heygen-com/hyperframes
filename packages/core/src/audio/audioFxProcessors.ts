/** In-process runner for worklet and gain audio FX chains in 128-sample quanta. */

import type { HfAutomation } from "../audioAutomation.js";
import {
  assertAudioFxChainNodeLimit,
  enabledAudioFxNodes,
  getAudioFxDef,
  normalizeAudioFxParams,
  type HfAudioFxChain,
  type HfAudioFxNode,
} from "../audioFx.js";
import { chainLatencySamples, chainTailSeconds } from "./audioFxTail.js";
import type { AudioFxDspProcessor } from "./audioFxTruePeak.js";
import { WORKLET_PROCESSOR_FACTORIES } from "./audioFxWorkletDsp.js";

const RENDER_QUANTUM = 128;
const DEFAULT_YIELD_EVERY_MS = 20;

export interface InProcessAudioFxOptions {
  signal?: AbortSignal;
  /** Time slice in ms between macrotask yields so timers and cancellation stay responsive. */
  yieldEveryMs?: number;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const reason: unknown = signal.reason;
  if (reason instanceof Error) throw reason;
  const err = new Error(typeof reason === "string" ? reason : "Audio FX render aborted");
  err.name = "AbortError";
  throw err;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const WORKLET_BY_WEB = new Map(
  WORKLET_PROCESSOR_FACTORIES.map(([name, factory]) => [
    `worklet-${name.slice("hf-".length)}`,
    factory,
  ]),
);

function nodeRunsInProcess(node: HfAudioFxNode): boolean {
  if (node.presetAmount !== undefined && node.presetAmount !== 1) return false;
  const def = getAudioFxDef(node.type);
  if (!def) return false;
  return def.web === "gain-node" || WORKLET_BY_WEB.has(def.web);
}

/** True when every enabled node can run directly in Node without OfflineAudioContext. */
export function canRenderAudioFxChainInProcess(
  chain: HfAudioFxChain,
  automation?: HfAutomation,
): boolean {
  if (automation && automation.lanes.length > 0) return false;
  return enabledAudioFxNodes(chain).every(nodeRunsInProcess);
}

type Stage = { kind: "gain"; factor: number } | { kind: "worklet"; dsp: AudioFxDspProcessor };

function buildStages(chain: HfAudioFxChain, sampleRate: number, elapsed: number): Stage[] {
  const stages: Stage[] = [];
  for (const node of enabledAudioFxNodes(chain)) {
    const def = getAudioFxDef(node.type);
    if (!def) throw new Error(`Unknown effect type: ${node.type}`);
    const resolved = normalizeAudioFxParams(node.type, node.params);
    if (def.web === "gain-node") {
      stages.push({ kind: "gain", factor: Math.fround(Math.pow(10, Number(resolved.gain) / 20)) });
      continue;
    }
    const factory = WORKLET_BY_WEB.get(def.web);
    if (!factory) throw new Error(`Effect ${node.type} cannot run in-process`);
    stages.push({
      kind: "worklet",
      dsp: factory(sampleRate, { ...resolved, __hfElapsed: elapsed }),
    });
  }
  return stages;
}

function runStage(stage: Stage, src: readonly Float32Array[], dst: readonly Float32Array[]): void {
  if (stage.kind === "worklet") {
    stage.dsp.process(src, dst);
    return;
  }
  const factor = stage.factor;
  for (let c = 0; c < src.length; c++) {
    const inp = src[c]!;
    const out = dst[c]!;
    for (let i = 0; i < inp.length; i++) out[i] = inp[i]! * factor;
  }
}

function loadQuantum(
  planes: readonly Float32Array[],
  dst: readonly Float32Array[],
  at: number,
  frames: number,
): void {
  const avail = Math.max(0, Math.min(RENDER_QUANTUM, frames - at));
  for (let c = 0; c < dst.length; c++) {
    const buf = dst[c]!;
    const src = planes[c];
    if (avail > 0 && src) buf.set(src.subarray(at, at + avail));
    if (avail < RENDER_QUANTUM) buf.fill(0, avail);
  }
}

function storeQuantum(
  src: readonly Float32Array[],
  output: readonly Float32Array[],
  at: number,
  totalFrames: number,
  latency: number,
): void {
  const blockEnd = Math.min(totalFrames, at + RENDER_QUANTUM);
  if (blockEnd <= latency) return;
  const copyFrom = Math.max(0, latency - at);
  const copyTo = blockEnd - at;
  const destOffset = at + copyFrom - latency;
  for (let c = 0; c < output.length; c++) {
    output[c]!.set(src[c]!.subarray(copyFrom, copyTo), destOffset);
  }
}

/**
 * Render `planes` through `chain` in-process, matching OfflineAudioContext's
 * 128-sample quantum cadence, tail extension, and true-peak latency trim.
 */
export async function renderAudioFxChainInProcess(
  planes: readonly Float32Array[],
  sampleRate: number,
  chain: HfAudioFxChain,
  elapsed = 0,
  options?: InProcessAudioFxOptions,
): Promise<Float32Array[]> {
  assertAudioFxChainNodeLimit(chain.nodes.length);
  const signal = options?.signal;
  throwIfAborted(signal);

  const channels = Math.max(1, planes.length);
  const frames = planes[0]?.length ?? 0;
  if (frames === 0) return planes.map((p) => new Float32Array(p));

  const tail = Math.ceil(chainTailSeconds(chain) * sampleRate);
  const latency = chainLatencySamples(chain, sampleRate);
  const totalFrames = frames + tail + latency;
  const stages = buildStages(chain, sampleRate, elapsed);

  const output = Array.from({ length: channels }, () => new Float32Array(totalFrames - latency));
  let cur = Array.from({ length: channels }, () => new Float32Array(RENDER_QUANTUM));
  let next = Array.from({ length: channels }, () => new Float32Array(RENDER_QUANTUM));

  const yieldEveryMs = Math.max(0, options?.yieldEveryMs ?? DEFAULT_YIELD_EVERY_MS);
  const checkStride = Math.max(1, Math.floor(64 / Math.max(1, stages.length)));
  let quantaSinceCheck = 0;
  let sliceStart = performance.now();

  for (let at = 0; at < totalFrames; at += RENDER_QUANTUM) {
    loadQuantum(planes, cur, at, frames);
    for (const stage of stages) {
      runStage(stage, cur, next);
      [cur, next] = [next, cur];
    }
    storeQuantum(cur, output, at, totalFrames, latency);

    quantaSinceCheck += 1;
    if (quantaSinceCheck >= checkStride) {
      quantaSinceCheck = 0;
      throwIfAborted(signal);
      if (performance.now() - sliceStart >= yieldEveryMs) {
        await yieldToEventLoop();
        throwIfAborted(signal);
        sliceStart = performance.now();
      }
    }
  }

  return output;
}
