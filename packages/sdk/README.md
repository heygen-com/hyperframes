# @hyperframes/sdk

Headless editing engine for HyperFrames compositions: open composition HTML, find and change elements, undo and redo, and save the result, from Node or the browser, with no UI framework.

To preview or edit by hand, use Studio (`npx hyperframes preview`); to render a video, use the CLI. Install the SDK to edit compositions from your own code or editor.

## Install

```bash
npm install @hyperframes/sdk
```

## Usage

```ts
import { openComposition } from "@hyperframes/sdk";

const html = `<div class="clip" data-start="0" data-duration="5">Launch day</div>`;
const comp = await openComposition(html);

const [titleId] = comp.find({ text: "Launch day" });
if (!titleId) throw new Error("title not found");

comp.batch(() => {
  comp.setText(titleId, "We shipped");
  comp.setStyle(titleId, { color: "#FFD60A", fontSize: "96px" });
  comp.setTiming(titleId, { start: 0.5, duration: 4 });
});

console.log(comp.serialize());
comp.dispose();
```

`openComposition` gives each element a stable `data-hf-id`, so later edits target the same element. To autosave, pass `persist: createFsAdapter({ root })` from `@hyperframes/sdk/adapters/fs` with a `persistPath`.

## API

| Export                                                                                          | What it does                                                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openComposition(html, options?)`                                                               | Opens HTML and returns a `Composition` session                                                                                                                                                       |
| `comp.find(query)`, `comp.getElements()`, `getElement(id)`                                      | Query elements by tag, text, name or track                                                                                                                                                           |
| `comp.setText`, `setStyle`, `setAttribute`, `setTiming`                                         | Typed edits; `comp.dispatch(op)` takes the same edits as data                                                                                                                                        |
| `comp.addGsapTween`, `setGsapTween`, `removeGsapTween`                                          | Edit the composition's GSAP animations                                                                                                                                                               |
| `comp.setVariableValue(id, value)`                                                              | Set a composition variable                                                                                                                                                                           |
| `comp.batch(fn)`, `undo()`, `redo()`, `on("patch", fn)`                                         | Group edits into one undo step, undo and redo, and listen for JSON patches                                                                                                                           |
| `comp.serialize()`, `flush()`, `dispose()`                                                      | Get the updated HTML, wait for pending saves, release the session                                                                                                                                    |
| `@hyperframes/sdk/adapters/fs`, `/adapters/memory`                                              | Save adapters: files on disk with version history, or memory                                                                                                                                         |
| `createHeadlessAdapter()`, `createSealedIframePreviewAdapter()`, `createIframePreviewAdapter()` | Preview adapters: none, for scripts and servers; a sandboxed `<iframe>` the composition cannot reach out of (use this one in browsers); or a same-origin `<iframe>`, only for compositions you trust |

## Documentation

- [SDK quickstart](https://hyperframes.heygen.com/sdk/quickstart)
- [@hyperframes/sdk](https://hyperframes.heygen.com/packages/sdk)
