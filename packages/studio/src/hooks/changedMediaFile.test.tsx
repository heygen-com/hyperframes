// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AudioWaveform } from "../player/components/AudioWaveform";
import { ClipPeakMarks } from "../player/components/ClipPeakMarks";
import { ImageThumbnail } from "../player/components/ImageThumbnail";
import { loadPeakMap, measureClipSourcePeak } from "../player/components/clipPeakMap";
import { createHappyDomRootHarness } from "../player/components/testRootHarness";
import { VideoThumbnail } from "../player/components/VideoThumbnail";
import { atMediaRevision } from "../player/lib/mediaRevision";
import { decodeImageThumbnail } from "../player/lib/thumbnailImageDecoder";
import { thumbnailScheduler } from "../player/lib/thumbnailScheduler";
import { decodeVideoThumbnail } from "../player/lib/thumbnailVideoDecoder";
import { usePlayerStore } from "../player/store/playerStore";
import { announceExternalFileChange } from "./fileChangeFanout";
import { MockResizeObserver } from "./resizeObserverTestUtils";
import { useStudioExternalFileChanges } from "./useStudioExternalFileChanges";

vi.mock("../player/lib/thumbnailImageDecoder");
vi.mock("../player/lib/thumbnailVideoDecoder");
vi.mock("./useExternalFileChangeCoordinator", () => ({
  useExternalFileChangeCoordinator: () => ({ blocked: null }),
}));

Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });

const fetched = vi.fn(async (url: string) =>
  Response.json(url.includes("/peaks/") ? { binSeconds: 1, bins: [0.2] } : { peaks: [0.5] }),
);

// The loudness map is kept per address for the whole page, so each test plays its own file.
let song = "";
let songs = 0;

beforeEach(() => {
  song = `song-${++songs}.mp3`;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  vi.stubGlobal("IntersectionObserver", undefined);
  vi.stubGlobal("fetch", fetched);
  const picture = async (url: string) => ({
    value: { kind: "image" as const, url, aspect: 1 },
    weight: 1,
  });
  vi.mocked(decodeImageThumbnail).mockImplementation(picture);
  vi.mocked(decodeVideoThumbnail).mockImplementation(({ source }) => picture(source));
});

