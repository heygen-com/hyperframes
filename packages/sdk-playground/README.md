# @hyperframes/sdk-playground

Browser playground for trying `@hyperframes/sdk` edits on a live composition preview. It is a private workspace package for contributors and is not published to npm.

## Run it

From the repository root, after `bun install`:

```bash
bun run --cwd packages/sdk-playground dev
```

Open http://localhost:5173. The playground opens composition.html in this folder if it exists, otherwise a built-in demo. Edits are saved to that file through the SDK file adapter, which keeps up to 20 earlier versions in .hf-versions/ beside it. Git ignores both.

## What you can do

| Panel      | What it does                                                                 |
| ---------- | ---------------------------------------------------------------------------- |
| Preview    | Play, pause and seek; click an element to select it, drag it to move it      |
| Properties | Edit the selected element's text, style, attributes and tween timing         |
| Timeline   | Drag or trim each element's tweens; edits go through `comp.setTiming`        |
| Ops        | Call SDK operations directly, including undo, redo, find and version history |
| Open…      | Paste composition HTML and open it through the SDK                           |

## Checks

```bash
bun run --cwd packages/sdk-playground test
bun run --cwd packages/sdk-playground typecheck
```

## Documentation

- [SDK quickstart](https://hyperframes.heygen.com/sdk/quickstart)
