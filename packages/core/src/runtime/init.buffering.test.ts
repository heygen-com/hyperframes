import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { resetVideoStartLatency } from "./media";
import { initSandboxRuntimeModular } from "./init";
import { playsItsFileUntilCopy } from "./mediaProxy";
import { heldPosters } from "./proxySrc";
import { resetPreviewTiming } from "./previewTiming";
import { loadedByRuntime } from "./runtimeLoad";
import { STUDIO_PREVIEW_MARK_META } from "../studioPreviewMark";
import { createMockTimeline, resetRuntimeFixtureDom } from "./runtimeSeekFixture.test-helpers";

vi.mock("./mediaProxy", async (original) => {
  const real = await original<typeof import("./mediaProxy")>();
  return { ...real, playsItsFileUntilCopy: vi.fn(real.playsItsFileUntilCopy) };
});

function audio(id: string, duration: number, readyState: { value: number; bufferedTo?: number }) {
  const el = document.getElementById(id) as HTMLAudioElement;
  let paused = true;
  let position = 0;
  let movedAtMs = 0;
  // A playing element moves only while it has data, as a real one does.
  const read = () => {
    if (!paused && readyState.value >= 3) position += (performance.now() - movedAtMs) / 1000;
    movedAtMs = performance.now();
    return position;
  };
  Object.defineProperties(el, {
    duration: { value: duration, configurable: true },
    currentTime: {
      get: read,
      set: (t: number) => {
        read();
        position = t;
      },
      configurable: true,
    },
    readyState: { get: () => readyState.value, configurable: true },
    buffered: {
      get: () => ({ length: 1, start: () => 0, end: () => readyState.bufferedTo ?? 0 }),
      configurable: true,
    },
    paused: { get: () => paused, configurable: true },
  });
  el.play = vi.fn(() => {
    read();
    paused = false;
    return Promise.resolve();
  });
  el.pause = vi.fn(() => {
    read();
    if (!paused) el.dispatchEvent(new Event("pause"));
    paused = true;
  });
  el.load = vi.fn();
  return el;
}

function playPodcast(
  voiceStart = 0,
  voiceTag = "audio",
  extraHtml = "",
  voiceDuration = 4,
  prepareVoice?: (voice: HTMLMediaElement) => void,
) {
  resetRuntimeFixtureDom();
  document.body.innerHTML =
    '<div data-composition-id="main" data-root="true" data-duration="10">' +
    '<audio id="music" data-start="0" data-duration="10" src="/music.m4a"></audio>' +
    `<${voiceTag} id="voice" data-track-index="0" data-start="${voiceStart}" data-duration="${voiceDuration}" src="/voice.m4a"></${voiceTag}>` +
    extraHtml +
    "</div>";
  const voiceReady: { value: number; bufferedTo?: number } = { value: 1 };
  const musicReady = { value: 4 };
  const music = audio("music", 10, musicReady);
  const voice = audio("voice", voiceDuration, voiceReady);
  prepareVoice?.(voice);
  window.__timelines = { main: createMockTimeline(10) };

  let now = 0;
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  window.requestAnimationFrame = (cb) => (frames.set(++nextFrame, cb), nextFrame);
  window.cancelAnimationFrame = (id) => void frames.delete(id);
  const states: Array<{ isPlaying: boolean; buffering: boolean }> = [];
  vi.spyOn(window.parent, "postMessage").mockImplementation((message: unknown) => {
    const m = message as { type?: string; isPlaying: boolean; buffering: boolean };
    if (m?.type === "state") states.push({ isPlaying: m.isPlaying, buffering: m.buffering });
  });

  initSandboxRuntimeModular();
  window.__player!.play();
  const step = (ms: number) => {
    now += ms;
    const due = [...frames.values()];
    frames.clear();
    for (const cb of due) cb(now);
  };
  const playFor = (seconds: number) => {
    for (let ms = 0; ms < seconds * 1000; ms += 1000 / 60) step(1000 / 60);
  };
  return { music, musicReady, voice, voiceReady, states, playFor, step };
}

it("a page that calls a loaded clip not ready holds the film until it calls it ready", () => {
  const { voice, voiceReady, playFor } = playPodcast();
  Object.assign(voice, { browserReadyState: 4 });
  playFor(1);
  expect(window.__player!.getTime()).toBeLessThan(0.1);
  voiceReady.value = 4;
  playFor(1);
  expect(window.__player!.getTime()).toBeGreaterThan(0.8);
});

it("a track not ready pauses everything with Buffering, and resumes when it can play", () => {
  const { music, voice, voiceReady, states, playFor } = playPodcast();

  playFor(1);
  expect(window.__player!.getTime()).toBeLessThan(0.1);
  expect(music.paused).toBe(true);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: true });

  voiceReady.value = 4;
  playFor(1);
  expect(window.__player!.getTime()).toBeGreaterThan(0.9);
  expect(music.paused).toBe(false);
  expect(voice.paused).toBe(false);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const CHROME =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";
const IDLE = 1;
const LOADING = 2;

async function playRefusedVideo(networkState: number, userAgent = IPHONE) {
  vi.stubGlobal("navigator", { userAgent, maxTouchPoints: 0 });
  const network = { value: networkState };
  const allowed = { value: false };
  const film = playPodcast(0, "video", "", 10, (voice) => {
    const play = voice.play;
    Object.defineProperty(voice, "networkState", { get: () => network.value, configurable: true });
    voice.play = vi.fn(() =>
      allowed.value ? play() : Promise.reject(new DOMException("refused", "NotAllowedError")),
    );
  });
  // A refusal lands between frames.
  const playRefusedFor = async (seconds: number) => {
    for (let ms = 0; ms < seconds * 1000; ms += 1000 / 60) {
      await Promise.resolve();
      film.step(1000 / 60);
    }
    await Promise.resolve();
  };
  const held = () => film.states.at(-1)!.buffering;
  return { ...film, network, allowed, held, playFor: playRefusedFor };
}

it("on iPhone a refused video that stopped loading does not hold the film until it has played", async () => {
  const { voice, voiceReady, network, allowed, held, playFor } = await playRefusedVideo(IDLE);
  await playFor(1);
  expect(window.__player!.getTime()).toBeGreaterThan(0.9);
  expect(held()).toBe(false);

  allowed.value = true;
  network.value = LOADING;
  await playFor(0.5);
  expect(voice.paused).toBe(false);
  expect(held()).toBe(false);

  voiceReady.value = 4;
  voice.dispatchEvent(new Event("playing"));
  await playFor(0.5);
  voiceReady.value = 1;
  await playFor(0.5);
  expect(held()).toBe(true);
});

it.each([
  ["in the page on iPhone", IPHONE, true],
  ["as it is written elsewhere", CHROME, false],
])("plays a film's own video %s", async (_where, userAgent, inPage) => {
  const { voice, playFor } = await playRefusedVideo(IDLE, userAgent);
  const asked: boolean[] = [];
  const play = voice.play;
  voice.play = () => (asked.push(voice.hasAttribute("playsinline")), play.call(voice));
  voice.removeAttribute("playsinline");
  await playFor(1);
  expect(asked.length).toBeGreaterThan(0);
  expect(asked.every((marked) => marked === inPage)).toBe(true);
});

