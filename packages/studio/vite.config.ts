import { answerFailedRoute } from "../core/src/failedResponse";
import { terminalFailure, terminalText } from "../core/src/terminalText";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import {
  copyFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  lstatSync,
  realpathSync,
} from "node:fs";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { readNodeRequestBody } from "./vite.request-body.js";
import { bindNodeRequestSignal } from "./vite.request-signal.js";
import { type FSWatcher, watch } from "chokidar";
import { createProjectSignatureCache, createViteAdapter } from "./vite.adapter";
import { closeSharedBrowser } from "./vite.browser";
import { previewConfigPayload, previewedProject } from "./vite.preview-config";
import { loadStudioServerDevModule } from "./vite.studio-server-module";
import type { openProjectHistory, StudioApiOptions } from "@hyperframes/studio-server";
import { previewChangeOwner } from "./vite.preview-watch";
import {
  carriesOAuthReturn,
  inertRefusal,
  refuseOAuthReturn,
} from "../studio-server/src/helpers/inertRefusal";
import { devServesUrl } from "./vite.private-files";
import { SAME_ORIGIN_FRAMING_HEADERS } from "../engine/src/utils/loopbackOnly";
import {
  hostHeaderAllowed,
  PREVIEW_ALLOWED_HOSTS_ENV,
  previewAllowedHostsFromEnv,
} from "../studio-server/src/helpers/requestIdentity";
import { TELEMETRY_OPT_OUT_DEFINE } from "./vite.telemetry";

async function loadRuntimeSourceForDev(
  server: import("vite").ViteDevServer,
): Promise<string | null> {
  try {
    const mod = await server.ssrLoadModule(
      resolve(__dirname, "../core/src/inline-scripts/hyperframe.ts"),
    );
    if (typeof mod.loadHyperframeRuntimeSource === "function") {
      return mod.loadHyperframeRuntimeSource();
    }
  } catch (err) {
    console.warn("[Studio] Failed to load runtime source from core:", terminalFailure(err));
  }
  return null;
}

const studioPkg = JSON.parse(readFileSync(resolve(__dirname, "package.json"), "utf-8"));

/**
 * Copies the build's one CSS asset, unhashed, to `dist/styles.css` for the
 * `./styles.css` export. Throws if the build ever emits more than one.
 */
export function stableStylesCssPlugin(): Plugin {
  return {
    name: "studio-stable-styles-css",
    writeBundle(options, bundle) {
      const cssAssets = Object.values(bundle).filter(
        (item) => item.type === "asset" && item.fileName.endsWith(".css"),
      );
      if (cssAssets.length !== 1) {
        throw new Error(
          `stableStylesCssPlugin: expected exactly one CSS asset for the ./styles.css ` +
            `export, found ${cssAssets.length} (${cssAssets.map((a) => a.fileName).join(", ") || "none"}). ` +
            `Scope this plugin to the entry stylesheet instead of assuming a single emit.`,
        );
      }
      const outDir = options.dir ?? "dist";
      copyFileSync(join(outDir, cssAssets[0]!.fileName), join(outDir, "styles.css"));
    },
  };
}

// ── Bridge Hono fetch → Node http response ───────────────────────────────────

async function bridgeHonoResponse(
  honoResponse: Response,
  res: import("node:http").ServerResponse,
): Promise<void> {
  const headers: Record<string, string> = {};
  honoResponse.headers.forEach((v, k) => {
    headers[k] = v;
  });
  res.writeHead(honoResponse.status, headers);

  if (!honoResponse.body) {
    res.end();
    return;
  }

  const reader = honoResponse.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } catch {
    /* client disconnected */
  }
  res.end();
}

// Vite's own rule (IP literals, *.localhost, leading-dot entries), so the API serves every Host Vite serves the page on.
function viteAllowsHost(host: string, allowedHosts: readonly string[]): boolean {
  const bracketed = /^\[([^\]]+)\]/.exec(host);
  if (bracketed) return isIP(bracketed[1]!) === 6;
  const name = host.split(":")[0]!.toLowerCase();
  if (isIP(name) === 4 || name === "localhost" || name.endsWith(".localhost")) return true;
  return allowedHosts.some(
    (allowed) => allowed.startsWith(".") && (name === allowed.slice(1) || name.endsWith(allowed)),
  );
}

// ── Vite plugin ──────────────────────────────────────────────────────────────

