// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { analysisRateOf, readPcm, readPcmChannels } from "./projectPcm";

const header = vi.hoisted(() => vi.fn(async () => 30));
vi.mock("@hyperframes/core/audio-decode", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/core/audio-decode")>()),
  headerSeconds: header,
}));

const studioFetch = vi.hoisted(() => vi.fn());
vi.mock("./studioApiFetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./studioApiFetch")>();
  studioFetch.mockImplementation(actual.studioApiFetch);
  return { ...actual, studioApiFetch: studioFetch };
});

afterEach(() => {
  vi.unstubAllGlobals();
  header.mockClear();
  studioFetch.mockClear();
});

const serving = (samples: number[], channels?: number) =>
  vi.fn<typeof fetch>(
    async () =>
      new Response(new Float32Array(samples).buffer, {
        headers: channels ? { "x-channels": String(channels) } : {},
      }),
  );
const file = "/api/projects/p/preview/assets/mix.wav";
const noContext = () => ({}) as BaseAudioContext;
const decodedHere = () =>
  ({
    decodeAudioData: async () => ({
      numberOfChannels: 1,
      getChannelData: () => new Float32Array([0.25]),
    }),
  }) as unknown as BaseAudioContext;

it("hands beat detection each channel apart, from the server's interleaved frames", async () => {
  const fetch = serving([1, -1, 0.5, -0.5], 2);
  vi.stubGlobal("fetch", fetch);
  const [left, right] = await readPcmChannels(file, "p", 48_000, noContext);
  expect([...left!]).toEqual([1, 0.5]);
  expect([...right!]).toEqual([-1, -0.5]);
  expect(String(fetch.mock.calls[0]![0])).toMatch(
    /\/api\/projects\/p\/pcm\/assets\/mix\.wav\?rate=48000&channels=all$/,
  );
});

it("hands the fx the first channel, asked for alone", async () => {
  const fetch = serving([0.25, 0.75]);
  vi.stubGlobal("fetch", fetch);
  expect([...(await readPcm(file, "p", 24_000, noContext))]).toEqual([0.25, 0.75]);
  expect(String(fetch.mock.calls[0]![0])).toMatch(/\/pcm\/assets\/mix\.wav\?rate=24000$/);
});

it("reads the session project's own file by its full preview URL too", async () => {
  const fetch = serving([0.5]);
  vi.stubGlobal("fetch", fetch);
  await readPcm(`${window.location.origin}${file}`, "p", 8_000, noContext);
  expect(String(fetch.mock.calls[0]![0])).toBe("/api/projects/p/pcm/assets/mix.wav?rate=8000");
});

const anotherSite = "http://evil.example/api/projects/p/preview/voice.wav";
const refused: [string, string, string | null][] = [
  ["another project", "/api/projects/victim/preview/voice.wav", "p"],
  ["another Studio route", "/api/library/whatever", "p"],
  ["a climb out of the project", "/api/projects/p/preview/../../victim/preview/voice.wav", "p"],
  ["an encoded climb", "/api/projects/p/preview/a%2F..%2F..%2Fvictim%2Fvoice.wav", "p"],
  ["a Studio URL with no session project", `${window.location.origin}${file}`, null],
];

it.each(refused)("refuses %s without fetching or reading its header", async (_, url, pid) => {
  const fetch = serving([0.5]);
  vi.stubGlobal("fetch", fetch);
  await expect(readPcm(url, pid, 8_000, decodedHere)).rejects.toThrow(/outside this project/);
  await expect(readPcmChannels(url, pid, 8_000, decodedHere)).rejects.toThrow(
    /outside this project/,
  );
  await analysisRateOf([url], pid);
  expect(fetch).not.toHaveBeenCalled();
  expect(header).not.toHaveBeenCalled();
});

it.each([
  ["another site", anotherSite],
  ["a blob", `blob:${window.location.origin}/0b9e2c6a`],
])("decodes audio from %s in the page, fetched without Studio's credentials", async (_, url) => {
  const fetch = serving([0.5]);
  vi.stubGlobal("fetch", fetch);
  expect([...(await readPcm(url, "p", 8_000, decodedHere))]).toEqual([0.25]);
  expect(fetch).toHaveBeenCalledWith(url, { credentials: "omit" });
  expect(studioFetch).not.toHaveBeenCalled();
});

it("reads the header of the session project's files and outside audio, never a refused one", async () => {
  await analysisRateOf([file, anotherSite, "/api/projects/victim/preview/voice.wav"], "p");
  expect(header.mock.calls).toEqual([[file], [anotherSite]]);
});
