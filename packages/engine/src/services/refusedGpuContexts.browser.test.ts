import { spawnSync } from "node:child_process";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildChromeArgs, resolveHeadlessShellPath } from "./browserManager.js";
import { closeTestChrome } from "./__fixtures__/loopback.js";
import { recordRefusedGpuContexts } from "./frameCapture.js";

const chromePath = resolveHeadlessShellPath();
const hasBrowser = chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0;

const SIZE = 64;

// Draws a triangle over a cleared buffer, then reports what the page itself can observe.
const SCENE = `<!doctype html><html><body style="margin:0"><canvas width="${SIZE}" height="${SIZE}"></canvas><script>
const canvas = document.querySelector("canvas");
const attrs = { antialias: false, preserveDrawingBuffer: true };
const gl = canvas.getContext("webgl", attrs);
window.__scene = { hasContext: gl !== null };
if (gl) {
  const shader = (type, source) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, source);
    gl.compileShader(s);
    return s;
  };
  const program = gl.createProgram();
  gl.attachShader(program, shader(gl.VERTEX_SHADER, "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}"));
  gl.attachShader(program, shader(gl.FRAGMENT_SHADER, "void main(){gl_FragColor=vec4(.9,.4,.1,1.);}"));
  gl.linkProgram(program);
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, 0, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.clearColor(0.1, 0.2, 0.3, 1);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const pixels = new Uint8Array(${SIZE} * ${SIZE} * 4);
  gl.readPixels(0, 0, ${SIZE}, ${SIZE}, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  window.__scene = {
    hasContext: true,
    pixels: Array.from(pixels),
    sameContextAgain: canvas.getContext("webgl", attrs) === gl,
    contextCanvas: gl.canvas === canvas,
    attributes: gl.getContextAttributes(),
    getContextName: canvas.getContext.name,
    ownProperty: Object.prototype.hasOwnProperty.call(canvas, "getContext"),
  };
}
</script></body></html>`;

interface Scene {
  hasContext: boolean;
  pixels?: number[];
}

async function runScene(
  browser: Browser,
  recorded: boolean,
): Promise<{ scene: Scene; refused: unknown }> {
  const page: Page = await browser.newPage();
  if (recorded) await page.evaluateOnNewDocument(recordRefusedGpuContexts);
  // A script for new documents does not run in the page's first, already open document.
  await page.goto("about:blank");
  await page.setContent(SCENE);
  const scene = (await page.evaluate("window.__scene")) as Scene;
  const browsersOwn = await page.evaluate(
    `HTMLCanvasElement.prototype.getContext.toString().includes("[native code]")`,
  );
  expect(browsersOwn).toBe(!recorded);
  const refused = await page.evaluate("window.__hfGpuContextRefused");
  await page.close();
  return { scene, refused };
}

describe.skipIf(!hasBrowser)("recordRefusedGpuContexts in a real browser", () => {
  let browser: Browser;
  let withoutGpuApis: Browser;

  beforeAll(async () => {
    const args = buildChromeArgs({ width: SIZE, height: SIZE });
    browser = await puppeteer.launch({ executablePath: chromePath, headless: true, args });
    withoutGpuApis = await puppeteer.launch({
      executablePath: chromePath,
      headless: true,
      args: [...args, "--disable-3d-apis"],
    });
  });

  afterAll(async () => {
    await closeTestChrome(browser);
    await closeTestChrome(withoutGpuApis);
  });

  it("leaves a WebGL page drawing the same pixels and seeing the same context, and records nothing", async () => {
    const plain = await runScene(browser, false);
    const recorded = await runScene(browser, true);

    expect(plain.scene.hasContext).toBe(true);
    expect(plain.scene.pixels?.some((value) => value !== 0)).toBe(true);
    expect(recorded.scene).toEqual(plain.scene);
    expect(recorded.refused).toBeUndefined();
  });

  it("records the refusal when the browser hands the page no WebGL context", async () => {
    const plain = await runScene(withoutGpuApis, false);
    const recorded = await runScene(withoutGpuApis, true);

    expect(plain.scene).toEqual({ hasContext: false });
    expect(recorded.scene).toEqual(plain.scene);
    expect(recorded.refused).toBe(true);
  });
});