it("on iPhone a refused video holds the film while it loads, and no longer once it stops", async () => {
  const { network, held, playFor } = await playRefusedVideo(LOADING);
  await playFor(1);
  expect(window.__player!.getTime()).toBeLessThan(0.1);
  expect(held()).toBe(true);

  network.value = IDLE;
  await playFor(1);
  expect(window.__player!.getTime()).toBeGreaterThan(0.9);
  expect(held()).toBe(false);
});

it("on iPhone a refused video that gets a new file holds the film for that file", async () => {
  const { voice, network, allowed, held, playFor } = await playRefusedVideo(IDLE);
  await playFor(1);
  expect(held()).toBe(false);

  allowed.value = true;
  network.value = LOADING;
  voice.src = "/other.mp4";
  await playFor(0.5);
  expect(held()).toBe(true);
});

it("in other browsers a refused video holds the film", async () => {
  const { held, playFor } = await playRefusedVideo(IDLE, CHROME);
  await playFor(1);
  expect(window.__player!.getTime()).toBeLessThan(0.1);
  expect(held()).toBe(true);
});

it("a clip that gets no data for 8 s stops holding the film, which plays on without it", () => {
  const { music, states, playFor } = playPodcast(0, "video");

  playFor(7);
  expect(window.__player!.getTime()).toBeLessThan(0.1);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: true });

  playFor(2);
  expect(window.__player!.getTime()).toBeGreaterThan(0.5);
  expect(music.paused).toBe(false);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });

  // Seeking the stuck clip to keep up with the film brings no data, so it must not hold the film again.
  const resumedStates = states.length;
  playFor(10);
  expect(window.__player!.getTime()).toBeGreaterThan(9);
  expect(states.slice(resumedStates).some((s) => s.buffering)).toBe(false);
});

it("a stuck clip stops holding the film when ticks come a second apart, as in a hidden tab", () => {
  const { states, step } = playPodcast(0, "video");

  for (let s = 0; s < 10; s++) step(1100);
  step(1000 / 60);

  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

it("a clip that starves again after playing is waited for again", () => {
  const { voiceReady, states, playFor } = playPodcast(0, "video", "", 30);
  playFor(9);
  voiceReady.value = 4;
  voiceReady.bufferedTo = 11;
  playFor(2);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });

  voiceReady.value = 1;
  playFor(1);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: true });
});

it("a clip still downloading keeps holding the film past 8 s", () => {
  const { voiceReady, states, playFor } = playPodcast(0, "video");

  for (let s = 0; s < 10; s++) {
    voiceReady.bufferedTo = (s + 1) * 0.05;
    playFor(1);
  }
  expect(window.__player!.getTime()).toBeLessThan(0.1);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: true });
});

function dripInto(film: ReturnType<typeof playPodcast>, seconds: number) {
  for (let s = 0; s < seconds; s++) {
    film.voiceReady.bufferedTo = (film.voiceReady.bufferedTo ?? 0) + 0.01;
    film.playFor(1);
  }
  return film.states.at(-1)!.buffering;
}

it("a clip whose data only drips in holds the film for 20 s at most, once", () => {
  const film = playPodcast(0, "video", "", 10);
  expect(dripInto(film, 19)).toBe(true);
  expect(window.__player!.getTime()).toBeLessThan(0.1);

  expect(dripInto(film, 2)).toBe(false);
  const resumedStates = film.states.length;
  expect(dripInto(film, 7)).toBe(false);
  expect(film.states.slice(resumedStates).some((s) => s.buffering)).toBe(false);
  expect(film.music.paused).toBe(false);
  expect(window.__player!.getTime()).toBeGreaterThan(7);
});

it("a clip that gets a few bytes every 9 s holds the film once, not again and again", () => {
  const film = playPodcast(0, "video", "", 10);
  for (let drips = 0; drips < 3; drips++) {
    film.playFor(8.5);
    dripInto(film, 0.5);
  }
  const holds = film.states.filter((s, i) => s.buffering && !film.states[i - 1]?.buffering);
  expect(holds).toHaveLength(1);
  expect(window.__player!.getTime()).toBeGreaterThan(9);
});

it("the time a tab was frozen does not count as waiting", () => {
  const film = playPodcast(0, "video", "", 30);
  dripInto(film, 2);
  film.voiceReady.bufferedTo = 1;
  film.step(30_000);
  expect(dripInto(film, 3)).toBe(true);
});

it("pressing play while the film plays on without a clip does not stop it again", () => {
  const film = playPodcast(0, "video", "", 30);
  dripInto(film, 22);
  window.__player!.play();
  expect(dripInto(film, 2)).toBe(false);
});

it("a clip the film played on without is waited for again once it had played", () => {
  const film = playPodcast(0, "video", "", 30);
  dripInto(film, 21);
  film.voiceReady.value = 4;
  film.playFor(1);
  film.voiceReady.value = 1;
  expect(dripInto(film, 1)).toBe(true);
});

it("a jump during the wait starts the 20 s again, and they still end", () => {
  const film = playPodcast(0, "video", "", 30);
  expect(dripInto(film, 15)).toBe(true);
  window.__player!.seek(3);
  window.__player!.play();
  expect(dripInto(film, 15)).toBe(true);
  expect(dripInto(film, 7)).toBe(false);
});

for (const tag of ["audio", "video"])
  it(`a given up ${tag} clip comes back in step with the film`, () => {
    const film = playPodcast(0, tag, "", 10);
    dripInto(film, 22);
    film.voiceReady.value = 4;
    film.voiceReady.bufferedTo = 10;
    film.playFor(1);
    expect(film.voice.paused).toBe(false);
    expect(Math.abs(film.voice.currentTime - window.__player!.getTime())).toBeLessThan(0.1);
  });

/** From now on each seek of the voice takes `ms`, plays nothing meanwhile and has `ahead` seconds of data from where it
 * lands; returns how often it was sought. */
function seeksTake(film: ReturnType<typeof playPodcast>, ms: number, ahead = 10) {
  const { voice, voiceReady } = film;
  const place = Object.getOwnPropertyDescriptor(voice, "currentTime")!;
  let landsAt = 0;
  let seeks = 0;
  const seeking = () => {
    if (landsAt === 0) return false;
    if (performance.now() < landsAt) return true;
    place.get!.call(voice);
    landsAt = 0;
    voiceReady.value = 4;
    return false;
  };
  Object.defineProperties(voice, {
    seeking: { get: seeking, configurable: true },
    currentTime: {
      get: () => (seeking(), place.get!.call(voice)),
      set: (t: number) => {
        place.set!.call(voice, t);
        voiceReady.value = 1;
        voiceReady.bufferedTo = t + ahead;
        landsAt = performance.now() + ms;
        seeks += 1;
      },
      configurable: true,
    },
  });
  return () => seeks;
}

it.each(
  ["video", "audio"].flatMap((tag) =>
    [150, 300, 600, 1000, 1500].flatMap((ms) =>
      [ms / 1000 + 0.9, 10].map((ahead) => ({ tag, ms, ahead })),
    ),
  ),
)("a given up $tag plays in step again after $ms ms seeks with $ahead s of data", (seek) => {
  const film = playPodcast(0, seek.tag, "", 10);
  dripInto(film, 22);
  const before = window.__player!.getTime();
  const seeks = seeksTake(film, seek.ms, seek.ahead);
  film.voiceReady.value = 4;
  film.voiceReady.bufferedTo = 2;
  film.playFor(6);
  expect(seeks()).toBeLessThanOrEqual(2);
  expect(window.__player!.getTime() - before).toBeGreaterThan(6 - (2 * seek.ms) / 1000 - 0.3);
});

