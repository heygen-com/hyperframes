// A frame sandboxed without `allow-same-origin`: the adapter writes the page, then reads and draws only over the
// runtime's editing port, as Studio does. Hit-tests are async (`pickAt`); the SDK adapters reference lists the rest.
import {
  injectTagsAtHeadStart,
  withDocumentSecret,
  withPreviewRuntime,
} from "@hyperframes/core/compiler/html-document";
import {
  createEditingPortClient,
  EditingPortError,
  offeredEditingPort,
  type EditingElementHandle,
  type EditingPortClient,
} from "@hyperframes/core/runtime/editing-port";
import { STUDIO_PREVIEW_MARK_META } from "@hyperframes/core/studio-preview-mark";
import type { Composition, EditOp } from "../types.js";
import { computeDraftPosition } from "./iframe.js";
import { createPreviewSelection } from "./selection.js";
import type { DraftProps, ElementAtPointResult, PreviewAdapter } from "./types.js";

export interface SealedPreviewOptions {
  /** Where the frame loads the HyperFrames runtime (`@hyperframes/core/runtime`) from. */
  runtimeUrl: string;
  /** Receives the `moveElement` a committed drag makes. */
  dispatch?: (op: EditOp) => void;
}

export interface SealedPreviewAdapter extends PreviewAdapter {
  /** Writes `html` into the frame; settles once its page answers on the editing port, rejects if it offers none. */
  load(html: string): Promise<void>;
  pickAt(x: number, y: number): Promise<ElementAtPointResult | null>;
  /** Settles once the move is dispatched; rejects, with the element put back, when the dispatch throws. */
  commitPreview(): Promise<void>;
  /** Closes the editing port and stops following the composition. */
  dispose(): void;
}

/** A request cut off by a reload: the page it drew on is gone, so there is nothing to report. */
function unlessReloaded(err: unknown): void {
  if (!(err instanceof EditingPortError && err.code === "disposed")) throw err;
}

type Drag = {
  id: string;
  handle: EditingElementHandle;
  draft: number | null;
  dx: number;
  dy: number;
};

function documentSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** The port the page written with `secret` offers on its first load; null if that load offers none or `stop` runs. */
function portOfPage(iframe: HTMLIFrameElement, secret: string) {
  let stop!: () => void;
  const port = new Promise<MessagePort | null>((resolve) => {
    const settle = (port: MessagePort | null) => {
      window.removeEventListener("message", onOffer);
      iframe.removeEventListener("load", onLoad);
      resolve(port);
    };
    const onOffer = (event: MessageEvent<unknown>) => {
      if (event.source !== iframe.contentWindow) return;
      const port = offeredEditingPort(event);
      if (port && (event.data as { doc?: unknown }).doc === secret) settle(port);
    };
    const onLoad = () => settle(null);
    stop = () => settle(null);
    window.addEventListener("message", onOffer);
    iframe.addEventListener("load", onLoad);
  });
  return { port, stop };
}

class SealedIframePreviewAdapter implements SealedPreviewAdapter {
  private client: EditingPortClient | null = null;
  private stopHandover: (() => void) | null = null;
  private drag: Drag | null = null;
  /** Drafts go out in order; commit and cancel wait for the last one. */
  private drawing: Promise<void> = Promise.resolve();
  /** Runs `step` after the steps queued before it; a step that fails rejects its own promise, not the next step's. */
  private queue(step: () => Promise<void>): Promise<void> {
    const next = this.drawing.then(step);
    this.drawing = next.catch(() => {});
    return next;
  }
  private readonly selection = createPreviewSelection();
  private detachSync: (() => void) | null = null;

  constructor(
    private readonly iframe: HTMLIFrameElement,
    private readonly options: SealedPreviewOptions,
  ) {}

  async load(html: string): Promise<void> {
    this.stopHandover?.();
    this.client?.dispose();
    this.drag = null;
    const { runtimeUrl } = this.options;
    const marked = injectTagsAtHeadStart(
      withPreviewRuntime(html, runtimeUrl),
      `<meta name="${STUDIO_PREVIEW_MARK_META}">`,
    );
    const secret = documentSecret();
    const page = withDocumentSecret(marked, secret, runtimeUrl);
    if (page === marked) {
      throw new Error(
        "This page cannot open its editing channel: it has an http-equiv policy meta tag or an inline event handler ahead of the runtime.",
      );
    }
    this.iframe.setAttribute("sandbox", "allow-scripts");
    const handover = portOfPage(this.iframe, secret);
    this.stopHandover = handover.stop;
    const client = createEditingPortClient({ port: handover.port });
    this.client = client;
    this.iframe.srcdoc = page;
    try {
      await client.ready;
    } catch {
      throw new Error(
        `The preview page did not open its editing channel; is the runtime served at ${runtimeUrl}?`,
      );
    }
  }

