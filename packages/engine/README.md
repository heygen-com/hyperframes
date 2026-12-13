# @hyperframes/engine

Low-level frame capture and encoding: open a page that implements the HyperFrames seek protocol, seek to an exact time, and capture that frame.

Most integrations should use the [CLI](https://hyperframes.heygen.com/developers/cli) or [`@hyperframes/producer`](https://hyperframes.heygen.com/packages/producer). Use the engine when you need to own capture, encoding, media extraction or browser management.

## Install

```bash
npm install @hyperframes/engine
```

Needs Node.js 22.19 or newer, FFmpeg, and the pinned `chrome-headless-shell`: run `npx hyperframes browser ensure` once, or point `PRODUCER_HEADLESS_SHELL_PATH` at a browser.

## Usage

The page at `serverUrl` must expose `window.__hf` with a `duration` and a `seek(time)` function.

```ts
import {
  captureFrame,
  closeCaptureSession,
  createCaptureSession,
  getCompositionDuration,
  initializeSession,
} from "@hyperframes/engine";

const session = await createCaptureSession(serverUrl, "./frames", {
  width: 1920,
  height: 1080,
  fps: { num: 30, den: 1 },
  format: "jpeg",
});

try {
  await initializeSession(session);
  const totalFrames = Math.ceil((await getCompositionDuration(session)) * 30);
  for (let frame = 0; frame < totalFrames; frame += 1) {
    await captureFrame(session, frame, frame / 30);
  }
} finally {
  await closeCaptureSession(session);
}
```

## API

| Surface            | Examples                                                             |
| ------------------ | -------------------------------------------------------------------- |
| Capture            | `createCaptureSession`, `captureFrame`, `captureFrameToBuffer`       |
| Browser management | `acquireBrowser`, `releaseBrowser`                                   |
| Encoding           | `encodeFramesChunkedConcat`, `concatVideoFiles`, `muxVideoWithAudio` |
| File server        | `createFileServer` (serves a folder and returns its `url`)           |
| Configuration      | `resolveConfig`, `DEFAULT_CONFIG`                                    |

## Documentation

[hyperframes.heygen.com/packages/engine](https://hyperframes.heygen.com/packages/engine)