it("a given up clip on a slow connection is not sought again and again", () => {
  const film = playPodcast(0, "video", "", 10);
  dripInto(film, 22);
  const seeks = seeksTake(film, 300, 1.2);
  film.voiceReady.value = 4;
  film.voiceReady.bufferedTo = 2;
  while (window.__player!.getTime() < 9.8) {
    film.voiceReady.bufferedTo += 0.05;
    film.playFor(0.1);
  }
  expect(seeks()).toBe(1);
});

it("a given up clip with data only behind the film does not stop the film again", () => {
  const film = playPodcast(0, "video", "", 10);
  dripInto(film, 22);
  film.voiceReady.value = 4;
  film.voiceReady.bufferedTo = film.voice.currentTime + 1.2;
  const before = window.__player!.getTime();
  film.playFor(2);
  expect(window.__player!.getTime()).toBeCloseTo(before + 2, 0);
});

it("a clip is still waited for after a jump back out of its wait", () => {
  const film = playPodcast(5, "video", "", 20);
  film.playFor(5.5);
  expect(dripInto(film, 3)).toBe(true);
  window.__player!.seek(2);
  expect(dripInto(film, 5)).toBe(true);
  expect(window.__player!.getTime()).toBeCloseTo(5, 0);
});

it("a clip the film played on without is waited for again after a jump", () => {
  const film = playPodcast(0, "video", "", 30);
  expect(dripInto(film, 21)).toBe(false);
  window.__player!.seek(3);
  window.__player!.play();
  expect(dripInto(film, 1)).toBe(true);
});

it("the music plays on while a video shows a still across a copy swap", () => {
  const { music, voice, states, playFor } = playPodcast(0, "video");
  heldPosters.set(voice, { poster: null, since: performance.now() });

  playFor(1);
  expect(window.__player!.getTime()).toBeGreaterThan(0.9);
  expect(music.paused).toBe(false);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

// fails without the fix: on a first open of many 4K clips, the one clip given its file back while its copy was made
// loaded from cold and stopped the film, and the next clip to get the turn stopped it again (playhead 17 s in 30 s).
it("the film plays on while a clip given its own file until its copy is made is still loading", () => {
  const { music, voice, states, playFor } = playPodcast(0, "video");
  vi.mocked(playsItsFileUntilCopy).mockImplementation((el) => el === voice);
  voice.defaultMuted = true;

  playFor(2);
  expect(window.__player!.getTime()).toBeGreaterThan(1.9);
  expect(music.paused).toBe(false);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

it("the film still waits for such a clip that has its own sound, so its first words are not lost", () => {
  const { voice, states, playFor } = playPodcast(0, "video");
  vi.mocked(playsItsFileUntilCopy).mockImplementation((el) => el === voice);

  playFor(2);
  expect(window.__player!.getTime()).toBeLessThan(0.1);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: true });
});

it("a copy that never lands stops standing in, and the film waits for it", () => {
  const { music, voice, states, playFor } = playPodcast(0, "video");
  heldPosters.set(voice, { poster: null, since: performance.now() - 60_000 });

  playFor(1);
  expect(window.__player!.getTime()).toBeLessThan(0.1);
  expect(music.paused).toBe(true);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: true });
});

it("holds on the frame a slow tick skips into a clip with no data, after asking it to play", () => {
  const { voice, states, playFor, step } = playPodcast(0.5);

  playFor(0.4);
  expect(voice.play).not.toHaveBeenCalled();
  step(250);
  expect(voice.play).toHaveBeenCalled();
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: true });
});

it("resumes for a held clip with data buffered ahead that reports only its current frame, as WebKit's do", () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(
    "AppleWebKit/605.1.15 Version/17.4 Safari/605.1.15",
  );
  const { voiceReady, states, playFor } = playPodcast();

  playFor(0.5);
  voiceReady.value = 2;
  playFor(0.5);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: true });

  voiceReady.bufferedTo = 2;
  playFor(0.1);
  voiceReady.value = 4;
  playFor(0.9);
  expect(window.__player!.getTime()).toBeGreaterThan(0.9);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

/** An iPhone film whose video has a second buffered, is asked to play and does not move. */
function startsButStands(prepare?: (voice: HTMLMediaElement) => void) {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE);
  const film = playPodcast(0, "video", "", 8, prepare);
  film.voiceReady.value = 2;
  film.voiceReady.bufferedTo = 1.7;
  film.playFor(0.3);
  expect(film.voice.paused).toBe(false);
  return film;
}

it("on iPhone the film waits for a video that was started but stands, until it has more buffered", () => {
  const { voice, voiceReady, states, playFor } = startsButStands();
  playFor(0.5);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: true });
  const at = window.__player!.getTime();
  expect(at).toBeLessThan(0.7);
  playFor(3);
  expect(window.__player!.getTime()).toBe(at);

  voiceReady.bufferedTo = 2.7;
  playFor(0.1);
  expect(voice.paused).toBe(false);
  voiceReady.value = 4;
  playFor(1);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
  expect(window.__player!.getTime()).toBeGreaterThan(at + 0.9);
});

/** An iPhone film whose loaded video runs, then stands though it plays, until it is asked to play again. */
function runsThenStands() {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE);
  const film = playPodcast(0, "video", "", 8);
  film.voiceReady.value = 4;
  film.voiceReady.bufferedTo = 8;
  film.playFor(1);
  expect(window.__player!.getTime()).toBeGreaterThan(0.9);
  const { voice } = film;
  const running = Object.getOwnPropertyDescriptor(voice, "currentTime")!;
  const stoodAt = voice.currentTime;
  Object.defineProperty(voice, "currentTime", { ...running, get: () => stoodAt });
  const play = voice.play;
  const stood = { asked: 0, runsAgain: true };
  voice.play = vi.fn(() => {
    stood.asked++;
    if (stood.runsAgain) Object.defineProperty(voice, "currentTime", running);
    return play();
  });
  return { ...film, stood, stoodAt };
}

