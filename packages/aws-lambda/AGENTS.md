# Working on @hyperframes/aws-lambda

Maintainer notes: how the package is built, deployed and tested. The user-facing guide is the README and the docs site.

## Architecture

```
┌──────────────────────────────────────────────────────────────────┐
│ Step Functions state machine                                     │
│   Plan → Map(N) RenderChunk → Assemble                           │
└──────────────────────────────────────────────────────────────────┘
                              │ dispatches by event.Action
                              ▼
┌──────────────────────────────────────────────────────────────────┐
│ One Lambda function (this package's `dist/handler.zip`)          │
│   handler.mjs                                                    │
│     ├─ Action="plan"        → @hyperframes/producer/distributed  │
│     ├─ Action="renderChunk" → @hyperframes/producer/distributed  │
│     └─ Action="assemble"    → @hyperframes/producer/distributed  │
│   bin/ffmpeg                — ffmpeg-static                      │
│   node_modules/@sparticuz/chromium/ — Lambda-optimised Chromium  │
└──────────────────────────────────────────────────────────────────┘
                              │ pure functions over local paths
                              ▼
┌──────────────────────────────────────────────────────────────────┐
│ S3 bucket — Plan v2 manifest/blobs + chunks + output            │
└──────────────────────────────────────────────────────────────────┘
```

The handler downloads inputs from S3 into `/tmp`, calls the OSS primitive,
uploads outputs back to S3, and returns a small JSON result that fits
inside Step Functions' history budget (under 200 bytes per chunk).

### Plan transport

Plan v2 is the only supported distributed plan transport.
`renderToLambda` sends `PlanProtocol: "v2"` without requiring a protocol
option:

```ts
await renderToLambda({
  // ...bucket, state machine, project, and config...
});
```

V2 never overloads `PlanS3Uri`. The planner returns
`PlanV2ManifestS3Uri` and `PlanV2ArtifactS3Prefix`; chunk workers fetch
only manifest-selected chunk artifacts, while the assembler fetches its
own metadata and audio subset. Blobs are immutable SHA-256-addressed
objects, verified on upload and download, and the manifest is published
last. Unknown protocols and digest mismatches are terminal Step Functions
errors.

#### Upgrade order

This default changes application behavior and requires a coordinated
infrastructure upgrade. Before upgrading an application that calls
`renderToLambda`:

1. Pause new renders and let existing Step Functions executions drain.
2. Redeploy the Lambda handler and SAM template or CDK construct from the
   same new package version.
3. Resume renders, then upgrade the application/SDK dependency.

A site is a `sites/<id>/files.json` file list that an older stack cannot
read. Before it uploads anything,
`renderToLambda` reads the state machine definition
(`states:DescribeStateMachine`) and fails with `STACK_TOO_OLD` when the
stack predates that format. If infrastructure cannot be redeployed first,
keep the application on its previous package version until the redeploy is
complete. Site ids from earlier versions keep working after the redeploy:
when `sites/<id>/files.json` is missing, the render uses that site's
`project.tar.gz`.

### One version per render

Every Lambda task in the state machine invokes a published version, never the
function name, so a deploy only reaches renders that start after it. Step
Functions runs an execution on the definition it started with, which is what
carries the version ARN across a deploy. That only holds while three things do:

- The old version still exists: SAM sets `VersionDeletionPolicy: Retain` and the
  CDK construct passes `RemovalPolicy.RETAIN` to `currentVersionOptions`. The
  nested video function publishes its own `AWS::Lambda::Version`, retained too.
- A change publishes a new version: SAM hashes every function property
  (`AutoPublishAliasAllProperties`); the video function's version `Description`
  names each input that reaches the function, because CloudFormation replaces
  a version resource only when a property of it changes.
- The role may invoke `<function ARN>:*`: the new deploy replaces the role's
  policy, and an older execution still calls its older version.

`stitchParts` calls stay by name (`HYPERFRAMES_STITCH_FUNCTION`): the function
cannot name its own version in its environment without a cycle, and the event is
a plain S3 range copy.

## Chrome runtime

The package supports two Chromium sources:

