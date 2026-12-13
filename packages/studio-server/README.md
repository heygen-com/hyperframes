# @hyperframes/studio-server

The HTTP API behind HyperFrames Studio: it lists and serves projects, previews compositions, writes edits back to source files, makes thumbnails and starts renders.

Most people do not need it: `npx hyperframes preview` runs this server and Studio together. Install it only when your own server must host the Studio API.

## Install

```bash
npm install @hyperframes/studio-server hono
```

## Usage

`createStudioApi(adapter)` returns a [Hono](https://hono.dev) app. The adapter connects it to your project storage, bundler, linter and renderer.

```ts
import { Hono } from "hono";
import { createStudioApi, type StudioApiAdapter } from "@hyperframes/studio-server";

const project = { id: "my-video", dir: "/path/to/my-video" };

const adapter: StudioApiAdapter = {
  listProjects: () => [project],
  resolveProject: (id) => (id === project.id ? project : null),
  bundle: async () => null,
  lint: () => ({ findings: [] }),
  runtimeUrl: "/api/runtime.js",
  rendersDir: () => `${project.dir}/renders`,
  startRender: () => {
    throw new Error("rendering is not set up");
  },
};

const app = new Hono();
app.route("/api", createStudioApi(adapter));

const res = await app.request("/api/projects");
console.log(await res.json()); // { projects: [{ id: "my-video", dir: "/path/to/my-video" }] }
```

The API accepts writes only from its own origin. To serve it on another host name (a tunnel, your own domain), pass `createStudioApi(adapter, { allowedHosts: ["studio.example.com"] })`.

## API

| Export                                                  | What it is                                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------ |
| `createStudioApi(adapter, options?)`                    | The Studio API as a Hono app                                       |
| `StudioApiAdapter`                                      | The interface your host implements                                 |
| `previewAllowedHostsFromEnv()`                          | Reads extra allowed hosts from `HYPERFRAMES_PREVIEW_ALLOWED_HOSTS` |
| `@hyperframes/studio-server/source-mutation`            | Patch, split and remove elements in composition HTML               |
| `@hyperframes/studio-server/safe-path`                  | Resolve paths inside a project and walk its files                  |
| `@hyperframes/studio-server/hf-ids`                     | Stamp stable element ids into a project's HTML                     |
| `@hyperframes/studio-server/history`                    | Open a project's undo history                                      |
| `@hyperframes/studio-server/manual-edits-render-script` | Reapply Studio edits during a render                               |

## Documentation

- [@hyperframes/studio-server](https://hyperframes.heygen.com/packages/studio-server)
- [@hyperframes/studio](https://hyperframes.heygen.com/packages/studio)
