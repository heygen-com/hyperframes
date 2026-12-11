// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { servePausedVideoFrames } from "./pausedVideoProvider";

const handedOver = vi.hoisted(() => ({
  ports: [] as MessagePort[],
  ready: Promise.resolve(),
  retireListeners: new Set<() => void>(),
  retire() {
    for (const listener of [...this.retireListeners]) listener();
    this.retireListeners.clear();
  },
}));
vi.mock("./previewChannel", () => ({
  previewEditingClient: () => ({
    ready: handedOver.ready,
    request: vi.fn(async (_: string, params: { channel: MessagePort }) => {
      handedOver.ports.push(params.channel);
      return { served: true };
    }),
  }),
  onPreviewClientRetired: (_client: unknown, listener: () => void) => {
    handedOver.retireListeners.add(listener);
    return () => {
      handedOver.retireListeners.delete(listener);
    };
  },
}));

afterEach(() => {
  handedOver.ready = Promise.resolve();
  handedOver.retireListeners.clear();
  for (const port of handedOver.ports.splice(0)) port.close();
  document.body.innerHTML = "";
});

/** A same-origin preview frame whose document the test swaps, as a navigation would. */
function previewFrame(mount?: (iframe: HTMLIFrameElement) => void) {
  const iframe = document.createElement("iframe");
  mount?.(iframe);
  let doc: Document = document.implementation.createHTMLDocument("served");
  Object.defineProperty(iframe, "contentDocument", { get: () => doc });
  Object.defineProperty(iframe, "src", {
    value: `${location.origin}/api/projects/p1/preview/index.html`,
  });
  return {
    iframe,
    loadSameDocument: () => iframe.dispatchEvent(new Event("load")),
    loadNextDocument: () => {
      doc = document.implementation.createHTMLDocument("next");
      iframe.dispatchEvent(new Event("load"));
    },
  };
}

/** Whether Studio still answers the frame's runtime on its port. */
async function answers(port: MessagePort): Promise<boolean> {
  const reply = new Promise<boolean>((resolve) => {
    port.onmessage = () => resolve(true);
    setTimeout(() => resolve(false), 50);
  });
  port.postMessage({ type: "suspend", id: 1 });
  return reply;
}

// fails without the fix: a shadow reload served while its page loaded lost Studio's decoder at that page's own load.
it("keeps serving a frame through the load of the document it was served for", async () => {
  const frame = previewFrame();
  servePausedVideoFrames(frame.iframe);
  await vi.waitFor(() => expect(handedOver.ports).toHaveLength(1));
  const port = handedOver.ports[0]!;

  frame.loadSameDocument();
  expect(await answers(port)).toBe(true);

  frame.loadNextDocument();
  expect(await answers(port)).toBe(false);
});

// fails without the fix: a client asked for before Studio's page loaded closed its decoder at that page's own load.
it("keeps serving the page its client connects to when it was asked for while the previous page showed", async () => {
  let connect = () => {};
  handedOver.ready = new Promise<void>((resolve) => (connect = resolve));
  const frame = previewFrame();
  servePausedVideoFrames(frame.iframe);
  await vi.waitFor(() => expect(handedOver.ports).toHaveLength(1));
  const port = handedOver.ports[0]!;

  frame.loadNextDocument();
  connect();
  await Promise.resolve();
  expect(await answers(port)).toBe(true);

  frame.loadNextDocument();
  expect(await answers(port)).toBe(false);
});

// fails without the fix: unmounting a served iframe without another load left the decoder host open.
it("closes the decoder host when a mounted iframe is removed without another load", async () => {
  const frame = previewFrame((iframe) => document.body.appendChild(iframe));
  servePausedVideoFrames(frame.iframe);
  await vi.waitFor(() => expect(handedOver.ports).toHaveLength(1));
  const port = handedOver.ports[0]!;

  expect(await answers(port)).toBe(true);
  frame.iframe.remove();
  await Promise.resolve();
  expect(await answers(port)).toBe(false);
});

// fails without the fix: removing a shadow host around a served iframe left the decoder host open.
it("closes the decoder host when a shadow host containing the iframe is removed", async () => {
  const host = document.createElement("div");
  const shadow = host.attachShadow({ mode: "open" });
  const frame = previewFrame((iframe) => {
    shadow.appendChild(iframe);
    document.body.appendChild(host);
  });
  servePausedVideoFrames(frame.iframe);
  await vi.waitFor(() => expect(handedOver.ports).toHaveLength(1));
  const port = handedOver.ports[0]!;

  expect(await answers(port)).toBe(true);
  host.remove();
  await Promise.resolve();
  expect(await answers(port)).toBe(false);
});

// fails without the fix: retiring the editing client without another load left the decoder host open.
it("closes the decoder host when its preview editing client is retired", async () => {
  const frame = previewFrame();
  servePausedVideoFrames(frame.iframe);
  await vi.waitFor(() => expect(handedOver.ports).toHaveLength(1));
  const port = handedOver.ports[0]!;

  expect(await answers(port)).toBe(true);
  handedOver.retire();
  expect(await answers(port)).toBe(false);
});
