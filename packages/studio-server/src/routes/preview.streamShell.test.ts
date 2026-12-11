// @vitest-environment node
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gsapCdnDist } from "@hyperframes/core/gsap-cdn";
import { createStudioApi } from "../createStudioApi.js";
import type { PreviewApiAdapter } from "../helpers/mediaProxyPreview.js";
import { PREVIEW_DOCUMENT_PARAM } from "../helpers/previewDocumentTickets.js";
import {
  PREVIEW_STREAM_HEADER,
  PREVIEW_STREAM_PREAMBLE,
  previewPreloadLinkHeader,
  stripLeadingDoctype,
} from "../helpers/streamPreviewShell.js";

const projectDir = mkdtempSync(join(tmpdir(), "hf-preview-stream-shell-"));
const emptyProjectDir = mkdtempSync(join(tmpdir(), "hf-preview-stream-empty-"));
const page =
  '<!doctype html><html><head><title>Demo</title></head><body><div data-composition-id="main" data-width="320" data-height="180"><p>Hi</p></div></body></html>';
writeFileSync(join(projectDir, "index.html"), page);

afterAll(() => {
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(emptyProjectDir, { recursive: true, force: true });
});

const STUDIO_IFRAME_HEADERS = {
  host: "localhost",
  referer: "http://localhost/",
  "sec-fetch-site": "same-origin",
  "sec-fetch-dest": "iframe",
};

function makeAdapter(opts: {
  dir?: string;
  streamPreviewShell?: boolean;
  gsapLocalRoot?: `/${string}`;
  bundle: () => Promise<string | null>;
}): PreviewApiAdapter {
  const dir = opts.dir ?? projectDir;
  const project = { id: "demo", dir };
  return {
    listProjects: () => [project],
    resolveProject: (id) => (id === "demo" ? project : null),
    bundle: () => opts.bundle(),
    lint: () => ({ findings: [] }),
    runtimeUrl: "/api/runtime.js",
    gsapLocalRoot: opts.gsapLocalRoot,
    streamPreviewShell: opts.streamPreviewShell,
    rendersDir: () => join(dir, "renders"),
    startRender: () => {
      throw new Error("unused");
    },
  };
}

async function readStreamRest(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    chunks.push(decoder.decode(next.value, { stream: true }));
  }
  chunks.push(decoder.decode());
  return chunks.join("");
}

