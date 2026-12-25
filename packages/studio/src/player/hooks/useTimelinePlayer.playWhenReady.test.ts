// @vitest-environment happy-dom

import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  makeAdapterWindow,
  makeFakeIframe,
  renderTimelinePlayerHarness,
  resetPlayerStore,
} from "./timelinePlayerTestHarness";
import { usePlayerStore } from "../store/playerStore";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const unmounts: Array<() => void> = [];
afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  document.body.innerHTML = "";
  usePlayerStore.getState().setPlayLocked(false);
  resetPlayerStore();
  vi.restoreAllMocks();
});

const store = () => usePlayerStore.getState();

/** A film whose runtime is up and whose load has not been seen yet; `load` makes it ready the way the app does. */
function loadingFilm() {
  const { api, root } = renderTimelinePlayerHarness();
  const { adapter, win } = makeAdapterWindow();
  const iframe = makeFakeIframe(win);
  act(() => {
    api.iframeRef.current = iframe;
  });
  let mounted = true;
  const unmount = () => {
    if (mounted) act(() => root.unmount());
    mounted = false;
  };
  unmounts.push(unmount);
  const load = async () => {
    act(() => api.onIframeLoad());
    await act(() => vi.waitFor(() => expect(store().timelineReady).toBe(true)));
  };
  return { api, adapter, iframe, load, unmount };
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const twoFrames = () => act(async () => void (await nextFrame(), await nextFrame()));

type Film = ReturnType<typeof loadingFilm>;

const press = (key: string, code: string) =>
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keyup", { key, code }));
  });

it.each<[string, (film: Film) => void]>([
  [
    "the tab is hidden",
    () => {
      vi.spyOn(document, "hidden", "get").mockReturnValue(true);
      document.dispatchEvent(new Event("visibilitychange"));
    },
  ],
  [
    "the host holds playback and lets go again",
    () => {
      store().setPlayLocked(true);
      store().setPlayLocked(false);
    },
  ],
  ["another composition opens", ({ api }) => api.resetPreviewSlots()],
  [
    "the preview fails",
    () => {
      store().setPreviewFailed(true);
      store().setPreviewFailed(false);
    },
  ],
  ["something else in Studio stops playback", () => store().setIsPlaying(false)],
])("a Play pressed during the load does not start once %s", async (_when, stop) => {
  const film = loadingFilm();
  press(" ", "Space");
  expect(store().playWhenReady).toBe(true);
  act(() => stop(film));
  await film.load();
  expect(film.adapter.play).not.toHaveBeenCalled();
  expect(store().isPlaying).toBe(false);
});

it("a Play pressed while the host holds playback does not start later", async () => {
  const film = loadingFilm();
  act(() => store().setPlayLocked(true));
  press(" ", "Space");
  act(() => store().setPlayLocked(false));
  await film.load();
  expect(film.adapter.play).not.toHaveBeenCalled();
});

it.each([true, false])(
  "Space, then J, does not end up playing forward (preview there: %s)",
  async (there) => {
    const film = loadingFilm();
    if (!there) film.api.iframeRef.current = null;
    press(" ", "Space");
    press("j", "KeyJ");
    film.api.iframeRef.current = film.iframe;
    await film.load();
    expect(film.adapter.play).not.toHaveBeenCalled();
  },
);

it.each([
  ["forward", "l", "KeyL"],
  ["backward", "j", "KeyJ"],
])(
  "another composition opened while the first plays %s does not start by itself",
  async (_way, key, code) => {
    const film = loadingFilm();
    await film.load();
    press(key, code);
    expect(store().isPlaying).toBe(true);
    act(() => film.api.resetPreviewSlots());
    const { adapter, win } = makeAdapterWindow();
    act(() => {
      film.api.iframeRef.current = makeFakeIframe(win);
    });
    const left = film.adapter.getTime();
    await twoFrames();
    expect(store().isPlaying).toBe(false);
    expect(film.adapter.getTime(), "the first one is left alone").toBe(left);
    await film.load();
    expect(adapter.play).not.toHaveBeenCalled();
  },
);

it("Space while the next composition loads plays that one, though the first was playing", async () => {
  const film = loadingFilm();
  await film.load();
  act(() => film.api.play());
  act(() => film.api.resetPreviewSlots());
  act(() => usePlayerStore.setState({ duration: 0 }));
  film.api.iframeRef.current = null;
  press(" ", "Space");
  const next = makeAdapterWindow({ duration: 0 });
  film.api.iframeRef.current = makeFakeIframe(next.win);
  await twoFrames();
  next.adapter.getDuration = () => 10;
  await film.load();
  expect(next.adapter.play).toHaveBeenCalledTimes(1);
});

it("a jump during the load keeps the Play, which starts from there", async () => {
  const film = loadingFilm();
  press(" ", "Space");
  act(() => store().requestSeek(4));
  await film.load();
  expect(film.adapter.play).toHaveBeenCalledTimes(1);
  expect(film.adapter.getTime()).toBe(4);
});

it("a player that is gone leaves no Play behind for the next one", async () => {
  const first = loadingFilm();
  press(" ", "Space");
  first.unmount();
  const next = loadingFilm();
  await next.load();
  expect(next.adapter.play).not.toHaveBeenCalled();
});

