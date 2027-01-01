import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

function scene(block: string) {
  return readFileSync(
    new URL(`../../../../registry/blocks/${block}/${block}.html`, import.meta.url),
    "utf8",
  );
}

class MissingModel {
  setDRACOLoader() {}
  load(_url: string, _success: unknown, _progress: unknown, fail?: (error: Error) => void) {
    fail?.(new Error("download failed"));
  }
  loadAsync() {
    return Promise.reject(new Error("download failed"));
  }
}

async function expectFailure(buildReady: Record<string, Promise<unknown>>, filename: string) {
  const setups = Object.entries(buildReady);
  expect(setups).toHaveLength(1);
  const [key, setup] = setups[0]!;
  const result = await Promise.race([
    setup.then(
      () => "resolved",
      (error: Error) => `rejected: ${key} ${error.message}`,
    ),
    setImmediate("pending"),
  ]);
  expect(result).toMatch(/^rejected:/);
  expect(result).toContain(filename);
  expect(result).not.toContain("private-query");
}

it.each([
  ["ios26-liquid-glass", "iphone.glb"],
  ["macos-tahoe-liquid-glass", "macbook.glb"],
])("%s rejects setup when its model is missing", async (block, filename) => {
  const html = scene(block);
  const window = { __hf: { buildReady: {} } };
  const load = () => {
    runInNewContext(html.slice(html.indexOf("var draco ="), html.indexOf("function cbz")), {
      window,
      THREE: {
        GLTFLoader: MissingModel,
        DRACOLoader: class {
          setDecoderPath() {}
        },
      },
    });
  };
  load();
  await expectFailure(window.__hf.buildReady, filename);
  const first = Object.values(window.__hf.buildReady)[0];
  load();
  await Promise.allSettled(Object.values(window.__hf.buildReady));
  expect(Object.values(window.__hf.buildReady)).toContain(first);
  expect(Object.keys(window.__hf.buildReady)).toHaveLength(2);
});

it("rejects a missing turntable product without showing the built-in can", async () => {
  const html = scene("product-turntable");
  const window = { __hf: { buildReady: {} } };
  const host = { vars: { model_url: "models/bottle.glb?private-query" } };
  const product = html.slice(
    html.indexOf("async function product()"),
    html.indexOf("</script>", html.indexOf("async function product()")),
  );
  const register = html.slice(html.indexOf("window.__hf ="), html.indexOf("var tl ="));
  runInNewContext(
    `async function buildTurntable(host) { const V = host.vars;\n${product}\n${register}`,
    {
      window,
      scene: host,
      turntable: { add() {} },
      GLTFLoader: MissingModel,
    },
  );
  await expectFailure(window.__hf.buildReady, "bottle.glb");
});
