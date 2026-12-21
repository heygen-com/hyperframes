// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { usePlayerStore } from "../../player";
import { currentStudioEditIds, trackedStudioEdit } from "../../utils/studioPendingEdits";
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
});

function mountCarvedBed(onSetAttributeQuiet: (attr: string, value: string | null) => unknown) {
  const bed = document.body.appendChild(document.createElement("audio"));
  bed.id = "bed";
  for (const id of ["vo", "vo2"])
    document.body.appendChild(document.createElement("audio")).id = id;
  const selection = {
    dataAttributes: { "fx-chain": CARVED_CHAIN, "fx-carve": CARVE_ON },
    id: "bed",
    element: bed,
  } as unknown as DomEditSelection;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  act(() =>
    root.render(
      <AudioFxGroup
        element={selection}
        onSetAttributeQuiet={trackedStudioEdit(onSetAttributeQuiet) as never}
        onSetAttributeLive={() => {}}
      />,
    ),
  );
  unmount = () => act(() => root.unmount());
  return host.querySelector(".hf-fx-carve")!.querySelector<HTMLButtonElement>(".hf-fx-bypass")!;
}

it("switches carve off as one edit: the dropped filters and the settings claim under one id a flush names", async () => {
  const claims: Array<{ attr: string; ids: string[] | null }> = [];
  let claim: () => Promise<void> = async () => {};
  const toggle = mountCarvedBed((attr) => {
    claims.push({ attr, ids: currentStudioEditIds() });
    return claim();
  });
  const seen = await claimSeenByFlushAtStart(async (recordEdit) => {
    claim = () => recordEdit({ label: "Carve", files: {}, editIds: currentStudioEditIds()! });
    await act(async () => toggle.click());
  });
  expect(claims.map((c) => c.attr)).toEqual(["data-fx-chain", "data-fx-carve"]);
  expect(claims[0]?.ids).not.toBeNull();
  expect(claims[1]?.ids).toEqual(claims[0]?.ids);
  expect(seen.flushed).toContain(claims[0]?.ids?.[0]);
});