| Source                          | Default | Size               | When to pick it                                                                                                           |
| ------------------------------- | ------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `@sparticuz/chromium`           | yes     | ~70 MiB compressed | Lambda. Decompresses into `/tmp` at runtime; the rest of the ecosystem already uses it for headless-Chrome-in-Lambda.     |
| Bundled `chrome-headless-shell` | no      | ~296 MB            | Does not fit a ZIP function today. Kept for the case where `@sparticuz/chromium` drops `HeadlessExperimental.beginFrame`. |

Pick the source at build time:

```bash
bun run --cwd packages/aws-lambda build:zip
bun run --cwd packages/aws-lambda build:zip -- --source=chrome-headless-shell
```

The handler reads `HYPERFRAMES_LAMBDA_CHROME_SOURCE` at boot, and for
`chrome-headless-shell` the executable from `HYPERFRAMES_LAMBDA_CHROME_PATH`.
The build stages the repo's pinned shell build, and only when its folder
matches that build's pinned digest. It stages the whole folder (the
executable needs its ICU data and `.pak` files beside it), which is over
Lambda's 250 MiB unzipped limit for a ZIP function, so the build fails its
size gate and the x86 ZIP ships `@sparticuz/chromium`. For the same reason
`hyperframes lambda deploy`, `examples/aws-lambda/template.yaml` and the CDK
construct refuse `chrome-headless-shell` as the ZIP's Chrome source.

The arm64 video image (`image/Dockerfile`, `video` target) does not use
`@sparticuz/chromium`: it installs Chrome for Testing's linux-arm64
`chrome-headless-shell` folder, pinned by version and sha256, with the shared
libraries it needs, and sets both env vars itself. It keeps `@sparticuz/chromium`'s
fonts and `fonts.conf` from the handler ZIP, so text resolves to the same fonts as
on the x86 function; CI compares the two on a mixed-script page.

## BeginFrame regression guard

HyperFrames' renderer drives Chrome via the CDP
`HeadlessExperimental.beginFrame` command — same path the K8s deploy uses.
The Lambda adapter assumes that `@sparticuz/chromium`'s
chrome-headless-shell build honours BeginFrame. To prove it (and re-prove
it on every release), the package ships a Docker probe:

```bash
# Build the Lambda-like container and run the probe.
bun run --cwd packages/aws-lambda probe:beginframe:docker
```

The probe boots `@sparticuz/chromium` inside
`public.ecr.aws/lambda/nodejs:22` and asserts CDP `beginFrame` with
`screenshot: true` returns a PNG buffer. Exit code 0 = green; non-zero =
`@sparticuz/chromium` lost BeginFrame. `--source=chrome-headless-shell` does
not fit a ZIP function, so that function would move to a container image like
the arm64 video function.

## Building the ZIP

```bash
bun install                                          # at the monorepo root
bun run --cwd packages/aws-lambda build:zip          # → packages/aws-lambda/dist/handler.zip
bun run --cwd packages/aws-lambda verify:zip-size    # CI gate
```

The build script bundles `src/handler.ts` via esbuild, stages
`@sparticuz/chromium` and `puppeteer-core` under `node_modules/`, copies
ffmpeg-static into `bin/` once its sha256 matches the one pinned for that
ffmpeg-static version in `scripts/_ffmpeg.ts`, and zips the result. The unzipped layout is
designed to extract cleanly into Lambda's `/var/task/`.

`verify:zip-size` enforces:

- Unzipped ≤ 248 MiB (in-house budget; Lambda hard ceiling is 250 MiB unzipped — AWS docs label this "250 MB" but use binary mebibytes)
- Zipped ≤ 150 MiB (in-house budget; Lambda has no hard zipped cap for S3-deployed functions)

The sparticuz ZIP is about 1.5 MiB under the unzipped budget, and the handler
bundles the producer, engine and core. So the `Lambda handler ZIP` workflow
builds it on every PR that touches them, and fails the PR if either is exceeded.

## Running tests

```bash
bun run --cwd packages/aws-lambda test               # unit tests (no Chrome)
bun run --cwd packages/aws-lambda probe:beginframe   # local probe (Linux only)
```
