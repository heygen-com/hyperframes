/**
 * Entry point for the injectable AudioWorklet module.
 * Wraps the shared DSP factories as AudioWorkletProcessor subclasses.
 */

import { WORKLET_PROCESSOR_FACTORIES } from "../src/audio/audioFxWorkletDsp.js";
import type { AudioFxDspFactory, AudioFxDspProcessor } from "../src/audio/audioFxTruePeak.js";

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: unknown);
}
declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: typeof AudioWorkletProcessor): void;

function wrapWorklet(factory: AudioFxDspFactory): typeof AudioWorkletProcessor {
  return class extends AudioWorkletProcessor {
    private readonly dsp: AudioFxDspProcessor;
    private _p: Record<string, unknown>;
    private dead = false;

    constructor(options?: { processorOptions?: Record<string, unknown> }) {
      super();
      this._p = { ...(options?.processorOptions ?? {}) };
      this.dsp = factory(sampleRate, this._p);
      this.port.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
        const data = event.data;
        if (data?.__hfDispose) {
          this.dead = true;
          return;
        }
        if (data?.__hfReset) {
          this.dsp.reset?.();
          return;
        }
        if (data) {
          this._p = { ...this._p, ...data };
          this.dsp.update(this._p);
        }
      };
    }

    get p(): Record<string, unknown> {
      return this._p;
    }

    set p(next: Record<string, unknown>) {
      this._p = next;
      this.dsp.update(next);
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
      if (this.dead) return false;
      const inp = inputs[0];
      const out = outputs[0];
      if (!inp || inp.length === 0 || !out || out.length === 0) return true;
      this.dsp.process(inp, out);
      return true;
    }
  };
}

for (const [name, factory] of WORKLET_PROCESSOR_FACTORIES) {
  registerProcessor(name, wrapWorklet(factory));
}
