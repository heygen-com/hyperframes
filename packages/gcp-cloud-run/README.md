# @hyperframes/gcp-cloud-run

Renders HyperFrames videos on Google Cloud Run and Cloud Workflows, split into chunks that render in parallel: the render service and its `Dockerfile`, a Node SDK to start and track renders, and a Terraform module for the stack.

Most people deploy and render with the CLI (`npx hyperframes cloudrun deploy`, then `npx hyperframes cloudrun render`). Install this package to start renders from your own Node code or to apply the Terraform module yourself.

## Install

```bash
npm install @hyperframes/gcp-cloud-run
```

Needs Node.js 22.19 or later and Google Cloud credentials the Google client libraries can find.

## Usage

Start a render on a deployed stack and wait for it. The names come from the Terraform outputs `render_bucket_name`, `workflow_name`, `service_url` and `revision_url`:

```ts
import { getRenderProgress, renderToCloudRun } from "@hyperframes/gcp-cloud-run/sdk";

const render = await renderToCloudRun({
  projectDir: "./my-video",
  config: { fps: 30, width: 1920, height: 1080, format: "mp4" },
  bucketName: "hyperframes-render-my-project",
  projectId: "my-project",
  location: "us-central1",
  workflowId: "hyperframes-render",
  serviceUrl: "https://hyperframes-render-abc123-uc.a.run.app",
  revisionUrl: "https://r1a2b3c4d---hyperframes-render-abc123-uc.a.run.app",
});

let progress = await getRenderProgress({ executionName: render.executionName });
while (progress.status === "running") {
  await new Promise((resolve) => setTimeout(resolve, 5000));
  progress = await getRenderProgress({ executionName: render.executionName });
}
console.log(progress.status, progress.outputFile?.gcsUri, progress.costs.displayCost);
```

`renderToCloudRun` uploads the project when you pass `projectDir`. To upload once and render many times, call `deploySite` and pass the returned `siteHandle` instead.

## API

| Export                                     | What it does                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------- |
| `renderToCloudRun(options)`                | Starts a render and returns its execution name and output location        |
| `getRenderProgress({ executionName })`     | Reads status, frames rendered, output file and an approximate cost        |
| `deploySite(options)`                      | Uploads a project folder to the render bucket and returns a reusable site |
| `validateDistributedRenderConfig(config)`  | Checks a render config without calling Google Cloud                       |
| `getTerraformModuleDir()`                  | Path of the Terraform module shipped in this package                      |
| `createApp()`, `startServer()` (`/server`) | The Cloud Run HTTP service that runs each render step                     |

## Documentation

- [Deploy on Google Cloud Run](https://hyperframes.heygen.com/deploy/gcp-cloud-run)
- [@hyperframes/gcp-cloud-run](https://hyperframes.heygen.com/packages/gcp-cloud-run)
