# Motion Blur

Fast-moving elements get a shutter smear along their path. It is opt-in: nothing blurs until the composition root or an individual element has `data-motion-blur="on"`.

## Turn it on

- `data-motion-blur` — `on` enables blur on the root or opts an individual element in (even below the speed threshold, and even when the root is off); `off` opts out, on the root or on any subtree
- `data-motion-blur-shutter` — shutter angle in degrees, 0-720 (default: 240); also overrides per element (`0` or negative clamps to `0` and renders that element sharp even with `on`)
- `data-motion-blur-phase` — when the shutter opens, in degrees of a frame, -360 to 360: 0 opens on the frame (default: centred on the frame, which is minus half the shutter)
- `data-motion-blur-samples` — samples per frame, 2-64 (default: at least 32, sized to the smear); also overrides per element
- `data-motion-blur-events` — `on` runs timeline callbacks while blur looks for movers; needed when motion is set from a `render(t)` callback
- `data-motion-blur-tier` — `auto` (default, draws with `filter`), `filter` or `capture`

The same attributes drive the browser editor preview and `hyperframes render`. Per-element `on`, shutter, and samples are read from the moving element itself—setting them on a static wrapper has no effect on a moving child.

## Two ways it is drawn

- `filter` puts an SVG filter on each mover. Works in any Chrome; cost varies by film (one with 77 movers took about 2.9 times the CPU of no blur and 1.75 times `capture`'s; the cause was not isolated); turns and zooms are only softened. `auto` draws with it. It cuts off `::before`/`::after` content outside a mover's box, gives a mover's own `clip-path` or mask hard edges, makes a `position: fixed` child of a mover that moves via `left` jump, lets a `:last-child` selector match the `<svg>` it adds to the root, draws a visibility toggle inside the shutter at full strength, and differs from the oracle for `backdrop-filter` on a mover.
- `capture` is opt-in. It redraws each mover along its path, so turns and zooms streak truthfully. Needs a browser with HTML in Canvas. It loses anything drawn in front of a mover, ignores `mix-blend-mode` on movers, and breaks selectors that reach the root through its parent.

## Check and render

- `npx hyperframes check` reports `motion_blur_filter_fallback`, `motion_blur_no_movers` and `motion_blur_unverified`
- `hyperframes render --page-motion-blur off` renders without the composition's blur
- Blur is off for HDR and sub-frame-blur renders; distributed and `--start`/`--end` range renders blur like a whole render

Full guide: https://hyperframes.heygen.com/guides/motion-blur
