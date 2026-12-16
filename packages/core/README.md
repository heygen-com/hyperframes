# @hyperframes/core

The shared HyperFrames composition model: types, the HTML generator, the timing compiler, and the browser runtime.

Most people should use the [CLI](https://hyperframes.heygen.com/developers/cli), [Studio](https://hyperframes.heygen.com/studio) or the [SDK](https://hyperframes.heygen.com/sdk/quickstart). Install Core when you generate composition HTML, compile projects, or build tooling on the shared types.

## Install

```bash
npm install @hyperframes/core @hyperframes/parsers
```

## Usage

Read the clips out of a composition and generate a fresh one from them. The parser needs a DOM; in Node, install the one HyperFrames uses:

```ts
import { generateHyperframesHtml, parseHtml } from "@hyperframes/core";
import { DOMParser } from "@hyperframes/parsers/linkedom";

globalThis.DOMParser ??= DOMParser;

const { elements } = parseHtml(html);
const output = generateHyperframesHtml(elements, 5, { compositionId: "my-video" });
```

`generateHyperframesHtml` emits authored CSS and animation code as is: only pass inputs you wrote or trust.

## API

| Import                                   | Use it for                                                                    |
| ---------------------------------------- | ----------------------------------------------------------------------------- |
| `@hyperframes/core`                      | Types, `parseHtml`, `generateHyperframesHtml`, `getVariables`, frame adapters |
| `@hyperframes/core/compiler`             | `compileHtml`, `bundleToSingleHtml`, `validateHyperframeHtmlContract`         |
| `@hyperframes/core/variables`            | Variable declarations and validation                                          |
| `@hyperframes/core/composition-contract` | Composition contract helpers                                                  |
| `@hyperframes/core/runtime`              | The prebuilt browser runtime script                                           |

Parsing and linting have their own packages, [`@hyperframes/parsers`](https://hyperframes.heygen.com/packages/parsers) and [`@hyperframes/lint`](https://hyperframes.heygen.com/packages/lint). Core re-exports them for older imports; `@hyperframes/core/lint` is deprecated.

## Documentation

[hyperframes.heygen.com/packages/core](https://hyperframes.heygen.com/packages/core)