// fails without the fix: the clock ran on for 3 s over a standing face, then the picture jumped.
it("on iPhone a loaded video that stands while it plays is started again, and the film does not run on", () => {
  const { voice, stood, stoodAt, states, playFor } = runsThenStands();
  playFor(3.6);
  expect(stood.asked).toBeGreaterThan(0);
  expect(states.some(({ buffering }) => buffering)).toBe(true);
  playFor(1);
  expect(voice.currentTime).toBeGreaterThan(stoodAt + 0.5);
  expect(Math.abs(voice.currentTime - window.__player!.getTime())).toBeLessThan(0.1);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

it("on iPhone the film stays where a loaded video stands that does not start again", () => {
  const { voice, stood, playFor } = runsThenStands();
  stood.runsAgain = false;
  const sought: number[] = [];
  const { get } = Object.getOwnPropertyDescriptor(voice, "currentTime")!;
  Object.defineProperty(voice, "currentTime", {
    get,
    set: (at) => sought.push(at),
    configurable: true,
  });
  const at = window.__player!.getTime();
  playFor(7);
  expect(window.__player!.getTime() - at).toBeLessThan(0.4);
  // WebKit ignores a seek to the time a clip is at, so no two tries ask for the same one.
  expect(stood.asked).toBe(2);
  expect(new Set(sought.slice(-2)).size).toBe(2);
});

// fails without the fix: the clock ran on for the whole second the next clip took to start.
it.each([
  ["by itself after 0.7 s", 0.7, 0],
  ["only when started again", 9, 1],
])("on iPhone the film waits at a cut for a loaded clip that moves %s", (_, startsAfter, seeks) => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE);
  const film = playPodcast(2, "video", "", 6);
  const { voice, playFor } = film;
  film.voiceReady.value = 4;
  film.voiceReady.bufferedTo = 6;
  playFor(1.5);
  const running = Object.getOwnPropertyDescriptor(voice, "currentTime")!;
  const stood = { seeks: 0, moves: false };
  Object.defineProperty(voice, "currentTime", {
    get: () => (stood.moves ? running.get!.call(voice) : 0),
    set: (at: number) => {
      if (window.__player!.getTime() > 2.1) {
        stood.seeks++;
        stood.moves = true;
      }
      running.set!.call(voice, at);
    },
    configurable: true,
  });
  playFor(0.5 + Math.min(startsAfter, 0.7));
  expect(window.__player!.getTime()).toBeLessThan(2.4);
  expect(film.states.at(-1)).toEqual({ isPlaying: true, buffering: true });
  expect(stood.seeks).toBe(0);
  if (startsAfter < 1) stood.moves = true;
  playFor(startsAfter < 1 ? 1.5 : 3.5);
  expect(film.states.at(-1)).toEqual({ isPlaying: true, buffering: false });
  expect(window.__player!.getTime()).toBeGreaterThan(2.6);
  expect(stood.seeks).toBe(seeks);
});

it("on iPhone a video that stands with a second loaded goes on as soon as more is there", () => {
  const { voice, voiceReady, stood, states, playFor } = runsThenStands();
  voiceReady.value = 3;
  voiceReady.bufferedTo = voice.currentTime + 1;
  stood.runsAgain = false;
  const at = window.__player!.getTime();
  playFor(4);
  expect(window.__player!.getTime() - at).toBeLessThan(0.4);
  stood.runsAgain = true;
  voiceReady.bufferedTo = 8;
  playFor(0.5);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
  expect(Math.abs(voice.currentTime - window.__player!.getTime())).toBeLessThan(0.1);
});

/** A loaded video that takes `ms` to move after each start from pause and after each seek, as WebKit's do. */
function startsSlowly(el: HTMLMediaElement, ms: number) {
  let [paused, position, movesFrom] = [true, 0, 0];
  const read = () =>
    paused ? position : position + Math.max(0, performance.now() - movesFrom) / 1000;
  const ranges = { length: 1, start: () => 0, end: () => 60 };
  Object.defineProperties(el, {
    duration: { value: 60, configurable: true },
    readyState: { value: 4, configurable: true },
    buffered: { value: ranges, configurable: true },
    paused: { get: () => paused, configurable: true },
    currentTime: {
      get: read,
      set: (at: number) => ([position, movesFrom] = [at, performance.now() + ms]),
      configurable: true,
    },
  });
  el.play = vi.fn(() => {
    if (paused) movesFrom = performance.now() + ms;
    paused = false;
    return Promise.resolve();
  });
  el.pause = vi.fn(() => {
    position = read();
    paused = true;
  });
  el.load = vi.fn();
}
const waits = (states: Array<{ buffering: boolean }>) =>
  states.filter(({ buffering }, i) => buffering && !states[i - 1]?.buffering).length;

it.each([200, 400, 700, 1050, 1500, 2000, 2800])(
  "on iPhone a video that takes %i ms to start at a cut stops the film once at most",
  (ms) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE);
    const film = playPodcast(2, "video", "", 8, (voice) => startsSlowly(voice, ms));
    film.playFor(8);
    expect(waits(film.states)).toBe(ms > 300 ? 1 : 0);
    // Once to be allowed to start later, once at the cut: the wait neither pauses it nor starts it over.
    expect(film.voice.play).toHaveBeenCalledTimes(2);
    expect(film.voice.pause).toHaveBeenCalledTimes(1);
    expect(window.__player!.getTime()).toBeGreaterThan(8 - ms / 1000 - 0.3);
  },
);

it.each([200, 400, 700, 1500, 2800])(
  "on iPhone a video that stands once in the middle and takes %i ms to start stops the film once at most",
  (ms) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE);
    const film = playPodcast(0, "video", "", 8, (voice) => startsSlowly(voice, 100));
    film.playFor(2);
    startsSlowly(film.voice, ms);
    film.voice.currentTime = window.__player!.getTime();
    void film.voice.play();
    film.playFor(ms / 1000 + 3);
    expect(waits(film.states)).toBe(ms > 200 ? 1 : 0);
    expect(film.voice.pause).not.toHaveBeenCalled();
    expect(window.__player!.getTime()).toBeGreaterThan(4.5);
    expect(Math.abs(film.voice.currentTime - window.__player!.getTime())).toBeLessThan(0.5);
  },
);

it("Pause while a slow video already moves and the film still waits leaves both at the same picture", () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE);
  const film = playPodcast(0, "video", "", 8, (voice) => startsSlowly(voice, 100));
  film.playFor(2);
  startsSlowly(film.voice, 9000);
  film.voice.currentTime = window.__player!.getTime();
  void film.voice.play();
  film.playFor(1);
  expect(film.states.at(-1)!.buffering).toBe(true);
  film.voice.currentTime = window.__player!.getTime() + 0.14;
  window.__player!.pause();
  film.playFor(0.5);
  expect(film.voice.paused).toBe(true);
  expect(Math.abs(film.voice.currentTime - window.__player!.getTime())).toBeLessThan(0.02);
});

it("a looped video that stands near the end of its lap holds the film no longer than its start takes", () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE);
  const film = playPodcast(0, "video", "", 8, (voice) => startsSlowly(voice, 100));
  film.playFor(2);
  const { voice } = film;
  const from = performance.now() + 700;
  Object.defineProperty(voice, "currentTime", {
    get: () => (performance.now() < from ? 0.98 : ((performance.now() - from) / 1000 + 0.98) % 1),
    set: () => {},
    configurable: true,
  });
  film.playFor(1.5);
  expect(waits(film.states)).toBe(1);
  expect(film.states.at(-1)!.buffering).toBe(false);
});

it.each([400, 1050])("two videos on screen that take %i ms to start never stop the film", (ms) => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE);
  const other =
    '<video id="other" data-track-index="1" data-start="0" data-duration="10" src="/other.mp4"></video>';
  const film = playPodcast(2, "video", other, 8, (voice) => {
    startsSlowly(voice, ms);
    startsSlowly(document.getElementById("other") as HTMLMediaElement, 100);
  });
  film.playFor(8);
  expect(waits(film.states)).toBe(0);
  expect(window.__player!.getTime()).toBeGreaterThan(7.9);
});

