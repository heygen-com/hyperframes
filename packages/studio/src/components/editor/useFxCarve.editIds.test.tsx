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
  onSetAttributeQuiet: import("./carveEdit").WriteCarve,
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
  const toggle = mountCarvedBed(async (attr, edit) => {
    if (!edit || typeof edit !== "object") throw Error("missing coupled edit");
    const updates = edit.resolve((name) => (name === "data-fx-chain" ? CARVED_CHAIN : null));
    expect(updates["data-fx-chain"]).not.toContain("fromCarve");
    expect(JSON.parse(updates["data-fx-carve"]!).enabled).toBe(false);
    claims.push({ attr, ids: currentStudioEditIds() });
    return claim();
  }).querySelector<HTMLButtonElement>(".hf-fx-bypass")!;
  const seen = await claimSeenByFlushAtStart(async (recordEdit) => {
    claim = () => recordEdit({ label: "Carve", files: {}, editIds: currentStudioEditIds()! });
    await act(async () => toggle.click());
  });
  expect(claims.map((c) => c.attr)).toEqual(["data-fx-carve"]);
  expect(claims[0]?.ids).not.toBeNull();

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

it.each(["dial", "automatic", "disabled", "failed off"])(
  "keeps the latest saved volume during %s carve",
  async (mode) => {
    const release = gateDecode();
    document.body.innerHTML =
      '<audio id="music" src="bed.m4a" data-start="0" data-duration="6"></audio><audio id="voiceover" src="voice.wav" data-start="1" data-duration="3"></audio>';
    const bed = document.getElementById("music")!;
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    unmount = () => act(() => root.unmount());
    const saved: Record<string, string> = { start: "0", duration: "6" };
    if (mode === "dial")
      saved["fx-carve"] = JSON.stringify({ sources: ["voiceover"], strength: 0.25 });
    const write = (
      attr: string,
      edit: import("../../player/components/timelineCallbacks").TimelineAttributeValue,
    ) => {
      const values =
        edit && typeof edit === "object"
          ? edit.resolve((name) => saved[name.slice(5)] ?? null)
          : { [attr]: edit };
      for (const [name, value] of Object.entries(values)) {
        if (value === null) delete saved[name.slice(5)];
        else saved[name.slice(5)] = value;
      }
    };
    const refuse = vi.fn((_: string, __: unknown, settle?: (ok: boolean) => void) =>
      settle?.(false),
    );
    const draw = async (v: number, reselect = false) => {
      saved.automation = JSON.stringify({
        version: 1,
        lanes: [{ target: "volume", points: [{ t: 1, v }] }],
      });
      const element = {
        id: "music",
        element: bed,
        dataAttributes: { ...saved },
      } as unknown as DomEditSelection;
      await act(async () =>
        root.render(
          <AudioFxGroup
            key={String(reselect)}
            element={element}
            onSetAttributeQuiet={reselect ? refuse : write}
            onSetAttributeLive={() => {}}
          />,
        ),
      );
    };
    await draw(0.2);
    if (mode === "dial") {
      const dial = document.querySelector<HTMLInputElement>(".hf-fx-carve input[type=range]")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(dial, "1");
        dial.dispatchEvent(new Event("input", { bubbles: true }));
        dial.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      });
    }
    expect(saved["fx-carve"]).toBeTruthy();
    await draw(0.5);
    await draw(0.8);
    if (mode === "failed off") {
      await draw(0.8, true);
      const toggle = document.querySelector<HTMLButtonElement>(".hf-fx-carve .hf-fx-bypass")!;
      await act(async () => toggle.click());
      expect(refuse.mock.calls[0]?.[0]).toBe("data-fx-carve");
    }
    if (mode === "disabled") delete saved["fx-carve"];
    await act(async () => release());
    const lanes = JSON.parse(saved.automation!).lanes;
    expect(lanes.find((l: { target: string }) => l.target === "volume").points[0].v).toBe(0.8);
    expect(Boolean(saved["fx-chain"])).toBe(mode !== "disabled");
    expect(lanes.length > 1).toBe(mode !== "disabled");
  },
);
