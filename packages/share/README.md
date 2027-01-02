# @hyperframes/share

Node-only sharing kernel for Desktop, the CLI and local Studio's server. All hosts use the same review project, link settings, video versions and persisted retry state. This package does not render videos, sign users in, or define plan policy.

```js
import {
  bindShareHost,
  reviewClient,
  signedInRequest,
  projectFingerprint,
  shareForReview,
  addVersion,
  reviewStatus,
  reviewVersion,
} from "@hyperframes/share";

bindShareHost({
  normalize: realpathSync,
  channelSite: "https://hyperframes.dev",
  signinSites: ["https://hyperframes.dev"],
  reviewUploadOrigins: ["https://review-bucket.s3.us-east-1.amazonaws.com"],
  signedInRequest,
  projectFingerprint,
  latestExportFile, // (dir) => { path, fingerprint, id } | null, or a promise of it
  ffBinary, // ('ffprobe') => executable path
});
const client = reviewClient({ access, signedInEmail });
const share = await shareForReview({ projectPath, title, client, audience: "public" });
await addVersion({ projectPath, title, client, onProgress });
const [current, version] = await Promise.all([
  reviewStatus({ projectPath, client }),
  reviewVersion(projectPath),
]);
```

`access(refusedToken?)` returns `{ token, heygen, heygenApi, owner }` or null. It is read for every request. A refused bearer is passed back so the host can refresh it. `heygen` is the review API base. A host can inject its own `signedInRequest` to retain network tracing. `execFile` can likewise be injected to retain native process policy.

Video and source uploads require exact storage origins from trusted host configuration. Set `reviewUploadOrigins` on the host or supply a comma-separated `HYPERFRAMES_REVIEW_UPLOAD_ORIGINS` environment variable. Configure the bucket-specific HTTPS origins used by the signer. Use URL origins without paths, trailing slashes, or wildcards. Local tests can explicitly allow an HTTP origin on `127.0.0.1`. An empty list refuses every upload.

Before first registration the host must obtain explicit audience consent. For a video share, prepare a current MP4, call `shareForReview`, then await `addVersion` and check the latest ready version before reporting success. `shareForReview` registers or enables the link. Hosts can pass `beforeOpen(projectId)` to prepare or validate other review content, such as a synced storyboard. The hook runs under the review lock after registration is saved, only for the first opening or when reopening a revoked link, before link or audience changes. An already-open link returns its status without running the hook. If preparation fails, retry uses the same registration, so the hook must be safe to retry. Keep the hook short because it holds the review lock. That lock is not reentrant: the hook must not call same-project review-lock operations such as `shareForReview`, `setReviewAccess`, `turnOffReviewLink`, `removeReviewProject`, or review-switch operations; they would wait on the hook itself. Use direct client requests for preparation instead.

`addFirstVersion` starts background work and is for long-lived hosts only. `open: () => boolean` on `addVersion` bounds the polling lifetime without discarding the saved operation. `filesForExport(projectPath, renderedFingerprint)` optionally supplies an already-synced matching snapshot. Omit it for ordinary video sharing.

`MAX_REVIEW_EXPORT_BYTES` is the largest video file, in bytes, that `addVersion` accepts. A larger file is refused before it is read or uploaded.

`extendExportBody(body, { projectPath, projectId })` on `addVersion` optionally lets a host add fields to a new export request. It is called once, when a new request body is built, with a copy of that body, and may return an object of extra fields (or nothing). The extras are stored with the pending request, so every retry resends the same body and never calls the hook again. Fields the request already has are not overridden, and request field names (and prototype keys) are ignored even when the request lacks them. The returned object is capped at 16 KiB of JSON; a larger one fails the export. If the hook throws, the export fails before anything is stored or sent, and the next attempt calls it again.

`onAttempt()` and `onOutcome(outcome)` on `addVersion` let a host count uploads. Each is called at most once per run, and an error in one never reaches the upload. `onAttempt` runs when everything local is ready, right before the server is asked for a new version or for one a previous run left unfinished. `onOutcome` gets `{ status: "ready", bytes, first }` or `{ status: "failed", reason, bytes? }`; it also runs for a failure before any attempt, such as a file over the limit. Neither runs when the newest export is already up. A run that stops while the video is still being checked reports no outcome, unless the check itself fails, for example offline or signed out. The next `addVersion` reports it, unless `refreshReviewExport` or `recheckHeld` settled it first: they report nothing.

`compositionDependencies(root, walk, openListed, options)` from `@hyperframes/share/compositionDependencies.mjs` lists the project files a composition needs, for a host that syncs or shares part of a project. `walk` holds the project's `files` and `directoryEntries`; `openListed`, from the same module, opens a listed file without following links. `options` takes `roots` (paths to start from besides `index.html`), `inspectSource(path)` (whether to read any other file than HTML, CSS, SVG and scripts, for `observe` only) and `observe(path, text)` (called with each source read); all three are required.

