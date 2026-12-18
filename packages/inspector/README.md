# @hyperframes/inspector

A local service that finds the original HTML, CSS and GSAP source behind elements of a HyperFrames composition, so a tool can edit the right lines.

It is for editing tools that change compositions. It ships the capability only: your tool defines its own commands and calls the HTTP API below.

## Install

```bash
npm install @hyperframes/inspector
```

It needs Chrome and never downloads one. It finds the Chrome the HyperFrames CLI downloads; to use another, set `HF_INSPECT_CHROME` to its executable, for example `export HF_INSPECT_CHROME="$(npx hyperframes browser path)"`.

## Usage

Start the service for one project. It listens on `127.0.0.1` (a random port unless you pass one) and prints its URL.

```bash
npx hyperframes-inspector ./my-video 4600
# {"url":"http://127.0.0.1:4600","project":"/abs/path/my-video"}
```

Ask for the source of an element:

```bash
curl -s -X POST http://127.0.0.1:4600/inspect -d '{"targets":[{"selector":"#title"}]}'
```

The answer lists each target's match and `snippets`: the unmodified source lines, each with an `id` such as `index.html:4-4` (file and line range). The browser starts on the first query and closes after two idle minutes. Stop the service with Ctrl+C.

## API

| Route or export         | What it does                                                                                                          |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `POST /inspect`         | Source snippets for `targets` (`selector`, optional `within`, `hfId` or `ref`); `maxBytes` raises the 12,000-byte cap |
| `POST /timeline`        | Which animations run when; optional `component` and one of `at`, `range` or `boundary`, in seconds                    |
| `POST /element-map`     | The composition's element map, one line per element                                                                   |
| `GET /info`             | Project path, package version and query counters                                                                      |
| `Inspector`             | The same queries in process: `inspect()`, `timeline()`, `elementMap()`, `dispose()`                                   |
| `createInspectorServer` | From `@hyperframes/inspector/server`: the HTTP server without starting it                                             |

### Requests and answers

- Send 1 to 20 targets. Each has exactly one of `selector`, `hfId` or `ref`; `within` narrows a selector. Each result lists the matched elements as `candidates`, each with a `ref` you can query again.
- `maxBytes` sets the answer budget, 2,048 to 256,000 bytes (default 12,000). A snippet is never cut: what did not fit is listed in `omitted`, and `nextOffset` says where to continue. Repeat the query with the returned `generation` and `offset`, or ask for snippet ids: `{ "targets": [], "generation": "...", "snippets": ["index.html:20-24"] }`.
- A `generation` expires when the source changes or the service goes idle; reusing it answers `stale_generation`.
- An optional `time` (seconds) seeks the page first. Without it nothing is seeked or rendered.

Errors are JSON `{ "error", "code" }`: `no-composition` (404), `not_found` (404), `stale_generation`, `source_changed_during_query`, `request_too_large`, `invalid_request` (400), `browser_unavailable` (503) and `internal_error` (500).

## Documentation

- [Source on GitHub](https://github.com/heygen-com/hyperframes/tree/main/packages/inspector)
- [HyperFrames docs](https://hyperframes.heygen.com)
