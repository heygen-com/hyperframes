import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { registerRenderRoutes } from "./render";
import { stubAdapter } from "./stubAdapter.test-helpers";

const dirs: string[] = [];
const routes = [
  "/projects/demo/renders/file/saved.mov",
  "/render/saved/view",
  "/render/saved/download",
];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function savedRender(size?: number, filename = "saved.mov") {
  const dir = mkdtempSync(join(tmpdir(), "hf-render-stream-"));
  dirs.push(dir);
  const path = join(dir, filename);
  writeFileSync(path, size === 0 ? "" : "render-bytes");
  if (size !== undefined && size > 0) {
    const fd = openSync(path, "r+");
    try {
      ftruncateSync(fd, size);
      writeSync(fd, "end", size - 3);
    } finally {
      closeSync(fd);
    }
  }
  const app = new Hono();
  registerRenderRoutes(app, { ...stubAdapter(dir), rendersDir: () => dir });
  expect((await app.request("/projects/demo/renders")).status).toBe(200);
  return { app, path };
}

describe("serving saved renders", () => {
  it.each(routes)("streams an export over 2 GiB through %s", async (route) => {
    const size = 3 * 1024 * 1024 * 1024;
    const { app } = await savedRender(size);
    const response = await app.request(route);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Length")).toBe(String(size));
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing render body");
    try {
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value?.subarray(0, 12))).toBe("render-bytes");
      expect(first.done).toBe(false);
    } finally {
      await reader.cancel();
    }
  });

  it.each(routes.flatMap((route) => ["GET", "HEAD"].map((method) => ({ route, method }))))(
    "serves $method metadata and body through $route",
    async ({ route, method }) => {
      const { app } = await savedRender();
      const response = await app.request(route, { method });
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("video/quicktime");
      expect(response.headers.get("Content-Length")).toBe("12");
      expect(response.headers.get("Content-Disposition")).toMatch(
        route.endsWith("download") ? /^attachment;/ : /^inline;/,
      );
      expect(await response.text()).toBe(method === "HEAD" ? "" : "render-bytes");
    },
  );

  it.skipIf(!existsSync("/proc/self/fd"))(
    "does not retain render descriptors after HEAD",
    async () => {
      const { app, path } = await savedRender(1024 * 1024);
      const openFiles = () =>
        readdirSync("/proc/self/fd").filter((fd) => {
          try {
            return readlinkSync(`/proc/self/fd/${fd}`) === path;
          } catch {
            return false;
          }
        }).length;
      expect(openFiles()).toBe(0);
      for (const route of routes) {
        for (let i = 0; i < 3; i++) {
          const response = await app.request(route, {
            method: "HEAD",
            headers: i === 0 ? { Range: "bytes=0-1" } : undefined,
          });
          expect(response.status).toBe(200);
          expect(await response.text()).toBe("");
        }
      }
      // Hono can finish HEAD before a file stream's asynchronous open completes.
      await setTimeout(50);
      expect(openFiles()).toBe(0);
    },
  );

  it.each(["/projects/demo/renders/file/saved.mov", "/render/saved/view"])(
    "serves 206 Partial Content for Safari probe, open-ended, suffix, and 416 ranges on %s",
    async (route) => {
      const { app } = await savedRender();

      // Safari <video> probe: bytes=0-1 (including optional whitespace after =)
      for (const range of ["bytes=0-1", "bytes= 0-1"]) {
        const probe = await app.request(route, { headers: { Range: range } });
        expect(probe.status).toBe(206);
        expect(probe.headers.get("Accept-Ranges")).toBe("bytes");
        expect(probe.headers.get("Content-Range")).toBe("bytes 0-1/12");
        expect(probe.headers.get("Content-Length")).toBe("2");
        expect(await probe.text()).toBe("re");
      }

      // Open-ended range
      const open = await app.request(route, { headers: { Range: "bytes=7-" } });
      expect(open.status).toBe(206);
      expect(open.headers.get("Content-Range")).toBe("bytes 7-11/12");
      expect(open.headers.get("Content-Length")).toBe("5");
      expect(await open.text()).toBe("bytes");

      // Suffix range (e.g. reading an MP4 moov atom at EOF)
      const suffix = await app.request(route, { headers: { Range: "bytes=-5" } });
      expect(suffix.status).toBe(206);
      expect(suffix.headers.get("Content-Range")).toBe("bytes 7-11/12");
      expect(await suffix.text()).toBe("bytes");

      // Unsatisfiable ranges
      for (const bad of ["bytes=50-60", "bytes=-0", "bytes=6-3"]) {
        const res = await app.request(route, { headers: { Range: bad } });
        expect(res.status).toBe(416);
        expect(res.headers.get("Content-Range")).toBe("bytes */12");
      }

      // Oversized positive suffix clamps to the full representation
      const hugeSuffix = await app.request(route, {
        headers: { Range: `bytes=-${"9".repeat(310)}` },
      });
      expect(hugeSuffix.status).toBe(206);
      expect(hugeSuffix.headers.get("Content-Range")).toBe("bytes 0-11/12");
      expect(await hugeSuffix.text()).toBe("render-bytes");

      // HEAD ignores Range and returns full metadata with an empty body
      for (const range of ["bytes=0-1", "bytes=50-60"]) {
        const head = await app.request(route, { method: "HEAD", headers: { Range: range } });
        expect(head.status).toBe(200);
        expect(head.headers.get("Content-Length")).toBe("12");
        expect(await head.text()).toBe("");
      }

      // If-Range (including an empty header value) falls back to a full 200
      for (const ifRange of ['"stale"', ""]) {
        const withIfRange = await app.request(route, {
          headers: { Range: "bytes=0-1", "If-Range": ifRange },
        });
        expect(withIfRange.status).toBe(200);
        expect(withIfRange.headers.get("Content-Length")).toBe("12");
        expect(await withIfRange.text()).toBe("render-bytes");
      }
    },
  );

  it("ignores Range on attachment downloads and handles empty files per RFC 9110", async () => {
    const { app } = await savedRender();
    const download = await app.request("/render/saved/download", {
      headers: { Range: "bytes=0-1" },
    });
    expect(download.status).toBe(200);
    expect(download.headers.get("Accept-Ranges")).toBeNull();
    expect(await download.text()).toBe("render-bytes");

    const { app: emptyApp } = await savedRender(0);
    const emptySuffix = await emptyApp.request("/render/saved/view", {
      headers: { Range: "bytes=-1" },
    });
    expect(emptySuffix.status).toBe(200);
    expect(emptySuffix.headers.get("Content-Length")).toBe("0");
    expect(await emptySuffix.text()).toBe("");

    for (const bad of ["bytes=0-1", "bytes=-0"]) {
      const emptyUnsat = await emptyApp.request("/render/saved/view", {
        headers: { Range: bad },
      });
      expect(emptyUnsat.status).toBe(416);
      expect(emptyUnsat.headers.get("Content-Range")).toBe("bytes */0");
    }
  });

  it("reads ranges past 4 GiB and streams open-ended ranges through EOF for resumed downloads", async () => {
    const hugeSize = 4 * 1024 * 1024 * 1024 + 1024;
    const { app: hugeApp } = await savedRender(hugeSize);
    const tail = await hugeApp.request("/render/saved/view", {
      headers: { Range: `bytes=${hugeSize - 3}-${hugeSize - 1}` },
    });
    expect(tail.status).toBe(206);
    expect(tail.headers.get("Content-Range")).toBe(
      `bytes ${hugeSize - 3}-${hugeSize - 1}/${hugeSize}`,
    );
    expect(await tail.text()).toBe("end");

    const videoSize = 6 * 1024 * 1024;
    const { app: videoApp } = await savedRender(videoSize);
    const resumed = await videoApp.request("/projects/demo/renders/file/saved.mov", {
      headers: { Range: "bytes=12-" },
    });
    expect(resumed.status).toBe(206);
    expect(resumed.headers.get("Content-Range")).toBe(`bytes 12-${videoSize - 1}/${videoSize}`);
    expect(resumed.headers.get("Content-Length")).toBe(String(videoSize - 12));
    expect((await resumed.arrayBuffer()).byteLength).toBe(videoSize - 12);
  });
});
