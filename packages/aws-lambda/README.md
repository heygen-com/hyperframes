# @hyperframes/aws-lambda

Renders HyperFrames videos on AWS Lambda and Step Functions, split into chunks that render in parallel: the Lambda handler, a Node SDK to start and track renders, and a CDK construct for the stack.

Most people deploy and render with the CLI (`npx hyperframes lambda deploy`, then `npx hyperframes lambda render`). Install this package to start renders from your own Node code or to add the render stack to a CDK app.

## Install

```bash
npm install @hyperframes/aws-lambda
```

Needs Node.js 22.19 or later and AWS credentials the AWS SDK can find. The CDK construct also needs `aws-cdk-lib` and `constructs`, which are optional peer dependencies.

## Usage

Start a render on a deployed stack and read its progress:

```ts
import { deploySite, getRenderProgress, renderToLambda } from "@hyperframes/aws-lambda/sdk";

// Upload the project once; reuse the site for many renders.
const site = await deploySite({ projectDir: "./my-video", bucketName: "my-render-bucket" });

const render = await renderToLambda({
  siteHandle: site,
  bucketName: site.bucketName,
  stateMachineArn: "arn:aws:states:us-east-1:123456789012:stateMachine:hyperframes-render",
  config: { fps: 30, width: 1920, height: 1080, format: "mp4" },
});

// renderToLambda returns once the render starts; poll on your own schedule.
const progress = await getRenderProgress({ executionArn: render.executionArn });
console.log(progress.status, progress.overallProgress, progress.costs.displayCost);
```

`renderToLambda` checks the config before it starts anything and throws `InvalidConfigError` on a bad value.

The npm package does not include the Lambda handler ZIP. For the CDK construct, download it from the URL `prebuiltHandler()` returns and pass its path as `handlerZipPath`.

## API

| Export                                                   | What it does                                                                           |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `deploySite(options)`                                    | Uploads a project folder to the render bucket and returns a reusable site              |
| `renderToLambda(options)`                                | Starts a render and returns its execution ARN and output location                      |
| `getRenderProgress({ executionArn })`                    | Reads status, frames rendered, output file and an approximate cost                     |
| `validateDistributedRenderConfig(config)`                | Checks a render config without calling AWS                                             |
| `prebuiltHandler()`                                      | The download URL and sha256 of the handler ZIP released with this version              |
| `HyperframesRenderStack` (`@hyperframes/aws-lambda/cdk`) | CDK construct for the bucket, Lambda function and state machine; pass `handlerZipPath` |
| `handler` (`@hyperframes/aws-lambda/handler`)            | The Lambda entry point the state machine calls                                         |

## Documentation

- [Deploy on AWS Lambda](https://hyperframes.heygen.com/deploy/aws-lambda)
- [@hyperframes/aws-lambda](https://hyperframes.heygen.com/packages/aws-lambda)
