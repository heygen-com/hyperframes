# @hyperframes/producer

Render a HyperFrames project to a finished video from Node.js: compile, capture frames, encode, and mix audio in one call.

For a terminal workflow, use [`npx hyperframes render`](https://hyperframes.heygen.com/developers/cli) instead.

## Install

```bash
npm install @hyperframes/producer
```

Needs Node.js 22.19 or newer, FFmpeg, and the pinned `chrome-headless-shell`: run `npx hyperframes browser ensure` once, or point `PRODUCER_HEADLESS_SHELL_PATH` at a browser.

## Usage

```ts
import { createRenderJob, executeRenderJob } from "@hyperframes/producer";

const job = createRenderJob({ fps: 30, quality: "standard", format: "mp4" });

await executeRenderJob(job, "./my-project", "./renders/video.mp4", (currentJob, message) => {
  console.log(`${Math.round(currentJob.progress)}% ${message}`);
});
```

`format` also takes `"webm"`, `"mov"`, `"gif"`, `"png-sequence"` and `"hls"`. The entry file defaults to `index.html`; set `entryFile` for another one.

## API

| Import                                | Use it for                                                                |
| ------------------------------------- | ------------------------------------------------------------------------- |
| `createRenderJob`, `executeRenderJob` | Render one project in this process                                        |
| `startServer`, `createProducerApp`    | Run renders behind an HTTP server (token required; see the docs)          |
| `@hyperframes/producer/bridge`        | Load `HF_BRIDGE_SCRIPT` in a custom browser capture host                  |
| `@hyperframes/producer/distributed`   | Split one render across machines: `planV2`, `renderChunkV2`, `assembleV2` |

### Distributed rendering

The distributed functions work on local paths; moving files between machines is up to you (the AWS Lambda and Cloud Run packages do it for you). They accept `mp4`, `mov`, `webm` and `png-sequence` at an integer frame rate, and refuse HDR with `FormatNotSupportedInDistributedError`.

```ts
import { assembleV2, planV2, renderChunkV2 } from "@hyperframes/producer/distributed";

const plan = await planV2(
  "./my-project",
  { fps: 30, width: 1920, height: 1080, format: "mp4" },
  "./plan",
);

const chunks = [];
for (let i = 0; i < plan.chunkCount; i += 1) {
  chunks.push(await renderChunkV2("./plan", i, `./chunks/${i}.mp4`));
}

await assembleV2(
  "./plan",
  chunks.map((_, i) => `./chunks/${i}.mp4`),
  "./renders/video.mp4",
  {
    chunkCaptureModes: chunks.map((chunk) => chunk.captureMode),
    chunkLaunchModes: chunks.map((chunk) => chunk.launchCaptureMode),
  },
);
```

On one volume, a plan shares the bytes of the project's video, audio and image files instead of copying them. To change a clip, write a new file and rename it over the old one. Editing it in place while a plan or chunk is rendering fails with `SOURCE_FILE_CHANGED`, and a saved plan can no longer be rendered after such an edit: plan again.

Cloud adapters should use `planV2WithPublisher` to publish plan files straight to object storage.

## Where each step lives

`executeRenderJob` in `src/services/renderOrchestrator.ts` runs the stages in
`src/services/render/stages/`, in this order:

- `compileStage.ts`, `probeStage.ts`, `extractVideosStage.ts`, `audioStage.ts`
- `src/services/render/captureCost.ts` sizes the worker count
  (`runCaptureCalibration`, then `resolveRenderWorkerCount`)
- `createCapturePlan` in `src/services/render/capturePlan.ts` picks the capture
  kind: streaming, disk, segmented or HDR layered
- capture: `captureStreamingStage.ts`, `captureSegmentedStage.ts` and
  `captureHdrStage.ts` encode as they capture; disk capture (`captureStage.ts`)
  encodes afterwards in `encodeStage.ts`
- `assembleStage.ts`, except for PNG sequences and GIF, which are written
  directly

The job's `producerConfig` is used when present; otherwise `resolveConfig` in
`packages/engine/src/config.ts` builds it.

## Documentation

[hyperframes.heygen.com/packages/producer](https://hyperframes.heygen.com/packages/producer): output formats, HLS, transparent video, the render server and its settings.
