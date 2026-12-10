/** Build the injectable AudioWorklet module from the canonical DSP factories. */

import { buildInjectedArtifact } from "./buildInjectedArtifact.js";

buildInjectedArtifact({
  scriptUrl: import.meta.url,
  entry: "stubs/audio-fx-worklets-entry.ts",
  out: "audio-fx-worklets-inline.ts",
  constName: "AUDIO_FX_WORKLETS_IIFE",
  fnName: "getAudioFxWorkletsScript",
  what: "audio-FX worklets IIFE",
  event: "audio_fx_worklets_generated",
});