afterEach(() => {
  thumbnailScheduler.invalidateProject("p");
  usePlayerStore.setState({ thumbnailRevisions: {} });
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// Registered after the reset above, so each test's clips unmount before the cache is cleared.
const harness = createHappyDomRootHarness();

const api = "/api/projects/p";
const same = { label: "", labelColor: "#fff", projectId: "p", sessionEpoch: 0 };

function Clips({ projectId = "p" }: { projectId?: string }) {
  useStudioExternalFileChanges({
    projectId,
    activeCompPath: null,
    masterCompPath: null,
    fileManager: {} as never,
    previewPersistence: {} as never,
    pendingTimelineEditPathRef: { current: new Set() },
    reloadPreview: () => {},
  });
  return (
    <>
      <VideoThumbnail {...same} videoSrc={`${api}/preview/assets/my%20clip.mp4`} />
      <ImageThumbnail {...same} imageSrc={`${api}/preview/assets/photo.png`} />
      <ClipPeakMarks
        peaksUrl={`${api}/peaks/assets/${song}`}
        sourceWindow={{ mediaStart: 0, sourceSpan: 1 }}
        gain={1}
      >
        <AudioWaveform
          {...same}
          priority="visible"
          audioUrl={`${api}/preview/assets/${song}`}
          waveformUrl={`${api}/waveform/assets/${song}`}
        />
      </ClipPeakMarks>
    </>
  );
}

async function mount() {
  const host = document.body.appendChild(document.createElement("div"));
  Object.defineProperty(host, "clientWidth", { value: 320 });
  Object.defineProperty(host, "clientHeight", { value: 40 });
  const root = harness.mount(host);
  await act(async () => root.render(<Clips />));
  await act(async () => {});
  expect(asked().video).toHaveLength(1);
  return root;
}

const asked = () => ({
  video: [...new Set(vi.mocked(decodeVideoThumbnail).mock.calls.map(([to]) => to.source))],
  image: vi.mocked(decodeImageThumbnail).mock.calls.map(([url]) => url),
  sound: fetched.mock.calls.map(([url]) => url),
});

const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

/** A change on disk, and the quiet second after it. */
const announce = async (payload: object) => {
  await act(async () => announceExternalFileChange(payload));
  await pass(1000);
};

const change = async (payload: object) => {
  vi.clearAllMocks();
  await announce(payload);
  await act(async () => {});
};

it("asks again for a clip's pictures, waveform and loudness when its file changes, and for no other file", async () => {
  await mount();

  await change({ path: "assets/my clip.mp4", projectId: "p" });
  expect(asked()).toEqual({
    video: [`${api}/preview/assets/my%20clip.mp4?revision=1`],
    image: [],
    sound: [],
  });

  await change({ path: "assets/photo.png", projectId: "p" });
  expect(asked()).toEqual({
    video: [],
    image: [`${api}/preview/assets/photo.png?revision=1`],
    sound: [],
  });

  await change({ path: `assets/${song}`, projectId: "p" });
  expect(asked().sound.sort()).toEqual([
    `${api}/peaks/assets/${song}?revision=1`,
    `${api}/waveform/assets/${song}?revision=1`,
  ]);
});

it("asks again for every file when changes may have been missed", async () => {
  await mount();
  await change({ path: "." });
  expect(asked().video).toHaveLength(1);
  expect(asked().image).toHaveLength(1);
  expect(asked().sound).toHaveLength(2);
});

it("keeps the pictures through a page edit and through another project's change", async () => {
  await mount();
  await change({ path: "index.html", projectId: "p", affectedCompositions: null });
  await change({ path: "assets/photo.png", projectId: "other" });
  expect(asked()).toEqual({ video: [], image: [], sound: [] });
  expect(usePlayerStore.getState().thumbnailRevisions).toEqual({});
});

it("asks once for one version of a file, and again when that version returns after a deletion", async () => {
  await mount();
  const photo = { path: "assets/photo.png", projectId: "p" };
  await change({ ...photo, version: "one" });
  expect(asked().image).toHaveLength(1);
  await change({ ...photo, version: "one" });
  expect(asked().image).toEqual([]);
  await change({ ...photo, version: null });
  await change({ ...photo, version: "one" });
  expect(asked().image).toEqual([`${api}/preview/assets/photo.png?revision=3`]);
});

it("keeps the old pictures until the changed film's are ready, and drops them for one that cannot be read", async () => {
  await mount();
  const shown = () => document.querySelector("img")?.getAttribute("src");
  const old = `${api}/preview/assets/my%20clip.mp4`;
  expect(shown()).toBe(old);

  let ready = () => {};
  vi.mocked(decodeVideoThumbnail).mockImplementation(
    ({ source }) =>
      new Promise((resolve) => {
        const load = ready;
        ready = () => {
          load();
          resolve({ value: { kind: "image", url: source, aspect: 1 }, weight: 1 });
        };
      }),
  );
  await announce({ path: "assets/my clip.mp4" });
  expect(shown()).toBe(old);
  await act(async () => ready());
  expect(shown()).toBe(`${old}?revision=1`);

  vi.mocked(decodeVideoThumbnail).mockRejectedValue(new Error("half written"));
  await announce({ path: "assets/my clip.mp4" });
  await act(async () => {});
  expect(shown()).toBe(`${api}/preview/assets/photo.png`);
});

it("knows the file behind a sealed preview's address, a query, another letter case and another Unicode form", () => {
  const { bumpThumbnailRevisions } = usePlayerStore.getState();
  bumpThumbnailRevisions(["assets/Cafe\u0301 #1.mp4"]);
  const { thumbnailRevisions } = usePlayerStore.getState();
  const file = "assets/caf%C3%A9%20%231.mp4";
  const at = (url: string) => atMediaRevision(url, thumbnailRevisions);
  const sealed = `${api}/preview/~${"a".repeat(43)}/${file}`;
  expect(at(sealed)).toBe(`${sealed}?revision=1`);
  expect(at(`${api}/preview/${file}?x=1#t=2`)).toBe(`${api}/preview/${file}?x=1&revision=1#t=2`);
  expect(at(`https://elsewhere.test${api}/preview/${file}`)).not.toContain("revision");
});

it("asks again for a version it saw before a reconnect or before another project was open", async () => {
  const root = await mount();
  const photo = { path: "assets/photo.png", projectId: "p", version: "one" };
  await change(photo);
  await change({ path: "." });
  await change(photo);
  expect(asked().image).toEqual([`${api}/preview/assets/photo.png?revision=3`]);

  await act(async () => root.render(<Clips projectId="other" />));
  await act(async () => root.render(<Clips />));
  await change(photo);
  expect(asked().image).toEqual([`${api}/preview/assets/photo.png?revision=6`]);
});

it("drops the old pictures for good when only the changed film's first picture can be read", async () => {
  vi.mocked(decodeVideoThumbnail).mockImplementation(async ({ source, frameCount }) => {
    if (source.includes("revision") && (frameCount ?? 1) > 1) throw new Error("cut short");
    return { value: { kind: "image", url: source, aspect: 1 }, weight: 1 };
  });
  await mount();
  await change({ path: "assets/my clip.mp4", projectId: "p" });
  const shown = () => document.querySelector("img")?.getAttribute("src");
  expect(shown()).toBe(`${api}/preview/assets/my%20clip.mp4?revision=1`);

  vi.mocked(decodeVideoThumbnail).mockImplementation(() => new Promise(() => {}));
  await announce({ path: "assets/my clip.mp4" });
  expect(shown()).toBe(`${api}/preview/assets/photo.png`);
});

it("measures the changed file's loudness for the gain dialog", async () => {
  usePlayerStore.getState().bumpThumbnailRevisions([`assets/${song}`]);
  const clip = { id: "a", tag: "audio", start: 0, duration: 1, track: 0, src: `assets/${song}` };
  await measureClipSourcePeak(clip, "p");
  expect(asked().sound).toEqual([`${api}/peaks/assets/${song}?revision=1`]);
});

it("reads a file that is being exported once, after its last write", async () => {
  await mount();
  vi.clearAllMocks();
  for (let write = 0; write < 20; write++) {
    await act(async () => announceExternalFileChange({ path: `assets/${song}` }));
    await pass(300);
  }
  expect(asked().sound).toEqual([]);
  await pass(700);
  expect(asked().sound.sort()).toEqual([
    `${api}/peaks/assets/${song}?revision=1`,
    `${api}/waveform/assets/${song}?revision=1`,
  ]);
});

it("ends the loudness read of an older version, whose reader gets the newest answer", async () => {
  const url = `${api}/peaks/assets/${song}`;
  const signals: AbortSignal[] = [];
  vi.stubGlobal("fetch", (asked: string, { signal }: { signal: AbortSignal }) => {
    signals.push(signal);
    if (asked.endsWith("=2")) return Promise.resolve(Response.json({ binSeconds: 1, bins: [0.9] }));
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason)),
    );
  });
  const older = loadPeakMap(`${url}?revision=1`);
  const newest = loadPeakMap(`${url}?revision=2`);
  expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
  expect(await older).toEqual({ binSeconds: 1, bins: [0.9] });
  expect(await newest).toEqual(await older);
  expect(await loadPeakMap(`${url}?revision=1`)).toEqual(await newest);
  expect(signals).toHaveLength(2);
});