  private port(): EditingPortClient {
    if (!this.client)
      throw new Error("Nothing is loaded in the sealed preview yet: call load() first.");
    return this.client;
  }

  private async handleOf(
    port: EditingPortClient,
    id: string,
  ): Promise<EditingElementHandle | null> {
    const selector = `[data-hf-id="${id.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
    const { matches } = await port.request("query", { selector });
    return matches[0]?.handle ?? null;
  }

  elementAtPoint(): ElementAtPointResult | null {
    throw new Error("A sealed preview cannot answer a hit-test synchronously: call pickAt(x, y).");
  }

  async pickAt(x: number, y: number): Promise<ElementAtPointResult | null> {
    const port = this.port();
    const { elements } = await port.request("elements-at-point", { x, y });
    if (elements.length === 0) return null;
    const described = await port.request("describe", {
      handles: elements.map((e) => e.handle),
    });
    for (const element of described.elements) {
      const attributes = new Map(element?.attributes);
      const id = attributes.get("data-hf-id");
      if (id === undefined) continue;
      return attributes.has("data-hf-root") ? null : { id, tag: element!.tag };
    }
    return null;
  }

  applyDraft(id: string, props: DraftProps): void {
    const port = this.port();
    const dx = props.dx ?? 0;
    const dy = props.dy ?? 0;
    void this.queue(async () => {
      if (this.drag && this.drag.id !== id) await this.end("restore");
      const handle = this.drag?.handle ?? (await this.handleOf(port, id));
      if (!handle) return;
      const reply = await port.request("draft", {
        drafts: [{ handle, translate: { x: dx, y: dy }, size: null }],
      });
      this.drag = { id, handle, draft: reply.drafts[handle] ?? null, dx, dy };
    }).catch(unlessReloaded);
  }

  private async end(end: "keep" | "restore"): Promise<void> {
    const drag = this.drag;
    this.drag = null;
    if (!drag) return;
    const ending =
      drag.draft === null
        ? { handle: drag.handle, end }
        : { handle: drag.handle, end, draft: drag.draft };
    await this.port().request("draft", { drafts: [ending] });
  }

  commitPreview(): Promise<void> {
    return this.queue(() => this.commit());
  }

  private async commit(): Promise<void> {
    const drag = this.drag;
    const dispatch = this.options.dispatch;
    if (!drag || !dispatch) return this.end("restore");
    const [element] = (await this.port().request("describe", { handles: [drag.handle] })).elements;
    const attributes = new Map(element?.attributes);
    const { x, y } = computeDraftPosition(
      attributes.get("data-x") ?? null,
      attributes.get("data-y") ?? null,
      drag.dx,
      drag.dy,
    );
    try {
      dispatch({ type: "moveElement", target: drag.id, x, y });
    } catch (err) {
      await this.end("restore");
      throw err;
    }
    await this.end("keep");
  }

  cancelPreview(): void {
    void this.queue(() => this.end("restore"));
  }

  select(ids: string[], opts?: { additive?: boolean }): void {
    this.selection.select(ids, opts);
  }

  on(event: "selection", handler: (ids: string[]) => void): () => void {
    return this.selection.on(event, handler);
  }

  attachSync(comp: Composition): () => void {
    this.detachSync?.();
    let queued = false;
    const reload = () => {
      queued = false;
      this.load(comp.serialize()).catch((err) => {
        console.warn("[hyperframes] sealed preview reload failed:", err);
      });
    };
    reload();
    const unsubscribe = comp.on("patch", () => {
      if (queued) return;
      queued = true;
      queueMicrotask(reload);
    });
    const detach = () => {
      unsubscribe();
      if (this.detachSync === detach) this.detachSync = null;
    };
    this.detachSync = detach;
    return detach;
  }

  dispose(): void {
    this.detachSync?.();
    this.stopHandover?.();
    this.client?.dispose();
    this.client = null;
  }
}

/** A preview adapter for a frame the composition cannot reach out of; see `SealedPreviewAdapter`. */
export function createSealedIframePreviewAdapter(
  iframe: HTMLIFrameElement,
  options: SealedPreviewOptions,
): SealedPreviewAdapter {
  return new SealedIframePreviewAdapter(iframe, options);
}
