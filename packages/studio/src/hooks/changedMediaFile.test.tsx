// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AudioWaveform } from "../player/components/AudioWaveform";
import { ClipPeakMarks } from "../player/components/ClipPeakMarks";
import { ImageThumbnail } from "../player/components/ImageThumbnail";
import { createHappyDomRootHarness } from "../player/components/testRootHarness";
import { VideoThumbnail } from "../player/components/VideoThumbnail";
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
});

// Registered after the reset above, so each test's clips unmount before the cache is cleared.
const harness = createHappyDomRootHarness();

const api = "/api/projects/p";
const same = { label: "", labelColor: "#fff", projectId: "p", sessionEpoch: 0 };

function Clips() {
  useStudioExternalFileChanges({
    projectId: "p",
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
  await act(async () => harness.mount(host).render(<Clips />));
  await act(async () => {});
  expect(asked().video).toHaveLength(1);
}

const asked = () => ({
  video: [...new Set(vi.mocked(decodeVideoThumbnail).mock.calls.map(([to]) => to.source))],
  image: vi.mocked(decodeImageThumbnail).mock.calls.map(([url]) => url),
  sound: fetched.mock.calls.map(([url]) => url),
});

const change = async (payload: object) => {
  vi.clearAllMocks();
  await act(async () => announceExternalFileChange(payload));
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