it("reads every file of a folder that was swapped as one change, and no file beside it", () => {
  const { bumpThumbnailRevisions } = usePlayerStore.getState();
  bumpThumbnailRevisions(["assets/Takes", "constructor"]);
  const { thumbnailRevisions } = usePlayerStore.getState();
  const at = (file: string) => atMediaRevision(`${api}/preview/${file}`, thumbnailRevisions);
  expect(at("assets/takes/day1/a.mp4")).toBe(`${api}/preview/assets/takes/day1/a.mp4?revision=1`);
  expect(at("assets/takes2/a.mp4")).not.toContain("revision");
  expect(at("assets/a.mp4")).not.toContain("revision");
  expect(at("constructor/a.mp4")).toBe(`${api}/preview/constructor/a.mp4?revision=1`);
  expect(atMediaRevision(`${api}/preview/constructor/a.mp4`, {})).not.toContain("revision");
});

it("waits with a change of a folder for a file still being written in it", async () => {
  await mount();
  vi.clearAllMocks();
  for (let write = 0; write < 10; write++) {
    if (write === 1) await act(async () => announceExternalFileChange({ path: "Assets" }));
    await act(async () => announceExternalFileChange({ path: `assets/${song}` }));
    await pass(300);
  }
  expect(asked().sound).toEqual([]);
  await pass(800);
  expect(asked().sound).toHaveLength(2);
});

