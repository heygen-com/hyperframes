// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { usePlayerStore } from "../../player";
import {
  currentStudioEditIds,
  flushStudioPendingEdits,
  trackedStudioEdit,
} from "../../utils/studioPendingEdits";
import { claimSeenByFlushAtStart } from "../../utils/trackedClaim.testUtils";
import type { DomEditSelection } from "./domEditingTypes";
import { AudioFxGroup } from "./propertyPanelAudioFxGroup.js";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CARVED_CHAIN = JSON.stringify({
  version: 1,
  nodes: [
    { type: "peaking", id: "n1", fromCarve: true, params: { frequency: 900, gain: -6, q: 1.4 } },
    { type: "lowpass", id: "n2", params: { frequency: 400, q: 0.9, poles: "2" } },
  ],
});
const CARVE_ON = JSON.stringify({ sources: ["vo"], strength: 0.5 });

let unmount = () => {};
afterEach(() => {
  unmount();
  document.body.innerHTML = "";
  usePlayerStore.setState(usePlayerStore.getInitialState());
  vi.unstubAllGlobals();
});

function mountCarvedBed(
  onSetAttributeQuiet: (attr: string, value: string | null) => Promise<void>,
  dataAttributes: Record<string, string> = { "fx-chain": CARVED_CHAIN, "fx-carve": CARVE_ON },
) {
  const bed = document.body.appendChild(document.createElement("audio"));
  bed.id = "bed";
  for (const id of ["vo", "vo2"])
    document.body.appendChild(document.createElement("audio")).id = id;
  const selection = {
    dataAttributes,
    id: "bed",
    element: bed,
  } as unknown as DomEditSelection;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() =>
    root.render(
      <AudioFxGroup
        element={selection}
        onSetAttributeQuiet={trackedStudioEdit(onSetAttributeQuiet)}
        onSetAttributeLive={() => {}}
      />,
    ),
  );
  unmount = () => act(() => root.unmount());
  return host.querySelector<HTMLElement>(".hf-fx-carve")!;
}

it("switches carve off as one edit: the dropped filters and the settings claim under one id a flush names", async () => {
  const claims: Array<{ attr: string; ids: string[] | null }> = [];
  let claim: () => Promise<void> = async () => {};
  const toggle = mountCarvedBed(async (attr) => {
    claims.push({ attr, ids: currentStudioEditIds() });
    return claim();
  }).querySelector<HTMLButtonElement>(".hf-fx-bypass")!;
  const seen = await claimSeenByFlushAtStart(async (recordEdit) => {
    claim = () => recordEdit({ label: "Carve", files: {}, editIds: currentStudioEditIds()! });
    await act(async () => toggle.click());
  });
  expect(claims.map((c) => c.attr)).toEqual(["data-fx-chain", "data-fx-carve"]);
  expect(claims[0]?.ids).not.toBeNull();
  expect(claims[1]?.ids).toEqual(claims[0]?.ids);
  expect(seen.flushed).toContain(claims[0]?.ids?.[0]);
});

function gateDecode(): () => void {
  const base = document.head.appendChild(document.createElement("base"));
  base.href = "https://cdn.example/";
  const sampleRate = 48000;
  const data = new Float32Array(sampleRate * 4);
  for (let i = 0; i < data.length; i++) {
    const t = i / sampleRate;
    data[i] = t > 1 && t < 3 ? 0.7 * Math.sin(2 * Math.PI * 1000 * t) : 0;
  }
  let release = () => {};
  const decoded = new Promise<void>((resolve) => (release = resolve));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      headers: new Headers(),
      arrayBuffer: async () => new ArrayBuffer(8),
    })),
  );
  vi.stubGlobal(
    "OfflineAudioContext",
    class {
      decodeAudioData = async () => {
        await decoded;
        return { sampleRate, getChannelData: () => data };
      };
    },
  );
  return () => {
    release();
    base.remove();
  };
}

it("names a carve re-analysis a flush starts during, and waits for the measured filters' claim", async () => {
  const release = gateDecode();
  const claims: Array<{ attr: string; ids: string[] | null }> = [];
  const block = mountCarvedBed(
    async (attr) => void claims.push({ attr, ids: currentStudioEditIds() }),
    {
      "fx-chain": CARVED_CHAIN,
      "fx-carve": JSON.stringify({ sources: ["vo"], strength: 0.25, dynamic: true }),
      start: "0",
    },
  );
  document.getElementById("vo")!.setAttribute("src", "voice.wav");
  document.getElementById("bed")!.setAttribute("src", "bed.m4a");
  const dial = block.querySelector<HTMLInputElement>("input[type=range]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(dial, "1");
    dial.dispatchEvent(new Event("input", { bubbles: true }));
    dial.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  });
  const flushing = flushStudioPendingEdits();
  await act(async () => release());
  const { editIds } = await flushing;
  expect(claims.map((c) => c.attr)).toEqual(
    expect.arrayContaining(["data-fx-carve", "data-fx-chain"]),
  );
  expect(new Set(claims.map((c) => c.ids?.join()))).toEqual(new Set([editIds.join()]));
});
