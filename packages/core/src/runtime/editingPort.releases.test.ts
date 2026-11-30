import { afterEach, expect, it, vi } from "vitest";
import { createEditingPortClient } from "./editingPort";
import { installMarkedEditingAgent } from "./editingAgent.test-helpers";

// The handshake every published release from 0.9.54 to 0.9.104 speaks, written out as those releases send it:
// editors pin a release, and pages load whichever runtime their link names, so both sides must keep meeting.
const RELEASED_CONNECT = { source: "hf-parent", type: "editing-connect", v: 1 };
const RELEASED_PORT = { source: "hf-preview", type: "editing-port", v: 1 };

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  document.body.innerHTML = "";
});

// fails without the fix: the runtime served only a connect that carried a port, which no released editor sends.
it("serves a released editor's connect on this runtime, and answers its requests", async () => {
  const handoff = vi.fn();
  const parent = { postMessage: handoff } as unknown as Window;
  closers.push(installMarkedEditingAgent(parent).dispose);
  window.dispatchEvent(new MessageEvent("message", { source: parent, data: RELEASED_CONNECT }));
  expect(handoff).toHaveBeenCalledOnce();
  const [message, , transfer] = handoff.mock.calls[0] as [unknown, string, MessagePort[]];
  expect(message).toEqual(RELEASED_PORT);
  const port = transfer[0]!;
  closers.push(() => port.close());
  const reply = new Promise((resolve) => (port.onmessage = (event) => resolve(event.data)));
  port.postMessage({ v: 1, id: 1, kind: "hello", params: {} });
  await expect(reply).resolves.toMatchObject({ v: 1, id: 1, ok: true });
});

// fails without the fix: this editor sent its own port and waited for an answer no released runtime gives.
it("edits a page on a released runtime, which answers the connect with its own port", async () => {
  const page = { postMessage: vi.fn() } as unknown as Window;
  const iframe = document.createElement("iframe");
  Object.defineProperty(iframe, "contentWindow", { value: page });
  document.body.append(iframe);
  (page.postMessage as ReturnType<typeof vi.fn>).mockImplementation((data: unknown) => {
    expect(data).toEqual(RELEASED_CONNECT);
    const { port1: runtime, port2: handed } = new MessageChannel();
    closers.push(() => runtime.close());
    runtime.onmessage = (event: MessageEvent<{ v: number; id: number }>) =>
      runtime.postMessage({ v: 1, id: event.data.id, ok: true, result: { waited: false } });
    window.dispatchEvent(
      new MessageEvent("message", { source: page, data: RELEASED_PORT, ports: [handed] }),
    );
  });
  const client = createEditingPortClient({ iframe, timeoutMs: 1000 });
  closers.push(() => client.dispose());
  await expect(client.request("wait-for-seek", {})).resolves.toEqual({ waited: false });
});