it("shows a swapped folder once while a long recording is still written into it", async () => {
  await mount();
  vi.clearAllMocks();
  await act(async () => announceExternalFileChange({ path: "assets" }));
  const askedAt: number[] = [];
  for (let ms = 0; ms < 30_000; ms += 300) {
    await act(async () => announceExternalFileChange({ path: "assets/day/take.mov" }));
    await pass(300);
    if (asked().image.length > askedAt.length) askedAt.push(ms + 300);
  }
  expect(askedAt).toHaveLength(1);
  expect(askedAt[0]).toBeLessThanOrEqual(6300);
  expect(asked().sound).toHaveLength(2);
});

it("shows a finished file while another is still being written", async () => {
  await mount();
  vi.clearAllMocks();
  await act(async () => announceExternalFileChange({ path: "assets/photo.png" }));
  for (let write = 0; write < 5; write++) {
    await act(async () => announceExternalFileChange({ path: `assets/${song}` }));
    await pass(300);
  }
  expect(asked().image).toHaveLength(1);
  expect(asked().sound).toEqual([]);
});

it("reads everything at once after a reconnect, also while a file is still being written", async () => {
  await mount();
  vi.clearAllMocks();
  await act(async () => announceExternalFileChange({ path: "assets/recording.mp4" }));
  await act(async () => announceExternalFileChange({ path: "." }));
  await act(async () => {});
  expect(asked().image).toHaveLength(1);
  expect(asked().sound).toHaveLength(2);
});

it("reports a moved-in folder and its thousands of files in one update", async () => {
  await mount();
  const updates = vi.fn();
  const stop = usePlayerStore.subscribe(updates);
  announceExternalFileChange({ path: "frames" });
  for (let frame = 0; frame < 20_000; frame++) {
    announceExternalFileChange({ path: `frames/${frame}.png` });
  }
  await pass(1000);
  stop();
  expect(updates).toHaveBeenCalledTimes(1);
  expect(Object.keys(usePlayerStore.getState().thumbnailRevisions)).toHaveLength(20_001);
});

it("reads nothing for a change of a project that was left before the file was quiet", async () => {
  const root = await mount();
  await act(async () => announceExternalFileChange({ path: "assets/photo.png" }));
  await act(async () => root.render(<Clips projectId="other" />));
  const left = usePlayerStore.getState().thumbnailRevisions;
  await pass(1000);
  expect(usePlayerStore.getState().thumbnailRevisions).toBe(left);
});
