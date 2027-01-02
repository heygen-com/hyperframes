# hyperframes

CLI for creating, previewing, and rendering HTML video compositions.

## Install

```bash
npm install -g hyperframes
```

Or use directly with npx:

```bash
npx hyperframes <command>
```

**Requirements:** Node.js >= 22.19, FFmpeg

## Commands

### `init`

Scaffold a new Hyperframes project from a template:

```bash
npx hyperframes init my-video
cd my-video
```

### `preview`

Start the live preview studio in your browser:

```bash
npx hyperframes preview
# Studio: http://localhost:3002/#project/my-video
# Server: http://localhost:3002

npx hyperframes preview --port 4567
```

In an interactive terminal, the preview stays attached until you press
Ctrl+C. In a non-interactive shell such as a coding-agent session, the same
command starts a managed preview that survives after the command returns. Use
`--background` or `--foreground` to choose explicitly, and manage persistent
previews with `--status`, `--stop`, `--list`, and `--kill-all`. Add `--json` to
managed lifecycle commands for machine-readable output. `--foreground --json`
prints the ready-session envelope once, then remains attached until stopped.

### `audio`

Measure where sounds land: onsets, the moment each sound peaks, loudness and
silence. Give files, or query the film's own clips in film time:

```bash
npx hyperframes audio sfx/whoosh.mp3
npx hyperframes audio --at 12 --json
```

### `normalize-audio`

Measure two local authored audio clips with integrated LUFS and match the target
to the unchanged reference. The command is a dry run unless `--write` is passed:

```bash
npx hyperframes normalize-audio --reference target-audio --target user-audio
npx hyperframes normalize-audio --reference target-audio --target user-audio --write
```

It updates only the target element's `data-volume`. Where a full match would pass
Studio's +12 dB ceiling or -1.5 dBTP, it applies the most that fits and says how far
under the reference that leaves the target.

### `render`

Render a composition to MP4. Run from the project directory; the positional
argument is the project directory (not a file), so render the project's
`index.html` directly, or point at a specific composition file with `-c`:

```bash
npx hyperframes render -o output.mp4
npx hyperframes render -c ./my-composition.html -o output.mp4
```

A render stops when the process that started it exits, and says so under
`Render cancelled: render_cancelled_parent_exited`. To keep one running after
its launcher exits, add `--background`: the command returns within a few seconds
and prints the process id, the output path, the log file and the command that
stops the render.
An app that starts renders can set `HYPERFRAMES_RENDER_OWNER_PID` to its own
process id, on the render command alone: the render then stops when the app
exits, not when whatever started the app does. The id must be one the render can
see, so not one from outside its container or sandbox. It has no effect with
`--background` or `--docker`. A wrapper between the app and the render, such as
`npx`, still stops the render when it exits. A closing terminal also signals its
whole process group, so an app that outlives its terminal starts the render in a
new process group.
To detach it yourself, set `HYPERFRAMES_RENDER_DETACHED=1` and start it in its own
process group, e.g. `bash -c 'set -m; HYPERFRAMES_RENDER_DETACHED=1 npx hyperframes render -o out.mp4 < /dev/null > render.log 2>&1 &'`.

Piped, non-quiet renders that fail emit a single `@hf-diagnostic ` JSON line.
Version 1 has `operation: "render"`, a `code` naming the failure (for example
`CAPTURE_PAGE_BUSY` or `RENDER_FAILED`), and, when audio failed, at most 16
`audioFailures`: allowlisted stage, reason, owner, retryable, and optional
subprocess exit code, signal, termination reason and OS code. `CAPTURE_PAGE_BUSY`
means the composition's own script kept a page busy and nothing else failed.
`CAPTURE_PAGE_CRASHED` means the browser page process crashed or was killed.
A slow machine may finish on retry. Mixed failures keep the usual render
classification and never report `CAPTURE_PAGE_BUSY`. A `--docker` render prints the container's line
as its own. The line omits messages, stderr, source paths/URLs, element IDs and
command arguments. Consumers
must ignore unknown versions and fields. This is local CLI output; uploading it
requires the caller's existing consent and privacy checks. Quiet mode (including
batch JSON mode) emits no diagnostic line.

