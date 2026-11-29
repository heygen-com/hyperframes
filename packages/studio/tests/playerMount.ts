// Studio's preview player mounted in the test page as the canvas mounts it, with what it tells Studio recorded.
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { Player } from "../src/player/components/Player";
import { resolveFramePlaybackAdapter } from "../src/player/hooks/playbackAdapterResolution";
import { previewFrameOpaque } from "../src/player/lib/previewChannel";

export interface MountedPlayer {
  readyToShow: boolean;
  errors: string[];
  frame(): HTMLIFrameElement | null;
  sealed(): boolean;
  /** Plays through the adapter Studio's transport resolves for the frame. */
  play(): void;
  time(): number;
  errorShown(): boolean;
}

export function mountPlayer(host: HTMLElement, projectId: string, sealed: boolean): MountedPlayer {
  let iframe: HTMLIFrameElement | null = null;
  const refs = { cache: { current: null }, warned: { current: false } };
  const adapter = () => (iframe ? resolveFramePlaybackAdapter(iframe, refs) : null);
  const mounted: MountedPlayer = {
    readyToShow: false,
    errors: [],
    frame: () => iframe,
    sealed: () => !!iframe && previewFrameOpaque(iframe),
    play: () => adapter()?.play(),
    time: () => adapter()?.getTime() ?? 0,
    errorShown: () => !!host.querySelector('[data-testid="composition-preview-error"]'),
  };
  createRoot(host).render(
    createElement(Player, {
      ref: (node: HTMLIFrameElement | null) => void (iframe = node),
      projectId,
      sandboxOrigin: sealed ? "opaque" : undefined,
      onLoad: () => {},
      onReadyToShowChange: (ready: boolean) => void (mounted.readyToShow = ready),
      onPreviewError: (message: string) => void mounted.errors.push(message),
    }),
  );
  return mounted;
}
