/**
 * `@hyperframes/aws-lambda` — Lambda adapter for the HyperFrames
 * distributed render pipeline.
 *
 * Two surfaces, one package:
 *
 *  - **Server-side handler.** `handler`, the Step Functions event/result
 *    types, Chrome resolution, and S3 transport. These power the Lambda
 *    function bundled into `dist/handler.zip`.
 *  - **Client-side SDK.** `renderToLambda`, `getRenderProgress`,
 *    `deploySite`, `validateDistributedRenderConfig`, and `computeRenderCost`.
 *    Adopters call these from their Node process (CI scripts, CLIs, CDK
 *    pipelines) to drive a deployed stack without writing AWS-SDK
 *    boilerplate.
 *
 * The CDK L2 construct lives at the `./cdk` subpath export so SDK-only
 * consumers don't pull `aws-cdk-lib` into their runtime graph:
 *
 *     import { HyperframesRenderStack } from "@hyperframes/aws-lambda/cdk";
 *
 * The package is NOT a dependency of `@hyperframes/producer`; consumers
 * install it separately.
 */

export { handler, type HandlerDeps, unwrapEvent } from "./handler.js";
export {
  type AssembleEvent,
  type AssembleLambdaResult,
  type LambdaAction,
  type LambdaEvent,
  type LambdaResult,
  type PlanEvent,
  type PlanLambdaResult,
  type PlanV2Event,
  type PlanV2LambdaResult,
  type RenderChunkEvent,
  type RenderChunkLambdaResult,
  type ChunkReceipt,
  type RenderChunkV2Event,
  type AssembleV2Event,
  type SerializableDistributedRenderConfig,
} from "./events.js";
// `_setSparticuzChromiumForTests` is intentionally NOT re-exported from
// the package barrel — it's a test-only DI seam. Test files import it
// directly from `./chromium.js`.
export {
  ChromeBinaryUnavailableError,
  type ChromeSource,
  resolveChromeArgs,
  resolveChromeExecutablePath,
  resolveChromeSource,
} from "./chromium.js";
export {
  downloadS3ObjectToFile,
  downloadS3ObjectToFileVerified,
  formatS3Uri,
  parseS3Uri,
  type S3Location,
  tarDirectory,
  untarDirectory,
  uploadContentAddressedFileToS3,
  uploadFileToS3,
} from "./s3Transport.js";
export {
  S3PlanV2ArtifactPublisher,
  type S3PlanV2ArtifactPublisherOptions,
} from "./s3PlanV2Publisher.js";

// ── Client-side SDK ─────────────────────────────────────────────────────────
export {
  type BilledLambdaInvocation,
  computeRenderCost,
  deploySite,
  type DeploySiteOptions,
  getRenderProgress,
  type GetRenderProgressOptions,
  InvalidConfigError,
  type RenderCost,
  type RenderError,
  type RenderHandle,
  renderToLambda,
  type RenderProgress,
  type RenderStatus,
  type RenderToLambdaOptions,
  type SiteHandle,
  validateDistributedRenderConfig,
} from "./sdk/index.js";
// The CDK construct is exported separately via the `./cdk` subpath so
// SDK-only consumers don't pay the `aws-cdk-lib` import cost.