it.each([
  ["during the load", "starts in", false],
  ["on the error card", "does not start", true],
])("a Play pressed %s %s the page an edit reloads", async (_when, _does, failed) => {
  const { getApi, root } = renderTimelinePlayerHarness();
  unmounts.push(() => act(() => root.unmount()));
  const page = (path: string) => {
    const { adapter, win } = makeAdapterWindow();
    const iframe = makeFakeIframe(win);
    iframe.src = `http://localhost/api/projects/demo/preview${path}`;
    return { adapter, iframe };
  };
  const first = page("");
  act(() => {
    getApi().iframeRef.current = first.iframe;
  });
  act(() => usePlayerStore.setState({ timelineReady: failed, previewFailed: failed }));
  const cardGone = failed ? store().showErrorCard() : () => {};
  press(" ", "Space");
  act(() => getApi().refreshPlayer());
  const reload = getApi().previewSlots.find((slot) => slot.role === "shadow");
  const second = page("?_t=1");
  cardGone();
  act(() => {
    getApi().setShadowIframeNode(second.iframe);
    getApi().onShadowIframeLoad(reload!.gen);
    getApi().onShadowReadyChange(reload!.gen, true);
  });
  await act(() => vi.waitFor(() => expect(getApi().iframeRef.current).toBe(second.iframe)));
  expect(store().previewFailed, "repaired by the edit").toBe(false);
  await twoFrames();
  if (failed) expect(second.adapter.play).not.toHaveBeenCalled();
  expect(second.adapter.isPlaying(), "and stays so").toBe(!failed);
  expect(store().isPlaying).toBe(!failed);
});

it("a Play that started just before the load step goes on after it, and playing backward does not turn round", async () => {
  const film = loadingFilm();
  act(() => usePlayerStore.setState({ timelineReady: true }));
  act(() => film.api.play());
  film.adapter.seek(3); // as far as it got
  await twoFrames();
  await film.load();
  expect(film.adapter.play).toHaveBeenCalledTimes(2);
  expect(film.adapter.getTime()).toBe(3);
  expect(store().isPlaying).toBe(true);
  film.unmount();
  act(() => store().reset());

  const back = loadingFilm();
  press("j", "KeyJ");
  await back.load();
  expect(back.adapter.play).not.toHaveBeenCalled();
});

it("a page that takes over from the one playing plays on from there", async () => {
  const film = loadingFilm();
  press(" ", "Space");
  await film.load();
  film.adapter.seek(3);
  await twoFrames();
  const next = makeAdapterWindow();
  film.api.iframeRef.current = makeFakeIframe(next.win);
  await twoFrames(); // shown before its load step
  await film.load();
  expect(next.adapter.play).toHaveBeenCalledTimes(1);
  expect(next.adapter.getTime()).toBe(3);
});

it("a stop that only Studio's state knows of pauses the film too", async () => {
  const film = loadingFilm();
  press(" ", "Space");
  await film.load();
  expect(film.adapter.isPlaying()).toBe(true);
  act(() => store().setIsPlaying(false));
  await twoFrames();
  expect(film.adapter.isPlaying()).toBe(false);
});

it("a Play right before the load step does not take over the last composition's time", async () => {
  const film = loadingFilm();
  await film.load();
  act(() => film.api.play());
  film.adapter.seek(8);
  await twoFrames();
  act(() => film.api.resetPreviewSlots());
  const next = makeAdapterWindow();
  film.api.iframeRef.current = makeFakeIframe(next.win);
  act(() => {
    usePlayerStore.setState({ timelineReady: true, currentTime: 0 });
    film.api.play();
    film.api.onIframeLoad();
  });
  expect(next.adapter.getTime()).toBe(0);
});

it("a Play pressed after a failed preview is retried waits for the new page", async () => {
  const film = loadingFilm();
  await film.load();
  act(() => film.api.play());
  act(() => store().setPreviewFailed(true));
  const cardGone = store().showErrorCard();
  press(" ", "Space");
  expect(store().playWhenReady, "dropped on the error card").toBe(false);
  act(cardGone); // Retry
  await twoFrames();
  press(" ", "Space");
  expect(film.adapter.play, "the failed page is not started again").toHaveBeenCalledTimes(1);
  const next = makeAdapterWindow();
  film.api.iframeRef.current = makeFakeIframe(next.win);
  await film.load();
  expect(store().previewFailed, "a load step alone does not take the error card away").toBe(true);
  expect(next.adapter.play).not.toHaveBeenCalled();
  act(() => store().setPreviewFailed(false)); // the new page is ready to show
  expect(next.adapter.play).toHaveBeenCalledTimes(1);
});

it("Space while another composition loads plays it, though the last preview had failed", async () => {
  const film = loadingFilm();
  await film.load();
  act(() => store().setPreviewFailed(true));
  act(() => film.api.resetPreviewSlots());
  const next = makeAdapterWindow();
  film.api.iframeRef.current = makeFakeIframe(next.win);
  press(" ", "Space");
  await film.load();
  act(() => store().setPreviewFailed(false)); // ready to show
  expect(next.adapter.play).toHaveBeenCalledTimes(1);
});

it("a retried preview that fails too drops the Play and takes no new one", async () => {
  const film = loadingFilm();
  await film.load();
  act(() => store().setPreviewFailed(true));
  press(" ", "Space");
  expect(store().playWhenReady).toBe(true);
  act(() => store().setPreviewFailed(true));
  const cardGone = store().showErrorCard();
  expect(store().playWhenReady).toBe(false);
  press(" ", "Space");
  expect(store().playWhenReady).toBe(false);
  cardGone();
});