it("a standing video whose new start is refused does not hold the film", async () => {
  const { voice, states, playFor } = runsThenStands();
  voice.play = vi.fn(() => Promise.reject(new DOMException("refused", "NotAllowedError")));
  const at = window.__player!.getTime();
  playFor(3.5);
  expect(voice.play).toHaveBeenCalled();
  await Promise.resolve();
  await Promise.resolve();
  playFor(1);
  expect(window.__player!.getTime()).toBeGreaterThan(at + 0.8);
  expect(states.at(-1)!.buffering).toBe(false);
});

it("a video that stands in a hidden tab does not stop the film", () => {
  const { stood, states, playFor } = runsThenStands();
  stood.runsAgain = false;
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  playFor(2);
  expect(waits(states)).toBe(0);
  expect(window.__player!.getTime()).toBeGreaterThan(2.9);
});

it("Pause ends the starts of a standing video", () => {
  const { voice, stood, states, playFor } = runsThenStands();
  stood.runsAgain = false;
  playFor(3.6);
  expect(stood.asked).toBeGreaterThan(0);
  window.__player!.pause();
  playFor(0.1);
  const asked = stood.asked;
  playFor(5);
  expect(stood.asked).toBe(asked);
  expect(voice.paused).toBe(true);
  expect(states.at(-1)).toEqual({ isPlaying: false, buffering: false });
});

