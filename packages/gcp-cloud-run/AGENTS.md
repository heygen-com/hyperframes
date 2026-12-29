# Working on @hyperframes/gcp-cloud-run

Maintainer notes: how the package is built, deployed and tested. The user-facing guide is the README and the docs site.

## Architecture

```
GCS bucket  ←→  Cloud Run service (plan / renderChunk / assemble)
                     ▲
                     │ OIDC-authenticated http.post, one per step
                     │
                Cloud Workflows  (Plan → parallel RenderChunk → Assemble)
```

- **Plan** downloads the project tarball and publishes a Plan v2 manifest plus
  content-addressed artifacts.
- **RenderChunk** runs in a parallel `for` loop in the workflow, fanned out
  up to the plan's chunk count. Each invocation renders one chunk and uploads
  it.
- **Assemble** downloads every chunk + audio, stitches the final
  deliverable, and uploads it.

Every step is a `POST` to the same Cloud Run URL with a different `Action`.
The workflow accumulates each step's small result body and returns
`{ Plan, Chunks, Assemble }` so `getRenderProgress` can read frame totals and
per-step durations on success.

### Plan transport

Plan v2 is the only supported distributed plan transport.
`renderToCloudRun` sends `PlanProtocol: "v2"` without requiring a protocol
option:

```ts
await renderToCloudRun({
  // ...project, bucket, workflow, service, and config...
});
```

V2 uses separate manifest and content-addressed artifact locators throughout
the workflow. Unknown protocols and integrity failures fail closed.

#### Upgrade order

Redeploy the Cloud Run image and Cloud Workflows definition from the same new
package version before upgrading an application that calls
`renderToCloudRun`. Pause new renders and drain active workflow executions
during the infrastructure update. Older workflows may lack the Plan v2-only
request and locator contract. If infrastructure cannot be redeployed first,
keep the application on its previous package version until the workflow
redeploy is complete.

## Chrome runtime

Unlike the Lambda adapter — which fights a 250 MB ZIP ceiling and
decompresses `@sparticuz/chromium` into `/tmp` at runtime — Cloud Run runs a
container image. The `Dockerfile` installs the same pinned
`chrome-headless-shell` build and font set the production renderer uses, at a
fixed path, and exports `HYPERFRAMES_CHROME_PATH`. CDP-level `BeginFrame`
support is a binary/runtime capability, so the image build launches that
exact executable and requires an enable + warm-up + PNG-returning
`HeadlessExperimental.beginFrame` probe to pass. The end-to-end smoke also
requires every chunk to report effective `CaptureMode: "beginframe"`, which
catches runtime fallback separately from build-time packaging. There is no
runtime decompression step and no packaging ceiling.

## Deploying

The `terraform/` module provisions everything: the GCS render bucket, the
Cloud Run service, the Cloud Workflows definition, two least-privilege
service accounts (the service reads/writes the bucket; the workflow invokes
the service), and a runaway-request alert.

```bash
# 1. Build + push the image (Cloud Build or local docker).
gcloud builds submit . \
  --tag REGION-docker.pkg.dev/PROJECT/REPO/hyperframes-render:TAG

# 2. Apply the module.
terraform -chdir=node_modules/@hyperframes/gcp-cloud-run/terraform init
terraform -chdir=node_modules/@hyperframes/gcp-cloud-run/terraform apply \
  -var project_id=PROJECT \
  -var region=us-central1 \
  -var image=REGION-docker.pkg.dev/PROJECT/REPO/hyperframes-render:TAG
```

Terraform outputs `render_bucket_name`, `service_url`, `revision_url`,
`workflow_name`, and `region` — pass them straight into the SDK.

### One revision per render

The workflow posts plan, every chunk and assemble to `RevisionUrl`, the tag URL
of one revision, so a deploy only reaches renders that start after it. The ID
token's audience stays `ServiceUrl` (Cloud Run does not accept a tag URL for
it). The module names the revision after a hash of every input of its template
(`revision_id`) and sends all traffic to it under the tag `r<revision_id>`.
`retained_revisions` keeps earlier tags callable at 0% traffic; without them a
render that started before a deploy fails on its next call. The CLI passes the
first three entries of the previous apply's `tagged_revision_ids`. A change to
the revision template that the hash does not cover makes Cloud Run refuse the
unchanged revision name, so a new template input goes into `revision_id`
(`terraform/revision-pin.test.ts` pins the list).

### Page network restriction

The service renders with `PRODUCER_RESTRICT_PAGE_NETWORK=true` unless the variable is set to `false`, including in an image or deploy that never sets it, so a rendered page reaches only its own project files and public internet addresses. Loopback, private, link-local and IPv6 addresses are refused for anything the page loads. An asset on a VPC-only host or behind private DNS is missing from the video. ffmpeg's https inputs may open only https, so an https source that redirects to http, or encrypted HLS, does not load.

Keep it on when you render compositions you did not write. To turn it off, apply the module with `-var restrict_page_network=false`, or set `TF_VAR_restrict_page_network=false` before `hyperframes cloudrun deploy`. A service you deploy another way turns it off with `PRODUCER_RESTRICT_PAGE_NETWORK=false`. A service running with it off logs one `page_network_unrestricted` line; no such line in Cloud Logging means it is on.

## Running tests

```bash
bun test          # unit tests over an in-memory GCS double — no network
bun run typecheck
```

The live end-to-end smoke (build image → terraform apply → render a fixture
through the workflow → PSNR-compare → destroy) lives at
`examples/gcp-cloud-run/scripts/smoke.sh` and needs a GCP project with
billing enabled.