The result includes `needed`, `hashes`, `problems` and two ways to inspect missing files. If `opaque` is true or `problems` is nonempty, the scan stopped early. Send the whole project in that case.

- `missing` lists each absent path once as `{ path, alternative }`. The flag is true if every use names another candidate for the same purpose. Candidates can come from one picture, one video or audio element without its own `src`, a `srcset` or a single font face. The flag does not say whether any candidate is available.
- `missingGroups` lists each group with at least one missing file as `{ missing: string[], present: string[] }`. Both arrays contain distinct local project paths for that use. A shared file can appear in several groups. A required poster has its own group. Remote URLs and `local()` fonts do not supply local files. The host decides which formats can play.

For example, if a video has a missing WebM and an available MP4, its group lists the MP4 in `present`. If both sources of an audio element are missing, its group has an empty `present`. To find all paths used somewhere without a local alternative, use `new Set(missingGroups.filter(g => !g.present.length).flatMap(g => g.missing))`.

In scripts only a literal path is followed, and only in these places: imports starting with `./`, `../` or `/`, `fetch`, an assignment or `setAttribute` to `src` or `poster`, `new Audio`, `new FontFace` and `new URL(path, import.meta.url)`. Such a file is listed when it is there, and not reported when it is missing, except for a static import. Everything else, such as a worker given a plain path, a loader call, an import map, a path built at run time or an `iframe srcdoc`, is not listed: look for it in `observe`.

`reviewClient` exposes workspace capabilities, project listing/removal, grants, revision-checked access changes and export operations. `setReviewAccess`, `turnOffReviewLink`, and `removeReviewProject` retain the Desktop behavior. Enabling a revoked link produces a new URL. Disabling keeps the project and comments; removal is a separate operation.

Hosts can sync a renamed project with `client.updateTitle(id, { title, expected_title })`. An optional `fromReview` hook on `addVersion` supplies feedback attribution after sign-in on each send. Pass the same hook to `recheckHeld` or `refreshReviewExport` to clear the recorded activity when a pending version becomes ready.

If a create request had no confirmed outcome, a later refusal keeps the original request and its idempotency key. The original request may still create a version. When the server has no more specific recovery instruction, check the review page and export a new video with different settings before adding another version.

Identity remains in the project’s generated review.json metadata (or the existing backend-specific filename); pending export requests remain in the generated review-export.json metadata. No bearer is stored there. A copied folder must deliberately reset sharing identity when creating a new project; a renamed folder retains it. A malformed/unreadable record fails instead of silently registering a new project. The error identifies the metadata file and asks the owner to restore a backup or contact support to reconnect the existing share; deleting the file can discard recovery state or consume another slot.

Metadata mutations and version uploads use separate cross-process locks under `.hyperframes`. Locks publish complete owner metadata with a hard link or, on volumes that reject hard links, an atomic rename of a directory containing the owner record. The kernel reclaims a recorded owner only when the same machine proves that process is dead. Older clients may report a filesystem error while a fallback directory is held. An empty legacy lock file still requires manual recovery after stopping all sharing processes that can access the project. Interrupted upload operations resume with their saved idempotency keys. Concurrent identical uploads re-read the completed version under the lock and do not create another version.

`snapshotProject` skips symlinks by default, retaining Desktop watcher, change-set and saved-render compatibility; `snapshotFiles` also skips symlink entries. Set `followSymlinks: true` for a link-aware full snapshot. The CLI-facing `projectFingerprint` opts into following linked media (with cycle detection), so edited linked files invalidate its cached render. Both comparisons ignore HTML ID stamps. Export/history metadata, caches, hidden folders and installed packages are excluded. Hosts must record the fingerprint of the actual rendered source and must not relabel an old render with a newer fingerprint.

Public type exports include `ShareHost`, `ReviewClient`, `ReviewShare`, `VersionRequest`, and `Wire`, plus `@hyperframes/share/types/reviewWire` and `types/share`. Per-module entry points preserve Desktop imports during adoption.

## Source snapshots

`shareSources({access, spaceId})` prepares editable source for a rendered version:

```js
const sources = shareSources({ access, spaceId });
const result = await sources.prepare(projectPath, renderedFingerprint);
if (result.at === "ready") {
  await addVersion({
    projectPath,
    title,
    client,
    filesForExport: sources.filesForExport,
    requireSource: true,
  });
}
```

Handle `unavailable.reason` before creating the video version. Plan ineligibility
can use video-only; changed source, conflicts and unexpected upload failures need
an explicit choice to omit source. The CLI exposes `--video-only` for that choice.
`filesForExport` only validates already-prepared source; it does not upload.

For editable projects, show the paths returned by `listReferencedHiddenSourceAssets(projectPath)`
with the usual Share action. Both this function and `referencedHiddenDigest` are exported from
`@hyperframes/share/projectSnapshot.mjs`. Pass `expectedReferencedHiddenDigest: referencedHiddenDigest(paths)`
to `shareSources`. If the captured paths differ, refresh the summary and retry. An older host that
omits the digest can still send projects with no referenced hidden assets.