export function devProjectApi(): Plugin {
  const dataDir = resolve(__dirname, "data/projects");
  const runtimePath = resolve(__dirname, "../core/dist/hyperframe.runtime.iife.js");
  const previewed = previewedProject(process.env);
  let watching: FSWatcher | undefined;

  return {
    name: "studio-dev-api",
    configureServer(server): void {
      // Watch project directories on a watcher of our own. Vite's is told to
      // ignore them (see `server.watch.ignored`), because it answers an html
      // change with a full page reload; this one only announces the change and
      // lets Studio decide what to do with it.
      const watchedProjects = new Map<string, string>();
      try {
        for (const entry of readdirSync(dataDir, { withFileTypes: true })) {
          const full = entry.name === previewed?.id ? previewed.dir : join(dataDir, entry.name);
          try {
            watchedProjects.set(
              lstatSync(full).isSymbolicLink() ? realpathSync(full) : full,
              entry.name,
            );
          } catch {
            /* skip broken symlinks */
          }
        }
      } catch {
        /* dataDir doesn't exist yet */
      }

      const projectWatcher = (watching = watch([...watchedProjects.keys()], {
        ignoreInitial: true,
        // A project write is a whole-file replace; wait for it to settle so a
        // half-written composition is never announced.
        awaitWriteFinish: { stabilityThreshold: 40, pollInterval: 10 },
      }));

      // This watcher, and not Vite's, is what clears the preview signature.
      // Vite's ignores `data/projects/**`, so subscribing the cache to it left
      // the ETag frozen for the life of the dev server: the preview answered
      // every revalidation with 304 and thumbnails regenerated after an edit
      // still rendered the pre-edit composition. Every event type counts, since
      // an added or deleted asset changes the signature as surely as an edit.
      const signatureCache = createProjectSignatureCache({
        watch: (projectDir) => void projectWatcher.add(projectDir),
      });
      const followChanges = (onChange: (filePath: string) => void) => {
        for (const event of ["add", "change", "unlink", "addDir", "unlinkDir"] as const)
          projectWatcher.on(event, onChange);
      };
      followChanges((filePath) => signatureCache.invalidate(filePath));

      let _api: { fetch: (req: Request) => Promise<Response> } | null = null;
      let _studioServerModule: {
        createStudioApi: (
          adapter: ReturnType<typeof createViteAdapter>,
          options?: StudioApiOptions,
        ) => {
          fetch: (req: Request) => Promise<Response>;
          onError: (answer: typeof answerFailedRoute) => unknown;
        };
        previewAllowedHostsFromEnv: () => string[];
        identifyFileWrite: (
          path: string,
          expectedVersion: string,
        ) => { path: string; version: string; writeToken: string } | null;
        fileContentVersion: (content: string) => string;
        affectsPreview: (projectDir: string, changedPath: string) => boolean;
        DELETED_VERSION: string;
        openProjectHistory: typeof openProjectHistory;
      } | null = null;
      const getApi = async () => {
        if (!_api) {
          // The package's `node` condition resolves to ignored dist output,
          // which may predate the source under test. Studio dev owns a source
          // workspace, so load that producer explicitly.
          const mod = (await loadStudioServerDevModule(server, __dirname)) as NonNullable<
            typeof _studioServerModule
          >;
          // The cast above is the only thing standing between a renamed export and
          // a dev server that silently reports every Studio write as external.
          for (const name of [
            "identifyFileWrite",
            "fileContentVersion",
            "affectsPreview",
            "openProjectHistory",
            "previewAllowedHostsFromEnv",
          ] as const) {
            if (typeof mod[name] !== "function") {
              throw new Error(`@hyperframes/studio-server dev module is missing ${name}()`);
            }
          }
          _studioServerModule = mod;
          // The engine records its write receipts in this module, where the watcher below reads them.
          const adapter = createViteAdapter(dataDir, server, signatureCache, {
            openHistory: mod.openProjectHistory,
            // Projects can be created or imported after startup. Keep the canonical
            // id and real root before the signature cache starts watching them.
            onResolveProject: (project) => watchedProjects.set(project.dir, project.id),
            followChanges,
            previewed,
          });
          // Same env var as the CLI preview server: extra hosts whose
          // writes the API accepts (Codespaces, tunnels).
          const api = mod.createStudioApi(adapter, {
            allowedHosts: mod.previewAllowedHostsFromEnv(),
            sandboxThumbnailCaptures: true,
            sandboxDirectOpens: true,
            refuseOtherSitesPlainFileLoads: true,
          });
          api.onError(answerFailedRoute);
          _api = api;
        }
        return _api;
      };

      // Vite runs its own Host check after the middlewares added here, so the
      // plugin's routes check Host first: the CLI preview server's rule plus Vite's.
      const allowedHosts = [...previewAllowedHostsFromEnv()];
      if (typeof server.config.server.host === "string")
        allowedHosts.push(server.config.server.host);
      // Refuse an OAuth return first, before every route and Vite's own SPA fallback.
      server.middlewares.use((req, res, next) => {
        if (!carriesOAuthReturn(req.url ?? "/")) return next();
        void bridgeHonoResponse(refuseOAuthReturn(), res);
      });
      // Plugin middlewares run before Vite's file serving; project files reach the page only through /api, as built.
      const servedRoots = { studio: __dirname, checkout: resolve(__dirname, "../..") };
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? "/";
        if (url === "/__hyperframes_config" || url.startsWith("/api/")) return next();
        if (devServesUrl(url, servedRoots)) return next();
        void bridgeHonoResponse(inertRefusal(404, "Not found."), res);
      });
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? "";
        if (url !== "/__hyperframes_config" && !url.startsWith("/api/")) return next();
        const host = req.headers.host ?? "";
        if (hostHeaderAllowed(host, allowedHosts) || viteAllowsHost(host, allowedHosts))
          return next();
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error:
              `forbidden: host "${host}" is not allowed. ` +
              `Set ${PREVIEW_ALLOWED_HOSTS_ENV}=${host} to allow it ` +
              `(comma separated for several hosts).`,
          }),
        );
      });

      server.middlewares.use((req, res, next) => {
        if (req.url !== "/__hyperframes_config") return next();
        const payload = previewConfigPayload(process.env, process.pid, studioPkg.version, req);
        if (!payload) return next();
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(payload));
      });

      // Runtime endpoint — prefer source build over dist artifact
      server.middlewares.use((req, res, next) => {
        if (req.url !== "/api/runtime.js") return next();
        const serve = async () => {
          let runtimeSource = await loadRuntimeSourceForDev(server);
          if (!runtimeSource && existsSync(runtimePath)) {
            runtimeSource = readFileSync(runtimePath, "utf-8");
          }
          if (!runtimeSource) {
            res.writeHead(404);
            res.end("runtime not available — build packages/core or load runtime source");
            return;
          }
          res.writeHead(200, {
            "Content-Type": "text/javascript",
            "Cache-Control": "no-store",
          });
          res.end(runtimeSource);
        };
        void serve().catch((err) => {
          console.error("[Studio runtime] Failed to serve runtime", terminalFailure(err));
          if (!res.headersSent) {
            res.writeHead(500);
            res.end("failed to serve runtime");
          }
        });
      });

      // API middleware
      server.middlewares.use(async (req, res, next) => {
        if (!req.url?.startsWith("/api/")) return next();
        const requestSignal = bindNodeRequestSignal(res);
        try {
          const api = await getApi();
          const url = new URL(req.url, `http://${req.headers.host}`);
          url.pathname = url.pathname.slice(4);
          let body: Buffer<ArrayBuffer> | undefined;
          if (req.method !== "GET" && req.method !== "HEAD") {
            const bytes = await readNodeRequestBody(req);
            body = bytes.byteLength > 0 ? bytes : undefined;
          }
          const headers: Record<string, string> = {};
          for (const [key, value] of Object.entries(req.headers)) {
            if (value != null) headers[key] = Array.isArray(value) ? value.join(", ") : value;
          }
          const fetchReq = new Request(url.toString(), {
            method: req.method,
            headers,
            body,
            signal: requestSignal.signal,
          });
          const response = await api.fetch(fetchReq);
          await bridgeHonoResponse(response, res);
        } catch (err) {
          console.error("[Studio API] Error:", terminalFailure(err));
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Internal server error" }));
          }
        } finally {
          requestSignal.dispose();
        }
      });

      projectWatcher.on("change", (filePath: string) => {
        const owner = previewChangeOwner(watchedProjects, filePath);
        if (!owner) return;
        if (
          !filePath.endsWith(".html") &&
          !filePath.endsWith(".css") &&
          !filePath.endsWith(".js") &&
          !filePath.endsWith(".json")
        )
          return;
        console.log(`[Studio] File changed: ${terminalText(filePath)}`);
        // The receipt is matched on the file's current bytes, not just its path,
        // so a write is only recognised as ours when the version agrees. Calling
        // this without the version could never match, which left every Studio
        // write looking external and reloaded the preview on each edit.
        const studioServer = _studioServerModule;
        let version: string | null = null;
        try {
          version = studioServer?.fileContentVersion(readFileSync(filePath, "utf-8")) ?? null;
        } catch {
          // A deletion has no current bytes to match a write receipt against.
        }
        const receipt = studioServer
          ? studioServer.identifyFileWrite(filePath, version ?? studioServer.DELETED_VERSION)
          : null;
        // The API records what the preview loaded in this same module, so ask it here.
        const reloads = studioServer?.affectsPreview(owner.projectDir, filePath) ?? true;
        server.ws.send({
          type: "custom",
          event: "hf:file-change",
          data: {
            path: filePath,
            version,
            projectId: owner.projectId,
            affectsPreview: reloads,
            ...(reloads ? {} : { affectedCompositions: [] }),
            ...receipt,
          },
        });
      });
    },
    async closeBundle() {
      watching?.close();
      await closeSharedBrowser();
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), devProjectApi()],
  define: {
    __STUDIO_VERSION__: JSON.stringify(studioPkg.version),
    ...TELEMETRY_OPT_OUT_DEFINE,
  },
  resolve: {
    alias: {
      // linkedom's HTMLCanvasElement constructor calls createCanvas(300, 150)
      // from the Node-only `canvas` package, behind a
      // `try { require('canvas') } catch { shim }` guard. A bundler resolves
      // that require statically, so the catch never fires and createCanvas is
      // undefined — every composition containing a <canvas> then throws inside
      // openComposition and silently loses its SDK session. See the stub.
      canvas: resolve(__dirname, "src/shims/canvasBrowserStub.js"),
      "@hyperframes/player/load-limit": resolve(__dirname, "../player/src/load-limit.ts"),
      "@hyperframes/player": resolve(__dirname, "../player/src/hyperframes-player.ts"),
      // Studio serves the runtime itself, so the player it bundles carries no second copy.
      "@hyperframes/core/runtime-script": resolve(
        __dirname,
        "src/shims/runtimeScriptFromStudio.ts",
      ),
      "@hyperframes/studio-server/source-mutation": resolve(
        __dirname,
        "../studio-server/src/helpers/sourceMutation.ts",
      ),
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      // /assets/* caches by filename alone, immutably, for a year
      // (studioServer.ts). Keep every hash; copy one CSS file, unhashed,
      // to the dist ROOT instead for the ./styles.css export.
      plugins: [stableStylesCssPlugin()],
    },
  },
  server: {
    port: 5190,
    // The built Studio answers no other origin; Vite's default would let any loopback page read what it serves.
    cors: false,
    // The same framing rule as the CLI Studio's shell, so another site cannot frame this one.
    headers: { ...SAME_ORIGIN_FRAMING_HEADERS, "Referrer-Policy": "strict-origin" },
    // Vite's defaults (localhost, IP literals) still apply on top of this list.
    allowedHosts: previewAllowedHostsFromEnv(),
    watch: {
      // A composition lives under this package's root, so Vite's HMR sees a
      // write to one as an html page dependency changing and full-reloads the
      // browser. That reload is the flash after every edit in the canvas, and
      // it is not Studio's to make: the app already decides whether a write of
      // its own needs the preview refreshed, and the plugin below announces
      // project writes as `hf:file-change` off its own watcher.
      ignored: ["**/data/projects/**"],
    },
  },
  ssr: {
    // recast / @babel/parser are CommonJS and call `require("fs")`. They are
    // reachable only server-side via the Node-only `@hyperframes/parsers/gsap-parser`
    // subpath (studio-api GSAP mutations + the linter), which the dev server loads
    // through Vite SSR. Externalizing them makes SSR load the native Node modules
    // instead of esbuild-transforming the `require` into a shim that throws
    // "Dynamic require of fs is not supported". Browser bundles never reach them.
    external: ["recast", "@babel/parser", "ast-types"],
  },
  test: {
    exclude: ["data/**", "node_modules/**"],
    setupFiles: ["src/test-setup.ts", "../core/vitest.mediaHeader.ts"],
    environmentOptions: {
      happyDOM: { settings: { enableIframePageLoading: true } },
    },
  },
});
