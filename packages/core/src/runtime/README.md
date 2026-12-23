# Hyperframe Runtime Engine

This folder owns the runtime that powers preview and producer parity.

## Current Direction

- Runtime source of truth is converging on `hyperframe.ts`.
- Build produces:
  - `dist/hyperframe.runtime.iife.js` (browser bootstrap)
  - `dist/hyperframe.runtime.mjs` (tooling/tests)
  - `dist/hyperframe.manifest.json` (version + sha256 + artifact map)
- FE owns iframe runtime injection.
- BE persists raw generated HTML without injecting runtime scripts.
- Producer validates pinned runtime checksum from manifest before render.

## Runtime Contract (Stable Surface)

Globals:

- `window.__player`
- `window.__playerReady`
- `window.__renderReady`
- `window.__timelines`
- `window.__clipManifest`

postMessage:

- parent -> runtime control:
  - `source: "hf-parent"`
  - `type: "control"`
  - actions: `play`, `pause`, `seek`, `set-muted`, `set-playback-rate`, `enable-pick-mode`, `disable-pick-mode`
- runtime -> parent events:
  - `source: "hf-preview"`
  - `type: "state"` carries the whole `frame`, the exact `currentTime` in seconds and
    `ended`, true once the clock has reached the film's end; a parent ends the film on
    `ended` rather than comparing times, and a pause on the last frame stays a pause
  - `type: "timeline"` carries `assetsReady` (whether the
    composition's media, images and fonts have settled) and the runtime then posts
    `type: "assets-ready"` once, so a parent that cannot read the iframe can gate playback
  - `type: "ready"` — emitted once when `installRuntimeControlBridge` registers
    the control-message listener. The parent uses it to replay current playback
    state (`set-muted`, `set-volume`, `set-playback-rate`) so any control
    message sent before the listener was installed isn't lost. Emitted again on
    every iframe reload because the new runtime instance starts with no state.

Determinism baseline:

- `renderSeek` is the producer-canonical seek path.
- 30fps quantization and readiness gates are correctness requirements.
- Preview automation uses `?hf-capture=1`, `hyperframes snapshot`, or runtime readiness
  (`window.__renderReady` and the seek contract), never a wait on all of `document.images`.
  Interactive preview leaves images in hidden future clips unloaded until they are needed.

Runtime-loaded compositions finalize IDs already used by native SVG references before scene
scripts run. IDs used only by JavaScript keep their authored values. If an initial script
introduces an ID's first native `url()` or `href` reference, that ID can be renamed after
initial scripts finish. A string captured before that first native use is not guaranteed
stable; read the target element's current `id` after runtime readiness for deferred writes.

Attribute selectors with a declared namespace prefix (`@namespace xl url(...)` plus
`[xl|href="#id"]`) follow renamed references through the live CSSOM before scene scripts run,
in runtime and compiled output alike. Compiled CSS text leaves them as authored, so these
selectors need JavaScript; with scripts disabled they match only unrenamed values.

## Hold rules

A held clip has no `src`, so it downloads and decodes nothing, while readers still see its file
(`unproxiedSrc`). Each row is the one place that takes or ends that hold; a change to any of them
updates this table.

| Hold                | Taken by                                                                                                                                                                       | Ended by                                                      | While held                                                        |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- | ----------------------------------------------------------------- |
| Until due           | `preloadMedia.ts` `holdUntilDue`: a long idle source, a half loaded one let go, or on iPhone one not loading yet when play touches every clip, as Safari would load each whole | `giveBackWhenDue`: the clip is due, unless a copy hold has it | nothing loads                                                     |
| For a copy          | `mediaProxy.ts` `holdForCopy`: the copy job, for a file too large for the shown box                                                                                            | `decideFileTurn` or `endCopyHold`, see below                  | frame captures wait for the copy (5 s cap); stills below          |
| For a capture still | `holdForCaptureStill`: a one-shot capture page                                                                                                                                 | never: the file is not decoded there                          | `standInCaptureStill` sets the server's frame as poster each pass |

For a copy:

- **Its own file, for one clip.** `decideFileTurn` gives the one held clip on screen its file back
  while its copy is made, so at most one oversized file decodes. It takes the file back once the clip
  leaves the screen while that copy is still coming. Never on a capture page, and never for a file
  deeper than 8 bits that the browser cannot decode.
- **The job that owns it.** A copy job owns the clip while `src` is the value it started from. With
  no `src`, a held clip belongs only to the job for the source it holds, and an unheld one only to a
  job that also started with no `src`.
- **End of the job.** `endCopyHold`: a served copy loads in place of the file. Any other ending gives
  the file back, except to a clip that was held until due, which stays held until it is due. A job
  whose clip now holds another source leaves that hold alone.
- **A refreshed preview.** Studio waits until a held clip's copy is served, on screen or not, and for
  the first frame only of a clip on screen. Both waits have the same 5 s cap.
- **Still.** Only the owning job puts up a still, and a lighter copy's job only for a clip held when
  its copy began: the server's frame at the playhead, as the poster, asked for on the tick the clip
  comes on screen and at each copy poll. A page's own poster is never replaced. The still stays up
  while its own copy loads, and the job takes it down when that load ends (`loadeddata`, `error`,
  `abort`, `emptied`) or the job ends without a copy.
- **Swap.** Any source swap (`loadProxy`) shows the frame it had as poster until the new file has
  a frame (`holdShownFrame`), then restores the page's poster.

## Build

```bash
bun run --filter @hyperframes/core build:hyperframes-runtime
```

## Security Expectations

- Runtime bootstrap URL must be version-pinned and host-allowlisted.
- Iframe bridge payloads must be schema-validated.
- Unsafe URL schemes (`javascript:` and unapproved `data:`) are rejected.
- Fail closed if runtime bootstrap/handshake is not healthy.

## Product Editing Model

- Primary mode: prompt + element picking.
- Secondary mode: manual precision controls.
- Avoid timeline-first manual workflows as default product path.