it("a jump out of the wait for a standing video lands, and the film plays on from there", () => {
  const { voice, stood, states, playFor } = runsThenStands();
  stood.runsAgain = false;
  playFor(0.7);
  stood.runsAgain = true;
  window.__player!.seek(5, { keepPlaying: true });
  playFor(4.5);
  expect(window.__player!.getTime()).toBeGreaterThan(5.5);
  expect(Math.abs(voice.currentTime - window.__player!.getTime())).toBeLessThan(0.1);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

it("the film plays on once a standing video it waits for is deleted", () => {
  const { voice, stood, states, playFor } = runsThenStands();
  stood.runsAgain = false;
  playFor(0.7);
  const at = window.__player!.getTime();
  voice.remove();
  playFor(1.5);
  expect(window.__player!.getTime()).toBeGreaterThan(at + 0.5);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

it("a video that never moves again holds the film no longer than one without data", () => {
  const { stood, states, playFor } = runsThenStands();
  stood.runsAgain = false;
  playFor(21);
  expect(window.__player!.getTime()).toBeGreaterThan(9.9);
  expect(states.at(-1)!.buffering).toBe(false);
});

it("on iPhone a video that never moves holds the film for 20 s at most", () => {
  const film = startsButStands();
  dripInto(film, 60);
  expect(window.__player!.getTime()).toBe(10);
});

it.each<[string, (voice: HTMLMediaElement) => void]>([
  [
    "stands at speed 0",
    (voice) => Object.defineProperty(voice, "playbackRate", { get: () => 0, set: () => {} }),
  ],
  ["is at its end", (voice) => Object.defineProperty(voice, "duration", { value: 0 })],
  ["nobody sees", (voice) => Object.assign(voice, { checkVisibility: () => false })],
  [
    "moves",
    (voice) =>
      Object.defineProperty(voice, "currentTime", {
        get: () => Math.max(0, (window.__player?.getTime() ?? 0) - 0.02),
        set: () => {},
      }),
  ],
])("on iPhone the film does not wait for a started video that %s", (_, prepare) => {
  const { states, voiceReady, playFor } = startsButStands(prepare);
  voiceReady.bufferedTo = 9;
  const holds = states.filter(({ buffering }) => buffering).length;
  playFor(3);
  expect(states.filter(({ buffering }) => buffering).length).toBe(holds);
  expect(window.__player!.getTime()).toBeGreaterThan(3);
});

it("waits for real data ahead: a starved clip reporting a little future data does not resume", () => {
  const { voiceReady, states, playFor } = playPodcast();

  playFor(0.5);
  voiceReady.value = 3;
  voiceReady.bufferedTo = 0.2;
  playFor(0.5);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: true });

  voiceReady.bufferedTo = 2;
  playFor(0.5);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

function canBeSoughtTo(voice: HTMLMediaElement, seconds: number) {
  const seekable = { length: 1, start: () => 0, end: () => seconds };
  Object.defineProperty(voice, "seekable", { value: seekable, configurable: true });
}

function suspendedWithItsFile(
  voice: HTMLMediaElement,
  voiceReady: { value: number; bufferedTo?: number },
  wakes: boolean,
  seekableTo = 30,
) {
  voiceReady.bufferedTo = 4;
  canBeSoughtTo(voice, seekableTo);
  const { get, set } = Object.getOwnPropertyDescriptor(voice, "currentTime")!;
  const seeks: number[] = [];
  Object.defineProperty(voice, "currentTime", {
    get,
    set: (t: number) => {
      seeks.push(t);
      set!.call(voice, t);
      if (wakes) voiceReady.value = 4;
    },
    configurable: true,
  });
  return seeks;
}

const arrivesInto =
  (voiceReady: { bufferedTo?: number }, playFor: (seconds: number) => void) =>
  (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * 10); i++) {
      voiceReady.bufferedTo! += 0.1;
      playFor(0.1);
    }
  };

it("a held clip whose player sleeps with its file buffered is sought to its own time and the film resumes", () => {
  const { voice, voiceReady, states, playFor } = playPodcast(0, "video");
  const seeks = suspendedWithItsFile(voice, voiceReady, true);

  playFor(0.4);
  expect(seeks).toEqual([]);
  playFor(0.6);
  expect(seeks).toHaveLength(1);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
  expect(window.__player!.getTime()).toBeGreaterThan(0.3);
});

it("a held clip that says it has nothing is woken while its file still arrives, once", () => {
  const { voice, voiceReady, states, playFor } = playPodcast(0, "video");
  const seeks = suspendedWithItsFile(voice, voiceReady, false);
  voiceReady.value = 2;
  voiceReady.bufferedTo = 0.5;
  const arrives = arrivesInto(voiceReady, playFor);

  arrives(0.8); // the next second is there after 0.5 s
  expect(seeks).toEqual([]);
  arrives(2);
  expect(seeks).toHaveLength(1);
  voiceReady.value = 4;
  arrives(0.5);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

it("a held clip whose wake did not help while data came is woken again once the data stops", () => {
  const { voice, voiceReady, states, playFor } = playPodcast(0, "video");
  const seeks = suspendedWithItsFile(voice, voiceReady, false);
  voiceReady.value = 2;
  voiceReady.bufferedTo = 0.5;
  arrivesInto(voiceReady, playFor)(2);
  expect(seeks).toHaveLength(1);
  playFor(1);
  expect(seeks).toHaveLength(2);
  playFor(3);
  expect(seeks).toHaveLength(2);

  arrivesInto(voiceReady, playFor)(0.5);
  const wakes = suspendedWithItsFile(voice, voiceReady, true);
  playFor(1);
  expect(wakes).toHaveLength(1);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

it("a held clip woken right as its data stopped is woken again after half a second of quiet", () => {
  const { voice, voiceReady, playFor } = playPodcast(0, "video");
  const seeks = suspendedWithItsFile(voice, voiceReady, false);
  voiceReady.value = 2;
  voiceReady.bufferedTo = 1.1;
  const arrives = arrivesInto(voiceReady, playFor);
  for (let i = 0; i < 20 && seeks.length === 0; i++) arrives(0.1);
  expect(seeks).toHaveLength(1);

  playFor(0.4);
  expect(seeks).toHaveLength(1);
  playFor(0.4);
  expect(seeks).toHaveLength(2);
  playFor(3);
  expect(seeks).toHaveLength(2);
});

it("a wake whose seek has just landed gets half a second to help before the next one", () => {
  const { voice, voiceReady, playFor } = playPodcast(0, "video");
  const seeks = suspendedWithItsFile(voice, voiceReady, false);
  voiceReady.value = 2;
  voiceReady.bufferedTo = 1.1;
  arrivesInto(voiceReady, playFor)(0.3);
  while (seeks.length === 0) playFor(0.02);
  Object.defineProperty(voice, "seeking", { value: true, configurable: true });
  playFor(0.2);
  Object.defineProperty(voice, "seeking", { value: false, configurable: true });

  playFor(0.2);
  expect(seeks).toHaveLength(1);
  playFor(0.2);
  expect(seeks).toHaveLength(2);
});

it("a held clip is sought to its own time once per lull, then given up on as before", () => {
  const { voice, voiceReady, states, playFor } = playPodcast(0, "video");
  const seeks = suspendedWithItsFile(voice, voiceReady, false);

  playFor(7);
  expect(seeks).toHaveLength(1);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: true });
  playFor(2);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

it("a held clip from a server without byte ranges is not sought: the browser would send it to 0", () => {
  const { voice, voiceReady, playFor } = playPodcast(0, "video");
  voiceReady.value = 4;
  playFor(1);
  const seeks = suspendedWithItsFile(voice, voiceReady, false, 0);
  voiceReady.value = 2;

  playFor(3);
  expect(seeks).toEqual([]);
});

it("a held clip is woken at the time it stopped on, not at the clip's start", () => {
  const { voice, voiceReady, states, playFor } = playPodcast(0, "video");
  voiceReady.value = 4;
  playFor(1);
  const stoppedAt = voice.currentTime;
  const seeks = suspendedWithItsFile(voice, voiceReady, true);
  voiceReady.value = 1;

  playFor(1);
  expect(stoppedAt).toBeGreaterThan(0.9);
  expect(seeks).toHaveLength(1);
  expect(seeks[0]).toBeCloseTo(stoppedAt, 3);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

/** The voice as Chromium leaves a clip whose file was let go: nothing loaded, and `networkState` says what goes on. */
function letGo(networkState: number, playedFor = 0) {
  const network = { value: networkState };
  const podcast = playPodcast(0, "video", "", 4, (el) => {
    Object.defineProperty(el, "networkState", { get: () => network.value, configurable: true });
  });
  if (playedFor > 0) {
    podcast.voiceReady.value = 4;
    podcast.playFor(playedFor);
  }
  podcast.voiceReady.value = 0;
  const load = vi.mocked(podcast.voice.load);
  load.mockClear();
  return { ...podcast, network, load };
}

it("a held clip with nothing loaded and no load under way is asked to load, and the film resumes", () => {
  const { load, voice, voiceReady, states, playFor } = letGo(HTMLMediaElement.NETWORK_IDLE);
  let ownLoad = false;
  let preloadAtLoad = "";
  load.mockImplementation(() => {
    ownLoad = loadedByRuntime(voice);
    preloadAtLoad = voice.preload;
    voiceReady.value = 4;
  });

  playFor(0.4);
  expect(load, "it may still be on its way").not.toHaveBeenCalled();
  voice.preload = "none";
  playFor(0.6);
  expect(load).toHaveBeenCalledTimes(1);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
  expect(ownLoad, "not taken for a load() of the film's own script").toBe(true);
  expect([preloadAtLoad, voice.preload], "one download, not two").toEqual(["none", "auto"]);
  expect(window.__player!.getTime()).toBeGreaterThan(0.2);
});

it("a clip asked to load again goes on where the film waits, not at its start", () => {
  const { load, voice, voiceReady, playFor } = letGo(HTMLMediaElement.NETWORK_IDLE, 2);
  load.mockImplementation(() => {
    voice.currentTime = 0;
    voiceReady.value = 4;
    voice.dispatchEvent(new Event("loadedmetadata"));
  });

  playFor(1);
  expect(load).toHaveBeenCalledTimes(1);
  expect(voice.currentTime).toBeGreaterThan(1.9);
});

it.each([
  ["a load is under way", HTMLMediaElement.NETWORK_LOADING],
  ["its file was refused", HTMLMediaElement.NETWORK_NO_SOURCE],
])("a held clip with nothing loaded is not asked to load while %s", (_why, networkState) => {
  const { load, playFor } = letGo(networkState);
  playFor(7);
  expect(load).not.toHaveBeenCalled();
});

// fails if the wait is counted from the start of the hold: the file would be thrown away and fetched again
it("a file that has just arrived whole and is not opened yet is not fetched again", () => {
  const { load, network, voiceReady, states, playFor } = letGo(HTMLMediaElement.NETWORK_LOADING);
  playFor(5);
  network.value = HTMLMediaElement.NETWORK_IDLE;
  playFor(0.2);
  expect(load).not.toHaveBeenCalled();
  voiceReady.value = 4;
  playFor(0.2);
  expect(load).not.toHaveBeenCalled();
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

it("the film stands still from the wait until the clip it asked for can play", () => {
  const { load, network, voiceReady, states, playFor } = letGo(HTMLMediaElement.NETWORK_IDLE);
  playFor(0.4);
  const stoodAt = window.__player!.getTime();
  const wentOn = () => states.filter(({ isPlaying, buffering }) => isPlaying && !buffering).length;
  const before = wentOn();
  // A browser calls the clip refused while load() runs, and loading right after.
  load.mockImplementation(() => {
    const askedAt = performance.now();
    Object.defineProperty(network, "value", {
      get: () =>
        performance.now() === askedAt
          ? HTMLMediaElement.NETWORK_NO_SOURCE
          : HTMLMediaElement.NETWORK_LOADING,
    });
  });
  playFor(3);
  expect(load).toHaveBeenCalledTimes(1);
  expect(window.__player!.getTime()).toBe(stoodAt);
  expect(wentOn()).toBe(before);
  voiceReady.value = 4;
  playFor(0.2);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

it("two short rests around a load do not add up to a clip that was let go", () => {
  const { load, network, playFor } = letGo(HTMLMediaElement.NETWORK_IDLE);
  playFor(0.3);
  network.value = HTMLMediaElement.NETWORK_LOADING;
  playFor(2);
  network.value = HTMLMediaElement.NETWORK_IDLE;
  playFor(0.3);
  expect(load).not.toHaveBeenCalled();
});

it("a clip that has its length and no picture yet is not asked to load", () => {
  const { load, voiceReady, playFor } = letGo(HTMLMediaElement.NETWORK_IDLE);
  voiceReady.value = 1;
  playFor(7);
  expect(load).not.toHaveBeenCalled();
});

it("a clip that stays empty is asked to load once in a hold, then given up on as before", () => {
  const { load, states, playFor } = letGo(HTMLMediaElement.NETWORK_IDLE);
  playFor(7);
  expect(load).toHaveBeenCalledTimes(1);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: true });
  playFor(2);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
  playFor(10);
  expect(load, "nor again while the film plays on without it").toHaveBeenCalledTimes(1);
});

it("a clip whose file is broken is not asked to load", () => {
  const { load, voice, playFor } = letGo(HTMLMediaElement.NETWORK_IDLE);
  Object.defineProperty(voice, "error", { value: { code: 4 }, configurable: true });
  playFor(7);
  expect(load).not.toHaveBeenCalled();
});

it("a held clip without the next second buffered is left to load, not sought", () => {
  const { voice, voiceReady, playFor } = playPodcast(0, "video");
  const seeks = suspendedWithItsFile(voice, voiceReady, false);
  voiceReady.bufferedTo = 0.5;

  playFor(7);
  expect(seeks).toEqual([]);
});

it("a clip the film plays on without is never sought while it plays", () => {
  const { voice, voiceReady, states, playFor } = playPodcast(0, "video");
  vi.mocked(playsItsFileUntilCopy).mockImplementation((el) => el === voice);
  voice.defaultMuted = true;
  playFor(0.1);
  const seeks = suspendedWithItsFile(voice, voiceReady, false);
  voiceReady.value = 2;

  playFor(2);
  expect(voice.paused).toBe(false);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
  expect(seeks).toEqual([]);
});

it("a clip that got no data while the film played on without it stays given up once the film would wait for it", () => {
  const { voice, states, playFor } = playPodcast(0, "video", "", 10);
  vi.mocked(playsItsFileUntilCopy).mockImplementation((el) => el === voice);
  voice.defaultMuted = true;
  playFor(9);
  vi.mocked(playsItsFileUntilCopy).mockImplementation(() => false);

  playFor(0.5);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
  expect(window.__player!.getTime()).toBeGreaterThan(9.4);
});

it("a video a little behind the film is not sought when it starves or when it resumes", () => {
  const { voice, voiceReady, playFor } = playPodcast(0, "video");
  voiceReady.value = 4;
  playFor(1);
  const seeks = vi.fn();
  let position = window.__player!.getTime() - 0.07;
  Object.defineProperty(voice, "currentTime", {
    get: () => position,
    set: (to: number) => {
      seeks(to);
      position = to;
    },
    configurable: true,
  });

  voiceReady.value = 2;
  voiceReady.bufferedTo = position + 0.1;
  playFor(0.5);
  voiceReady.value = 4;
  playFor(0.1);

  expect(voice.paused).toBe(false);
  expect(seeks).not.toHaveBeenCalled();
});

it("the film waits for a playing video stuck waiting, even with the bytes buffered", () => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Chrome/140.0 AppleWebKit/537.36");
  const { voice, voiceReady, states, playFor } = playPodcast(0, "video");
  voiceReady.value = 4;
  playFor(0.5);
  expect(voice.paused).toBe(false);

  voiceReady.value = 2;
  voiceReady.bufferedTo = 5;
  playFor(0.1);

  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: true });
});

it("a hold reloads each clip on screen that has played at preload metadata, and waits for it too", () => {
  const { music, voice, voiceReady, playFor } = playPodcast();
  for (const el of [music, voice])
    Object.defineProperty(el, "played", { get: () => ({ length: 1 }), configurable: true });
  voiceReady.value = 4;
  playFor(1);
  const srcWrites = new MutationObserver(() => {});
  srcWrites.observe(music, { attributeFilter: ["src"] });

  voiceReady.value = 1;
  playFor(0.5);
  expect(srcWrites.takeRecords().length).toBeGreaterThan(0);
  expect([music.preload, music.getAttribute("src")]).toEqual(["metadata", "/music.m4a"]);
  const heldAt = window.__player!.getTime();
  music.dispatchEvent(new Event("loadedmetadata"));
  expect(music.currentTime).toBeCloseTo(heldAt, 1);

  voiceReady.value = 4;
  playFor(1);
  expect(window.__player!.getTime()).toBeGreaterThan(heldAt + 0.9);
});

it("a hold leaves the clip it waits for alone, so a video that stalls mid-clip keeps its buffer and picture", () => {
  const { voice, voiceReady, states, playFor } = playPodcast(0, "video", "", 30);
  Object.defineProperty(voice, "played", { get: () => ({ length: 1 }), configurable: true });
  voiceReady.value = 4;
  playFor(2);
  const srcWrites = new MutationObserver(() => {});
  srcWrites.observe(voice, { attributeFilter: ["src"] });
  const loads = vi.mocked(voice.load).mock.calls.length;

  voiceReady.value = 1;
  playFor(0.5);

  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: true });
  expect(srcWrites.takeRecords()).toHaveLength(0);
  expect(vi.mocked(voice.load).mock.calls.length).toBe(loads);
});

it("a seek during a hold is not undone when a clip the hold reloaded loads later", () => {
  const { music, musicReady, voice, voiceReady, playFor } = playPodcast(0, "audio", "", 10);
  for (const el of [music, voice])
    Object.defineProperty(el, "played", { get: () => ({ length: 1 }), configurable: true });
  const setAttribute = music.setAttribute.bind(music);
  music.setAttribute = (name: string, value: string) => {
    if (name === "src") musicReady.value = 0;
    setAttribute(name, value);
  };
  voiceReady.value = 4;
  playFor(1);
  voiceReady.value = 1;
  playFor(0.5);
  expect(musicReady.value).toBe(0);

  window.__player!.seek(6);
  const landed = music.currentTime;
  musicReady.value = 1;
  music.dispatchEvent(new Event("loadedmetadata"));

  expect(music.currentTime).toBe(landed);
});

it("a hold for an audio clip leaves a video on screen that has played as it is, so its picture stays", () => {
  const { music, musicReady, voice, voiceReady, playFor } = playPodcast(0, "video");
  for (const el of [music, voice])
    Object.defineProperty(el, "played", { get: () => ({ length: 1 }), configurable: true });
  voiceReady.value = 4;
  playFor(1);
  const preload = voice.preload;
  const srcWrites = new MutationObserver(() => {});
  srcWrites.observe(voice, { attributeFilter: ["src"] });

  musicReady.value = 1;
  playFor(0.5);
  expect(srcWrites.takeRecords()).toHaveLength(0);
  expect(voice.preload).toBe(preload);

  musicReady.value = 4;
  const heldAt = window.__player!.getTime();
  playFor(1);
  expect(window.__player!.getTime()).toBeGreaterThan(heldAt + 0.9);
});

it("a clip that gets no new data stays given up, even when it can play a moment from what it has", () => {
  const { voiceReady, states, step, playFor } = playPodcast(0, "audio", "", 10);
  voiceReady.value = 4;
  voiceReady.bufferedTo = 2;
  playFor(1);
  voiceReady.value = 1;
  playFor(9);
  const holds = () => states.filter((s, i) => s.buffering && !states[i - 1]?.buffering).length;
  const holdsAfterGivingUp = holds();
  const gaveUpAt = window.__player!.getTime();

  voiceReady.value = 4;
  step(1000 / 60);
  voiceReady.value = 1;
  playFor(3);

  expect(holds()).toBe(holdsAfterGivingUp);
  expect(window.__player!.getTime()).toBeGreaterThan(gaveUpAt + 2.9);
});

it("on iPhone a held film sends a trimmed video to its in-point, not to its start, once it has a picture", () => {
  vi.stubGlobal("navigator", {
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) AppleWebKit/605.1.15",
    maxTouchPoints: 0,
  });
  onTestFinished(() => void vi.unstubAllGlobals());
  const seeks: number[] = [];
  const { voice, voiceReady, playFor } = playPodcast(0, "video", "", 4, (el) => {
    el.setAttribute("data-media-start", "3");
    Object.defineProperty(el, "currentTime", { get: () => 0, set: (t: number) => seeks.push(t) });
  });
  voiceReady.bufferedTo = 2;
  playFor(1);
  expect(seeks).toEqual([]);
  voiceReady.value = 2;
  voice.dispatchEvent(new Event("loadeddata"));
  expect(seeks).toHaveLength(1);
  expect(seeks[0]).toBeCloseTo(3, 1);
});

it("a hold for data does not reload a later clip", () => {
  const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  const mark = document.createElement("meta");
  mark.name = STUDIO_PREVIEW_MARK_META;
  document.head.append(mark);
  const { voiceReady, playFor } = playPodcast(
    0,
    "video",
    '<video id="later" data-track-index="0" data-start="9" data-duration="1" src="/later.mp4"></video>',
  );
  const later = document.getElementById("later") as HTMLVideoElement;
  load.mockClear();
  voiceReady.value = 4;
  playFor(0.5);
  const armed = later.preload;
  const before = load.mock.contexts.filter((el) => el === later).length;

  voiceReady.value = 1;
  playFor(0.5);

  mark.remove();
  expect(armed).toBe("metadata");
  expect(later.preload).toBe(armed);
  expect(load.mock.contexts.filter((el) => el === later).length).toBe(before);
});

it("a film held for data reads as choppy, so the app can lower it", () => {
  const reports: Array<{ choppy: boolean; waitingShare: number; heldBy: unknown }> = [];
  const { voiceReady, playFor } = playPodcast(0, "video");
  voiceReady.value = 4;
  playFor(0.5);
  const post = vi.mocked(window.parent.postMessage);
  post.mockClear();
  voiceReady.value = 1;
  playFor(6);
  for (const [message] of post.mock.calls) {
    const m = message as {
      type?: string;
      health: { choppy: boolean; waitingShare: number; heldBy: unknown } | null;
    };
    if (m?.type === "preview-health" && m.health) reports.push(m.health);
  }
  expect(reports.at(-1)?.choppy).toBe(true);
  expect(reports.at(-1)?.waitingShare).toBeGreaterThan(0.9);
  expect(reports.at(-1)?.heldBy).toMatchObject({ kind: "video", readyState: 1 });
});

it("a video far behind the film lands on it when it starves", () => {
  const { voice, voiceReady, playFor } = playPodcast(0, "video");
  voiceReady.value = 4;
  playFor(2);
  const seeks = vi.fn();
  let position = 0.5;
  Object.defineProperty(voice, "currentTime", {
    get: () => position,
    set: (to: number) => {
      seeks(to);
      position = to;
    },
    configurable: true,
  });

  voiceReady.value = 2;
  voiceReady.bufferedTo = 0.6;
  playFor(0.1);

  expect(seeks).toHaveBeenCalled();
  expect(position).toBeCloseTo(window.__player!.getTime(), 1);
});

it("a pause while buffering stays paused once the track is ready", () => {
  const { music, voiceReady, states, playFor } = playPodcast();

  playFor(0.5);
  window.__player!.pause();
  voiceReady.value = 4;
  playFor(1);
  expect(window.__player!.getTime()).toBeLessThan(0.1);
  expect(music.paused).toBe(true);
  expect(states.at(-1)).toEqual({ isPlaying: false, buffering: false });
});

// A Studio preview reloading a far scene re-seeks with keepPlaying. When that lands while the film is held
// for data, the hold must survive it and the film plays on.
it("a seek that keeps playing during a hold for data plays on once the track is ready", () => {
  const mark = document.createElement("meta");
  mark.name = STUDIO_PREVIEW_MARK_META;
  document.head.append(mark);
  const { voiceReady, states, playFor } = playPodcast(0, "video");

  playFor(0.5);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: true });
  window.__player!.seek(0, { keepPlaying: true });
  voiceReady.value = 4;
  playFor(1);

  mark.remove();
  expect(window.__player!.getTime()).toBeGreaterThan(0.5);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

it("counts a scene start that waits on media as that scene's hold in previewtiming", () => {
  const scenes =
    '<div data-composition-id="scene-a" data-start="0" data-duration="2"></div>' +
    '<div data-composition-id="scene-b" data-start="2" data-duration="8"></div>';
  resetPreviewTiming();
  const { voiceReady, playFor } = playPodcast(2, "audio", scenes, 4);

  playFor(2.5);
  expect(window.__player!.getTime()).toBeLessThan(2.1);
  voiceReady.value = 4;
  playFor(0.5);
  window.__player!.pause();
  playFor(0.1);

  const timings = vi
    .mocked(window.parent.postMessage)
    .mock.calls.map(
      ([m]) =>
        m as { type?: string; timing?: { playback: { holds: number; worstScene: unknown } } },
    )
    .filter((m) => m?.type === "preview-timing");
  const playback = timings.at(-1)!.timing!.playback;
  expect(playback.holds).toBe(1);
  expect(playback.worstScene).toMatchObject({ startS: 2, holds: 1 });
});

afterEach(() => {
  window.__hfRuntimeTeardown?.();
  resetVideoStartLatency();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(playsItsFileUntilCopy).mockReset();
  resetRuntimeFixtureDom();
});

it("a held clip whose seek hangs with its file buffered is sought once more", () => {
  const { voice, voiceReady, states, playFor } = playPodcast(0, "video");
  const seeks = suspendedWithItsFile(voice, voiceReady, true);
  Object.defineProperty(voice, "seeking", { get: () => seeks.length === 0, configurable: true });

  playFor(3);
  expect(seeks).toEqual([]);
  playFor(2);
  expect(seeks).toHaveLength(1);
  expect(states.at(-1)).toEqual({ isPlaying: true, buffering: false });
});

it("a given up clip whose seek hangs comes back once its data is there", () => {
  const film = playPodcast(0, "video", "", 10);
  dripInto(film, 22);
  const seeks = seeksTake(film, 60_000, 10);
  film.voiceReady.value = 4;
  film.voiceReady.bufferedTo = 1.2;
  canBeSoughtTo(film.voice, 30);
  film.playFor(3);
  expect(seeks()).toBe(1);
  film.playFor(3);
  expect(seeks()).toBe(2);
});

it("a given up audio keeps its download while another clip holds the film", () => {
  const film = playPodcast(0, "audio", "", 10);
  Object.defineProperty(film.voice, "played", { value: { length: 1 }, configurable: true });
  dripInto(film, 22);
  const load = vi.spyOn(film.voice, "load").mockClear();
  film.musicReady.value = 1;
  film.playFor(1);
  expect(film.states.at(-1)!.buffering).toBe(true);
  expect(load).not.toHaveBeenCalled();
  expect(film.voice.preload).toBe("auto");
});

it("a frame asked for while a clip is given up lands that clip too", () => {
  const film = playPodcast(0, "video", "", 10);
  dripInto(film, 22);
  window.__player!.renderSeek(6);
  expect(film.voice.currentTime).toBeCloseTo(6, 2);
});
