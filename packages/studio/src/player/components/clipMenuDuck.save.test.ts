// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { parseAutomation, serializeAutomation } from "@hyperframes/core/audio-automation";
import { parseAudioFxChain } from "@hyperframes/core/audio-fx";
import {
  persistElementAttribute,
  readTargetAttribute,
  requirePatchTarget,
} from "../../hooks/timelineEditingHelpers";
import { setDuckUnderVoice, type WriteBedAttribute } from "./clipMenuDuck";

const measure = vi.hoisted(() => vi.fn());
vi.mock("../../components/editor/useFxCarveNodes", async (original) => ({
  ...(await original<typeof import("../../components/editor/useFxCarveNodes")>()),
  measureCarve: measure,
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

const volume = (v: number) =>
  serializeAutomation({ version: 1, lanes: [{ target: "volume", points: [{ t: 1, v }] }] });

async function startMeasurement(doc: Document, bed: Element, write: WriteBedAttribute) {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  measure.mockImplementationOnce(async () => {
    started.resolve();
    await finish.promise;
    return {
      carved: { version: 1, nodes: [] },
      duck: [
        { t: 0, v: 0 },
        { t: 1, v: -3 },
      ],
      bands: [],
      voiceMix: new Float32Array(),
      sampleRate: 16000,
    };
  });
  const pending = setDuckUnderVoice(doc, bed, true, write, "p");
  await Promise.race([
    started.promise,
    pending.then(() => {
      throw Error("Measurement skipped");
    }),
  ]);
  return { finish, pending };
}

async function editDuringMeasurement(saved: string | null) {
  const doc = document.implementation.createHTMLDocument("preview");
  doc.body.innerHTML = `<audio id="music" src="music.wav" data-start="0" data-duration="6" data-automation='${volume(0.2)}'></audio>
 <audio id="voiceover" src="voice.wav" data-start="1" data-duration="2"></audio>`;
  const bed = doc.getElementById("music")!;
  let source = doc.body.innerHTML;
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ content: source })));
  const target = requirePatchTarget({ domId: "music" });
  const writeProjectFile = async (_path: string, content: string) => {
    source = content;
  };
  const live = new Map<string, string | null>();
  const write: WriteBedAttribute = async (attr, value) => {
    await persistElementAttribute({
      projectId: "p",
      targetPath: "index.html",
      patchTarget: target,
      attr,
      value,
      label: "Edit audio",
      writeProjectFile,
      recordEdit: vi.fn(async () => {}),
      pendingTimelineEditPathRef: { current: new Set() },
      onFileRead: vi.fn(),
      patchLive: (next, name) => live.set(name, next),
    });
  };
  const { finish, pending } = await startMeasurement(doc, bed, write);
  await write("data-automation", saved);
  expect(readTargetAttribute(source, target, "data-automation")).toBe(saved);
  expect(bed.getAttribute("data-automation")).toBe(volume(0.2));
  const effect = { id: "n1", type: "gain", enabled: true, params: { gain: -2 } };
  await write("data-fx-chain", JSON.stringify({ version: 1, nodes: [effect] }));
  return { doc, bed, write, finish, pending, source: () => source, target, live, effect };
}

it("lets the user turn ducking off if the automation format changed during measurement", async () => {
  const saved = '{"version":99,"lanes":[]}';
  const { doc, bed, write, finish, pending, source, target } = await editDuringMeasurement(saved);
  const before = source();
  finish.resolve();
  await expect(pending).rejects.toThrow();
  expect(source()).toBe(before);
  await setDuckUnderVoice(doc, bed, false, write, "p");
  expect(JSON.parse(readTargetAttribute(source(), target, "data-fx-carve")!).enabled).toBe(false);
  expect(readTargetAttribute(source(), target, "data-automation")).toBe(saved);
});

it.each(["off", "restart"])("ignores the first measurement after %s", async (action) => {
  const { doc, bed, write, finish, pending, source } = await editDuringMeasurement(volume(0.8));
  await setDuckUnderVoice(doc, bed, false, write, "p");
  if (action === "restart") {
    measure.mockResolvedValueOnce(null);
    await setDuckUnderVoice(doc, bed, true, write, "p");
  }
  const before = source();
  finish.resolve();
  await expect(pending).resolves.toBeNull();
  expect(source()).toBe(before);
});

it.each([
  { gain: 0.8, saved: volume(0.8) },
  { gain: null, saved: null },
])(
  "keeps the saved volume $gain when a copied preview finishes ducking",
  async ({ gain, saved }) => {
    const { finish, pending, source, target, live, effect } = await editDuringMeasurement(saved);
    finish.resolve();
    await expect(pending).resolves.toBe("ducked");
    const fx = readTargetAttribute(source(), target, "data-fx-chain");
    expect(live.get("data-fx-chain")).toBe(fx);
    expect(parseAudioFxChain(fx!).nodes).toContainEqual(expect.objectContaining(effect));
    const raw = readTargetAttribute(source(), target, "data-automation");
    expect(live.get("data-automation")).toBe(raw);
    const { lanes } = parseAutomation(raw!);
    expect(lanes.find((l) => l.target === "volume")?.points[0]?.v ?? null).toBe(gain);
    expect(lanes.find((l) => l.target === "fx.n2.gain")?.points).toEqual([
      { t: 0, v: 0 },
      { t: 1, v: -3 },
    ]);
  },
);
