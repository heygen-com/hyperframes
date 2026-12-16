# @hyperframes/shader-transitions

WebGL scene-to-scene transitions for HyperFrames compositions, driven by a GSAP timeline.

## Install

```bash
npm install @hyperframes/shader-transitions
```

Or load the browser build, which sets a global `HyperShader`, from a CDN:

```html
<script src="https://cdn.jsdelivr.net/npm/@hyperframes/shader-transitions/dist/index.global.js"></script>
```

GSAP must be loaded on the page first; `init` uses the global `gsap`.

## Usage

Each scene is an element with the `scene` class. Pass one more scene than transitions:

```html
<style>
  #root {
    position: relative;
    width: 1920px;
    height: 1080px;
  }
  .scene {
    position: absolute;
    inset: 0;
    font: 160px sans-serif;
    color: white;
  }
</style>
<div id="root" data-composition-id="main" data-width="1920" data-height="1080" data-duration="6">
  <section id="intro" class="scene" style="background: #1d4ed8">Intro</section>
  <section id="outro" class="scene" style="background: #f97316">Outro</section>
</div>

<script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@hyperframes/shader-transitions/dist/index.global.js"></script>
<script>
  // Returns a paused GSAP timeline and registers it as window.__timelines["main"].
  HyperShader.init({
    bgColor: "#0a0a0a",
    scenes: ["intro", "outro"],
    transitions: [{ time: 2, shader: "domain-warp", duration: 0.8 }],
  });
</script>
```

To add transitions to a timeline you already have, pass it as `timeline`; `init` then leaves registering it to you. Without WebGL, the timeline plays with no shader effect.

## API

| Export                             | What it does                                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------------- |
| `init(config)`                     | Adds the transitions and returns the GSAP timeline                                                |
| `config.scenes`, `transitions`     | Scene element ids in order, and `{ time, shader?, duration?, ease? }` per transition              |
| `config.bgColor`, `accentColor`    | Fallback background behind scenes, and the glow color some shaders use                            |
| `SHADER_NAMES`                     | The 14 shader names, such as `domain-warp`, `glitch`, `light-leak`; omit `shader` for a crossfade |
| `isHtmlInCanvasCaptureSupported()` | Whether the browser can capture scenes natively instead of with `html2canvas`                     |

## Documentation

- [@hyperframes/shader-transitions](https://hyperframes.heygen.com/packages/shader-transitions)