Hosts can set `reuseOnly: true` to attach an existing published snapshot without creating, resuming or cancelling a source upload. The workspace, manifest and rendered project must still match at attachment time.

Hosts that use gitignore syntax can pass the same syntax choice to disclosure and the adapter:

```js
const selection = { ignoreSyntax: "gitignore" };
const paths = await listReferencedHiddenSourceAssets(projectPath, undefined, selection);
await showShareSummary(paths);
const sources = shareSources({
  access,
  spaceId,
  ...selection,
  expectedReferencedHiddenDigest: referencedHiddenDigest(paths),
});
const result = await sources.prepare(projectPath, renderedFingerprint);
```

The adapter reads the current rules for each capture, including retries and final checks in
`filesForExport`. Hosts that use `shareSourceFingerprint` for content identity pass the same
`selection` as its second argument. Omitting `ignoreSyntax` retains the strict project-relative syntax.

Hosts with their own file inventory can instead read `readSourceIgnore(projectPath, { syntax: "gitignore" })`
once per capture. Pass the resulting `ignored` function to the inventory walk as
`ignored(relativePath, entry.isDirectory())` and reuse it for
`listReferencedHiddenSourceAssets(projectPath, observed, { ignored })`. Private-path rules apply
even when an ignore rule re-includes a path. The gitignore reader accepts 256 active rules of 256 UTF-16 code units each. A rule can have
up to four wildcard components with one star apiece, including one recursive globstar.
Two stars within a filename pattern, such as `*draft*` or `*.min.*`, are supported when the
other components are literal or the filename is prefixed with `**/`. A recursive contents rule such as `**/cache/**` is supported
with literal components between the globstars. Avoid bracket expressions and backslash escapes
in rules containing multiple stars. With active rules, capture stops if a path exceeds 64
components or 1024 UTF-16 code units. For a path-limit failure, `SourceIgnoreError.relativePath`
provides an abbreviated project-relative path for local display. Simplify the rules or shorten the path to resume.

Editable source includes referenced WOFF, WOFF2, TTF and OTF files with dot-prefixed names, such as
`.brand/.Atlas.woff2`. The same private-path and ignore rules apply to these fonts. Preview and render servers can call
`referencedFontResponse(projectDir, relativePath, method)` from `@hyperframes/share/projectSnapshot.mjs`
to serve a selected dot-prefixed font. It returns a streaming response for a verified file and
`null` if the file cannot be served.

The adapter uses the portable-source-v13 capture/manifest rules and
multipart transport. The pinned policy, Unicode 15.1 registry (with its license),
and manifest test vectors are checked into this repository. Source is captured through
verified file handles; upload bytes are streamed and checked against their hash.
Workspace limits, upload receipts and published snapshot identity are checked.
Pending uploads retain their original idempotency key across retries. A conflict
is never auto-resolved. When local source changes, the adapter cancels an older
pending upload before starting another; uploads under verification are preserved.
If a Begin response was lost before its upload ID was saved, recovery can replay the original request
only while every marked hidden asset still has its disclosed path, hash and size in the current capture.
Otherwise the adapter starts a new request and any unconfirmed pending upload expires on the server.
When the upload ID is known, recovery can check its status directly.
A stalled storage PUT stops after 60 seconds without progress and can retry with
the same upload identity.

The default store uses `source-bindings/` in the local HyperFrames configuration
directory (`HYPERFRAMES_CONFIG_DIR` or `~/.hyperframes`). Records are keyed by backend
and project realpath, checked against the signed-in account and written atomically
under the project lock. Copies and projects with only a legacy in-project record
start a new composition on the next explicit sync. To keep the history of a moved
or upgraded folder, run `hyperframes share --reconnect` or choose **Reconnect a
moved or upgraded project** in Studio before syncing. Confirm the cloud project
and workspace. When the local files differ from the published version, a separate
confirmation allows the next sync to publish those local files. Canceling leaves
the folder unbound. Reconnecting itself only updates the local binding.
Hosts can inject a compatible `store` or read-only `existingBinding` resolver.
An external Desktop binding is reused only when exact and settled; this adapter
never writes Desktop's binding or starts a second upload on its behalf.

Source sharing requires an authorized account and a workspace that supports editable project files.
Source-plan/feature eligibility remains server controlled. Automated fixtures do
not establish live entitlement, moderation, source download or outside-editor
acceptance. See [the source guide](https://hyperframes.heygen.com/developers/share-source).

Tests run locally without an account or service credentials:

```bash
node --test packages/share/tests/*.test.mjs
bun run --cwd packages/share build
```

The bundled Unicode data records SHA-256 hashes for its inputs in `sources`.
Those files are published in the [Unicode 15.1 database](https://www.unicode.org/Public/15.1.0/ucd/).
Keep the included Unicode license with redistributed data. The pinned version
keeps path comparison consistent across Node versions and operating systems.