This covers audio preparation and mix failures, including the typed external
interruption path. Probe failures retain their existing stage/reason but do not
gain subprocess evidence here; browser/FX failures remain classified as internal.
Desktop ingestion and live report delivery are separate changes.

Piped, non-quiet renders also emit a single `@hf-result ` JSON line after a local
render succeeds, never after a failure. Version 1 has `operation: "render"` and
`reference_background`, the background the render measured from the composition's
root and body: `{"kind":"solid","rgb":[r,g,b]}`, `{"kind":"none"}`,
`{"kind":"unsupported_non_solid"}` or `{"kind":"unknown"}`. A render that applied
motion blur also carries `motion_blur`: `tier` (`"capture"` or `"filter"`, absent
when none ran), `movers`, `failed_frames` and a `fingerprint` of 14 snake_case
counts (absent when the page produced none); it is absent when the render has no
blur summary. Consumers must ignore unknown versions and fields. A `--docker` render prints no result line from the
launcher. In batch mode each manifest row carries the same `reference_background` value (`null` until the row completes, and for a
row that failed).

### `share`

To share a rendered video for review, sign in and run `share` from your project
directory. Choose who can open the review when prompted.

```bash
npx hyperframes auth login
npx hyperframes share
```

In scripts, pass an explicit audience. See the [share reference](https://hyperframes.heygen.com/packages/cli#share) for the options.

### `publish`

`publish` is deprecated for new projects. Existing published URLs still work.
To update one, sign in and run `npx hyperframes publish --update <url-or-id>`.
If the target is missing or inaccessible, check the printed URL and status:
the service can create a new project. See the [legacy publish options](https://hyperframes.heygen.com/packages/cli#publish).

### `lint`

Validate your Hyperframes HTML:

```bash
npx hyperframes lint ./my-composition
npx hyperframes lint ./my-composition --json      # JSON output for CI/tooling
npx hyperframes lint ./my-composition --verbose   # Include info-level findings
```

By default only errors and warnings are shown. Use `--verbose` to also display informational findings (e.g., external script dependency notices). Use `--json` for machine-readable output with `errorCount`, `warningCount`, `infoCount`, and a `findings` array.

### `compositions`

List compositions found in the current project:

```bash
npx hyperframes compositions
```

### `benchmark`

Run rendering benchmarks for a project directory containing `index.html`:

```bash
npx hyperframes benchmark ./my-video
```

### `doctor`

Check your environment for required dependencies (Chrome, FFmpeg, Node.js):

```bash
npx hyperframes doctor
```

### `browser`

Manage the bundled Chrome/Chromium installation:

```bash
npx hyperframes browser
```

### `info`

Print version and environment info:

```bash
npx hyperframes info
```

### `docs`

Open the documentation in your browser:

```bash
npx hyperframes docs
```

### `upgrade`

Check for updates and show upgrade instructions:

```bash
npx hyperframes upgrade
npx hyperframes upgrade --check --json  # machine-readable for agents
```

### `update`

Check the CLI and the installed skills for updates in one call, or install both:

```bash
npx hyperframes update --check --json  # report only, machine-readable for agents
npx hyperframes update --yes           # upgrade the CLI, then refresh the skills
```

## Documentation

Full documentation: [hyperframes.heygen.com/packages/cli](https://hyperframes.heygen.com/packages/cli)

## Related packages

- [`@hyperframes/core`](../core) — types, parsers, frame adapters
- [`@hyperframes/engine`](../engine) — rendering engine
- [`@hyperframes/producer`](../producer) — render pipeline
- [`@hyperframes/studio`](../studio) — composition editor UI
