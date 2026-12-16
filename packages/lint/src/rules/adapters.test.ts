import { describe, it, expect } from "vitest";
import { lintHyperframeHtml } from "../hyperframeLinter.js";

describe("adapter rules", () => {
  it("reports error when GSAP is used without a GSAP script tag", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"></div>
  <script>
    window.__timelines = window.__timelines || {};
    const tl = gsap.timeline({ paused: true });
    tl.to("#box", { x: 100, duration: 1 }, 0);
    window.__timelines["main"] = tl;
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "missing_gsap_script");
    expect(finding).toBeDefined();
    expect(finding?.severity).toBe("error");
    expect(finding?.message).toContain("GSAP");
  });

  it("does not report missing_gsap_script when GSAP CDN script is present", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"></div>
  <script src="https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js"></script>
  <script>
    window.__timelines = window.__timelines || {};
    const tl = gsap.timeline({ paused: true });
    tl.to("#box", { x: 100, duration: 1 }, 0);
    window.__timelines["main"] = tl;
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "missing_gsap_script");
    expect(finding).toBeUndefined();
  });

  it("reports error when Lottie container exists without a Lottie script tag", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080">
    <div id="lottie-player" data-lottie-src="animation.json"></div>
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "missing_lottie_script");
    expect(finding).toBeDefined();
    expect(finding?.severity).toBe("error");
    expect(finding?.message).toContain("Lottie");
    expect(finding?.fixHint).toContain("lottie-web@5/build/player/lottie_light.min.js");
  });

  it("reports error when lottie.loadAnimation is used without a Lottie script tag", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"></div>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = gsap.timeline({ paused: true });
    lottie.loadAnimation({ container: document.getElementById('lottie'), path: 'anim.json' });
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "missing_lottie_script");
    expect(finding).toBeDefined();
    expect(finding?.severity).toBe("error");
  });

  it("does not report missing_lottie_script when Lottie CDN script is present", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080">
    <div id="lottie-player" data-lottie-src="animation.json"></div>
  </div>
  <script src="https://cdn.jsdelivr.net/npm/lottie-web@5/build/player/lottie.min.js"></script>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = gsap.timeline({ paused: true });
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "missing_lottie_script");
    expect(finding).toBeUndefined();
  });

  it("reports error when Three.js is used without a Three.js script tag", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"></div>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = gsap.timeline({ paused: true });
    const scene = new THREE.Scene();
    const renderer = new THREE.WebGLRenderer();
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "missing_three_script");
    expect(finding).toBeDefined();
    expect(finding?.severity).toBe("error");
    expect(finding?.message).toContain("Three.js");
  });

  it.each([
    ["missing_three_script", "const scene = new THREE.Scene();"],
    ["missing_lottie_script", "lottie.loadAnimation({ container: document.body });"],
  ])(
    "does not report %s in a scene, since the parent document loads the library",
    async (code, usage) => {
      const html = `<template id="scene-template"><div data-composition-id="scene" data-width="1920" data-height="1080"><script>${usage}</script></div></template>`;
      const sub = await lintHyperframeHtml(html, { isSubComposition: true });
      const bare = await lintHyperframeHtml(html);
      expect(sub.findings.map((f) => f.code)).not.toContain(code);
      expect(bare.findings.map((f) => f.code)).not.toContain(code);
    },
  );

  it("does not report missing_three_script when Three.js CDN script is present", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"></div>
  <script src="https://cdn.jsdelivr.net/npm/three@0.160/build/three.min.js"></script>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = gsap.timeline({ paused: true });
    const scene = new THREE.Scene();
    const renderer = new THREE.WebGLRenderer();
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "missing_three_script");
    expect(finding).toBeUndefined();
  });

  it("does not report missing_three_script for an ESM +esm CDN import (jsdelivr)", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"></div>
  <script type="module">
    import * as THREE from 'https://cdn.jsdelivr.net/npm/three@0.160/+esm';
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = gsap.timeline({ paused: true });
    const scene = new THREE.Scene();
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "missing_three_script");
    expect(finding).toBeUndefined();
  });

  it("does not report missing_three_script for an esm.sh/three import", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"></div>
  <script type="module">
    import * as THREE from 'https://esm.sh/three';
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = gsap.timeline({ paused: true });
    const scene = new THREE.Scene();
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "missing_three_script");
    expect(finding).toBeUndefined();
  });

  it("does not report missing_three_script for a local three.module.js import", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"></div>
  <script type="module">
    import { Scene } from './vendor/three.module.js';
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = gsap.timeline({ paused: true });
    const scene = new Scene();
    THREE.foo();
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "missing_three_script");
    expect(finding).toBeUndefined();
  });

  it("does not report missing_three_script for a bare 'three' import (regression)", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"></div>
  <script type="module">
    import * as THREE from 'three';
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = gsap.timeline({ paused: true });
    const scene = new THREE.Scene();
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "missing_three_script");
    expect(finding).toBeUndefined();
  });

  it("still reports missing_three_script when THREE is used with no three loaded", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080"></div>
  <script type="module">
    import { gsap } from 'https://cdn.jsdelivr.net/npm/gsap@3/+esm';
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = gsap.timeline({ paused: true });
    const scene = new THREE.Scene();
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const finding = result.findings.find((f) => f.code === "missing_three_script");
    expect(finding).toBeDefined();
    expect(finding?.severity).toBe("error");
  });

  it("does not report any adapter errors for composition with no adapter usage", async () => {
    const html = `
<html><body>
  <div data-composition-id="main" data-width="1920" data-height="1080">
    <div id="content">Hello World</div>
  </div>
  <script>
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = { totalDuration: function() { return 3; } };
  </script>
</body></html>`;
    const result = await lintHyperframeHtml(html);
    const adapterFindings = result.findings.filter((f) =>
      ["missing_gsap_script", "missing_lottie_script", "missing_three_script"].includes(f.code),
    );
    expect(adapterFindings).toHaveLength(0);
  });
});
