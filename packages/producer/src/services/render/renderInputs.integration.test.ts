import { expect, it, onTestFinished } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileServer } from "../fileServer.js";
import { compileForRender } from "../htmlCompiler.js";
import { ArtifactTransaction } from "./artifactTransaction.js";
import { RenderInputs } from "./renderInputs.js";

it.each(["", 'data-composition-id="card"'])(
  "protects the video served through a shared scope, mount %s",
  async (host) => {
    const dir = mkdtempSync(join(tmpdir(), "hf-render-inputs-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const entry = join(dir, "index.html");
    const output = join(dir, "b.mp4");
    writeFileSync(
      entry,
      `<html><body><div data-composition-id="main" data-width="160" data-height="96" data-duration="1"><div ${host} data-composition-src="a.html"></div><div data-composition-src="b.html"></div></div></body></html>`,
    );
    writeFileSync(
      join(dir, "a.html"),
      '<div data-composition-id="card"><video id="v" data-var-src="clip"></video></div>',
    );
    writeFileSync(
      join(dir, "b.html"),
      `<div data-composition-id="card" data-composition-variables='[{"id":"clip","default":"b.mp4"}]'></div>`,
    );
    writeFileSync(output, "source");
    const compiled = await compileForRender(dir, entry, dir, { allowSystemFontCapture: false });
    const src = compiled.variablesByComp.card?.clip;
    expect(src).toBe("b.mp4");
    const reads = new RenderInputs();
    const second = join(dir, "b (2).mp4");
    const tx = new ArtifactTransaction(
      output,
      "file",
      undefined,
      undefined,
      undefined,
      undefined,
      reads,
      new Set([2]),
    );
    const server = await reads.run(() =>
      createFileServer({ projectDir: dir, port: 0, headScripts: [], bodyScripts: [] }),
    );
    try {
      const res = await fetch(new URL(String(src), server.url));
      expect(await res.text()).toBe("source");
    } finally {
      server.close();
    }
    writeFileSync(tx.stagingPath, "film");
    await tx.commit();
    expect(readFileSync(output, "utf8")).toBe("source");
    const next = new ArtifactTransaction(second, "file");
    writeFileSync(next.stagingPath, "second");
    await next.commit();
    expect(readFileSync(second, "utf8")).toBe("second");
    expect(readFileSync(tx.destinationPath, "utf8")).toBe("film");
    expect(tx.destinationPath).toBe(join(dir, "b (3).mp4"));
  },
);