describe("streamed preview preload shell", () => {
  it("flushes HTTP 200 preload Link headers and DOCTYPE before bundle resolves, then streams full HTML", async () => {
    let releaseBundle!: (html: string) => void;
    const bundleGate = new Promise<string>((resolve) => {
      releaseBundle = resolve;
    });
    let bundleCalls = 0;

    const api = createStudioApi(
      makeAdapter({
        streamPreviewShell: true,
        gsapLocalRoot: "/api/gsap",
        bundle: () => {
          bundleCalls++;
          return bundleGate;
        },
      }),
    );

    const res = await api.request("http://localhost/projects/demo/preview", {
      headers: STUDIO_IFRAME_HEADERS,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get(PREVIEW_STREAM_HEADER)).toBe("1");
    expect(res.headers.get("cache-control")).toBe("no-store");
    const link = res.headers.get("link") ?? "";
    expect(link).toContain("</api/runtime.js>; rel=preload; as=script");
    expect(link).toContain(
      `<${gsapCdnDist(undefined, "/api/gsap")}gsap.min.js>; rel=preload; as=script`,
    );

    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe(PREVIEW_STREAM_PREAMBLE);

    releaseBundle(page);

    const fullHtml = PREVIEW_STREAM_PREAMBLE + (await readStreamRest(reader));
    expect(fullHtml.match(/<!doctype html>/gi)?.length).toBe(1);
    expect(fullHtml).toContain('data-composition-id="main"');
    expect(fullHtml).toContain("/api/runtime.js");
    expect(bundleCalls).toBe(1);

    const hit = await api.request("http://localhost/projects/demo/preview", {
      headers: STUDIO_IFRAME_HEADERS,
    });
    expect(hit.status).toBe(200);
    expect(hit.headers.get(PREVIEW_STREAM_HEADER)).toBeNull();
    expect(hit.headers.get("etag")).toBeTruthy();
    expect(bundleCalls).toBe(1);
  });

  it("streams preamble before bundle resolves through sealed frame-token and ticketed loads", async () => {
    let releaseBundle!: (html: string) => void;
    const bundleGate = new Promise<string>((resolve) => {
      releaseBundle = resolve;
    });

    const api = createStudioApi(
      makeAdapter({
        streamPreviewShell: true,
        gsapLocalRoot: "/api/gsap",
        bundle: () => bundleGate,
      }),
    );

    const tokenRes = await api.request("http://localhost/projects/demo/frame-token", {
      headers: STUDIO_IFRAME_HEADERS,
    });
    expect(tokenRes.status).toBe(200);
    const { token } = (await tokenRes.json()) as { token: string };

    const ticketRes = await api.request("http://localhost/projects/demo/preview-ticket", {
      headers: STUDIO_IFRAME_HEADERS,
    });
    const { ticket, secret } = (await ticketRes.json()) as { ticket: string; secret: string };

    const res = await api.request(
      `http://localhost/projects/demo/preview/~${token}?${PREVIEW_DOCUMENT_PARAM}=${encodeURIComponent(ticket)}`,
      { headers: STUDIO_IFRAME_HEADERS },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get(PREVIEW_STREAM_HEADER)).toBe("1");
    expect(res.headers.get("link")).toContain("</api/runtime.js>; rel=preload; as=script");

    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe(PREVIEW_STREAM_PREAMBLE);

    releaseBundle(page);

    const fullHtml = PREVIEW_STREAM_PREAMBLE + (await readStreamRest(reader));
    expect(fullHtml.match(/<!doctype html>/gi)?.length).toBe(1);
    expect(fullHtml).toContain(secret);
    expect(fullHtml).toContain("/api/projects/demo/preview/~");
    expect(fullHtml).toContain("hyperframes://position-seek-reapply");
  });

  it("skips streaming by default, for capture requests, and when entry HTML is missing", async () => {
    const defaultApi = createStudioApi(makeAdapter({ bundle: async () => page }));
    const defaultRes = await defaultApi.request("http://localhost/projects/demo/preview", {
      headers: STUDIO_IFRAME_HEADERS,
    });
    expect(defaultRes.status).toBe(200);
    expect(defaultRes.headers.get(PREVIEW_STREAM_HEADER)).toBeNull();
    expect(defaultRes.headers.get("etag")).toBeTruthy();

    const streamApi = createStudioApi(
      makeAdapter({ streamPreviewShell: true, bundle: async () => page }),
    );
    const captureRes = await streamApi.request(
      "http://localhost/projects/demo/preview?hf-capture=1",
      { headers: STUDIO_IFRAME_HEADERS },
    );
    expect(captureRes.status).toBe(200);
    expect(captureRes.headers.get(PREVIEW_STREAM_HEADER)).toBeNull();
    expect(captureRes.headers.get("etag")).toBeTruthy();

    const emptyApi = createStudioApi(
      makeAdapter({ dir: emptyProjectDir, streamPreviewShell: true, bundle: async () => null }),
    );
    const missingRes = await emptyApi.request("http://localhost/projects/demo/preview", {
      headers: STUDIO_IFRAME_HEADERS,
    });
    expect(missingRes.status).toBe(404);
  });

  it("handles client cancellation mid-stream without unhandled errors", async () => {
    let releaseBundle!: (html: string) => void;
    const bundleGate = new Promise<string>((resolve) => {
      releaseBundle = resolve;
    });

    const api = createStudioApi(
      makeAdapter({ streamPreviewShell: true, bundle: () => bundleGate }),
    );
    const res = await api.request("http://localhost/projects/demo/preview", {
      headers: STUDIO_IFRAME_HEADERS,
    });
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await reader.cancel();
    releaseBundle(page);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  it("formats preload Link headers safely and strips leading BOM + doctype", () => {
    expect(previewPreloadLinkHeader("/api/runtime.js", "/api/gsap")).toBe(
      `</api/runtime.js>; rel=preload; as=script, <${gsapCdnDist(undefined, "/api/gsap")}gsap.min.js>; rel=preload; as=script`,
    );
    expect(previewPreloadLinkHeader("/api/runtime.js\r\nX-Bad: 1", "")).toBe("");
    expect(stripLeadingDoctype("\uFEFF  <!DOCTYPE HTML><html>")).toBe("<html>");
  });
});
